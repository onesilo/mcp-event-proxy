import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parseConfig, routes } from "../src/config.ts";
import { tryLock } from "../src/lock.ts";
import { McpClient } from "../src/mcp.ts";
import { limits, OAuth, SignInChangedError } from "../src/oauth.ts";
import { Proxy } from "../src/proxy.ts";
import { State } from "../src/state.ts";
import { createTarget } from "../src/targets/index.ts";
import { limits as processLimits, StillRunningError } from "../src/targets/process.ts";
import { signInOfRun } from "../src/token.ts";
import { fakeServer, tempDir, until } from "./helpers.ts";

/** An MCP server and its authorization server, with refresh tokens that work once. */
async function authServer(t: TestContext) {
  const s = {
    origin: "", resource: undefined as unknown, meta: {} as Record<string, unknown>, ttl: 3600 as number | undefined,
    clients: new Map<string, string[]>(), codes: new Map<string, Record<string, string>>(),
    access: "", refresh: "", issued: 0, refreshes: 0, revoked: [] as string[], revokeFail: "", authMethod: undefined as string | undefined, secret: "shh" as string | undefined, tokenStatus: 0, tokenError: "temporarily_unavailable", slowMs: 0, hint: true,
  };
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (c) => { text += c; });
    req.on("end", () => {
      const url = new URL(req.url!, s.origin);
      const json = (status: number, body: unknown, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body)); };
      const issue = () => {
        s.issued++; s.access = `access-${s.issued}`; s.refresh = `refresh-${s.issued}`;
        json(200, { access_token: s.access, refresh_token: s.refresh, token_type: "Bearer", expires_in: s.ttl });
      };
      if (url.pathname === "/mcp") {
        if (req.headers.authorization !== `Bearer ${s.access}`) {
          json(401, {}, s.hint ? { "www-authenticate": `Bearer resource_metadata="${s.origin}/.well-known/oauth-protected-resource/mcp", scope="read offline_access"` } : {}); return;
        }
        json(200, { jsonrpc: "2.0", id: JSON.parse(text).id, result: { events: [] } }); return;
      }
      if (url.pathname === "/.well-known/oauth-protected-resource/mcp") { json(200, { resource: s.resource ?? `${s.origin}/mcp`, authorization_servers: [s.origin] }); return; }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        json(200, {
          issuer: s.origin, authorization_endpoint: `${s.origin}/authorize`, token_endpoint: `${s.origin}/token`,
          registration_endpoint: `${s.origin}/register`, revocation_endpoint: `${s.origin}/revoke`,
          code_challenge_methods_supported: ["S256"], ...s.meta,
        }); return;
      }
      if (url.pathname === "/register") {
        const id = `client-${s.clients.size + 1}`; s.clients.set(id, JSON.parse(text).redirect_uris);
        json(201, { client_id: id, ...(s.authMethod === "none" ? {} : { client_secret: s.secret }), token_endpoint_auth_method: s.authMethod }); return;
      }
      const form = Object.fromEntries(new URLSearchParams(text));
      if (url.pathname === "/revoke" || url.pathname === "/token") {
        const method = s.authMethod ?? (s.secret ? "client_secret_post" : "none");
        let valid = false;
        if (method === "client_secret_basic") {
          const header = req.headers.authorization;
          if (header?.startsWith("Basic ") && !form.client_id && !form.client_secret) {
            const [id, password] = Buffer.from(header.slice(6), "base64").toString("utf8").split(":");
            const decode = (v: string | undefined) => v === undefined ? undefined : new URLSearchParams("v=" + v).get("v");
            const decodedId = decode(id);
            valid = typeof decodedId === "string" && s.clients.has(decodedId) && decode(password) === s.secret;
            if (decodedId) form.client_id = decodedId;
          }
        } else if (method === "none") valid = !req.headers.authorization && !form.client_secret && s.clients.has(form.client_id!);
        else if (method === "client_secret_post") valid = !req.headers.authorization && form.client_secret === s.secret && s.clients.has(form.client_id!);
        if (!valid) { json(401, { error: "invalid_client" }); return; }
      }
      if (url.pathname === "/revoke") { s.revoked.push(form.token!); json(form.token === s.revokeFail ? 503 : 200, {}); return; }
      if (url.pathname === "/token") {
        if (s.tokenStatus) { json(s.tokenStatus, { error: s.tokenError }); return; }
        if (form.grant_type === "refresh_token") {
          s.refreshes++;
          if (form.refresh_token !== s.refresh) { json(400, { error: "invalid_grant" }); return; }
          s.refresh = "used"; setTimeout(issue, s.slowMs); return;
        }
        const asked = s.codes.get(form.code!); s.codes.delete(form.code!);
        const challenge = createHash("sha256").update(form.code_verifier ?? "").digest("base64url");
        if (!asked || asked.code_challenge !== challenge || asked.redirect_uri !== form.redirect_uri || asked.client_id !== form.client_id || form.resource !== asked.resource) { json(400, { error: "invalid_grant" }); return; }
        issue(); return;
      }
      json(404, {});
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  s.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return s;
}
type Auth = Awaited<ReturnType<typeof authServer>>;

