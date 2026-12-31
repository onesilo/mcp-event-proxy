import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { checkPrivateDir, privateDir, readPrivate, removeFile, saveJson } from "./files.ts";
import { tryLock } from "./lock.ts";
import { McpError, send } from "./mcp.ts";

/**
 * Signing in to a server with OAuth 2.1, as the MCP authorization spec has it:
 * discovery from the server's 401, client registration, PKCE, a loopback
 * redirect, and refresh tokens that can be used once.
 */

const REQUEST_TIMEOUT_MS = 30_000;
/** Refresh this long before the token ends, so a run that starts now can use it; for short tokens, half way. */
const REFRESH_AHEAD_MS = 5 * 60_000;
export const limits = { loginMs: 5 * 60_000, lockMs: 60_000, askMs: 3000 };

type ClientAuthMethod = "none" | "client_secret_post" | "client_secret_basic";
interface Client { id: string; secret?: string; redirectUri: string; authMethod?: ClientAuthMethod }

interface Credentials {
  version: 1;
  /** Names this sign-in. Every login is a new one, because it may be another account. */
  signIn: string;
  /** The server these are for. They are never sent anywhere else. */
  serverUrl: string;
  resource: string;
  issuer: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  client: Client;
  /** The server no longer knows this client, so the next login registers a new one. */
  clientRefused?: boolean;
  accessToken: string;
  refreshToken?: string;
  /** Epoch ms after which to get a new token. Missing when the server did not say. */
  refreshAt?: number;
}

export class SignInError extends Error {}

/** Cursors, events and the conversation belong to the old account. A new start sorts that out. */
export class SignInChangedError extends Error {}

export class OAuth {
  private readonly name: string;
  private readonly url: string;
  private readonly stateDir: string;
  private readonly dir: string;
  private readonly file: string;
  /** Changes with every logout. */
  private readonly signedOut: string;
  private readonly trust: Trust;

  /** `origins`: where else than at the server itself the sign-in may take place. */
  constructor(name: string, url: string, stateDir: string, origins: string[] = []) {
    this.name = name;
    this.url = url;
    this.trust = new Trust(url, origins);
    this.stateDir = stateDir;
    this.dir = join(stateDir, "auth");
    this.file = join(this.dir, `${encodeURIComponent(name)}.json`);
    this.signedOut = join(this.dir, `${encodeURIComponent(name)}.signed-out`);
  }

  signIn(): string | undefined { return this.load()?.signIn; }

  /** Throws when the saved sign-in is not the one the caller began with. Null: it began without one. */
  private expect(saved: Credentials | undefined, signIn: string | null | undefined): void {
    if (signIn !== undefined && (saved?.signIn ?? null) !== signIn) {
      throw new SignInChangedError(`the sign-in for ${this.name} changed; start again to use it`);
    }
  }

  /** A token that works now. `rejected` is one the server just refused, `signIn` the one it must come from.
   * `signal` ends the waiting, but never a refresh that was sent: its answer must be saved. */
  async token(rejected?: string, signIn?: string | null, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    // Without a refresh token, the one we have is good until the server refuses it.
    const usable = (c: Credentials) => c.accessToken !== rejected
      && (!c.refreshToken || c.refreshAt === undefined || c.refreshAt > Date.now());
    const saved = this.load();
    this.expect(saved, signIn);
    if (saved && usable(saved)) return saved.accessToken;
    // A refresh token works once, and the agent we start asks for tokens too:
    // one process refreshes, the others wait and read what it saved.
    return this.locked(async () => {
      const now = this.load();
      this.expect(now, signIn);
      if (!now) throw this.needsLogin("not signed in");
      if (usable(now)) return now.accessToken;
      if (!now.refreshToken) throw this.needsLogin("the sign-in has ended");
      const answer = await tokenRequest(this.trust.check(now.tokenEndpoint, "token endpoint"), now.client, {
        grant_type: "refresh_token", refresh_token: now.refreshToken, resource: now.resource,
      });
      if ("error" in answer) {
        if (REFUSED_CLIENT.has(answer.error)) this.save({ ...now, clientRefused: true });
        if (answer.error === "invalid_grant" || REFUSED_CLIENT.has(answer.error)) {
          throw this.needsLogin("the sign-in has ended");
        }
        throw new McpError(`${this.name}: could not refresh the sign-in (${answer.error})`);
      }
      this.save({ ...now, ...answer, refreshToken: answer.refreshToken ?? now.refreshToken, clientRefused: undefined });
      return answer.accessToken;
    }, signal);
  }

