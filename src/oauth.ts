import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { saveJson } from "./files.ts";
import { tryLock } from "./lock.ts";
import { McpError } from "./mcp.ts";

/**
 * Signing in to a server with OAuth 2.1, as the MCP authorization spec has it:
 * discovery from the server's 401, client registration, PKCE, a loopback
 * redirect, and refresh tokens that can be used once.
 */

const REQUEST_TIMEOUT_MS = 30_000;
/** Refresh this long before the token ends, so a run that starts now can use it. */
const REFRESH_AHEAD_MS = 5 * 60_000;
export const limits = { loginMs: 5 * 60_000, lockMs: 60_000 };

interface Client { id: string; secret?: string; redirectUri: string }

interface Credentials {
  version: 1;
  /** The server these are for. They are never sent anywhere else. */
  serverUrl: string;
  resource: string;
  issuer: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  client: Client;
  accessToken: string;
  refreshToken?: string;
  /** Epoch ms. Missing when the server did not say. */
  expiresAt?: number;
}

export class SignInError extends Error {}

export class OAuth {
  private readonly name: string;
  private readonly url: string;
  private readonly dir: string;
  private readonly file: string;

  constructor(name: string, url: string, stateDir: string) {
    this.name = name;
    this.url = url;
    this.dir = join(stateDir, "auth");
    this.file = join(this.dir, `${encodeURIComponent(name)}.json`);
  }

  /** A token that works now. `rejected` is one the server just refused. */
  async token(rejected?: string): Promise<string> {
    const usable = (c: Credentials) => c.accessToken !== rejected
      && (c.expiresAt === undefined || c.expiresAt - REFRESH_AHEAD_MS > Date.now());
    const saved = this.load();
    if (saved && usable(saved)) return saved.accessToken;
    // A refresh token works once, and the agent we start asks for tokens too:
    // one process refreshes, the others wait and read what it saved.
    return this.locked(async () => {
      const now = this.load();
      if (!now) throw this.needsLogin("not signed in");
      if (usable(now)) return now.accessToken;
      if (!now.refreshToken) throw this.needsLogin("the sign-in has ended");
      const answer = await tokenRequest(now.tokenEndpoint, now.client, {
        grant_type: "refresh_token", refresh_token: now.refreshToken, resource: now.resource,
      });
      if ("error" in answer) {
        if (["invalid_grant", "invalid_client", "unauthorized_client"].includes(answer.error)) {
          throw this.needsLogin("the sign-in has ended");
        }
        throw new McpError(`${this.name}: could not refresh the sign-in (${answer.error})`);
      }
      this.save({ ...now, ...answer, refreshToken: answer.refreshToken ?? now.refreshToken });
      return answer.accessToken;
    });
  }