/** The person's browser: approve, and come back to the app. */
function browser(s: Auth, change: (back: URL) => void = () => {}, seen: URL[] = []) {
  return (href: string): void => {
    const asked = new URL(href); seen.push(asked);
    const q = Object.fromEntries(asked.searchParams);
    assert.ok(s.clients.get(q.client_id!)?.includes(q.redirect_uri!), "the redirect is registered");
    assert.equal(q.code_challenge_method, "S256");
    s.codes.set("the-code", q);
    const back = new URL(q.redirect_uri!); back.searchParams.set("code", "the-code"); back.searchParams.set("state", q.state!);
    change(back);
    void fetch(back).then((r) => r.text());
  };
}
const file = (dir: string) => join(dir, "auth", "s.json");
const edit = async (dir: string, change: object) => {
  const { writeFileSync } = await import("node:fs");
  writeFileSync(file(dir), JSON.stringify({ ...JSON.parse(readFileSync(file(dir), "utf8")), ...change }));
};

test("signing in gives a token the server accepts, saved for this user only", async (t) => {
  const s = await authServer(t); const dir = tempDir(t); const oauth = new OAuth("s", `${s.origin}/mcp`, dir);
  await assert.rejects(oauth.token(), /not signed in; run "mcp-event-proxy login s"/);
  const seen: URL[] = [];
  await oauth.login(browser(s, undefined, seen));
  assert.equal(seen[0]!.searchParams.get("resource"), `${s.origin}/mcp`);
  assert.equal(seen[0]!.searchParams.get("scope"), "read offline_access");
  assert.equal(await oauth.token(), "access-1");
  assert.equal(statSync(file(dir)).mode & 0o777, 0o600);
  // Signing in again is the same app for the server, so the same connection.
  await oauth.login(browser(s)); assert.equal(s.clients.size, 1); assert.equal(await oauth.token(), "access-2");
  // It may be another account, so it is another sign-in, on the same registration.
  const id = oauth.signIn(); assert.ok(id); await oauth.login(browser(s)); assert.notEqual(oauth.signIn(), id);
  await oauth.logout(); assert.equal(oauth.signIn(), undefined); await oauth.login(browser(s));
  // Saved credentials are never used for another address.
  await assert.rejects(new OAuth("s", "https://elsewhere.test/mcp", dir).token(), /not signed in/);
});

test("the well-known address is tried when the server gives no hint", async (t) => {
  const s = await authServer(t); s.hint = false; const oauth = new OAuth("s", `${s.origin}/mcp`, tempDir(t));
  await oauth.login(browser(s)); assert.equal(await oauth.token(), "access-1");
});

test("a sign-in that is not for us is refused", async (t) => {
  const s = await authServer(t); const oauth = () => new OAuth("s", `${s.origin}/mcp`, tempDir(t)); const never = () => assert.fail("no browser");
  s.resource = "https://elsewhere.test/mcp"; await assert.rejects(oauth().login(never), /another resource/);
  s.resource = `${s.origin}/mc`; await assert.rejects(oauth().login(never), /another resource/);
  s.resource = undefined;
  for (const [meta, why] of [
    [{ issuer: "https://elsewhere.test" }, /another issuer/], [{ registration_endpoint: undefined }, /no registration/], [{ token_endpoint: "http://u:p@127.0.0.1/t" }, /must not have/], [{ code_challenge_methods_supported: ["plain"] }, /PKCE/],
    [{ authorization_endpoint: "http://elsewhere.test/a" }, /https/], [{ token_endpoint: "file:///etc/passwd" }, /https/],
  ] as const) { s.meta = meta; await assert.rejects(oauth().login(never), why); }
  s.meta = {};
  await assert.rejects(oauth().login(browser(s, (b) => b.searchParams.set("iss", "https://elsewhere.test"))), /another authorization server/);
  await assert.rejects(oauth().login(browser(s, (b) => { b.searchParams.delete("code"); b.searchParams.set("error", "access_denied"); })), /access_denied/);
  s.meta = { authorization_response_iss_parameter_supported: true };
  await assert.rejects(oauth().login(browser(s)), /another authorization server/);
  await oauth().login(browser(s, (b) => b.searchParams.set("iss", s.origin)));
});

test("a callback with the wrong state is ignored, and waiting ends", async (t) => {
  limits.loginMs = 300; t.after(() => { limits.loginMs = 300_000; });
  const s = await authServer(t); const dir = tempDir(t);
  await assert.rejects(new OAuth("s", `${s.origin}/mcp`, dir).login(browser(s, (b) => b.searchParams.set("state", "forged"))), /nobody finished/);
  assert.equal(existsSync(file(dir)), false);
});

test("several askers cause one refresh, because a refresh token works once", async (t) => {
  const s = await authServer(t); const dir = tempDir(t); const url = `${s.origin}/mcp`;
  await new OAuth("s", url, dir).login(browser(s));
  await edit(dir, { refreshAt: 1 });
  const tokens = await Promise.all(Array.from({ length: 5 }, () => new OAuth("s", url, dir).token()));
  assert.deepEqual(new Set(tokens), new Set(["access-2"])); assert.equal(s.refreshes, 1);
});

test("a token the server ended early is replaced once", async (t) => {
  const s = await authServer(t); const dir = tempDir(t); const url = `${s.origin}/mcp`; const oauth = new OAuth("s", url, dir);
  await oauth.login(browser(s));
  await edit(dir, { accessToken: "ended", refreshAt: undefined });
  const client = new McpClient({ url, token: (rejected) => oauth.token(rejected) });
  assert.deepEqual(await client.listEvents(), []); assert.equal(s.refreshes, 1);
});

