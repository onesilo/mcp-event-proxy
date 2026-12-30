import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parseConfig } from "../src/config.ts";
import { McpClient } from "../src/mcp.ts";
import { Proxy } from "../src/proxy.ts";
import { State, StorageError } from "../src/state.ts";
import type { QueuedEvent, TargetContext, TargetResult } from "../src/types.ts";
import { fakeServer, feed, type Reply, type Rpc, tempDir, until } from "./helpers.ts";

type Run = (events: QueuedEvent[], ctx: TargetContext) => Promise<TargetResult>;

async function setup(t: TestContext, answer: (r: Rpc) => Reply, run: Run, extra: object = {}, dir = tempDir(t)) {
  const server = await fakeServer(t, answer);
  const config = parseConfig({
    stateDir: dir,
    servers: { s: { url: server.url } },
    targets: { a: { type: "command", command: ["true"], batchSeconds: 0, ...extra } },
    subscriptions: [{ id: "sub", server: "s", event: "thing.changed", target: "a" }],
  });
  const logs: string[] = [];
  const state = new State(join(dir, "state.json"));
  const stop = new AbortController();
  const done = new Proxy({
    config, state, client: () => new McpClient({ url: server.url, token: async () => "tok" }),
    target: () => ({ run }), log: (level, m) => logs.push(`${level} ${m}`), minPollMs: 1, retryBaseMs: 5,
  }).run(stop.signal);
  const finish = async () => { stop.abort(); await done; };
  t.after(finish);
  return { server, state, logs, finish, dir };
}

test("an event runs the target once, and a repeat of it does not", async (t) => {
  const f = feed(); const got: string[] = [];
  const p = await setup(t, f.answer, async (e) => { got.push(...e.map((x) => x.event.eventId)); return {}; });
  await until(() => p.server.calls.length > 0, "polled");
  f.add("e1"); f.add("e1"); f.add("e2");
  await until(() => got.length >= 2, "both ran");
  const n = p.server.calls.length;
  await until(() => p.server.calls.length > n + 3, "polled more");
  assert.deepEqual(got, ["e1", "e2"]);
  assert.equal(p.state.snapshot().queue.length, 0);
  const call = p.server.calls[0]!;
  assert.equal(call.headers["mcp-name"], "thing.changed");
  assert.equal(call.headers["mcp-method"], "events/poll");
  assert.equal(call.headers.authorization, "Bearer tok");
  assert.equal(call.params._meta["io.modelcontextprotocol/clientInfo"].name, "mcp-event-proxy");
});

test("events that arrive while it is off are delivered after a restart", async (t) => {
  const f = feed(); const got: string[] = []; const run: Run = async (e) => { got.push(...e.map((x) => x.event.eventId)); return {}; };
  const first = await setup(t, f.answer, run);
  await until(() => first.state.snapshot().subscriptions.sub?.cursor === "0", "saved a cursor");
  await first.finish();
  f.add("missed");
  // Same server address, so the saved cursor still applies.
  const config = parseConfig({
    stateDir: first.dir, servers: { s: { url: first.server.url } },
    targets: { a: { type: "command", command: ["true"], batchSeconds: 0 } },
    subscriptions: [{ id: "sub", server: "s", event: "thing.changed", target: "a" }],
  });
  const stop = new AbortController();
  const done = new Proxy({ config, state: new State(join(first.dir, "state.json")), client: () => new McpClient({ url: first.server.url, token: async () => undefined }), target: () => ({ run }), log() {}, minPollMs: 1 }).run(stop.signal);
  await until(() => got.includes("missed"), "delivered");
  stop.abort(); await done;
});

test("a failed run is tried again, then set aside, and never lost", async (t) => {
  const f = feed(); let runs = 0;
  const p = await setup(t, f.answer, async () => { runs++; throw new Error("no"); }, { maxAttempts: 3 });
  await until(() => p.server.calls.length > 0, "polled"); f.add("bad");
  await until(() => p.state.snapshot().dead.length === 1, "gave up");
  assert.equal(runs, 3);
  assert.equal(p.state.snapshot().dead[0]!.lastError, "no");
  assert.ok(p.logs.some((l) => l.startsWith("error a: gave up")));
});

test("stopping during a run keeps the event and counts no attempt", async (t) => {
  const f = feed(); let started = false;
  const p = await setup(t, f.answer, (_e, ctx) => { started = true; return new Promise((_r, reject) => ctx.signal.addEventListener("abort", () => reject(new Error("stopped")))); });
  await until(() => p.server.calls.length > 0, "polled"); f.add("e1");
  await until(() => started, "started"); await p.finish();
  const again = new State(join(p.dir, "state.json")).snapshot();
  assert.equal(again.queue.length, 1); assert.equal(again.queue[0]!.attempts, 0);
});

