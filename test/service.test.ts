import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  configuredService, createManifest, installService, launchctlTimeout, notificationArguments, resolveProgram,
  paths, readManifest, manifestPath, manifestText, programArguments, plist, plistDigest, serviceEnvironment, serviceStatus, uninstallService, type ServiceEnvironment,
} from "../src/service.ts";
import { ServiceLog, reporter } from "../src/service-log.ts";
import { WakeMonitor, waitForPoll, type ServiceActivity } from "../src/service-activity.ts";
import { fakeServer, script, tempDir, until } from "./helpers.ts";
import { Proxy } from "../src/proxy.ts";
import { State, StorageError } from "../src/state.ts";
import { acquireLock, tryLock, LockHeldError } from "../src/lock.ts";
import { readToken } from "../src/token.ts";
import { runProcess, StillRunningError } from "../src/targets/process.ts";
import { serviceFailure, startupFailure } from "../src/service-run.ts";
import { parseConfig, routes } from "../src/config.ts";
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
  let loaded = false, loadedInfo = "";
  const calls: string[][] = [];
  const e: ServiceEnvironment = {
    home, uid, platform: "darwin", node: process.execPath, cli, cwd: home, path: bin,
    localDirectory: () => true,
    launchctl(args) {
      calls.push(args);
      if (args[0] === "print" && args[1] === `gui/${uid}`) return { ok: true, stdout: "" };
      if (args[0] === "print") return { ok: loaded, stdout: loaded ? loadedInfo : "" };
      if (args[0] === "bootstrap") {
        const manifest = readManifest(e);
        loadedInfo = `path = ${paths(home).plist}\nstate = running\nprogram = ${manifest.node}\narguments = {\n${programArguments(manifest, manifestPath(home, manifest)).join("\n")}\n}\n`;
        loaded = true;
      }
      if (args[0] === "bootout") loaded = false;
      return { ok: true, stdout: "" };
    },
  };
  return { home, tool, e, file, config, writeConfig, calls, state };
}

test("install reads the config file that a foreground run opens, through a link and ..", (t) => {
  const f = fixture(t); if (!f) return;
  const base = join(f.home, "base"); mkdirSync(join(base, "child"), { recursive: true, mode: 0o700 });
  symlinkSync(join(base, "child"), join(f.home, "link"));
  writeFileSync(join(base, "config.json"), readFileSync(f.file), { mode: 0o600 });
  writeFileSync(join(f.home, "config.json"), readFileSync(f.file), { mode: 0o600 });
  assert.equal(createManifest("link/../config.json", f.e).configPath, realpathSync(join(base, "config.json")));
});

test("service install/status/uninstall are idempotent, per-user and preserve event state", async (t) => {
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
  // Relative entries stay relative for programs running in their own cwd.
  assert.deepEqual(createManifest(file, { ...e, path: `${e.path}:./here:/opt/tools/bin` }).path, [e.path, "./here", "/opt/tools/bin"]);
  assert.ok(spec.includes("cli &lt;&amp;&gt;.js"));
  assert.ok(spec.includes("bin with &amp; &lt;spaces&gt;"));
  assert.ok(spec.includes("<key>RunAtLoad</key><true/>"));
  assert.ok(spec.includes("<key>KeepAlive</key><true/>"));
  assert.ok(spec.includes("<key>ThrottleInterval</key><integer>30</integer>"));
  assert.ok(spec.includes("<key>ExitTimeOut</key><integer>60</integer>"));
  assert.ok(launchctlTimeout(["bootout"]) > 60_000);
  assert.equal(launchctlTimeout(["print"]), 20_000);
  assert.ok(!spec.includes("TOKEN-MUST-NOT-COPY") && !spec.includes("SECRET-ARGUMENT"));
  const fileForManifest = manifestPath(home, manifest);
  const raw = readFileSync(fileForManifest, "utf8");
  assert.ok(!raw.includes("TOKEN-MUST-NOT-COPY") && !raw.includes("SECRET-ARGUMENT"));
  for (const item of [p.plist, fileForManifest]) assert.equal(statSync(item).mode & 0o777, 0o600);
  for (const item of [p.dir, state]) assert.equal(statSync(item).mode & 0o777, 0o700);
  assert.deepEqual(serviceStatus(e), { installed: true, loaded: true, running: true });
  assert.equal(installService(file, e).changed, false);
  assert.equal(calls.filter((c) => c[0] === "bootstrap").length, 1);
  assert.equal(calls.filter((c) => c[0] === "bootout").length, 0);
  assert.deepEqual(configuredService(manifest, { ...e, path: "/usr/bin:/bin" }).config.targets.a, {
    type: "command", command: [tool, "SECRET-ARGUMENT"], cwd: home,
    maxRunsPerHour: 20, batchSeconds: 2, maxBatch: 25, timeoutMinutes: 60, maxAttempts: 5,
  });
  assert.equal(configuredService(manifest, { ...e, path: "" }).config.servers.s!.tokenCommand![0], tool);
  if (process.platform === "darwin") {
    assert.match(execFileSync("/usr/bin/plutil", ["-lint", "--", p.plist], { encoding: "utf8" }), /OK/);
  }
  writeFileSync(join(state, "state.json"), "stored events", { mode: 0o600 });
  assert.equal(await uninstallService(e), true);
  assert.equal(existsSync(p.plist), false);
  assert.equal(existsSync(fileForManifest), false);
  assert.equal(readFileSync(join(state, "state.json"), "utf8"), "stored events");
  assert.equal(await uninstallService(e), false);
  assert.deepEqual(serviceStatus(e), { installed: false, loaded: false, running: false });
});