test("an ended sign-in asks for a new one; a passing failure does not", async (t) => {
  const s = await authServer(t); const dir = tempDir(t); const oauth = new OAuth("s", `${s.origin}/mcp`, dir);
  await oauth.login(browser(s)); await edit(dir, { refreshAt: 1 });
  s.tokenStatus = 503;
  await assert.rejects(oauth.token(), (e: any) => /could not refresh.*temporarily_unavailable/.test(e.message) && !e.unauthorized);
  s.tokenStatus = 0; assert.equal(await oauth.token(), "access-2");
  await edit(dir, { refreshAt: 1, refreshToken: "gone" });
  await assert.rejects(oauth.token(), (e: any) => /has ended; run "mcp-event-proxy login s"/.test(e.message) && e.unauthorized);
  await oauth.login(browser(s)); assert.equal(s.clients.size, 1); assert.equal(await oauth.token(), "access-3");
});

test("signing out tells the server and removes the file, and says when it could not", async (t) => {
  const s = await authServer(t); const dir = tempDir(t); const oauth = new OAuth("s", `${s.origin}/mcp`, dir);
  await oauth.login(browser(s)); assert.equal(await oauth.logout(), true);
  assert.deepEqual(s.revoked, ["refresh-1", "access-1"]); assert.equal(existsSync(file(dir)), false);
  await oauth.login(browser(s)); await edit(dir, { revocationEndpoint: "http://127.0.0.1:1/revoke" });
  assert.equal(await oauth.logout(), false); assert.equal(existsSync(file(dir)), false);
});

test("registered token endpoint authentication methods are honored on exchange refresh and revoke", async (t) => {
  for (const method of ["none", "client_secret_post", "client_secret_basic"]) {
    const s = await authServer(t); s.authMethod = method; s.secret = "s:h +é";
    const dir = tempDir(t); const oauth = new OAuth("s", `${s.origin}/mcp`, dir);
    await oauth.login(browser(s));
    assert.equal(JSON.parse(readFileSync(file(dir), "utf8")).client.authMethod, method);
    assert.equal(await oauth.token("access-1"), "access-2");
    assert.equal(await oauth.logout(), true);
    assert.deepEqual(s.revoked, ["refresh-2", "access-2"]);
  }
  const unsupported = await authServer(t); unsupported.authMethod = "private_key_jwt";
  await assert.rejects(new OAuth("s", `${unsupported.origin}/mcp`, tempDir(t)).login(browser(unsupported)), /unsupported token endpoint authentication method/);
  const missing = await authServer(t); missing.authMethod = "client_secret_basic"; missing.secret = undefined;
  await assert.rejects(new OAuth("s", `${missing.origin}/mcp`, tempDir(t)).login(browser(missing)), /requires a secret/);
});

test("logout attempts both token revocations even if the first fails", async (t) => {
  const s = await authServer(t); const dir = tempDir(t); const oauth = new OAuth("s", `${s.origin}/mcp`, dir);
  await oauth.login(browser(s)); s.revokeFail = "refresh-1";
  assert.equal(await oauth.logout(), false);
  assert.deepEqual(s.revoked, ["refresh-1", "access-1"]);
  assert.equal(existsSync(file(dir)), false);
});

test("a held sign-in is waited for, then reported", async (t) => {
  limits.lockMs = 200; t.after(() => { limits.lockMs = 60_000; });
  const dir = tempDir(t); const release = tryLock(join(dir, "auth"), "s.lock")!; t.after(release);
  await assert.rejects(new OAuth("s", "https://x.test/mcp", dir).token(), /another process/);
});

test("a server uses one way to get its token", () => {
  const config = (server: object) => parseConfig({ servers: { s: { url: "https://x.test/mcp", ...server } }, targets: { c: { type: "command", command: ["true"] } }, subscriptions: [{ id: "a", server: "s", event: "n", target: "c" }] });
  assert.equal(config({ auth: "oauth" }).servers.s!.auth, "oauth");
  assert.throws(() => config({ auth: "oauth", tokenEnv: "X" }), /one of auth/); assert.throws(() => config({ auth: "basic" }), /must be "oauth"/);
});

test("signing out while the browser is open wins", async (t) => {
  const s = await authServer(t); const dir = tempDir(t); const oauth = new OAuth("s", `${s.origin}/mcp`, dir);
  await oauth.login(browser(s)); const approve = browser(s);
  await assert.rejects(oauth.login((url) => { void oauth.logout().then(() => approve(url)); }), /nothing was saved/);
  assert.equal(existsSync(file(dir)), false); assert.deepEqual(s.revoked, ["refresh-1", "access-1", "refresh-2", "access-2"]);
});

test("a remote server cannot send us to this computer", async (t) => {
  const s = await authServer(t); const real = globalThis.fetch; t.after(() => { globalThis.fetch = real; }); const asked: string[] = [];
  globalThis.fetch = async (input) => {
    asked.push(String(input));
    if (String(input) === "https://far.test/mcp") return new Response("{}", { status: 401 });
    return Response.json({ resource: "https://far.test/mcp", authorization_servers: [s.origin] });
  };
  await assert.rejects(new OAuth("s", "https://far.test/mcp", tempDir(t)).login(() => assert.fail("no browser")), /must use https/);
  assert.ok(asked.every((u) => u.startsWith("https://far.test/")));
});

