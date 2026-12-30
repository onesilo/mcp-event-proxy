import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  configuredService, createManifest, installService, notificationArguments,
  paths, readManifest, serviceStatus, uninstallService, type ServiceEnvironment,
} from "../src/service.ts";
import { ServiceLog, reporter } from "../src/service-log.ts";
import { WakeMonitor, waitForPoll, type ServiceActivity } from "../src/service-activity.ts";
import { tempDir, until } from "./helpers.ts";
import { Proxy } from "../src/proxy.ts";
import { State } from "../src/state.ts";
import { parseConfig } from "../src/config.ts";
import { McpError, type McpClient } from "../src/mcp.ts";

function fixture(t: TestContext) {
  const home = realpathSync(tempDir(t));
  const uid = process.getuid?.() ?? 1;
  // CI may use a root-owned fixture. Inject an actual UID for file comparisons,
  // but the platform guard deliberately refuses root for service operations.
  if (uid === 0) { t.skip("service filesystem ownership tests require a non-root fixture"); return; }
  const bin = join(home, "bin with & <spaces>");
  mkdirSync(bin, { mode: 0o700 });
  const tool = join(bin, "agent");
  const cli = join(home, "cli <&>.js");
  writeFileSync(tool, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  writeFileSync(cli, "", { mode: 0o600 });
  const file = join(home, "config secret.json");
  const state = join(home, "state");
  const config = {
    stateDir: state,
    servers: { s: { url: "https://example.test/mcp", tokenCommand: ["agent", "TOKEN-MUST-NOT-COPY"] } },
    targets: { a: { type: "command", command: ["agent", "SECRET-ARGUMENT"], cwd: home } },
    subscriptions: [{ id: "private", server: "s", event: "custom", target: "a" }],
  };
  const writeConfig = () => writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  writeConfig();
  let loaded = false;
  const calls: string[][] = [];
  const e: ServiceEnvironment = {
    home, uid, platform: "darwin", node: process.execPath, cli, cwd: home, path: bin,
    launchctl(args) {
      calls.push(args);
      if (args[0] === "print" && args[1] === `gui/${uid}`) return { ok: true, stdout: "" };
      if (args[0] === "print") return { ok: loaded, stdout: loaded ? "state = running" : "" };
      if (args[0] === "bootstrap") loaded = true;
      if (args[0] === "bootout") loaded = false;
      return { ok: true, stdout: "" };
    },
  };
  return { home, tool, e, file, config, writeConfig, calls, state };
}

test("service install/status/uninstall are idempotent, per-user and preserve event state", (t) => {
  const f = fixture(t);
  if (!f) return;
  const { e, file, tool, home, state, calls } = f;
  const p = paths(home);
  assert.deepEqual(serviceStatus(e), { installed: false, loaded: false, running: false });
  assert.equal(installService(file, e).changed, true);
  const spec = readFileSync(p.plist, "utf8");
  const manifest = readManifest(e);
  assert.equal(manifest.pins.length, 2);
  for (const pin of manifest.pins) assert.equal(pin.executable, tool);
  assert.ok(manifest.node.startsWith("/"));
  assert.ok(spec.includes("cli &lt;&amp;&gt;.js"));
  assert.ok(spec.includes("bin with &amp; &lt;spaces&gt;"));
  assert.ok(spec.includes("<key>RunAtLoad</key><true/>"));
  assert.ok(spec.includes("<key>KeepAlive</key><true/>"));
  assert.ok(spec.includes("<key>ThrottleInterval</key><integer>30</integer>"));
  assert.ok(!spec.includes("TOKEN-MUST-NOT-COPY") && !spec.includes("SECRET-ARGUMENT"));
  const raw = readFileSync(p.manifest, "utf8");
  assert.ok(!raw.includes("TOKEN-MUST-NOT-COPY") && !raw.includes("SECRET-ARGUMENT"));
  for (const item of [p.plist, p.manifest]) assert.equal(statSync(item).mode & 0o777, 0o600);
  for (const item of [p.dir, state]) assert.equal(statSync(item).mode & 0o777, 0o700);
  assert.deepEqual(serviceStatus(e), { installed: true, loaded: true, running: true });
  assert.equal(installService(file, e).changed, false);
  assert.equal(calls.filter((c) => c[0] === "bootstrap").length, 1);
  assert.equal(calls.filter((c) => c[0] === "bootout").length, 0);
  assert.deepEqual(configuredService(manifest, { ...e, path: "/usr/bin:/bin" }).targets.a, {
    type: "command", command: [tool, "SECRET-ARGUMENT"], cwd: home,
    maxRunsPerHour: 20, batchSeconds: 2, maxBatch: 25, timeoutMinutes: 60, maxAttempts: 5,
  });
  assert.equal(configuredService(manifest, { ...e, path: "" }).servers.s!.tokenCommand![0], tool);
  if (process.platform === "darwin") {
    assert.match(execFileSync("/usr/bin/plutil", ["-lint", "--", p.plist], { encoding: "utf8" }), /OK/);
  }
  writeFileSync(join(state, "state.json"), "stored events", { mode: 0o600 });
  assert.equal(uninstallService(e), true);
  assert.equal(existsSync(p.plist), false);
  assert.equal(existsSync(p.manifest), false);
  assert.equal(readFileSync(join(state, "state.json"), "utf8"), "stored events");
  assert.equal(uninstallService(e), false);
  assert.deepEqual(serviceStatus(e), { installed: false, loaded: false, running: false });
});

test("service refuses unsafe config, root and unmanaged agents; changes require repinning", (t) => {
  const f = fixture(t);
  if (!f) return;
  const { e, file, home, config, writeConfig } = f;
  assert.throws(() => installService(file, { ...e, uid: 0 }), /do not use sudo/);
  assert.throws(() => serviceStatus({ ...e, platform: "linux" }), /macOS/);
  chmodSync(file, 0o644);
  assert.throws(() => installService(file, e), /private/);
  chmodSync(file, 0o600);
  const p = paths(home);
  mkdirSync(dirname(p.plist), { recursive: true });
  writeFileSync(p.plist, "unmanaged", { mode: 0o600 });
  assert.throws(() => installService(file, e), /unmanaged/);
  assert.throws(() => uninstallService(e), /unmanaged/);
  assert.equal(readFileSync(p.plist, "utf8"), "unmanaged");
  // The unmanaged file is the fixture's, not the logged-in user's LaunchAgent.
  // Use a different isolated fixture directory for successful installation.
  const next = fixture(t);
  if (!next) return;
  const manifest = createManifest(next.file, next.e);
  next.config.targets.a.command[0] = "/bin/true";
  next.writeConfig();
  assert.throws(() => configuredService(manifest, next.e), /Reinstall/);
  config.targets.a.command[0] = "missing-program";
  writeConfig();
  assert.throws(() => createManifest(file, e), /could not be resolved/);
});

test("rotating service logs contain only fixed metadata even with content-bearing errors", (t) => {
  const dir = tempDir(t);
  chmodSync(dir, 0o700);
  const uid = process.getuid?.() ?? 1;
  const file = join(dir, "service.log");
  const log = new ServiceLog(file, uid, 256);
  const noticed: string[] = [];
  const report = reporter(log, (kind) => noticed.push(kind));
  for (let n = 0; n < 30; n++) report({ kind: "poll-failed", unauthorized: true, error: "PRIVATE EVENT" } as ServiceActivity);
  report({ kind: "dead-events", count: 2, content: "PRIVATE CHILD STDOUT" } as ServiceActivity);
  report({ kind: "subscription-stopped", detail: "PRIVATE SERVER MESSAGE" } as ServiceActivity);
  const both = [file, file + ".1"].map((path) => {
    const st = statSync(path);
    assert.ok(st.size <= 256);
    assert.equal(st.mode & 0o777, 0o600);
    return readFileSync(path, "utf8");
  }).join("");
  assert.ok(!both.includes("PRIVATE"));
  assert.ok(both.includes("dead-events") && both.includes("subscription-stopped"));
  assert.deepEqual(noticed, ["dead-events", "subscription-stopped"]);
  assert.deepEqual(notificationArguments("dead-events"), ["-e", 'display notification "Some events need attention. Run mcp-event-proxy status." with title "MCP Event Proxy"']);
  assert.ok(!notificationArguments("ignored user-supplied text" as "dead-events")[1]!.includes("ignored"));
  // Refuse symlink logs (even if someone points one at another file).
  const other = join(dir, "other");
  writeFileSync(other, "unchanged", { mode: 0o600 });
  const linked = join(dir, "linked");
  symlinkSync(other, linked);
  assert.throws(() => new ServiceLog(linked, uid).write({ kind: "run-failed" }));
  assert.equal(readFileSync(other, "utf8"), "unchanged");
});

test("poll sleep wakes immediately and a wake during a poll skips its next wait", async () => {
  let now = 0;
  const wake = new WakeMonitor(() => now);
  const signal = new AbortController();
  let done = false;
  const waiting = waitForPoll(120_000, signal.signal, wake, wake.generation).then(() => { done = true; });
  now += 1_000; wake.tick();
  await Promise.resolve();
  assert.equal(done, false);
  now += 60_000; wake.tick();
  await waiting;
  assert.equal(done, true);
  const generation = wake.generation;
  now += 60_000; wake.tick();
  await waitForPoll(120_000, signal.signal, wake, generation);
  const stopped = waitForPoll(120_000, signal.signal, wake, wake.generation);
  signal.abort();
  await stopped;
});

test("proxy polls immediately after a simulated wake, not only at its scheduled interval", async (t) => {
  const dir = tempDir(t);
  const config = parseConfig({
    stateDir: dir, servers: { s: { url: "https://example.test/mcp" } },
    targets: { a: { type: "command", command: ["true"], batchSeconds: 0 } },
    subscriptions: [{ id: "s", server: "s", event: "changed", target: "a" }],
  });
  let now = 0, polls = 0;
  const wake = new WakeMonitor(() => now);
  const stop = new AbortController();
  const client = {
    async poll() {
      polls++;
      return { events: [], cursor: "c", truncated: false, hasMore: false, nextPollMs: 120_000 };
    },
  } as unknown as McpClient;
  const run = new Proxy({
    config, state: new State(join(dir, "state.json")),
    client: () => client, target: () => ({ run: async () => ({}) }),
    log() {}, pollWake: wake,
  }).run(stop.signal);
  t.after(async () => { stop.abort(); await run; });
  await until(() => polls === 1, "first poll");
  now += 60_000;
  wake.tick();
  await until(() => polls === 2, "wake poll");
  stop.abort();
  await run;
});

test("stopped subscriptions and dead events reach the desktop reporter without raw errors", async (t) => {
  const dir = tempDir(t);
  chmodSync(dir, 0o700);
  const config = parseConfig({
    stateDir: dir, servers: { s: { url: "https://example.test/mcp" } },
    targets: { a: { type: "command", command: ["true"], batchSeconds: 0, maxAttempts: 1 } },
    subscriptions: [{ id: "s", server: "s", event: "changed", target: "a" }],
  });
  let polls = 0;
  const noticed: string[] = [];
  const stop = new AbortController();
  const state = new State(join(dir, "state.json"));
  const log = join(dir, "service.log");
  const activity = reporter(new ServiceLog(log, process.getuid?.() ?? 1), (kind) => noticed.push(kind));
  const run = new Proxy({
    config, state, activity, minPollMs: 1,
    client: () => ({
      async poll() {
        if (++polls > 1) throw new McpError("PRIVATE SERVER FAILURE", { final: true });
        return {
          events: [{ eventId: "secret-event", name: "changed", data: "PRIVATE EVENT DATA" }],
          cursor: "c", truncated: false, hasMore: false, nextPollMs: 1,
        };
      },
    }) as unknown as McpClient,
    target: () => ({ run: async () => { throw new Error("PRIVATE CHILD FAILURE"); } }),
    log() {},
  }).run(stop.signal);
  t.after(async () => { stop.abort(); await run; });
  await until(() => noticed.includes("subscription-stopped") && noticed.includes("dead-events"), "both alerts");
  assert.equal(state.snapshot().dead.length, 1);
  assert.ok(state.snapshot().subscriptions.s?.stopped);
  assert.ok(!readFileSync(log, "utf8").includes("PRIVATE"));
  stop.abort();
  await run;
});