test("service refuses unsafe config, root and unmanaged agents; changes require repinning", async (t) => {
  const f = fixture(t);
  if (!f) return;
  const { e, file, home, config, writeConfig } = f;
  assert.throws(() => installService(file, { ...e, uid: 0 }), /do not use sudo/);
  assert.throws(() => serviceStatus({ ...e, platform: "linux" }), /macOS/);
  assert.throws(() => installService(file, { ...e, localDirectory: () => false }), /local filesystem/);
  chmodSync(file, 0o644);
  assert.throws(() => installService(file, e), /private/);
  chmodSync(file, 0o600);
  const p = paths(home);
  mkdirSync(dirname(p.plist), { recursive: true });
  writeFileSync(p.plist, "unmanaged", { mode: 0o600 });
  assert.throws(() => installService(file, e), /unmanaged/);
  await assert.rejects(uninstallService(e), /unmanaged/);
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

test("a modified plist or a different loaded job is never stopped or replaced", async (t) => {
  const f = fixture(t); if (!f) return; const { e, file, home, calls } = f;
  const p = paths(home); installService(file, e);
  const original = readFileSync(p.plist, "utf8");
  writeFileSync(p.plist, original.replace("<key>KeepAlive</key><true/>", "<key>KeepAlive</key><false/>"));
  assert.throws(() => installService(file, e), /unmanaged or modified/);
  await assert.rejects(uninstallService(e), /unmanaged or modified/);
  assert.equal(calls.filter((c) => c[0] === "bootout").length, 0);
  writeFileSync(p.plist, original);
  const call = e.launchctl;
  e.launchctl = (args) => args[0] === "print" && args[1]?.endsWith("/com.onesilo.mcp-event-proxy")
    ? { ok: true, stdout: "path = /someone/else.plist\nprogram = /bin/true\narguments = {\n/bin/true\n}\n" }
    : call(args);
  assert.throws(() => installService(file, e), /unmanaged or changed/);
  await assert.rejects(uninstallService(e), /unmanaged or changed/);
  assert.equal(calls.filter((c) => c[0] === "bootout").length, 0);
  assert.equal(readFileSync(p.plist, "utf8"), original);
});

test("an attested older plist template can be reinstalled or uninstalled", async (t) => {
  for (const reinstall of [true, false]) {
    const f = fixture(t); if (!f) return;
    const { e, home, file, calls } = f; const p = paths(home);
    const manifest = createManifest(file, e);
    // Simulate an earlier release's different template without hand editing a
    // live job: its own manifest attested to the bytes it originally rendered.
    const older = (f: string) => plist(manifest, f).replace("<key>ThrottleInterval</key><integer>30</integer>", "<key>ThrottleInterval</key><integer>45</integer>");
    const placeholder = "/placeholder-for-old-manifest.json";
    manifest.plistDigest = plistDigest(older(placeholder), placeholder);
    const oldFile = manifestPath(home, manifest), oldPlist = older(oldFile);
    mkdirSync(p.dir, { recursive: true, mode: 0o700 });
    mkdirSync(dirname(p.plist), { recursive: true, mode: 0o755 });
    writeFileSync(oldFile, manifestText(manifest), { mode: 0o600 });
    writeFileSync(p.plist, oldPlist, { mode: 0o600 });
    e.launchctl(["bootstrap", `gui/${e.uid}`, p.plist]); // mocked job only
    assert.deepEqual(serviceStatus(e), { installed: true, loaded: true, running: true });
    assert.deepEqual(readManifest(e), manifest);
    assert.notEqual(oldPlist, plist(manifest, oldFile));
    if (reinstall) {
      assert.equal(installService(file, e).changed, true);
      assert.equal(calls.filter((c) => c[0] === "bootout").length, 1);
      assert.equal(calls.filter((c) => c[0] === "bootstrap").length, 2);
      assert.equal(existsSync(oldFile), false);
      const current = readManifest(e), currentFile = manifestPath(home, current);
      assert.notEqual(currentFile, oldFile);
      assert.equal(readFileSync(p.plist, "utf8"), plist(current, currentFile));
      assert.equal(installService(file, e).changed, false);
    }
    assert.equal(await uninstallService(e), true);
    assert.equal(existsSync(oldFile), false);
    assert.equal(existsSync(p.plist), false);
    assert.deepEqual(serviceStatus(e), { installed: false, loaded: false, running: false });
  }
});

test("a pre-release manifest with the original exact template migrates on reinstall", async (t) => {
  const f = fixture(t); if (!f) return;
  const { e, home, file } = f; const p = paths(home);
  const old = createManifest(file, e); delete old.plistDigest;
  const oldFile = manifestPath(home, old);
  mkdirSync(p.dir, { recursive: true, mode: 0o700 });
  mkdirSync(dirname(p.plist), { recursive: true, mode: 0o755 });
  writeFileSync(oldFile, manifestText(old), { mode: 0o600 });
  writeFileSync(p.plist, plist(old, oldFile), { mode: 0o600 });
  e.launchctl(["bootstrap", `gui/${e.uid}`, p.plist]);
  assert.equal(serviceStatus(e).installed, true);
  assert.equal(installService(file, e).changed, true);
  assert.match(readManifest(e).plistDigest!, /^[a-f0-9]{64}$/);
  assert.equal(existsSync(oldFile), false);
  assert.equal(await uninstallService(e), true);
});

test("interrupted publication leaves the previous plist referring to its own generation", (t) => {
  const f = fixture(t); if (!f) return; const { e, file, home } = f;
  installService(file, e); const before = readManifest(e), original = manifestPath(home, before);
  const oldPlist = readFileSync(paths(home).plist, "utf8");
  e.path = "/new/folder:" + e.path;
  const after = createManifest(file, e), next = manifestPath(home, after);
  assert.notEqual(next, original);
  writeFileSync(next, manifestText(after), { mode: 0o600 }); // crash before plist publication
  assert.deepEqual(readManifest(e), before);
  assert.deepEqual(readManifest(e, next), after);
  assert.equal(readFileSync(paths(home).plist, "utf8"), oldPlist);
  assert.equal(installService(file, e).changed, true);
  assert.deepEqual(readManifest(e), after);
  assert.ok(readFileSync(paths(home).plist, "utf8").includes(next));
  assert.equal(existsSync(original), false);
});

test("reinstall resolving the same bare command differently requires explicit adoption", (t) => {
  const f = fixture(t); if (!f) return;
  const { e, file, home, calls } = f; installService(file, e);
  const another = join(home, "other-bin"); mkdirSync(another);
  writeFileSync(join(another, "agent"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  e.path = another + ":" + e.path;
  const previous = readManifest(e);
  assert.throws(() => installService(file, e), /--adopt/);
  assert.deepEqual(readManifest(e), previous);
  assert.equal(calls.filter((a) => a[0] === "bootout").length, 0);
  assert.equal(installService(file, e, true).changed, true);
  assert.ok(readManifest(e).pins.every((pin) => pin.executable === join(another, "agent")));
  const bootouts = calls.filter((a) => a[0] === "bootout").length;
  e.cwd = another;
  assert.throws(() => installService(file, e), /--adopt/);
  assert.equal(calls.filter((a) => a[0] === "bootout").length, bootouts);
});

test("service pins stable executable symlinks, validates upgrades and picks only the active Node", (t) => {
  const f = fixture(t);
  if (!f) return;
  const { e, file, home, tool } = f;
  // Use separate fake versioned programs; never touch the actual Node binary.
  const first = join(home, "agent-v1"), second = join(home, "agent-v2");
  writeFileSync(first, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  writeFileSync(second, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  rmSync(tool); symlinkSync(first, tool);
  const otherBin = join(home, "other-bin"); mkdirSync(otherBin);
  symlinkSync(first, join(otherBin, "node"));
  const stableNode = join(dirname(tool), "node");
  symlinkSync(realpathSync(process.execPath), stableNode);
  e.path = otherBin + ":" + e.path;
  const manifest = createManifest(file, e);
  assert.equal(manifest.node, stableNode);
  assert.equal(createManifest(file, { ...e, path: otherBin + ":" + dirname(process.execPath) + ":" + dirname(tool) }).node, process.execPath);
  assert.ok(manifest.pins.every((pin) => pin.executable === tool));
  rmSync(tool); symlinkSync(second, tool); rmSync(first);
  const { config } = configuredService(manifest, { ...e, path: "" });
  assert.equal(config.targets.a?.type === "command" && config.targets.a.command[0], tool);
  assert.equal(config.servers.s?.tokenCommand?.[0], tool);
  chmodSync(second, 0o600);
  assert.throws(() => configuredService(manifest, e), /EACCES|permission denied/i);
});

test("relative PATH and symlink-parent paths resolve as the filesystem sees them", (t) => {
  const f = fixture(t); if (!f) return; const { home, e, file } = f;
  const base = join(home, "base"), child = join(base, "child");
  mkdirSync(child, { recursive: true });
  const program = join(base, "runner");
  writeFileSync(program, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  writeFileSync(join(home, "runner"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  symlinkSync(child, join(home, "link"));
  for (const chosen of [resolveProgram("runner", home, "link/.."), resolveProgram("link/../runner", home, "")]) {
    assert.equal(chosen, home + "/link/../runner");
    assert.equal(realpathSync.native(chosen), program);
    assert.equal(statSync(chosen).ino, statSync(program).ino);
  }
  assert.equal(resolveProgram("runner", home, ""), home + "/runner");
  const old = join(home, "cli-v1"), next = join(home, "cli-v2"), stable = join(home, "cli-link");
  writeFileSync(old, ""); writeFileSync(next, ""); symlinkSync(old, stable);
  e.cli = stable; assert.equal(createManifest(file, e).cli, stable);
  rmSync(stable); symlinkSync(next, stable); rmSync(old);
  assert.equal(createManifest(file, e).cli, stable);
});

test("same-length config edit preserving mtime still reloads", async (t) => {
  const f = fixture(t); if (!f) return; const { e, file, calls } = f;
  const fixed = new Date(1_700_000_000_000);
  utimesSync(file, fixed, fixed); installService(file, e);
  const old = readManifest(e), st = statSync(file), text = readFileSync(file, "utf8");
  await new Promise((r) => setTimeout(r, 20));
  writeFileSync(file, text.replace("SECRET-ARGUMENT", "CHANGE-ARGUMENT")); utimesSync(file, fixed, fixed);
  assert.equal(statSync(file).mtimeMs, st.mtimeMs); assert.equal(statSync(file).size, st.size);
  assert.notEqual(createManifest(file, e).configStamp, old.configStamp);
  assert.equal(installService(file, e).changed, true);
  assert.equal(calls.filter((a) => a[0] === "bootout").length, 1);
});

test("a first install does not take over events a foreground token command read", (t) => {
  const f = fixture(t); if (!f) return; const { e, file, state, calls } = f;
  mkdirSync(state, { mode: 0o700 });
  writeFileSync(join(state, "state.json"), JSON.stringify({ version: 2, subscriptions: { private: { fingerprint: "f", cursor: "c", seen: [] } }, queue: [], dead: [], sessions: {}, runs: {} }), { mode: 0o600 });
  assert.throws(() => installService(file, e), /--adopt/);
  assert.equal(calls.some((c) => c[0] === "bootstrap"), false);
  assert.equal(installService(file, e, true).changed, true);
  assert.equal(installService(file, e).changed, false);
});

test("a first install with a token command waits for a foreground run that has saved nothing yet", (t) => {
  const f = fixture(t); if (!f) return; const { e, file, state, home } = f;
  mkdirSync(state, { mode: 0o700 });
  const release = acquireLock(state);
  try {
    assert.throws(() => installService(file, e), /Stop it, then run service install again/);
    assert.equal(existsSync(paths(home).plist), false);
    assert.equal(existsSync(join(state, "service-pins.json")), false);
  } finally { release(); }
  assert.equal(installService(file, e).changed, true);
  acquireLock(state)(); // free again for the service itself
});

test("adding a token command waits for the lock that only a stopped service gives back", (t) => {
  const f = fixture(t); if (!f) return; const { e, file, state, config, writeConfig } = f;
  installService(file, e);
  (config.servers as Record<string, object>).s2 = { url: "https://two.test/mcp", tokenCommand: ["agent"] };
  config.subscriptions.push({ id: "second", server: "s2", event: "custom", target: "a" }); writeConfig();
  const approved = () => readFileSync(join(state, "service-pins.json"), "utf8").includes("s2");
  // The service is loaded but waits to restart, and a foreground run holds the lock.
  let release = acquireLock(state);
  try { assert.throws(() => installService(file, e), /Stop it, then run service install again/); assert.equal(approved(), false); } finally { release(); }
  assert.equal(installService(file, e).changed, true); assert.equal(approved(), true);

  // The service holds it, and lets go when it is stopped.
  (config.servers as Record<string, object>).s3 = { url: "https://three.test/mcp", tokenCommand: ["agent"] }; writeConfig();
  release = acquireLock(state); const launchctl = e.launchctl;
  e.launchctl = (args) => { if (args[0] === "bootout") release(); return launchctl(args); };
  assert.equal(installService(file, e).changed, true);
});

test("a first install over state of other subscriptions needs no adoption", (t) => {
  const f = fixture(t); if (!f) return; const { e, file, state } = f;
  mkdirSync(state, { mode: 0o700 });
  writeFileSync(join(state, "state.json"), JSON.stringify({ version: 2, subscriptions: { other: { fingerprint: "f", cursor: "c", seen: [] } }, queue: [], dead: [], sessions: {}, runs: {} }), { mode: 0o600 });
  assert.equal(installService(file, e).changed, true);
});

test("uninstall retains approved pins and the next install requires adoption", async (t) => {
  const f = fixture(t); if (!f) return; const { e, file, home, state } = f;
  installService(file, e);
  assert.equal(await uninstallService(e), true);
  assert.ok(existsSync(join(state, "service-pins.json")));
  const alternate = join(home, "alternate"); mkdirSync(alternate);
  writeFileSync(join(alternate, "agent"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  e.path = alternate + ":" + e.path;
  assert.throws(() => installService(file, e), /--adopt/);
  assert.equal(installService(file, e, true).changed, true);
  assert.ok(readManifest(e).pins.every((p) => p.executable === join(alternate, "agent")));
  assert.equal(await uninstallService(e), true);
});

test("uninstall stops recorded leftover work and refuses to report success while the state is locked", async (t) => {
  const f = fixture(t); if (!f) return; const { e, file, home, state } = f;
  installService(file, e);
  const lock = acquireLock(state);
  try { await assert.rejects(uninstallService(e), /already running/); }
  finally { lock(); }
  assert.ok(existsSync(paths(home).plist), "installation retained when cleanup was not proven");
  mkdirSync(join(state, "runs"), { mode: 0o700 }); writeFileSync(join(state, "other.pid"), "not ours");
  const pidFile = join(state, "runs", "old.pid"), started = join(home, "started");
  const command = script(home, "leftover", `require("fs").writeFileSync(${JSON.stringify(started)},"x");setInterval(()=>{},1000)`);
  const stop = new AbortController();
  const run = runProcess(command, [], { cwd: home, pidFile, signal: stop.signal, input: "" });
  run.catch(() => {}); t.after(async () => { stop.abort(); await run.catch(() => {}); });
  await until(() => existsSync(started), "synthetic leftover started");
  const { pid } = JSON.parse(readFileSync(pidFile, "utf8"));
  writeFileSync(pidFile + ".prompt", "private old prompt", { mode: 0o600 });
  assert.equal(await uninstallService(e), true);
  await run;
  assert.throws(() => process.kill(pid, 0), /ESRCH/);
  assert.equal(existsSync(pidFile), false); assert.equal(existsSync(pidFile + ".prompt"), false);
  assert.equal(readFileSync(join(state, "other.pid"), "utf8"), "not ours");
  assert.equal(existsSync(paths(home).plist), false);
});

test("install waits for launchd to unload, and refuses replacing files on a stuck or uncertain job", async (t) => {
  const f = fixture(t);
  if (!f) return;
  const { e, file, home, config, writeConfig } = f;
  const p = paths(home);
  assert.equal(installService(file, e).changed, true);
  const actualLaunchctl = e.launchctl;
  let checksRemaining = 3, waits = 0, bootedOut = false, neverStops = false, unknown = false;
  e.wait = (ms) => { assert.equal(ms, 250); waits++; };
  e.launchctl = (args) => {
    if (args[0] === "bootout") { bootedOut = true; return actualLaunchctl(args); }
    if (args[0] === "print" && args[1]?.endsWith("/com.onesilo.mcp-event-proxy") && bootedOut) {
      if (unknown) return { ok: false, stdout: "", uncertain: true };
      if (neverStops || checksRemaining-- > 0) return { ok: true, stdout: "state = stopping" };
      const stopped = actualLaunchctl(args);
      assert.equal(stopped.ok, false);
      bootedOut = false;
      return stopped;
    }
    if (args[0] === "bootstrap") assert.equal(bootedOut, false);
    return actualLaunchctl(args);
  };
  config.targets.a.command.push("changed");
  writeConfig();
  assert.equal(installService(file, e).changed, true);
  assert.equal(waits, 3);
  const activeFile = manifestPath(home, readManifest(e));
  const manifest = readFileSync(activeFile, "utf8"), spec = readFileSync(p.plist, "utf8");
  config.targets.a.command.push("another-change");
  writeConfig();
  neverStops = true;
  assert.throws(() => installService(file, e), /still loaded/);
  assert.equal(waits, 3 + 65_000 / 250, "bounded polling attempts");
  assert.equal(readFileSync(activeFile, "utf8"), manifest);
  assert.equal(readFileSync(p.plist, "utf8"), spec);
  unknown = true;
  await assert.rejects(uninstallService(e), /determine service status/);
  assert.equal(readFileSync(activeFile, "utf8"), manifest);
  assert.equal(readFileSync(p.plist, "utf8"), spec);
});

test("token-command credential variables trigger an install warning without copying them", (t) => {
  const f = fixture(t);
  if (!f) return;
  const { e, file, home, config } = f;
  writeFileSync(file, JSON.stringify({ ...config, servers: { s: { ...config.servers.s, tokenCommandEnv: ["VAULT_KEY"] } } }));
  const install = installService(file, e);
  assert.equal(install.environmentWarning, true);
  const p = paths(home);
  assert.doesNotMatch(readFileSync(p.plist, "utf8"), /VAULT_KEY/);
  assert.doesNotMatch(readFileSync(manifestPath(home, readManifest(e)), "utf8"), /VAULT_KEY/);
  const configured = configuredService(readManifest(e), e);
  assert.deepEqual(configured.config.servers.s?.tokenCommandEnv, ["VAULT_KEY"]);
  assert.deepEqual(routes(configured.written), routes(parseConfig(JSON.parse(readFileSync(file, "utf8")))));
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
  assert.deepEqual(noticed, ["poll-unauthorized", "dead-events", "subscription-stopped"]);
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

test("a wake aborts an in-flight poll and immediately retries without counting a failure", async (t) => {
  const dir = tempDir(t); let now = 0, polls = 0, aborted = false;
  const config = parseConfig({ stateDir: dir, servers: { s: { url: "https://example.test/mcp" } }, targets: { c: { type: "command", command: ["true"] } }, subscriptions: [{ id: "a", server: "s", event: "n", target: "c" }] });
  const wake = new WakeMonitor(() => now), stop = new AbortController(), activity: ServiceActivity[] = [];
  const state = new State(join(dir, "state.json"));
  const run = new Proxy({ config, state, log() {}, pollWake: wake, activity: (a) => activity.push(a),
    client: () => ({ async poll(_p: unknown, signal: AbortSignal) {
      if (++polls === 1) await new Promise((_r, reject) => signal.addEventListener("abort", () => { aborted = true; reject(signal.reason); }, { once: true }));
      return { events: [], cursor: "c", truncated: false, hasMore: false, nextPollMs: 120_000 };
    } }) as unknown as McpClient, target: () => ({ async run() { return {}; } }) }).run(stop.signal);
  t.after(async () => { stop.abort(); await run; });
  await until(() => polls === 1, "poll in flight");
  now += 60_000; wake.tick();
  await until(() => polls === 2 && state.snapshot().subscriptions.a?.cursor === "c", "poll retried after wake");
  assert.equal(aborted, true); assert.ok(!activity.some((a) => a.kind === "poll-failed"));
  stop.abort(); await run;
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

test("resolved service executables use the same route as foreground and keep its waiting work", async (t) => {
  const f = fixture(t);
  if (!f) return;
  const manifest = createManifest(f.file, f.e);
  const { config, written } = configuredService(manifest, { ...f.e, path: "/usr/bin:/bin" });
  const raw = parseConfig(f.config);
  const foreground = routes(raw);
  assert.deepEqual(routes(written), foreground); // before absolute execution paths
  assert.notDeepEqual(routes(config), foreground); // target and token programs were pinned
  const state = new State(join(config.stateDir, "state.json"));
  const route = foreground.get("private")!;
  state.subscription("private", route.source);
  state.recordPoll("private", route, {
    events: [{ eventId: "waiting", name: "custom" }],
    cursor: "c", truncated: false,
  });
  const stop = new AbortController();
  const ran: string[] = [];
  // Use the same core local-disk lock for either invocation.
  const release = acquireLock(config.stateDir);
  t.after(release);
  assert.throws(() => acquireLock(config.stateDir), /already running/);
  const run = new Proxy({
    config, state, routeConfig: written,
    client: () => ({
      async poll() { return { events: [], cursor: "c", truncated: false, hasMore: false, nextPollMs: 120_000 }; },
    }) as unknown as McpClient,
    target: () => ({ async run(events) { ran.push(...events.map((item) => item.event.eventId)); return {}; } }),
    log() {},
  }).run(stop.signal);
  t.after(async () => { stop.abort(); await run; });
  await until(() => ran.includes("waiting") && state.snapshot().queue.length === 0, "service delivered foreground work");
  assert.deepEqual(ran, ["waiting"]);
  assert.equal(state.snapshot().dead.length, 0);
  stop.abort();
  await run;
});

test("configuration quarantine notifies and leaves the original event set aside", async (t) => {
  const dir = tempDir(t);
  const parse = (url: string) => parseConfig({
    stateDir: dir, servers: { s: { url } },
    targets: { a: { type: "command", command: ["true"], batchSeconds: 0 } },
    subscriptions: [{ id: "s", server: "s", event: "changed", target: "a" }],
  });
  const config = parse("https://new.test");
  const state = new State(join(dir, "state.json"));
  const prior = routes(parse("https://old.test")).get("s")!;
  state.subscription("s", prior.source);
  state.recordPoll("s", prior, { events: [{ eventId: "old", name: "changed", data: "PRIVATE OLD MESSAGE" }], cursor: "1", truncated: false });
  const log = join(dir, "service.log");
  const notices: string[] = [];
  const stop = new AbortController();
  const run = new Proxy({
    config, state, activity: reporter(new ServiceLog(log, process.getuid?.() ?? 1), (kind) => notices.push(kind)),
    client: () => ({
      async poll() { return { events: [], cursor: "2", truncated: false, hasMore: false, nextPollMs: 120_000 }; },
    }) as unknown as McpClient,
    target: () => ({ async run() { assert.fail("quarantined event must not execute"); } }),
    log() {},
  }).run(stop.signal);
  t.after(async () => { stop.abort(); await run; });
  await until(() => notices.includes("dead-events"), "quarantine notice");
  assert.equal(state.snapshot().dead[0]!.event.eventId, "old");
  assert.doesNotMatch(readFileSync(log, "utf8"), /PRIVATE OLD MESSAGE/);
  stop.abort();
  await run;
});

test("fatal storage and process uncertainty are safely logged and notified, throttled across restarts", (t) => {
  const dir = tempDir(t);
  chmodSync(dir, 0o700);
  const log = join(dir, "service.log");
  const uid = process.getuid?.() ?? 1;
  const notices: string[] = [];
  const make = () => reporter(new ServiceLog(log, uid), (kind) => notices.push(kind));
  make()(serviceFailure(new StillRunningError("PRIVATE PID FILE AND EVENT")));
  make()(serviceFailure(new StorageError("PRIVATE FILE ERROR")));
  assert.deepEqual(notices, ["service-blocked"], "restart notice is throttled");
  const old = new Date(Date.now() - 61 * 60_000);
  utimesSync(log + ".blocked", old, old);
  make()(serviceFailure(new StorageError("PRIVATE FILE ERROR")));
  assert.deepEqual(notices, ["service-blocked", "service-blocked"]);
  const text = readFileSync(log, "utf8");
  assert.doesNotMatch(text, /PRIVATE/);
  assert.match(text, /"reason":"process"/);
  assert.match(text, /"reason":"storage"/);
  assert.ok(notificationArguments("service-blocked")[1]!.includes("protect pending events"));
});

test("startup/runtime service failures and refused credentials notify independently, throttled across restarts", (t) => {
  const dir = tempDir(t);
  chmodSync(dir, 0o700);
  const file = join(dir, "service.log"), uid = process.getuid?.() ?? 1;
  const noticed: string[] = [];
  const make = () => reporter(new ServiceLog(file, uid), (kind) => noticed.push(kind));
  make()(serviceFailure(new Error("PRIVATE CONFIG OR ERROR")));
  make()({ kind: "poll-failed", unauthorized: true, message: "PRIVATE TOKEN" } as ServiceActivity);
  make()(serviceFailure(new Error("PRIVATE ERROR")));
  make()({ kind: "poll-failed", unauthorized: true });
  make()({ kind: "poll-failed", unauthorized: false });
  assert.deepEqual(noticed, ["service-failed", "poll-unauthorized"]);
  const old = new Date(Date.now() - 61 * 60_000);
  utimesSync(file + ".failed", old, old);
  utimesSync(file + ".unauthorized", old, old);
  make()({ kind: "service-failed" });
  make()({ kind: "poll-failed", unauthorized: true });
  assert.deepEqual(noticed, ["service-failed", "poll-unauthorized", "service-failed", "poll-unauthorized"]);
  assert.match(notificationArguments("service-failed")[1]!, /service status/);
  assert.match(notificationArguments("poll-unauthorized")[1]!, /Sign in again .* or check its token/);
  assert.doesNotMatch(readFileSync(file, "utf8"), /PRIVATE/);
  assert.equal(statSync(file + ".failed").mode & 0o777, 0o600);
  assert.equal(statSync(file + ".unauthorized").mode & 0o777, 0o600);
});

test("startup configuration, lock contention and stopped-subscription notices are fixed and throttled across restarts", (t) => {
  const dir = tempDir(t), uid = process.getuid?.() ?? 1, file = join(dir, "service.log");
  chmodSync(dir, 0o700);
  const notices: string[] = [];
  const make = () => reporter(new ServiceLog(file, uid), (kind) => notices.push(kind));
  for (let i = 0; i < 2; i++) {
    make()(startupFailure("config", new Error("PRIVATE CONFIG PATH")));
    make()(startupFailure("lock", new LockHeldError("PRIVATE STATE PATH")));
    make()({ kind: "subscription-stopped" });
  }
  assert.deepEqual(notices, ["service-config-failed", "service-lock-held", "subscription-stopped"]);
  assert.doesNotMatch(readFileSync(file, "utf8"), /PRIVATE/);
  assert.match(notificationArguments("service-config-failed")[1]!, /service install/);
  assert.match(notificationArguments("service-lock-held")[1]!, /Stop the foreground proxy/);
});

test("management lock refuses nonlocal storage even with local event state", (t) => {
  const f = fixture(t); if (!f) return;
  assert.throws(() => installService(f.file, { ...f.e, localDirectory: (p) => p !== paths(f.home).dir }), /management lock requires a local/);
  assert.equal(f.calls.some((a) => a[0] === "bootstrap"), false);
});

test("local filesystem check accepts an isolated Mac directory", { skip: process.platform !== "darwin" }, (t) => {
  // No launchctl or installation: only df in an isolated local temp directory.
  assert.equal(serviceEnvironment().localDirectory(tempDir(t)), true);
});

test("the real service uses the OAuth sign-in, and starts over when it changes", { skip: process.platform !== "darwin" }, async (t) => {
  const f = fixture(t);
  if (!f) return;
  const { e, home, file, state, config } = f;
  const seen: (string | undefined)[] = [];
  const server = await fakeServer(t, (rpc) => {
    seen.push(rpc.headers.authorization);
    return { result: { events: [{ eventId: `e${seen.length}`, name: "custom" }], cursor: "c", nextPollMs: 1 } };
  });
  writeFileSync(file, JSON.stringify({
    ...config, servers: { s: { url: server.url, auth: "oauth" } }, targets: { a: { ...config.targets.a, batchSeconds: 3600 } },
  }), { mode: 0o600 });
  mkdirSync(join(state, "auth"), { recursive: true, mode: 0o700 });
  const signIn = (id: string) => writeFileSync(join(state, "auth", "s.json"), JSON.stringify({ version: 1, signIn: id, serverUrl: server.url, accessToken: `token-${id}` }), { mode: 0o600 });
  signIn("one");
  const p = paths(home);
  e.cli = new URL("../src/cli.ts", import.meta.url).pathname;
  installService(file, e); // mocked launchctl; real service entry uses its immutable manifest.
  const generation = manifestPath(home, readManifest(e));
  const service = spawn(process.execPath, [e.cli, "service-run", "--manifest", generation], { env: { ...process.env, HOME: home }, stdio: "ignore" });
  t.after(() => service.kill("SIGKILL"));
  const exited = new Promise((done) => service.once("exit", done));
  const queue = () => existsSync(join(state, "state.json")) ? JSON.parse(readFileSync(join(state, "state.json"), "utf8")).queue : [];
  await until(() => queue().length > 0, "the first event is saved");
  signIn("two");
  assert.equal(await Promise.race([exited, new Promise((r) => { setTimeout(r, 15_000, "still running").unref(); })]), 0);
  assert.ok(seen.every((token) => token === "Bearer token-one"));
  const log = readFileSync(p.log, "utf8");
  assert.match(log, /service-stopped/); assert.doesNotMatch(log, /service-failed|token-/);
});

test("only launchctl's own answer for a missing job counts as missing", { skip: process.platform !== "darwin" }, () => {
  const e = serviceEnvironment(); // only looks up names that do not exist
  assert.deepEqual(e.launchctl(["print", "system/com.example.none-such"]), { ok: false, stdout: "", uncertain: false });
  assert.equal(e.launchctl(["print", "gui/99999/com.example.none-such"]).uncertain, true);
});

test("one install or uninstall at a time, and a manifest that is a pipe is refused at once", async (t) => {
  const f = fixture(t); if (!f) return; const p = paths(f.home); mkdirSync(p.dir, { recursive: true, mode: 0o700 });
  const release = tryLock(p.dir, "manage.lock")!;
  assert.throws(() => installService(f.file, f.e), /Another service/); await assert.rejects(uninstallService(f.e), /Another service/);
  release(); assert.equal(f.calls.some((c) => c[0] === "bootstrap"), false); assert.equal(installService(f.file, f.e).changed, true);
  const generation = manifestPath(f.home, readManifest(f.e));
  rmSync(generation); execFileSync("mkfifo", ["-m", "600", generation]);
  // In another process, because a blocked open would hang the tests too.
  const read = `import("${new URL("../src/service.ts", import.meta.url).href}").then((s) => s.readManifest({ home: ${JSON.stringify(f.home)}, uid: ${f.e.uid}, platform: "darwin" }, ${JSON.stringify(generation)}))`;
  assert.throws(() => execFileSync(process.execPath, ["-e", read], { timeout: 5000, stdio: "pipe" }), (err: any) => err.status === 1 && /private and owned/.test(String(err.stderr)));
});

test("the service looks for programs, state and token files where the shell did", async (t) => {
  const f = fixture(t); if (!f) return; const { e, home, file, config } = f;
  writeFileSync(join(home, "token.txt"), "from-a-file", { mode: 0o600 });
  config.servers.s.tokenCommand = ["/bin/cat", "token.txt"]; f.writeConfig();
  assert.equal(createManifest(file, e).stateHome, join(home, ".local", "state"));
  e.path = `/first/bin:${e.path}`; e.stateHome = "/some/state"; installService(file, e);
  const spec = readFileSync(paths(home).plist, "utf8"); const path = /<key>PATH<\/key><string>([^<]*)/.exec(spec)![1]!.split(":");
  assert.equal(path[0], "/first/bin"); assert.ok(path.indexOf("/bin") > 1, "the folder of a pinned program comes after the person's own");
  assert.ok(spec.includes("<key>XDG_STATE_HOME</key><string>/some/state</string>")); assert.ok(spec.includes(`<key>MCP_EVENT_PROXY_CONFIG</key><string>${file}</string>`));
  const configured = configuredService(readManifest(e), { ...e, cwd: "/" }).config;
  assert.equal(await readToken("s", configured.servers.s!, configured.stateDir), "from-a-file");
});

test("a failing service whose folder cannot be used gives one notice, not one per restart", (t) => {
  const dir = tempDir(t); const spareDir = tempDir(t); chmodSync(dir, 0o777); chmodSync(spareDir, 0o700); const uid = process.getuid?.() ?? 1; const notices: string[] = [];
  const start = (spare?: ServiceLog) => reporter(new ServiceLog(join(dir, "service.log"), uid), (kind) => notices.push(kind), spare)({ kind: "service-failed" });
  start(); assert.deepEqual(notices, []);
  for (let i = 0; i < 3; i++) start(new ServiceLog(join(spareDir, "service.log"), uid));
  assert.deepEqual(notices, ["service-failed"]);
});

test("a server that was removed and comes back still needs adoption for another program", (t) => {
  const f = fixture(t); if (!f) return; const { config, writeConfig, file, e, home } = f; const servers = config.servers as any;
  servers.other = { url: "https://other.test/mcp", tokenCommand: ["agent", "x"] }; writeConfig(); installService(file, e);
  const { other } = servers; delete servers.other; writeConfig(); assert.equal(installService(file, e).changed, true);
  const second = join(home, "second"); mkdirSync(second, { mode: 0o700 }); writeFileSync(join(second, "agent"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const first = e.path; e.path = second; servers.other = other;
  config.servers.s.tokenCommand[0] = config.targets.a.command[0] = join(first, "agent"); // these do not change
  writeConfig(); assert.throws(() => installService(file, e), /--adopt/);
  assert.equal(installService(file, e, true).changed, true);
});