test("a sign-in file that others could read or replace is refused", async (t) => {
  const s = await authServer(t); const dir = tempDir(t); const oauth = new OAuth("s", `${s.origin}/mcp`, dir);
  await oauth.login(browser(s));
  chmodSync(file(dir), 0o644); await assert.rejects(oauth.token(), /yours alone/); chmodSync(file(dir), 0o600);
  renameSync(file(dir), join(dir, "real")); symlinkSync(join(dir, "real"), file(dir)); await assert.rejects(oauth.token(), /ELOOP/);
  rmSync(file(dir)); chmodSync(join(dir, "auth"), 0o755); await assert.rejects(oauth.login(browser(s)), /yours alone/);
});

test("short tokens are not refreshed for every request", async (t) => {
  const s = await authServer(t); s.ttl = 120; const oauth = new OAuth("s", `${s.origin}/mcp`, tempDir(t));
  await oauth.login(browser(s)); for (let i = 0; i < 4; i++) await oauth.token();
  assert.equal(s.refreshes, 0);
});

test("odd callbacks do not end the wait or the program", async (t) => {
  const s = await authServer(t); const oauth = new OAuth("s", `${s.origin}/mcp`, tempDir(t)); const statuses: number[] = [];
  await oauth.login((href) => {
    const q = new URL(href).searchParams; const { port } = new URL(q.get("redirect_uri")!); const state = q.get("state")!;
    const ask = (path: string, headers = {}) => new Promise<void>((done) => {
      request({ host: "127.0.0.1", port, path, headers }, (res) => { statuses.push(res.statusCode!); res.resume(); res.on("end", done); }).end();
    });
    void (async () => {
      await ask("http://["); await ask(`/callback?code=a&code=b&state=${state}`); await ask(`/callback?code=a&state=${state}`, { host: "evil.test" });
      browser(s)(href);
    })();
  });
  assert.deepEqual(statuses, [400, 400, 400]); assert.equal(await oauth.token(), "access-1");
});

test("events, cursor and conversation do not carry over to another sign-in", async (t) => {
  const dir = tempDir(t); let polls = 0; let id = "one";
  const server = await fakeServer(t, () => { polls++; if (polls === 2) id = "two"; return { result: { events: [{ eventId: `e${polls}`, name: "n" }], cursor: "c", nextPollMs: 1 } }; });
  const config = parseConfig({ stateDir: dir, servers: { s: { url: server.url, auth: "oauth" } }, targets: { c: { type: "claude", prompt: "p", cwd: dir, batchSeconds: 3600 } }, subscriptions: [{ id: "a", server: "s", event: "n", target: "c" }] });
  const state = new State(join(dir, "state.json")); const at = (v: string) => routes(config, () => v).get("a")!;
  const start = () => new Proxy({ config, state, signIn: () => id, client: () => new McpClient({ url: server.url, token: async () => "t" }), target: () => ({ run: async () => ({}) }), log() {}, minPollMs: 1 });
  await assert.rejects(start().run(new AbortController().signal), SignInChangedError);
  assert.deepEqual(state.snapshot().queue.map((e) => e.event.eventId), ["e1"], "the other account's answer is not kept");
  assert.notEqual(at("one").source, at("two").source); assert.notEqual(at("one").destination, at("two").destination);
  assert.equal(state.reconcile(routes(config, () => id)), 1); assert.equal(state.subscription("a", at("two").source).cursor, null);
});

test("codes and tokens go only to the server's own origin, or to one the person listed", async (t) => {
  const s = await authServer(t); const other = await authServer(t); const dir = tempDir(t); const never = () => assert.fail("no browser");
  const url = `${s.origin}/mcp`;
  s.meta = { token_endpoint: `${other.origin}/token` };
  await assert.rejects(new OAuth("s", url, dir).login(never), new RegExp(`token endpoint is at ${other.origin}.*authOrigins`));
  s.meta = {};
  await new OAuth("s", url, dir, [other.origin]).login(browser(s));
  // What is saved is checked again before a refresh token is sent there.
  const saved = JSON.parse(readFileSync(file(dir), "utf8"));
  writeFileSync(file(dir), JSON.stringify({ ...saved, refreshAt: 1, tokenEndpoint: `${other.origin}/token` }));
  await assert.rejects(new OAuth("s", url, dir).token(), /not at the server itself/);
  assert.equal(other.refreshes, 0);
  const config = (server: object) => () => parseConfig({ servers: { s: { url, ...server } }, targets: { c: { type: "command", command: ["x"] } }, subscriptions: [{ id: "a", server: "s", event: "n", target: "c" }] });
  assert.doesNotThrow(config({ auth: "oauth", authOrigins: ["https://login.example.com"] }));
  for (const bad of [{ authOrigins: ["https://login.example.com"] }, { auth: "oauth", authOrigins: ["https://login.example.com/x"] }, { auth: "oauth", authOrigins: ["http://login.example.com"] }]) assert.throws(config(bad), /authOrigins/);
});

test("signing out also ends a first login that is still open", async (t) => {
  const s = await authServer(t); const dir = tempDir(t); const oauth = new OAuth("s", `${s.origin}/mcp`, dir); const approve = browser(s);
  await assert.rejects(oauth.login((url) => { void oauth.logout().then(() => approve(url)); }), /nothing was saved/);
  assert.equal(existsSync(file(dir)), false); assert.deepEqual(s.revoked, ["refresh-1", "access-1"]);
  await oauth.login(browser(s)); assert.ok(oauth.signIn());
});

