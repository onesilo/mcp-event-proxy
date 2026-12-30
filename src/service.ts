import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  accessSync, closeSync, constants, fsyncSync, fstatSync, lstatSync, mkdirSync,
  openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import type { Config } from "./config.ts";
import { parseConfig, routes } from "./config.ts";
import type { Route } from "./types.ts";

export const SERVICE_LABEL = "com.onesilo.mcp-event-proxy";
const LAUNCHCTL = "/bin/launchctl";

interface Pin {
  kind: "target" | "token";
  name: string;
  configured: string;
  cwd: string;
  executable: string;
}

export interface Manifest {
  version: 1;
  configPath: string;
  configStamp: string;
  stateDir: string;
  node: string;
  cli: string;
  pins: Pin[];
}

export interface ServiceEnvironment {
  home: string;
  uid: number;
  platform: string;
  node: string;
  cli: string;
  path: string;
  cwd: string;
  launchctl(args: string[]): { ok: boolean; stdout: string };
  localDirectory(dir: string): boolean;
}

export function serviceEnvironment(): ServiceEnvironment {
  return {
    home: homedir(), uid: process.getuid?.() ?? -1, platform: process.platform,
    node: process.execPath, cli: process.argv[1] ?? "", path: process.env.PATH ?? "", cwd: process.cwd(),
    localDirectory(dir) {
      // df -l reports only local mounts. A header without a filesystem row,
      // an error, or uncertainty all refuse the SQLite state lock.
      try {
        const checked = spawnSync("/bin/df", ["-l", "-P", dir], {
          encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5_000,
        });
        // Apple's df can emit a sysctl warning and continue without a VFS
        // filter, so a successful exit alone is not a locality proof.
        return checked.status === 0 && !checked.stderr?.trim()
          && (checked.stdout?.trim().split(/\r?\n/).length ?? 0) >= 2;
      } catch { return false; }
    },
    launchctl(args) {
      try {
        // Domain existence does not need its (potentially large) job inventory.
        const domain = args[0] === "print" && /^gui\/\d+$/.test(args[1] ?? "");
        const stdout = execFileSync(LAUNCHCTL, args, {
          encoding: "utf8", stdio: ["ignore", domain ? "ignore" : "pipe", "ignore"], timeout: 20_000,
        });
        return { ok: true, stdout: stdout ?? "" };
      } catch { return { ok: false, stdout: "" }; }
    },
  };
}

export function paths(home: string) {
  const dir = join(home, "Library", "Application Support", "mcp-event-proxy");
  return {
    dir, manifest: join(dir, "service.json"), log: join(dir, "service.log"),
    plist: join(home, "Library", "LaunchAgents", SERVICE_LABEL + ".plist"),
  };
}

function checkPlatform(e: ServiceEnvironment): void {
  if (e.platform !== "darwin" || !Number.isInteger(e.uid) || e.uid <= 0) {
    throw new Error("Service commands require a signed-in macOS user (do not use sudo).");
  }
}

function checkGui(e: ServiceEnvironment): void {
  checkPlatform(e);
  if (!e.launchctl(["print", `gui/${e.uid}`]).ok) throw new Error("No signed-in macOS GUI session.");
}

function serviceId(e: ServiceEnvironment): string { return `gui/${e.uid}/${SERVICE_LABEL}`; }

function optionalStat(file: string) {
  try { return lstatSync(file); }
  catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw err; }
}

/** Do not follow a symlink or use a file belonging to another user. */
export function ownedFile(file: string, uid: number, privateFile = true) {
  const st = optionalStat(file);
  if (!st?.isFile() || st.uid !== uid || (st.mode & (privateFile ? 0o077 : 0o022)) !== 0) {
    throw new Error("Service files must be regular, owned by you and privately permissioned.");
  }
  return st;
}