test("a run that takes too long is stopped and tried again", async (t) => {
  const f = feed(); let runs = 0;
  const p = await setup(t, f.answer, (_e, ctx) => { runs++; return runs > 1 ? Promise.resolve({}) : new Promise((_r, reject) => ctx.signal.addEventListener("abort", () => reject(new Error("x")))); }, { timeoutMinutes: 0.01 });
  await until(() => p.server.calls.length > 0, "polled"); f.add("e1");
  await until(() => runs === 2 && p.state.snapshot().queue.length === 0, "second run finished");
});

test("the hourly limit holds events back without losing them", async (t) => {
  const f = feed(); let runs = 0;
  const p = await setup(t, f.answer, async () => { runs++; f.add(`loop-${runs}`); return {}; }, { maxRunsPerHour: 3 });
  await until(() => p.server.calls.length > 0, "polled"); f.add("start");
  await until(() => p.logs.some((l) => l.includes("reached 3 runs an hour")), "limited");
  const n = p.server.calls.length; await until(() => p.server.calls.length > n + 5, "polled more");
  assert.equal(runs, 3); assert.equal(p.state.snapshot().queue.length, 1);
});

test("skipped events are reported as a gap", async (t) => {
  let polls = 0; const kinds: string[] = [];
  await setup(t, () => ({ result: { events: [], cursor: "c", truncated: ++polls === 2, hasMore: false, nextPollMs: 5 } }), async (e) => { kinds.push(...e.map((x) => x.kind)); return {}; });
  await until(() => polls > 5 && kinds.length > 0, "gap ran");
  assert.deepEqual(kinds, ["gap"]);
});

test("lost access stops the subscription; an outage or a bad token does not", async (t) => {
  let polls = 0;
  const p = await setup(t, () => {
    polls++;
    if (polls === 1) return { status: 503 };
    if (polls === 2) return { status: 401 };
    if (polls === 3) return { error: { code: -32025, message: "slow down" } };
    return { error: { code: -32024, message: "Forbidden" } };
  }, async () => ({}));
  await until(() => p.state.snapshot().subscriptions.sub?.stopped !== undefined, "stopped");
  assert.equal(polls, 4);
  assert.ok(p.logs.some((l) => l.startsWith("error sub: the server refused the token")));
});

test("the agent's session is remembered between runs", async (t) => {
  const f = feed(); const seen: (string | undefined)[] = [];
  const p = await setup(t, f.answer, async (_e, ctx) => { seen.push(ctx.sessionId); return { sessionId: "sess-1" }; });
  await until(() => p.server.calls.length > 0, "polled"); f.add("e1");
  await until(() => seen.length === 1, "first"); f.add("e2");
  await until(() => seen.length === 2, "second");
  assert.deepEqual(seen, [undefined, "sess-1"]);
});

test("when one loop fails for good, the others stop before run() gives up", async (t) => {
  const dir = tempDir(t); let polls = 0; let stopped = false; const f = feed();
  const server = await fakeServer(t, (r) => { polls++; return f.answer(r); });
  const config = parseConfig({
    stateDir: dir, servers: { s: { url: server.url } },
    targets: { a: { type: "command", command: ["true"], batchSeconds: 0 }, b: { type: "command", command: ["true"], batchSeconds: 0 } },
    subscriptions: ["a", "b"].map((x) => ({ id: x, server: "s", event: "thing.changed", target: x })),
  });
  const state = new State(join(dir, "state.json")); let bRunning = false;
  const run: Run = async (_e, ctx) => {
    if (ctx.target === "a") { await until(() => bRunning, "b runs"); return {}; }
    bRunning = true;
    return new Promise((_r, reject) => ctx.signal.addEventListener("abort", () => setTimeout(() => { stopped = true; reject(new Error("x")); }, 50)));
  };
  state.complete = () => { throw new Error("disk full"); };
  const done = new Proxy({ config, state, client: () => new McpClient({ url: server.url, token: async () => undefined }), target: () => ({ run }), log() {}, minPollMs: 1 }).run(new AbortController().signal);
  const failed = assert.rejects(done, /disk full/);
  await until(() => Object.values(state.snapshot().subscriptions).filter((s) => s.cursor).length === 2, "both polled"); f.add("e");
  await failed;
  assert.equal(stopped, true);
  const n = polls; await new Promise((r) => setTimeout(r, 50)); assert.equal(polls, n);
});

test("a failed save while polling stops the proxy instead of going on with old state", async (t) => {
  const f = feed(); const dir = tempDir(t); const server = await fakeServer(t, f.answer);
  const config = parseConfig({ stateDir: dir, servers: { s: { url: server.url } }, targets: { a: { type: "command", command: ["true"] } }, subscriptions: [{ id: "sub", server: "s", event: "thing.changed", target: "a" }] });
  const state = new State(join(dir, "state.json"));
  state.recordPoll = () => { throw new StorageError("fsync failed"); };
  await assert.rejects(new Proxy({ config, state, client: () => new McpClient({ url: server.url, token: async () => undefined }), target: () => ({ run: async () => ({}) }), log() {}, minPollMs: 1, retryBaseMs: 1 }).run(new AbortController().signal), /fsync failed/);
  assert.equal(server.calls.length, 1);
});