test("a token comes only from the sign-in the caller began with", async (t) => {
  const s = await authServer(t); const dir = tempDir(t); const oauth = new OAuth("s", `${s.origin}/mcp`, dir);
  await assert.rejects(oauth.token(undefined, null), /not signed in/);
  await oauth.login(browser(s)); const first = oauth.signIn()!;
  await assert.rejects(oauth.token(undefined, null), SignInChangedError);
  assert.equal(await oauth.token(undefined, first), "access-1");
  assert.equal(await oauth.token("access-1", first), "access-2", "a refresh is still the same sign-in");
  await oauth.login(browser(s)); await assert.rejects(oauth.token(undefined, first), SignInChangedError);
  await oauth.logout(); await assert.rejects(oauth.token(undefined, first), SignInChangedError);
  // The agent's own `headers` command keeps to it too.
  await oauth.login(browser(s));
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify({ stateDir: dir, servers: { s: { url: `${s.origin}/mcp`, auth: "oauth" } }, targets: { c: { type: "command", command: ["x"] } }, subscriptions: [{ id: "a", server: "s", event: "n", target: "c" }] }));
  const headers = (began?: string) => new Promise<{ code: number | null; out: string }>((done) => {
    const cli = spawn(process.execPath, [new URL("../src/cli.ts", import.meta.url).pathname, "headers", "s", "--config", path], { env: { ...process.env, ...(began ? { MCP_EVENT_PROXY_SIGN_INS: JSON.stringify({ s: began }) } : {}) } });
    let out = ""; cli.stdout.on("data", (d) => { out += d; }); cli.once("close", (code) => done({ code, out }));
  });
  const token = await oauth.token();
  assert.deepEqual(await headers(oauth.signIn()), { code: 0, out: `{"Authorization":"Bearer ${token}"}\n` });
  assert.deepEqual(await headers(first), { code: 1, out: "" }); assert.equal((await headers()).code, 0);
});

test("a run during which the sign-in changed does not finish its events", async (t) => {
  for (const ok of [true, false]) {
    const dir = tempDir(t); let id = "one"; let seen: string | null | undefined;
    const server = await fakeServer(t, () => ({ result: { events: [{ eventId: "e", name: "n" }], cursor: "c", nextPollMs: 3_600_000 } }));
    const config = parseConfig({ stateDir: dir, servers: { s: { url: server.url, auth: "oauth" } }, targets: { c: { type: "command", command: ["x"], batchSeconds: 0 } }, subscriptions: [{ id: "a", server: "s", event: "n", target: "c" }] });
    const state = new State(join(dir, "state.json"));
    const target = { run: async (_e: unknown, ctx: { env?: NodeJS.ProcessEnv }) => { seen = signInOfRun("s", ctx.env); id = "two"; if (!ok) throw new Error("lost access"); return { sessionId: "x" }; } };
    await assert.rejects(new Proxy({ config, state, signIn: () => id, client: () => new McpClient({ url: server.url, token: async () => "t" }), target: () => target, log() {} }).run(new AbortController().signal), SignInChangedError);
    assert.equal(seen, "one"); assert.equal(state.snapshot().queue.length, 1); assert.deepEqual(state.snapshot().sessions, {});
    assert.equal(state.reconcile(routes(config, () => id)), 1);
  }
});

test("a new sign-in is noticed when every subscription has stopped or waits for hours", async (t) => {
  for (const reply of [{ error: { code: -32602, message: "no" } }, { result: { events: [], cursor: "c", nextPollMs: 3_600_000 } }]) {
    const dir = tempDir(t); let id = "one"; const server = await fakeServer(t, () => reply);
    const config = parseConfig({ stateDir: dir, servers: { s: { url: server.url, auth: "oauth" } }, targets: { c: { type: "command", command: ["x"] } }, subscriptions: [{ id: "a", server: "s", event: "n", target: "c" }] });
    const state = new State(join(dir, "state.json"));
    const run = new Proxy({ config, state, signIn: () => id, client: () => new McpClient({ url: server.url, token: async () => "t" }), target: () => ({ run: async () => ({}) }), log() {}, signInCheckMs: 10 }).run(new AbortController().signal);
    run.catch(() => {});
    await until(() => { const s = state.snapshot().subscriptions.a; return Boolean(s?.stopped ?? s?.lastPollAt); }, "polled");
    id = "two"; await assert.rejects(run, SignInChangedError); assert.equal(server.calls.length, 1);
  }
});

/** Run a real `headers s`, as Claude Code does. */
function headersCommand(s: Auth, dir: string, signIns?: object, server: object = { auth: "oauth" }) {
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify({ stateDir: dir, servers: { s: { url: `${s.origin}/mcp`, ...server } }, targets: { c: { type: "command", command: ["x"] } }, subscriptions: [{ id: "a", server: "s", event: "n", target: "c" }] }));
  const cli = spawn(process.execPath, [new URL("../src/cli.ts", import.meta.url).pathname, "headers", "s", "--config", path], { env: { ...process.env, ...(signIns ? { MCP_EVENT_PROXY_SIGN_INS: JSON.stringify(signIns) } : {}) } });
  let out = ""; cli.stdout.on("data", (d) => { out += d; });
  return { cli, done: new Promise<string>((r) => cli.once("close", () => r(out))) };
}