  /**
   * A token for a program that cannot tell us the server refused it, so ask the
   * server first. Without an answer in time, the saved one is the best we have.
   */
  async checkedToken(signIn: string | null = this.signIn() ?? null, signal?: AbortSignal): Promise<string> {
    const token = await this.token(undefined, signIn, signal);
    // If we finished a refresh during shutdown, it is safely on disk now.
    // Do not send another request or start another refresh.
    signal?.throwIfAborted();
    const status = await ask(this.url, limits.askMs, token, signal).then((r) => r.status, () => 0);
    signal?.throwIfAborted();
    // Read again in any case: the sign-in may have changed or been renewed while we asked.
    return this.token(status === 401 ? token : undefined, signIn, signal);
  }

  async login(show: (url: string) => void): Promise<void> {
    // Also one for another address: a login for that may finish while this one is open.
    const before = this.load(false)?.signIn;
    const saved = this.load();
    const signedOut = this.read(this.signedOut);
    const { resource, issuer, endpoints, scope, sendsIssuer } = await discover(this.url, this.trust);
    const known = saved?.issuer === issuer && !saved.clientRefused ? saved.client : undefined;

    // The same client on the same port keeps this sign-in the same connection
    // for the server. If the port is taken, register again.
    let client = known;
    let listening = known && await listen(Number(new URL(known.redirectUri).port)).catch(() => undefined);
    if (!listening) { client = undefined; listening = await listen(0); }
    const { server, port } = listening;
    try {
      const redirectUri = `http://127.0.0.1:${port}/callback`;
      client ??= await register(endpoints.registration, redirectUri, scope);
      const verifier = randomBytes(32).toString("base64url");
      const state = randomBytes(32).toString("base64url");
      const authorize = new URL(endpoints.authorization);
      for (const [key, value] of Object.entries({
        response_type: "code", client_id: client.id, redirect_uri: redirectUri, state, resource,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256", ...(scope ? { scope } : {}),
      })) authorize.searchParams.set(key, value);

      const waiting = callback(server, state, issuer, sendsIssuer);
      waiting.catch(() => { /* awaited below */ });
      show(authorize.href);
      const code = await waiting;
      const answer = await tokenRequest(endpoints.token, client, {
        grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: verifier, resource,
      });
      if ("error" in answer) {
        if (REFUSED_CLIENT.has(answer.error)) await this.refuseClient(client, before, issuer);
        throw new SignInError(`the server refused the sign-in (${answer.error})`);
      }
      const signedIn: Credentials = {
        version: 1, signIn: randomUUID(), serverUrl: this.url, resource, issuer, client,
        tokenEndpoint: endpoints.token, revocationEndpoint: endpoints.revocation,
        ...answer,
      };
      const kept = await this.locked(async () => {
        // Somebody signed out, or signed in elsewhere, while the browser was open.
        if (this.load(false)?.signIn !== before || this.read(this.signedOut) !== signedOut) return false;
        this.save(signedIn);
        return true;
      });
      if (!kept) {
        await this.revoke(signedIn);
        throw new SignInError("the sign-in was changed by another command meanwhile; nothing was saved");
      }
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }

  /** Unless another login replaced it meanwhile. */
  private refuseClient(client: Client, before: string | undefined, issuer: string): Promise<void> {
    return this.locked(async () => {
      const now = this.load();
      if (now?.client.id === client.id && now.signIn === before && now.issuer === issuer) this.save({ ...now, clientRefused: true });
    });
  }

  /** Returns false when the server could not be told. The local copy is gone either way. */
  async logout(): Promise<boolean> {
    return this.locked(async () => {
      const saved = this.load(false);
      // Also ends a login that is still open in the browser, even a first one.
      saveJson(this.signedOut, randomUUID());
      removeFile(this.file);
      return !saved || this.revoke(saved);
    });
  }

  private async revoke(c: Credentials): Promise<boolean> {
    if (!c.revocationEndpoint) return false;
    const revokeOne = async (token: string, hint: string): Promise<boolean> => {
      try {
        const { ok } = await post(this.trust.check(c.revocationEndpoint!, "revocation endpoint"),
          { token, token_type_hint: hint }, c.client);
        return ok;
      } catch { return false; }
    };
    // A server may revoke a refresh token without ending its access token.
    // Attempt both independently, even if the first one fails.
    const refreshEnded = c.refreshToken ? await revokeOne(c.refreshToken, "refresh_token") : true;
    const accessEnded = await revokeOne(c.accessToken, "access_token");
    return refreshEnded && accessEnded;
  }

  private needsLogin(why: string): McpError {
    return new McpError(`${this.name}: ${why}; run "mcp-event-proxy login ${this.name}"`, { unauthorized: true });
  }

  /** Whoever can write to the directories could have put another file there. */
  private read(file: string): string | undefined {
    checkPrivateDir(this.stateDir);
    checkPrivateDir(this.dir);
    return readPrivate(file);
  }

  private load(sameServer = true): Credentials | undefined {
    const text = this.read(this.file);
    if (text === undefined) return undefined;
    const saved = JSON.parse(text) as Credentials;
    if (saved.version !== 1) throw new Error(`${this.file} was written by another version of mcp-event-proxy; sign out and in again`);
    return sameServer && saved.serverUrl !== this.url ? undefined : saved;
  }

  private save(credentials: Credentials): void { saveJson(this.file, credentials); }

  private async locked<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    privateDir(this.stateDir);
    privateDir(this.dir);
    const end = performance.now() + limits.lockMs;
    for (;;) {
      signal?.throwIfAborted();
      const release = tryLock(this.dir, `${encodeURIComponent(this.name)}.lock`);
      if (release) { try { return await work(); } finally { release(); } }
      if (performance.now() > end) throw new McpError(`${this.name}: another process is holding the sign-in`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

type Json = Record<string, unknown>;

interface Found {
  resource: string;
  issuer: string;
  endpoints: { authorization: string; token: string; registration: string; revocation?: string };
  scope?: string;
  /** The authorization server promises to name itself in its answer. */
  sendsIssuer: boolean;
}

/** Only the status and headers matter: a server checks the token before anything else. */
async function ask(url: string, ms: number, token?: string, signal?: AbortSignal): Promise<Response> {
  const timeout = AbortSignal.timeout(ms);
  const response = await send(url, { id: 1, method: "server/discover", token, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  // The answer is already known. Failing to discard its body must not hide it.
  void response.body?.cancel().catch(() => {});
  return response;
}

/** Which authorization server speaks for this MCP server, and where its endpoints are. */
async function discover(serverUrl: string, trust: Trust): Promise<Found> {
  const server = new URL(serverUrl);
  const probe = await ask(serverUrl, REQUEST_TIMEOUT_MS);
  const challenge = probe.headers.get("www-authenticate") ?? "";
  const param = (name: string) => new RegExp(`(?:^|[\\s,])${name}="([^"]*)"`, "i").exec(challenge)?.[1];
  const hinted = param("resource_metadata");
  const path = server.pathname === "/" ? "" : server.pathname;
  const protectedResource = await firstJson(trust, hinted ? [hinted] : [
    `${server.origin}/.well-known/oauth-protected-resource${path}`,
    `${server.origin}/.well-known/oauth-protected-resource`,
  ]);
  if (!protectedResource) throw new SignInError("the server does not say how to sign in (no OAuth protected resource metadata)");

  // Metadata for another resource would get us a token meant for someone else.
  const resource = String(protectedResource.resource ?? "");
  if (!covers(resource, server)) throw new SignInError("the server's sign-in metadata is for another resource");
  const issuer = (protectedResource.authorization_servers as unknown[] | undefined)?.[0];
  if (typeof issuer !== "string") throw new SignInError("the server names no authorization server");
  const at = new URL(trust.check(issuer, "authorization server"));
  const under = at.pathname.replace(/\/$/, "");
  const meta = await firstJson(trust, [
    `${at.origin}/.well-known/oauth-authorization-server${under}`,
    `${at.origin}/.well-known/openid-configuration${under}`,
    ...(under ? [`${at.origin}${under}/.well-known/openid-configuration`] : []),
  ]);
  if (!meta) throw new SignInError("the authorization server does not describe itself");
  if (meta.issuer !== issuer) throw new SignInError("the authorization server describes itself as another issuer");
  if (!(meta.code_challenge_methods_supported as unknown[] | undefined)?.includes("S256")) {
    throw new SignInError("the authorization server does not support PKCE with S256");
  }
  const offered = protectedResource.scopes_supported;
  // All of them are checked before the first one is used.
  const endpoint = (kind: string): string => {
    const value = meta[`${kind}_endpoint`];
    if (typeof value !== "string") throw new SignInError(`the authorization server has no ${kind} endpoint`);
    return trust.check(value, `${kind} endpoint`);
  };
  const endpoints = {
    authorization: endpoint("authorization"), token: endpoint("token"), registration: endpoint("registration"),
    revocation: meta.revocation_endpoint === undefined ? undefined : endpoint("revocation"),
  };
  return { resource, issuer, endpoints, sendsIssuer: meta.authorization_response_iss_parameter_supported === true, scope: param("scope") ?? (Array.isArray(offered) && offered.length ? offered.join(" ") : undefined) };
}

function covers(resource: string, server: URL): boolean {
  let r: URL;
  try { r = new URL(resource); } catch { return false; }
  const base = r.pathname.replace(/\/$/, "");
  return r.origin === server.origin && (server.pathname === base || server.pathname.startsWith(`${base}/`));
}

const isLocal = (url: string) => ["127.0.0.1", "[::1]", "localhost"].includes(new URL(url).hostname);

/**
 * Which addresses may take part in signing in. A server's metadata is not
 * enough to send codes and tokens somewhere: it must be the server's own
 * origin, or one the person listed. Plain HTTP is only for a server on this
 * computer.
 */
class Trust {
  private readonly origins: Set<string>;
  private readonly local: boolean;
  constructor(serverUrl: string, others: string[]) {
    this.origins = new Set([new URL(serverUrl).origin, ...others]);
    this.local = isLocal(serverUrl);
  }

  check(url: string, what: string): string {
    let u: URL;
    try { u = new URL(url); } catch { throw new SignInError(`the ${what} address is not a URL`); }
    if (u.protocol !== "https:" && !(u.protocol === "http:" && this.local && isLocal(url))) throw new SignInError(`the ${what} address must use https`);
    if (u.username || u.password || u.hash) throw new SignInError(`the ${what} address has parts it must not have`);
    if (!this.origins.has(u.origin)) {
      throw new SignInError(`the ${what} is at ${u.origin}, not at the server itself; if you trust it, add it to the server's "authOrigins"`);
    }
    return url;
  }
}

async function firstJson(trust: Trust, urls: string[]): Promise<Json | undefined> {
  for (const url of urls) {
    const response = await fetch(trust.check(url, "metadata"), {
      redirect: "error", headers: { accept: "application/json" }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const body = await response.json().catch(() => undefined) as unknown;
    if (response.ok && typeof body === "object" && body !== null && !Array.isArray(body)) return body as Json;
  }
  return undefined;
}

async function register(url: string, redirectUri: string, scope?: string): Promise<Client> {
  const response = await fetch(url, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      client_name: "mcp-event-proxy", redirect_uris: [redirectUri], application_type: "native",
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
      token_endpoint_auth_method: "none", ...(scope ? { scope } : {}),
    }),
  });
  const body = await response.json().catch(() => ({})) as Json;
  if (!response.ok || typeof body.client_id !== "string") throw new SignInError(`the server did not register this app (HTTP ${response.status})`);
  const secret = typeof body.client_secret === "string" && body.client_secret ? body.client_secret : undefined;
  // Some older registration responses omit the method (including One Silo).
  // Preserve their previous convention, but never disregard an explicit value.
  const method = body.token_endpoint_auth_method === undefined ? (secret ? "client_secret_post" : "none") : body.token_endpoint_auth_method;
  if (method !== "none" && method !== "client_secret_post" && method !== "client_secret_basic") {
    throw new SignInError("the server registered an unsupported token endpoint authentication method");
  }
  if (method !== "none" && !secret) throw new SignInError("the registered client authentication method requires a secret");
  return { id: body.client_id, redirectUri, authMethod: method, ...(method !== "none" ? { secret } : {}) };
}

/** RFC 6749 section 2.3.1: form-encode each Basic credential before joining with a colon. */
function formValue(value: string): string { return new URLSearchParams({ v: value }).toString().slice(2); }

async function post(url: string, form: Record<string, string>, client: Client): Promise<{ ok: boolean; status: number; body: Json }> {
  const method = client.authMethod ?? (client.secret ? "client_secret_post" : "none");
  const headers: Record<string, string> = { accept: "application/json" };
  const bodyForm = new URLSearchParams(form);
  if (method === "none") bodyForm.set("client_id", client.id);
  else if (method === "client_secret_post" && client.secret) {
    bodyForm.set("client_id", client.id); bodyForm.set("client_secret", client.secret);
  } else if (method === "client_secret_basic" && client.secret) {
    headers.authorization = `Basic ${Buffer.from(`${formValue(client.id)}:${formValue(client.secret)}`).toString("base64")}`;
  } else throw new SignInError("the saved client authentication method is unsupported or missing its secret; sign in again");
  const response = await fetch(url, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers, body: bodyForm,
  });
  const body = await response.json().catch(() => undefined) as unknown;
  return { ok: response.ok, status: response.status, body: typeof body === "object" && body !== null ? body as Json : {} };
}

type Tokens = Pick<Credentials, "accessToken" | "refreshToken" | "refreshAt">;

/** Codes from the OAuth specifications. Anything else from the server stays out of our messages. */
const ERROR_CODES = new Set([
  "access_denied", "invalid_client", "invalid_grant", "invalid_request", "invalid_scope", "invalid_target", "server_error",
  "temporarily_unavailable", "unauthorized_client", "unsupported_grant_type", "unsupported_response_type",
]);
/** The server no longer accepts the client itself. */
const REFUSED_CLIENT = new Set(["invalid_client", "unauthorized_client"]);
const errorCode = (value: unknown): string | undefined => typeof value === "string" && ERROR_CODES.has(value) ? value : undefined;

async function tokenRequest(url: string, client: Client, form: Record<string, string>): Promise<Tokens | { error: string }> {
  const { ok, status, body } = await post(url, form, client);
  if (!ok) return { error: errorCode(body.error) ?? `HTTP ${status}` };
  if (typeof body.access_token !== "string" || !body.access_token || String(body.token_type).toLowerCase() !== "bearer") {
    return { error: "no bearer token in the answer" };
  }
  // A life of zero says nothing useful: refreshing for every request would not help.
  const life = Number(body.expires_in) * 1000;
  return {
    accessToken: body.access_token,
    refreshToken: typeof body.refresh_token === "string" ? body.refresh_token : undefined,
    refreshAt: Number.isFinite(life) && life > 0 ? Date.now() + Math.max(life - REFRESH_AHEAD_MS, life / 2) : undefined,
  };
}

function listen(port: number): Promise<{ server: Server; port: number }> {
  const server = createServer();
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve({ server, port: (server.address() as AddressInfo).port }));
  });
}

/** Wait for the browser to come back. Requests without our state are not ours and are ignored. */
function callback(server: Server, state: string, issuer: string, needsIssuer: boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new SignInError(
      "nobody finished signing in. If the browser showed an error, sign out and try again")), limits.loginMs);
    server.on("request", (req, res) => {
      const [path, search = ""] = (req.url ?? "").split("?", 2);
      const query = new URLSearchParams(search);
      const once = ["code", "state", "iss", "error"].every((key) => query.getAll(key).length <= 1);
      const answer = (status: number, text: string) => {
        res.writeHead(status, { "content-type": "text/plain; charset=utf-8", connection: "close" }).end(text);
      };
      if (req.method !== "GET" || req.headers.host !== `127.0.0.1:${(server.address() as AddressInfo).port}` || path !== "/callback" || !once || query.get("state") !== state) { answer(400, "This is not the expected sign-in."); return; }
      const iss = query.get("iss");
      const code = query.get("code");
      const problem = (iss === null ? needsIssuer : iss !== issuer) ? "the answer came from another authorization server"
        : query.has("error") ? `the sign-in was refused (${errorCode(query.get("error")) ?? "unknown reason"})`
        : !code ? "the answer had no code" : undefined;
      answer(problem ? 400 : 200, problem ? `Not signed in: ${problem}.` : "Received. The terminal says whether the sign-in worked. You can close this window.");
      clearTimeout(timer);
      // Let the page reach the browser before the server closes.
      res.once("close", () => problem ? reject(new SignInError(problem)) : resolve(code!));
    });
  });
}

/** Best effort: the address is printed as well. */
export function openBrowser(url: string): void {
  execFile(process.platform === "darwin" ? "/usr/bin/open" : "xdg-open", [url], () => {});
}