export function ensureDirectory(dir: string, uid: number, privateDir = true): void {
  mkdirSync(dir, { recursive: true, mode: privateDir ? 0o700 : 0o755 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== uid || (st.mode & (privateDir ? 0o077 : 0o022)) !== 0) {
    throw new Error("Service directories must be owned by you and not writable by other users.");
  }
}

function ensureLocalState(dir: string, e: ServiceEnvironment): void {
  ensureDirectory(dir, e.uid);
  if (!e.localDirectory(dir)) {
    throw new Error("The background service requires a private state directory on a local filesystem.");
  }
}

function writePrivate(file: string, body: string, uid: number): void {
  if (optionalStat(file)) ownedFile(file, uid);
  const tmp = `${file}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    writeFileSync(fd, body, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, file);
  } finally {
    if (fd !== undefined) closeSync(fd);
    rmSync(tmp, { force: true });
  }
}

function readPrivate(file: string, uid: number): string {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== uid || (st.mode & 0o077) !== 0) {
      throw new Error("Service files must be private and owned by you.");
    }
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}

function executable(file: string): string {
  const real = realpathSync(file);
  if (!statSync(real).isFile()) throw new Error("Not an executable file.");
  accessSync(real, constants.X_OK);
  return real;
}

/** Resolve the executable, not command arguments, while the installer has its normal PATH. */
export function resolveProgram(program: string, cwd: string, path: string): string {
  if (program.includes("/")) return executable(resolve(cwd, program));
  for (const dir of path.split(delimiter)) {
    if (!isAbsolute(dir)) continue; // never search an implicit working directory
    try { return executable(join(dir, program)); } catch { /* next PATH entry */ }
  }
  throw new Error("A configured program could not be resolved. Install it or use its absolute path.");
}

function pinCommands(config: Config, e: ServiceEnvironment): Pin[] {
  const pins: Pin[] = [];
  for (const [name, target] of Object.entries(config.targets)) {
    if (target.type === "webhook") continue;
    const configured = target.type === "claude" ? target.command : target.command[0]!;
    pins.push({ kind: "target", name, configured, cwd: target.cwd, executable: resolveProgram(configured, target.cwd, e.path) });
  }
  for (const [name, server] of Object.entries(config.servers)) {
    if (server.tokenCommand) {
      const configured = server.tokenCommand[0]!;
      pins.push({ kind: "token", name, configured, cwd: e.cwd, executable: resolveProgram(configured, e.cwd, e.path) });
    }
  }
  return pins;
}

function loadPrivateConfig(file: string, e: ServiceEnvironment): Config {
  ownedFile(file, e.uid);
  // Config is intentionally not copied: this just validates the user's existing file.
  return parseConfig(JSON.parse(readPrivate(file, e.uid)));
}

export function createManifest(configFile: string, e: ServiceEnvironment): Manifest {
  checkPlatform(e);
  const configPath = realpathSync(resolve(e.cwd, configFile));
  const config = loadPrivateConfig(configPath, e);
  const st = ownedFile(configPath, e.uid);
  const cli = realpathSync(e.cli);
  if (!statSync(cli).isFile()) throw new Error("Install the built CLI before installing the service.");
  ensureLocalState(config.stateDir, e);
  return {
    version: 1, configPath, configStamp: `${st.ino}:${st.size}:${st.mtimeMs}`, stateDir: config.stateDir,
    node: executable(e.node), cli, pins: pinCommands(config, e),
  };
}

/** A modified executable requires another explicit install; no PATH fallback in the daemon. */
export function configuredService(manifest: Manifest, e: ServiceEnvironment): { config: Config; routeMap: Map<string, Route> } {
  checkPlatform(e);
  if (manifest.version !== 1 || !isAbsolute(manifest.configPath) || !Array.isArray(manifest.pins)) {
    throw new Error("Invalid service manifest. Reinstall the service.");
  }
  const config = loadPrivateConfig(manifest.configPath, e);
  // Route identity must be identical to a foreground run of the same written
  // config. Resolving PATH is an execution detail, not a change of destination.
  const routeMap = routes(config);
  if (config.stateDir !== manifest.stateDir) throw new Error("State directory changed. Reinstall the service.");
  ensureLocalState(config.stateDir, e);
  for (const name of ["state.json", "lock.db"]) {
    const stateFile = join(config.stateDir, name);
    if (optionalStat(stateFile)) ownedFile(stateFile, e.uid);
  }
  const expected = new Map<string, Pin>();
  for (const pin of manifest.pins) expected.set(JSON.stringify([pin.kind, pin.name]), pin);
  function use(kind: Pin["kind"], name: string, configured: string, cwd?: string): string {
    const key = JSON.stringify([kind, name]);
    const pin = expected.get(key);
    if (!pin || pin.configured !== configured || (cwd !== undefined && pin.cwd !== cwd) || !isAbsolute(pin.executable) || executable(pin.executable) !== pin.executable) {
      throw new Error("Configured program changed. Reinstall the service.");
    }
    expected.delete(key);
    return pin.executable;
  }
  for (const [name, target] of Object.entries(config.targets)) {
    if (target.type === "claude") target.command = use("target", name, target.command, target.cwd);
    if (target.type === "command") target.command[0] = use("target", name, target.command[0]!, target.cwd);
  }
  for (const [name, server] of Object.entries(config.servers)) {
    if (server.tokenCommand) server.tokenCommand[0] = use("token", name, server.tokenCommand[0]!);
  }
  if (expected.size) throw new Error("Configured programs changed. Reinstall the service.");
  return { config, routeMap };
}

function xml(text: string): string {
  if (/[\x00-\x1f]/u.test(text)) throw new Error("A service path contains a control character.");
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}

export function plist(manifest: Manifest): string {
  const args = [manifest.node, manifest.cli, "service-run"].map((s) => `    <string>${xml(s)}</string>`).join("\n");
  const path = [...new Set([dirname(manifest.node), ...manifest.pins.map((p) => dirname(p.executable)), "/usr/bin", "/bin", "/usr/sbin", "/sbin"])].join(delimiter);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${SERVICE_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>${xml(path)}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>/dev/null</string>
  <key>StandardErrorPath</key><string>/dev/null</string>
  <key>Umask</key><integer>63</integer>
</dict>
</plist>
`;
}

export function readManifest(e: ServiceEnvironment): Manifest {
  checkPlatform(e);
  const p = paths(e.home);
  ensureDirectory(p.dir, e.uid);
  return JSON.parse(readPrivate(p.manifest, e.uid)) as Manifest;
}

function bootout(e: ServiceEnvironment): void {
  const id = serviceId(e);
  if (e.launchctl(["print", id]).ok && !e.launchctl(["bootout", id]).ok) {
    throw new Error("Could not stop the service. No installation files were removed.");
  }
  if (e.launchctl(["print", id]).ok) throw new Error("The service is still loaded.");
}

export function installService(configFile: string, e = serviceEnvironment()): { changed: boolean; environmentWarning: boolean } {
  checkGui(e);
  const manifest = createManifest(configFile, e);
  const { config } = configuredService(manifest, e);
  const environmentWarning = Object.values(config.servers).some((s) => !!s.tokenEnv)
    || Object.values(config.targets).some((t) => t.type === "webhook" && !!t.secretEnv);
  const p = paths(e.home);
  ensureDirectory(p.dir, e.uid);
  ensureDirectory(dirname(p.plist), e.uid, false);
  const existing = optionalStat(p.manifest);
  if ((!existing && optionalStat(p.plist)) || (!existing && e.launchctl(["print", serviceId(e)]).ok)) {
    throw new Error("An unmanaged LaunchAgent with this label exists; refusing to replace it.");
  }
  const data = JSON.stringify(manifest, null, 2) + "\n";
  const spec = plist(manifest);
  const same = existing && optionalStat(p.plist) &&
    readPrivate(p.manifest, e.uid) === data && readPrivate(p.plist, e.uid) === spec;
  if (same && e.launchctl(["print", serviceId(e)]).ok) return { changed: false, environmentWarning };
  if (existing) {
    ownedFile(p.manifest, e.uid);
    if (optionalStat(p.plist)) ownedFile(p.plist, e.uid);
    bootout(e);
  }
  writePrivate(p.manifest, data, e.uid);
  writePrivate(p.plist, spec, e.uid);
  if (!e.launchctl(["bootstrap", `gui/${e.uid}`, p.plist]).ok) {
    throw new Error("Could not load the service. Files kept; retry service install.");
  }
  return { changed: true, environmentWarning };
}

export function uninstallService(e = serviceEnvironment()): boolean {
  checkGui(e);
  const p = paths(e.home);
  if (!optionalStat(p.manifest)) {
    if (optionalStat(p.plist) || e.launchctl(["print", serviceId(e)]).ok) {
      throw new Error("An unmanaged LaunchAgent exists; refusing to remove it.");
    }
    return false;
  }
  ensureDirectory(p.dir, e.uid);
  ensureDirectory(dirname(p.plist), e.uid, false);
  ownedFile(p.manifest, e.uid);
  if (optionalStat(p.plist)) ownedFile(p.plist, e.uid);
  bootout(e);
  rmSync(p.plist, { force: true });
  rmSync(p.manifest, { force: true });
  return true; // logs and event state are retained
}

export function serviceStatus(e = serviceEnvironment()): { installed: boolean; loaded: boolean; running: boolean } {
  checkGui(e);
  const p = paths(e.home);
  const installed = !!optionalStat(p.manifest) && !!optionalStat(p.plist);
  if (installed) {
    ownedFile(p.manifest, e.uid);
    ownedFile(p.plist, e.uid);
  }
  const loaded = e.launchctl(["print", serviceId(e)]);
  return { installed, loaded: loaded.ok, running: loaded.ok && /^\s*state = running\s*$/m.test(loaded.stdout) };
}

export type NotificationKind = "dead-events" | "subscription-stopped" | "service-blocked";

/** Only fixed metadata reaches AppleScript: never a server, event or child error. */
export function notificationArguments(kind: NotificationKind): string[] {
  const message = kind === "dead-events"
    ? "Some events need attention. Run mcp-event-proxy status."
    : kind === "service-blocked"
      ? "The service stopped to protect pending events. Check mcp-event-proxy service status and its log."
      : "A subscription stopped. Run mcp-event-proxy status.";
  return ["-e", `display notification "${message}" with title "MCP Event Proxy"`];
}

export function notifyDesktop(kind: NotificationKind): void {
  try {
    const child = spawn("/usr/bin/osascript", notificationArguments(kind), { stdio: "ignore", shell: false });
    child.on("error", () => { /* Notification Center is best-effort. */ });
    child.unref();
  } catch { /* A notification never changes event processing. */ }
}