test("headers replaces a token the server ended early, and finishes a refresh when told to stop", async (t) => {
  const s = await authServer(t); const dir = tempDir(t); const oauth = new OAuth("s", `${s.origin}/mcp`, dir);
  await oauth.login(browser(s)); await edit(dir, { accessToken: "ended" });
  assert.equal(await headersCommand(s, dir).done, '{"Authorization":"Bearer access-2"}\n');
  assert.equal(await headersCommand(s, dir).done, '{"Authorization":"Bearer access-2"}\n'); assert.equal(s.refreshes, 1);
  await edit(dir, { refreshAt: 1 }); s.slowMs = 700;
  const { cli, done } = headersCommand(s, dir);
  await until(() => s.refreshes === 2, "refresh asked"); cli.kill("SIGTERM"); await done;
  assert.equal(await oauth.token(), "access-3"); assert.equal(s.refreshes, 2);
});

test("a client the server no longer knows is registered again", async (t) => {
  const s = await authServer(t); const dir = tempDir(t); const oauth = new OAuth("s", `${s.origin}/mcp`, dir);
  await oauth.login(browser(s)); await edit(dir, { refreshAt: 1 });
  s.tokenStatus = 401; s.tokenError = "invalid_client"; await assert.rejects(oauth.token(), /has ended; run/);
  s.tokenStatus = 0; await oauth.login(browser(s)); assert.equal(s.clients.size, 2);
  await oauth.login(browser(s)); assert.equal(s.clients.size, 2, "the new one is kept");
  s.tokenStatus = 401; await assert.rejects(oauth.login(browser(s)), /refused the sign-in \(invalid_client\)/);
  s.tokenStatus = 0; await oauth.login(browser(s)); assert.equal(s.clients.size, 3, "also when signing in finds out");
});

test("a token without a useful life is kept until the server refuses it", async (t) => {
  const s = await authServer(t); s.ttl = 0; const oauth = new OAuth("s", `${s.origin}/mcp`, tempDir(t));
  await oauth.login(browser(s)); for (let i = 0; i < 3; i++) assert.equal(await oauth.token(), "access-1");
  assert.equal(s.refreshes, 0);
});

test("a saved token is not used from a directory that others can change", async (t) => {
  const s = await authServer(t); const dir = tempDir(t); const oauth = new OAuth("s", `${s.origin}/mcp`, dir); await oauth.login(browser(s));
  for (const d of [dir, join(dir, "auth")]) { chmodSync(d, 0o777); await assert.rejects(oauth.token(), /yours alone/); assert.throws(() => oauth.signIn(), /yours alone/); chmodSync(d, 0o700); }
  renameSync(join(dir, "auth"), join(dir, "moved")); symlinkSync(join(dir, "moved"), join(dir, "auth")); await assert.rejects(oauth.token(), /yours alone/);
});

test("a login does not replace one for another address that finished meanwhile", async (t) => {
  const a = await authServer(t); const b = await authServer(t); const dir = tempDir(t);
  const first = new OAuth("s", `${a.origin}/mcp`, dir); const second = new OAuth("s", `${b.origin}/mcp`, dir);
  await assert.rejects(first.login((url) => { void second.login(browser(b)).then(() => browser(a)(url)); }), /nothing was saved/);
  assert.ok(second.signIn()); assert.equal(await second.token(), "access-1"); assert.deepEqual(a.revoked, ["refresh-1", "access-1"]);
  await first.login(browser(a)); assert.ok(first.signIn(), "a later one does replace it");
});

test("a webhook delivery counts whatever happens to other sign-ins", async (t) => {
  const dir = tempDir(t); let id = "one"; const stop = new AbortController();
  const server = await fakeServer(t, () => ({ result: { events: [{ eventId: "e", name: "n" }], cursor: "c", nextPollMs: 3_600_000 } }));
  const config = parseConfig({ stateDir: dir, servers: { s: { url: server.url, tokenEnv: "T" }, other: { url: "https://x.test/mcp", auth: "oauth" } }, targets: { c: { type: "webhook", url: "https://z.test/", batchSeconds: 0 } }, subscriptions: [{ id: "a", server: "s", event: "n", target: "c" }] });
  const state = new State(join(dir, "state.json"));
  const run = new Proxy({ config, state, signIn: (n) => n === "other" ? id : undefined, client: () => new McpClient({ url: server.url, token: async () => "t" }), target: () => ({ run: async () => { id = "two"; return {}; } }), log(_l, m) { if (m === "c: done") stop.abort(); }, signInCheckMs: 3_600_000 }).run(stop.signal);
  await run; assert.equal(state.snapshot().queue.length, 0);
});