  async login(show: (url: string) => void): Promise<void> {
    const { resource, issuer, meta, scope } = await discover(this.url);
    const saved = this.load();
    const known = saved?.issuer === issuer ? saved.client : undefined;

    // The same client on the same port keeps this sign-in the same connection
    // for the server. If the port is taken, register again.
    let client = known;
    let listening = known && await listen(Number(new URL(known.redirectUri).port)).catch(() => undefined);
    if (!listening) { client = undefined; listening = await listen(0); }
    const { server, port } = listening;
    try {
      const redirectUri = `http://127.0.0.1:${port}/callback`;
      client ??= await register(endpoint(meta, "registration_endpoint"), redirectUri, scope);
      const verifier = randomBytes(32).toString("base64url");
      const state = randomBytes(32).toString("base64url");
      const authorize = new URL(endpoint(meta, "authorization_endpoint"));
      for (const [key, value] of Object.entries({
        response_type: "code", client_id: client.id, redirect_uri: redirectUri, state, resource,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256", ...(scope ? { scope } : {}),
      })) authorize.searchParams.set(key, value);

      const waiting = callback(server, state, issuer, meta.authorization_response_iss_parameter_supported === true);
      show(authorize.href);
      const code = await waiting;
      const answer = await tokenRequest(endpoint(meta, "token_endpoint"), client, {
        grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: verifier, resource,
      });
      if ("error" in answer) throw new SignInError(`the server refused the sign-in (${answer.error})`);
      const signedIn: Credentials = {
        version: 1, serverUrl: this.url, resource, issuer, client,
        tokenEndpoint: endpoint(meta, "token_endpoint"),
        revocationEndpoint: meta.revocation_endpoint === undefined ? undefined : endpoint(meta, "revocation_endpoint"),
        ...answer,
      };
      await this.locked(async () => this.save(signedIn));
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }

  /** Returns false when the server could not be told. The local copy is gone either way. */
  async logout(): Promise<boolean> {
    return this.locked(async () => {
      const saved = this.load(false);
      rmSync(this.file, { force: true });
      if (!saved) return true;
      if (!saved.refreshToken || !saved.revocationEndpoint) return false;
      try {
        const { ok } = await post(saved.revocationEndpoint, {
          token: saved.refreshToken, token_type_hint: "refresh_token", ...clientParams(saved.client),
        });
        return ok;
      } catch { return false; }
    });
  }

  private needsLogin(why: string): McpError {
    return new McpError(`${this.name}: ${why}; run "mcp-event-proxy login ${this.name}"`, { unauthorized: true });
  }

  private load(sameServer = true): Credentials | undefined {
    if (!existsSync(this.file)) return undefined;
    const saved = JSON.parse(readFileSync(this.file, "utf8")) as Credentials;
    if (saved.version !== 1) throw new Error(`${this.file} was written by another version of mcp-event-proxy; sign out and in again`);
    return sameServer && saved.serverUrl !== this.url ? undefined : saved;
  }

  private save(credentials: Credentials): void { saveJson(this.file, credentials); }

  private async locked<T>(work: () => Promise<T>): Promise<T> {
    const end = Date.now() + limits.lockMs;
    for (;;) {
      const release = tryLock(this.dir, `${encodeURIComponent(this.name)}.lock`);
      if (release) { try { return await work(); } finally { release(); } }
      if (Date.now() > end) throw new McpError(`${this.name}: another process is holding the sign-in`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

type Json = Record<string, unknown>;

/** Which authorization server speaks for this MCP server, and where its endpoints are. */
async function discover(serverUrl: string): Promise<{ resource: string; issuer: string; meta: Json; scope?: string }> {
  const server = new URL(serverUrl);
  const probe = await fetch(serverUrl, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  });
  await probe.body?.cancel();
  const challenge = probe.headers.get("www-authenticate") ?? "";
  const param = (name: string) => new RegExp(`(?:^|[\\s,])${name}="([^"]*)"`, "i").exec(challenge)?.[1];
  const hinted = param("resource_metadata");
  const path = server.pathname === "/" ? "" : server.pathname;
  const protectedResource = await firstJson(hinted ? [hinted] : [
    `${server.origin}/.well-known/oauth-protected-resource${path}`,
    `${server.origin}/.well-known/oauth-protected-resource`,
  ]);
  if (!protectedResource) throw new SignInError("the server does not say how to sign in (no OAuth protected resource metadata)");

  // Metadata for another resource would get us a token meant for someone else.
  const resource = String(protectedResource.resource ?? "");
  if (!covers(resource, server)) throw new SignInError(`the server's sign-in metadata is for another resource (${resource || "none"})`);
  const issuer = (protectedResource.authorization_servers as unknown[] | undefined)?.[0];
  if (typeof issuer !== "string") throw new SignInError("the server names no authorization server");
  const at = new URL(secure(issuer, "authorization server"));
  const under = at.pathname.replace(/\/$/, "");
  const meta = await firstJson([
    `${at.origin}/.well-known/oauth-authorization-server${under}`,
    `${at.origin}/.well-known/openid-configuration${under}`,
    ...(under ? [`${at.origin}${under}/.well-known/openid-configuration`] : []),
  ]);
  if (!meta) throw new SignInError(`${issuer} has no authorization server metadata`);
  if (meta.issuer !== issuer) throw new SignInError(`${issuer} describes itself as another issuer`);
  if (!(meta.code_challenge_methods_supported as unknown[] | undefined)?.includes("S256")) {
    throw new SignInError(`${issuer} does not support PKCE with S256`);
  }
  const offered = protectedResource.scopes_supported;
  return { resource, issuer, meta, scope: param("scope") ?? (Array.isArray(offered) && offered.length ? offered.join(" ") : undefined) };
}

function covers(resource: string, server: URL): boolean {
  let r: URL;
  try { r = new URL(resource); } catch { return false; }
  const base = r.pathname.replace(/\/$/, "");
  return r.origin === server.origin && (server.pathname === base || server.pathname.startsWith(`${base}/`));
}

/** HTTPS, or plain HTTP to this computer only. */
function secure(url: string, what: string): string {
  let u: URL;
  try { u = new URL(url); } catch { throw new SignInError(`the ${what} address is not a URL`); }
  const local = ["127.0.0.1", "[::1]", "localhost"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) throw new SignInError(`the ${what} address must use https`);
  return url;
}

function endpoint(meta: Json, key: string): string {
  const what = key.replaceAll("_", " ");
  if (typeof meta[key] !== "string") throw new SignInError(`the authorization server has no ${what}`);
  return secure(meta[key], what);
}

async function firstJson(urls: string[]): Promise<Json | undefined> {
  for (const url of urls) {
    const response = await fetch(secure(url, "metadata"), {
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
  return { id: body.client_id, redirectUri, ...(typeof body.client_secret === "string" ? { secret: body.client_secret } : {}) };
}

const clientParams = (c: Client) => ({ client_id: c.id, ...(c.secret ? { client_secret: c.secret } : {}) });

async function post(url: string, form: Record<string, string>): Promise<{ ok: boolean; status: number; body: Json }> {
  const response = await fetch(url, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: { accept: "application/json" }, body: new URLSearchParams(form),
  });
  const body = await response.json().catch(() => undefined) as unknown;
  return { ok: response.ok, status: response.status, body: typeof body === "object" && body !== null ? body as Json : {} };
}

type Tokens = Pick<Credentials, "accessToken" | "refreshToken" | "expiresAt">;

async function tokenRequest(url: string, client: Client, form: Record<string, string>): Promise<Tokens | { error: string }> {
  const { ok, status, body } = await post(url, { ...form, ...clientParams(client) });
  // Only the error code, and only if it looks like one: it goes to the log.
  if (!ok) return { error: typeof body.error === "string" && /^[a-z_]{1,40}$/.test(body.error) ? body.error : `HTTP ${status}` };
  if (typeof body.access_token !== "string" || !body.access_token || String(body.token_type).toLowerCase() !== "bearer") {
    return { error: "no bearer token in the answer" };
  }
  const seconds = Number(body.expires_in);
  return {
    accessToken: body.access_token,
    refreshToken: typeof body.refresh_token === "string" ? body.refresh_token : undefined,
    expiresAt: body.expires_in !== undefined && Number.isFinite(seconds) ? Date.now() + seconds * 1000 : undefined,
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
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const query = url.searchParams;
      const answer = (status: number, text: string) => {
        res.writeHead(status, { "content-type": "text/plain; charset=utf-8", connection: "close" }).end(text);
      };
      if (req.method !== "GET" || url.pathname !== "/callback" || query.get("state") !== state) { answer(400, "This is not the expected sign-in."); return; }
      const iss = query.get("iss");
      const code = query.get("code");
      const problem = (iss === null ? needsIssuer : iss !== issuer) ? "the answer came from another authorization server"
        : query.has("error") ? `the sign-in was refused (${query.get("error")!.replace(/[^a-z_]/g, "").slice(0, 40)})`
        : !code ? "the answer had no code" : undefined;
      answer(problem ? 400 : 200, problem ? `Not signed in: ${problem}.` : "Signed in. You can close this window.");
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