test("a delivery on its way may finish when a sign-in change stops the proxy, but not hold it up", async (t) => {
 for (const answers of [true, false]) {
  const dir = tempDir(t); let id = "one"; let posts = 0;
  const server = await fakeServer(t, () => ({ result: { events: [{ eventId: "e", name: "n" }], cursor: "c", nextPollMs: 3_600_000 } }));
  const receiver = createServer((req, res) => { posts++; id = "two"; req.resume(); if (answers) setTimeout(() => res.writeHead(204).end(), 300); });
  await new Promise<void>((r) => receiver.listen(0, "127.0.0.1", r)); t.after(() => { receiver.closeAllConnections(); receiver.close(); });
  const config = parseConfig({ stateDir: dir, servers: { s: { url: server.url, tokenEnv: "T" }, other: { url: "https://x.test/mcp", auth: "oauth" } }, targets: { c: { type: "webhook", url: `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/`, batchSeconds: 0 } }, subscriptions: [{ id: "a", server: "s", event: "n", target: "c" }] });
  const state = new State(join(dir, "state.json"));
  const run = new Proxy({ config, state, signIn: (n) => n === "other" ? id : undefined, client: () => new McpClient({ url: server.url, token: async () => "t" }), target: (_n, c) => createTarget(c), log() {}, signInCheckMs: 10, finishMs: answers ? 20_000 : 300 }).run(new AbortController().signal);
  await assert.rejects(run, SignInChangedError); assert.equal(posts, 1); assert.equal(state.snapshot().queue.length, answers ? 0 : 1);
 }
});

const two = (dir: string, url: string, type: string) => parseConfig({ stateDir: dir, servers: { s: { url, tokenEnv: "T" }, other: { url: "https://x.test/mcp", auth: "oauth" } }, targets: { c: type === "claude" ? { type, prompt: "p", cwd: dir } : { type, command: ["x"], batchSeconds: 0 } }, subscriptions: [{ id: "a", server: "s", event: "n", target: "c" }] });

test("a sign-in only the agent uses counts for its conversation and its runs", async (t) => {
  const dir = tempDir(t); let id = "one";
  const at = (v: string) => routes(two(dir, "https://y.test/mcp", "claude"), () => v).get("a")!;
  assert.notEqual(at("one").destination, at("two").destination); assert.equal(at("one").source, at("two").source);
  const command = (v: string) => routes(two(dir, "https://y.test/mcp", "command"), () => v).get("a")!.destination; assert.notEqual(command("one"), command("two"));
  const server = await fakeServer(t, () => ({ result: { events: [{ eventId: "e", name: "n" }], cursor: "c", nextPollMs: 3_600_000 } }));
  const config = two(dir, server.url, "command"); const state = new State(join(dir, "state.json"));
  const proxy = new Proxy({ config, state, signIn: (n) => n === "other" ? id : undefined, client: () => new McpClient({ url: server.url, token: async () => "t" }), target: () => ({ run: async () => { id = "two"; return {}; } }), log() {}, signInCheckMs: 3_600_000 });
  await assert.rejects(proxy.run(new AbortController().signal), SignInChangedError); assert.equal(state.snapshot().queue.length, 1);
});

test("without OAuth the identities are those of the version before it", () => {
  const config = parseConfig({ stateDir: "/s", servers: { s: { url: "https://x.test/mcp", tokenEnv: "T" } }, targets: { c: { type: "claude", prompt: "p", cwd: "/w" } }, subscriptions: [{ id: "a", server: "s", event: "n", target: "c" }] });
  const sha = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex"); const t = config.targets.c as { command: unknown };
  assert.deepEqual(routes(config).get("a"), { target: "c", source: sha(["https://x.test/mcp", "T", null, null, "n", {}]), destination: sha(["claude", "/w", t.command, null]) });
});

test("adopting also takes events that were still waiting", (t) => {
  const dir = tempDir(t); const config = parseConfig({ stateDir: dir, servers: { s: { url: "https://x.test/mcp", auth: "oauth" } }, targets: { c: { type: "command", command: ["x"] } }, subscriptions: [{ id: "a", server: "s", event: "n", target: "c" }] });
  const state = new State(join(dir, "state.json")); const before = routes(config, () => "one"); const after = routes(config, () => "two");
  state.subscription("a", before.get("a")!.source); state.recordPoll("a", before.get("a")!, { events: [{ eventId: "e", name: "n" }], cursor: "c", truncated: false });
  assert.deepEqual(state.retryDead(after, true), { queued: 1, kept: 0 }); assert.equal(state.reconcile(after), 0); assert.equal(state.snapshot().queue.length, 1);
});

test("a run gets no other access when the config changes under it", async (t) => {
  const s = await authServer(t); const dir = tempDir(t); const oauth = new OAuth("s", `${s.origin}/mcp`, dir); await oauth.login(browser(s));
  const run = { s: oauth.signIn() };
  assert.equal(await headersCommand(s, dir, run).done, '{"Authorization":"Bearer access-1"}\n');
  assert.equal(await headersCommand(s, dir, {}).done, "", "a server added since");
  assert.equal(await headersCommand(s, dir, run, { tokenCommand: ["echo", "other"] }).done, "", "another way to sign in");
});

test("a sign-in that changes while headers asks the server is not handed out", async (t) => {
  const s = await authServer(t); const dir = tempDir(t); const oauth = new OAuth("s", `${s.origin}/mcp`, dir); await oauth.login(browser(s));
  const real = globalThis.fetch; t.after(() => { globalThis.fetch = real; });
  let change = {}; globalThis.fetch = async (...args) => { const r = await real(...args); await edit(dir, change); return r; };
  change = { accessToken: "renewed" }; assert.equal(await oauth.checkedToken(), "renewed");
  await edit(dir, { accessToken: "access-1" }); change = { signIn: "other" }; await assert.rejects(oauth.checkedToken(), SignInChangedError);
});

test("a rejected token is renewed for headers even when the answer's body cannot be discarded", async (t) => {
  const s = await authServer(t); const dir = tempDir(t); const oauth = new OAuth("s", `${s.origin}/mcp`, dir); await oauth.login(browser(s));
  const rejected = await oauth.token(); const real = globalThis.fetch; t.after(() => { globalThis.fetch = real; });
  globalThis.fetch = async (input, init) => String(input).endsWith("/mcp")
    ? new Response(new ReadableStream({ cancel() { throw new Error("reset"); } }), { status: 401 }) : real(input, init);
  assert.notEqual(await oauth.checkedToken(), rejected); assert.equal(s.refreshes, 1);
});

test("stopping ends the wait for a sign-in, but not a refresh that was sent", async (t) => {
  const s = await authServer(t); const dir = tempDir(t); const oauth = new OAuth("s", `${s.origin}/mcp`, dir);
  await oauth.login(browser(s)); await edit(dir, { refreshAt: 1 });
  const release = tryLock(join(dir, "auth"), "s.lock")!; const began = performance.now();
  await assert.rejects(oauth.token(undefined, undefined, AbortSignal.timeout(50))); assert.ok(performance.now() - began < 5000); assert.equal(s.refreshes, 0); release();
  s.slowMs = 300; const stop = new AbortController(); const token = oauth.token(undefined, undefined, stop.signal);
  await until(() => s.refreshes === 1, "refresh asked"); stop.abort(); assert.equal(await token, "access-2"); assert.equal(await oauth.token(), "access-2");
});

test("without a refresh token, a token is used until the server refuses it", async (t) => {
  const s = await authServer(t); const dir = tempDir(t); const oauth = new OAuth("s", `${s.origin}/mcp`, dir);
  await oauth.login(browser(s)); await edit(dir, { refreshToken: undefined, refreshAt: 1 });
  assert.equal(await oauth.token(), "access-1"); await assert.rejects(oauth.token("access-1"), /has ended/);
});


test("a failed stop takes precedence over a sign-in change", { timeout: 5000 }, async (t) => {
  const dir = tempDir(t); let id = "one", started = false;
  const server = await fakeServer(t, () => ({ result: { events: [{ eventId: "e", name: "n" }], cursor: "c", nextPollMs: 3_600_000 } }));
  const config = two(dir, server.url, "command"), state = new State(join(dir, "state.json"));
  const run = new Proxy({ config, state, signIn: (n) => n === "other" ? id : undefined,
    client: () => new McpClient({ url: server.url, token: async () => "t" }), log() {}, signInCheckMs: 10,
    target: () => ({ async run(_events, ctx) {
      started = true;
      await new Promise((_r, reject) => ctx.signal.addEventListener("abort", () => reject(new StillRunningError("still running")), { once: true }));
      return {};
    } }) }).run(new AbortController().signal);
  run.catch(() => {});
  await until(() => started, "run began"); id = "two";
  await assert.rejects(run, StillRunningError);
  assert.equal(state.snapshot().queue.length, 1);
});

test("stopping an agent group lets a sent headers refresh finish and save", { timeout: 10000 }, async (t) => {
  const dir = tempDir(t); const s = await authServer(t); const oauth = new OAuth("s", `${s.origin}/mcp`, dir);
  await oauth.login(browser(s)); await edit(dir, { refreshAt: 1 });
  // Shorten the ordinary grace so this would kill the in-flight refresh.
  // The separate OAuth grace must keep the helper alive until it saves.
  const previous = { ...processLimits };
  processLimits.termMs = 100; processLimits.authTermMs = 2000;
  t.after(() => { Object.assign(processLimits, previous); });
  s.slowMs = 700;
  const server = await fakeServer(t, () => ({ result: { events: [{ eventId: "e", name: "n" }], cursor: "c", nextPollMs: 3_600_000 } }));
  const path = join(dir, "config.json"), cli = new URL("../src/cli.ts", import.meta.url).pathname;
  const launch = `const {spawn}=require("child_process"); const child=spawn(process.execPath,${JSON.stringify([cli, "headers", "s", "--config", path])},{stdio:"ignore"}); child.on("exit",()=>process.exit(0));setInterval(()=>{},1000);`;
  const written = { stateDir: dir, servers: { source: { url: server.url }, s: { url: `${s.origin}/mcp`, auth: "oauth" } },
    targets: { c: { type: "command", command: [process.execPath, "-e", launch], cwd: dir, batchSeconds: 0 } },
    subscriptions: [{ id: "a", server: "source", event: "n", target: "c" }] };
  writeFileSync(path, JSON.stringify(written), { mode: 0o600 });
  const config = parseConfig(written), state = new State(join(dir, "state.json")), stop = new AbortController();
  const run = new Proxy({ config, state, signIn: (n) => n === "s" ? oauth.signIn() : undefined,
    client: () => new McpClient({ url: server.url, token: async () => "t" }), target: (_n, c) => createTarget(c), log() {} }).run(stop.signal);
  t.after(async () => { stop.abort(); await run; });
  await until(() => s.refreshes === 1, "refresh already sent");
  stop.abort(); await run;
  assert.equal(await oauth.token(), "access-2"); assert.equal(s.refreshes, 1);
  assert.equal(state.snapshot().queue.length, 1);
});
