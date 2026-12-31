import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync, closeSync, constants, fsyncSync, fstatSync, lstatSync, mkdirSync,
  openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import type { Config } from "./config.ts";
import { removeFile, syncDir } from "./files.ts";
import { acquireLock, tryLock } from "./lock.ts";
import { stopLeftovers } from "./targets/process.ts";
import { parseConfig } from "./config.ts";

export const SERVICE_LABEL = "com.onesilo.mcp-event-proxy";
const LAUNCHCTL = "/bin/launchctl";
const NO_SUCH_JOB = 113;
const EXIT_TIMEOUT_SECONDS = 60;
export function launchctlTimeout(args: string[]): number {
  // launchd gives service-run time to stop children and release the state lock.
  return args[0] === "bootout" ? (EXIT_TIMEOUT_SECONDS + 15) * 1_000 : 20_000;
}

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
  /** Where the agent looks for programs: launchd itself would give it almost nothing. */
  path: string[];
  /** What the shell said about where state is kept, so that the service and its agents look there too. */
  stateHome: string;
  /** Digest of the plist as installed, with its self-referential manifest path normalized. */
  plistDigest?: string;
}

export interface ServiceEnvironment {
  home: string;
  uid: number;
  platform: string;
  node: string;
  cli: string;
  path: string;
  /** XDG_STATE_HOME, which launchd does not pass on. */
  stateHome?: string;
  cwd: string;
  launchctl(args: string[]): { ok: boolean; stdout: string; uncertain?: boolean };
  wait?(ms: number): void;
  localDirectory(dir: string): boolean;
}

export function serviceEnvironment(): ServiceEnvironment {
  return {
    home: homedir(), uid: process.getuid?.() ?? -1, platform: process.platform,
    node: process.execPath, cli: process.argv[1] ?? "", path: process.env.PATH ?? "", stateHome: process.env.XDG_STATE_HOME, cwd: process.cwd(),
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
          encoding: "utf8", stdio: ["ignore", domain ? "ignore" : "pipe", "ignore"], timeout: launchctlTimeout(args),
        });
        return { ok: true, stdout: stdout ?? "" };
      } catch (error) {
        // Only this status means that there is no such job. Any other failure,
        // like a timeout, says nothing about whether it is loaded.
        const uncertain = (error as { status?: number }).status !== NO_SUCH_JOB;
        return { ok: false, stdout: "", uncertain };
      }
    },
  };
}

export function paths(home: string) {
  const dir = join(home, "Library", "Application Support", "mcp-event-proxy");
  return {
    dir, log: join(dir, "service.log"),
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
    syncDir(dirname(file));
  } finally {
    if (fd !== undefined) closeSync(fd);
    rmSync(tmp, { force: true });
  }
}

function readPrivate(file: string, uid: number): string {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== uid || (st.mode & 0o077) !== 0) {
      throw new Error("Service files must be private and owned by you.");
    }
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}

/** Unlike path.resolve/join, preserve .. until the filesystem follows any symlink. */
function absoluteEntry(cwd: string, file: string): string {
  return !file ? cwd : isAbsolute(file) ? file : `${cwd}/${file}`;
}

function executable(file: string): string {
  if (!isAbsolute(file)) throw new Error("Not an absolute executable entry point.");
  const absolute = file;
  // Keep the approved absolute entry point (e.g. a Homebrew or Claude
  // symlink), not the versioned target that can disappear during updates.
  if (!statSync(absolute).isFile()) throw new Error("Not an executable file.");
  accessSync(absolute, constants.X_OK);
  return absolute;
}

/** Resolve the executable, not command arguments, while the installer has its normal PATH. */
export function resolveProgram(program: string, cwd: string, path: string): string {
  if (program.includes("/")) return executable(absoluteEntry(cwd, program));
  for (const dir of path.split(delimiter)) {
    // Relative and empty PATH entries are evaluated in the command's cwd.
    try { return executable(`${absoluteEntry(cwd, dir)}/${program}`); } catch { /* next PATH entry */ }
  }
  throw new Error("A configured program could not be resolved. Install it or use its absolute path.");
}

function nodeProgram(e: ServiceEnvironment): string {
  const running = executable(e.node);
  // A different Node first in PATH is not what this CLI was tested with.
  // Prefer a stable PATH entry only when it resolves to our current Node.
  const actual = realpathSync.native(running);
  for (const dir of e.path.split(delimiter)) {
    try {
      const candidate = executable(`${absoluteEntry(e.cwd, dir)}/node`);
      if (realpathSync.native(candidate) === actual) return candidate;
    } catch { /* next PATH entry */ }
  }
  return running;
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

function configStamp(file: string, e: ServiceEnvironment): string {
  const st = ownedFile(file, e.uid);
  return `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
}

function loadPrivateConfig(file: string, e: ServiceEnvironment): Config {
  ownedFile(file, e.uid);
  // Config is intentionally not copied: this just validates the user's existing file.
  return parseConfig(JSON.parse(readPrivate(file, e.uid)));
}

export function createManifest(configFile: string, e: ServiceEnvironment): Manifest {
  checkPlatform(e);
  const configPath = realpathSync.native(absoluteEntry(e.cwd, configFile));
  const stamp = configStamp(configPath, e);
  const config = loadPrivateConfig(configPath, e);
  if (configStamp(configPath, e) !== stamp) throw new Error("Configuration changed while installing. Try again.");
  const cli = absoluteEntry(e.cwd, e.cli);
  if (!statSync(cli).isFile()) throw new Error("Install the built CLI before installing the service.");
  ensureLocalState(config.stateDir, e);
  const manifest: Manifest = {
    version: 1, configPath, configStamp: stamp, stateDir: config.stateDir,
    node: nodeProgram(e), cli, pins: pinCommands(config, e),
    path: e.path.split(delimiter),
    stateHome: e.stateHome ?? join(e.home, ".local", "state"),
  };
  // The manifest's own digest determines its filename. Normalize that one
  // argument first so the installed plist can be attested without a cycle.
  return { ...manifest, plistDigest: plistDigest(plist(manifest, MANIFEST_REFERENCE), MANIFEST_REFERENCE) };
}

/** A changed configured program requires another explicit install; no PATH fallback in the daemon. */
export function configuredService(manifest: Manifest, e: ServiceEnvironment): { config: Config; written: Config } {
  checkPlatform(e);
  if (manifest.version !== 1 || !isAbsolute(manifest.configPath) || !Array.isArray(manifest.pins)
    || !Array.isArray(manifest.path)) {
    throw new Error("Invalid service manifest. Reinstall the service.");
  }
  if (configStamp(manifest.configPath, e) !== manifest.configStamp) throw new Error("Configuration changed. Reinstall the service.");
  const config = loadPrivateConfig(manifest.configPath, e);
  if (configStamp(manifest.configPath, e) !== manifest.configStamp) throw new Error("Configuration changed. Reinstall the service.");
  // Route identity must be identical to a foreground run of the same written
  // config. Resolving PATH is an execution detail, not a change of destination.
  const written = structuredClone(config);
  if (config.stateDir !== manifest.stateDir) throw new Error("State directory changed. Reinstall the service.");
  ensureLocalState(config.stateDir, e);
  for (const name of ["state.json", "lock.db"]) {
    const stateFile = join(config.stateDir, name);
    if (optionalStat(stateFile)) ownedFile(stateFile, e.uid);
  }
  const expected = new Map<string, Pin>();
  for (const pin of manifest.pins) expected.set(JSON.stringify([pin.kind, pin.name]), pin);
  function use(kind: Pin["kind"], name: string, configured: string, cwd?: string): Pin {
    const key = JSON.stringify([kind, name]);
    const pin = expected.get(key);
    if (!pin || pin.configured !== configured || (cwd !== undefined && pin.cwd !== cwd) || !isAbsolute(pin.executable) || executable(pin.executable) !== pin.executable) {
      throw new Error("Configured program changed. Reinstall the service.");
    }
    expected.delete(key);
    return pin;
  }
  for (const [name, target] of Object.entries(config.targets)) {
    if (target.type === "claude") target.command = use("target", name, target.command, target.cwd).executable;
    if (target.type === "command") target.command[0] = use("target", name, target.command[0]!, target.cwd).executable;
  }
  for (const [name, server] of Object.entries(config.servers)) {
    if (!server.tokenCommand) continue;
    const pin = use("token", name, server.tokenCommand[0]!);
    server.tokenCommand[0] = pin.executable;
    server.tokenCommandCwd = pin.cwd;
  }
  if (expected.size) throw new Error("Configured programs changed. Reinstall the service.");
  return { config, written };
}

function xml(text: string): string {
  if (/[\x00-\x1f]/u.test(text)) throw new Error("A service path contains a control character.");
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}

export function manifestText(manifest: Manifest): string { return JSON.stringify(manifest, null, 2) + "\n"; }

/** The plist refers to immutable settings, never to a mutable manifest pointer. */
export function manifestPath(host: string, manifest: Manifest): string {
  const digest = createHash("sha256").update(manifestText(manifest)).digest("hex");
  return join(paths(host).dir, `service-${digest}.json`);
}

export function programArguments(manifest: Manifest, file: string): string[] {
  return [manifest.node, manifest.cli, "service-run", "--manifest", file];
}

export function plist(manifest: Manifest, file: string): string {
  const args = programArguments(manifest, file).map((s) => `    <string>${xml(s)}</string>`).join("\n");
  // The person's own order comes first, so an agent finds the same programs as in the shell.
  const path = [...new Set([...manifest.path, dirname(manifest.node), ...manifest.pins.map((p) => dirname(p.executable)), "/usr/bin", "/bin", "/usr/sbin", "/sbin"])].join(delimiter);
  const env = { PATH: path, MCP_EVENT_PROXY_CONFIG: manifest.configPath, XDG_STATE_HOME: manifest.stateHome };
  const variables = Object.entries(env).map(([key, value]) => `<key>${key}</key><string>${xml(value)}</string>`).join("");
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
  <dict>${variables}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>ExitTimeOut</key><integer>${EXIT_TIMEOUT_SECONDS}</integer>
  <key>StandardOutPath</key><string>/dev/null</string>
  <key>StandardErrorPath</key><string>/dev/null</string>
  <key>Umask</key><integer>63</integer>
</dict>
</plist>
`;
}

const MANIFEST_REFERENCE = "/__mcp_event_proxy_manifest_reference__.json";

/** Ownership is tied to the installed bytes, not whichever template is current now. */
export function plistDigest(spec: string, file: string): string {
  const parts = spec.split(`<string>${xml(file)}</string>`);
  if (parts.length !== 2) throw new Error("Invalid manifest reference in the LaunchAgent.");
  return createHash("sha256").update(parts.join(`<string>${MANIFEST_REFERENCE}</string>`)).digest("hex");
}

function unxml(text: string): string {
  const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  if (/&(?!amp;|lt;|gt;|quot;|apos;)/.test(text)) throw new Error("Invalid plist string.");
  return text.replace(/&(amp|lt|gt|quot|apos);/g, (_, key: string) => entities[key]!);
}

/** Read the actual arguments from an attested plist, including whitespace in paths.
 * An older template may use a different argument layout from today's renderer. */
function installedArguments(spec: string): string[] {
  const label = /<key>Label<\/key>\s*<string>([^<]*)<\/string>/.exec(spec)?.[1];
  const block = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(spec)?.[1];
  if (label !== SERVICE_LABEL || block === undefined || block.replace(/<string>[^<]*<\/string>/g, "").trim()) {
    throw new Error("Invalid LaunchAgent label or arguments.");
  }
  return [...block.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => unxml(m[1]!));
}

interface Installation { file: string; manifest: Manifest; spec: string; args: string[] }

function readManifestFile(e: ServiceEnvironment, file: string): Manifest {
  const p = paths(e.home);
  ensureDirectory(p.dir, e.uid);
  if (!isAbsolute(file) || dirname(file) !== p.dir || !/^service-[a-f0-9]{64}\.json$/.test(basename(file))) {
    throw new Error("Invalid service manifest reference.");
  }
  const data = readPrivate(file, e.uid);
  const manifest = JSON.parse(data) as Manifest;
  if (manifestPath(e.home, manifest) !== file || manifestText(manifest) !== data) {
    throw new Error("Invalid service manifest. Reinstall the service.");
  }
  return manifest;
}

/** Only recognize a plist that exactly matches the private manifest it references. */
function installation(e: ServiceEnvironment): Installation | undefined {
  const p = paths(e.home);
  if (!optionalStat(p.plist)) return undefined;
  try {
    const spec = readPrivate(p.plist, e.uid);
    const args = installedArguments(spec);
    const refs = args.filter((arg) => isAbsolute(arg) && dirname(arg) === p.dir && /^service-[a-f0-9]{64}\.json$/.test(basename(arg)));
    if (refs.length !== 1) throw new Error("No unique manifest reference.");
    const file = refs[0]!;
    const manifest = readManifestFile(e, file);
    // Pre-release manifests written before attestation can be migrated if
    // their plist still matches that known template (unchanged in this build).
    if (manifest.plistDigest === undefined ? plist(manifest, file) !== spec
      : !/^[a-f0-9]{64}$/.test(manifest.plistDigest) || plistDigest(spec, file) !== manifest.plistDigest) {
      throw new Error("Plist differs.");
    }
    if (args[0] !== manifest.node || args[1] !== manifest.cli) throw new Error("Plist program differs from manifest.");
    return { file, manifest, spec, args };
  } catch {
    throw new Error("An unmanaged or modified LaunchAgent exists; refusing to change it.");
  }
}

export function readManifest(e: ServiceEnvironment, file?: string): Manifest {
  checkPlatform(e);
  if (file) return readManifestFile(e, file);
  const active = installation(e);
  if (!active) throw new Error("The service is not installed.");
  return active.manifest;
}

/** The current plist alone is not proof that the job loaded into launchd is ours. */
function checkLoaded(e: ServiceEnvironment, job: { ok: boolean; stdout: string }, active: Installation | undefined): void {
  if (!job.ok) return;
  if (active) {
    const path = /^\s*path = (.+)$/m.exec(job.stdout)?.[1]?.trim();
    const program = /^\s*program = (.+)$/m.exec(job.stdout)?.[1]?.trim();
    const block = /^\s*arguments = \{\s*\n([\s\S]*?)^\s*\}/m.exec(job.stdout)?.[1];
    const args = block?.split(/\r?\n/).map((a) => a.trim()).filter(Boolean);
    if (path === paths(e.home).plist && program === active.manifest.node
      && JSON.stringify(args) === JSON.stringify(active.args)) return;
  }
  throw new Error("An unmanaged or changed LaunchAgent is loaded; refusing to stop it.");
}

function loadedJob(e: ServiceEnvironment) {
  const job = e.launchctl(["print", serviceId(e)]);
  if (job.uncertain) throw new Error("Could not determine service status. No installation files were removed.");
  return job;
}

function bootout(e: ServiceEnvironment, active: Installation): void {
  const job = loadedJob(e);
  if (!job.ok) return;
  checkLoaded(e, job, active);
  if (!e.launchctl(["bootout", serviceId(e)]).ok) {
    throw new Error("Could not stop the service. No installation files were removed.");
  }
  // bootout may succeed before the job has actually disappeared. Never
  // bootstrap over a job still stopping (or remove its configuration).
  const wait = e.wait ?? ((ms: number) => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  });
  const interval = 250;
  // If bootout returned before shutdown completed, allow the entire
  // launchd exit grace period plus a little time for removing the job.
  const maxWait = (EXIT_TIMEOUT_SECONDS + 5) * 1_000;
  const deadline = performance.now() + maxWait;
  const attempts = Math.ceil(maxWait / interval);
  for (let i = 0; i <= attempts; i++) {
    if (!loadedJob(e).ok) return;
    if (i === attempts || performance.now() >= deadline) break;
    wait(interval);
  }
  throw new Error("The service is still loaded. Retry after it stops; no installation files were removed.");
}

/** One install or uninstall at a time: each looks at the job first and changes files after. */
function managementLock(e: ServiceEnvironment): () => void {
  checkGui(e);
  const { dir } = paths(e.home);
  ensureDirectory(dir, e.uid);
  if (!e.localDirectory(dir)) throw new Error("The management lock requires a local filesystem.");
  const release = tryLock(dir, "manage.lock");
  if (!release) throw new Error("Another service install or uninstall is running.");
  return release;
}

function managing<T>(e: ServiceEnvironment, work: () => T): T {
  const release = managementLock(e);
  try { return work(); } finally { release(); }
}

// The service is removable, but its event state intentionally survives. Keep
// the user's last approved resolution with that state, not the LaunchAgent.
function approvedPinsFile(dir: string): string { return join(dir, "service-pins.json"); }

function approvedPins(dir: string, e: ServiceEnvironment): Pin[] {
  ensureLocalState(dir, e);
  const file = approvedPinsFile(dir);
  if (!optionalStat(file)) return [];
  const saved = JSON.parse(readPrivate(file, e.uid)) as { version?: number; pins?: unknown[] };
  if (saved.version !== 1 || !Array.isArray(saved.pins) || saved.pins.some((p) => {
    const pin = p as Partial<Pin> | null;
    return !pin || !["target", "token"].includes(pin.kind ?? "") || typeof pin.name !== "string"
      || typeof pin.configured !== "string" || typeof pin.cwd !== "string" || !isAbsolute(pin.cwd)
      || typeof pin.executable !== "string" || !isAbsolute(pin.executable);
  })) throw new Error("Invalid saved service pins.");
  return saved.pins as Pin[];
}

const samePin = (a: Pin, b: Pin) => a.kind === b.kind && a.name === b.name && a.configured === b.configured;

/** Also keeps those the config no longer has: their events and cursors are still there if they come back. */
function rememberPins(manifest: Manifest, e: ServiceEnvironment): void {
  const removed = approvedPins(manifest.stateDir, e).filter((old) => !manifest.pins.some((pin) => samePin(old, pin)));
  writePrivate(approvedPinsFile(manifest.stateDir), JSON.stringify({ version: 1, pins: [...manifest.pins, ...removed] }) + "\n", e.uid);
}

/** Token commands that no install has approved yet. */
const unapprovedTokens = (pins: Pin[], prior: Pin[]): Set<string> =>
  new Set(pins.filter((pin) => pin.kind === "token" && !prior.some((p) => samePin(p, pin))).map((pin) => pin.name));

/** Such a command must not take over saved events: a foreground run may have read them with another program, folder or account. */
function refuseSavedEvents(config: Config, servers: Set<string>, e: ServiceEnvironment): void {
  const file = join(config.stateDir, "state.json");
  if (!optionalStat(file)) return;
  const saved = JSON.parse(readPrivate(file, e.uid)) as { subscriptions?: object };
  if (config.subscriptions.some((s) => servers.has(s.server) && Object.hasOwn(saved.subscriptions ?? {}, s.id))) {
    throw new Error("This state directory already has events read with a token command that no install has checked. If the command gives the same account from this folder, use service install --adopt.");
  }
}

export function installService(configFile: string, e = serviceEnvironment(), adopt = false): { changed: boolean; environmentWarning: boolean } {
  return managing(e, () => install(configFile, e, adopt));
}

function install(configFile: string, e: ServiceEnvironment, adopt: boolean): { changed: boolean; environmentWarning: boolean } {
  const manifest = createManifest(configFile, e);
  const { config } = configuredService(manifest, e);
  const environmentWarning = Object.values(config.servers).some((s) => !!s.tokenEnv || !!s.tokenCommandEnv?.length)
    || Object.values(config.targets).some((t) => t.type === "webhook" && !!t.secretEnv);
  const p = paths(e.home);
  ensureDirectory(p.dir, e.uid);
  ensureDirectory(dirname(p.plist), e.uid, false);
  const active = installation(e);
  const job = loadedJob(e);
  checkLoaded(e, job, active);
  const file = manifestPath(e.home, manifest);
  const data = manifestText(manifest);
  const spec = plist(manifest, file);
  if (plistDigest(spec, file) !== manifest.plistDigest) throw new Error("Could not attest the service plist.");
  if (active && active.manifest.stateDir !== manifest.stateDir) {
    throw new Error("Uninstall the old service before changing its state directory.");
  }
  if (active?.file === file && active.spec === spec && job.ok) {
    // Backfill the retained record for installations from before pin retention.
    rememberPins(manifest, e);
    return { changed: false, environmentWarning };
  }
  const priorPins = [...(active?.manifest.pins ?? []), ...approvedPins(manifest.stateDir, e)];
  // Routes use the written config to stay compatible with foreground runs.
  // If reinstall resolves an unchanged bare command somewhere else, ask
  // before carrying its old cursor, queue or conversation into that program.
  if (!adopt && manifest.pins.some((pin) => {
    const old = priorPins.find((p) => samePin(p, pin));
    return old && (old.executable !== pin.executable || (pin.kind === "token" && old.cwd !== pin.cwd));
  })) {
    throw new Error("A configured program or token command folder changed. Use service install --adopt only if the old event state belongs to it.");
  }
  const unapproved = adopt ? new Set<string>() : unapprovedTokens(manifest.pins, priorPins);
  if (unapproved.size) refuseSavedEvents(config, unapproved, e); // before stopping a service that works
  if (active) bootout(e, active);
  // A foreground run may still be about to save its first events. With the old
  // service gone, only such a run can hold the lock. Keep it until the approval is saved.
  const release = unapproved.size ? tryLock(config.stateDir, "lock.db") : undefined;
  if (unapproved.size && !release) throw new Error("The proxy is running for this state directory. Stop it, then run service install again.");
  try {
    if (unapproved.size) refuseSavedEvents(config, unapproved, e);
    rememberPins(manifest, e);
  } finally { release?.(); }
  if (optionalStat(file)) readManifestFile(e, file);
  else writePrivate(file, data, e.uid);
  // Publish the plist only after its referenced immutable manifest is durable.
  writePrivate(p.plist, spec, e.uid);
  if (!e.launchctl(["bootstrap", `gui/${e.uid}`, p.plist]).ok) {
    throw new Error("Could not load the service. Files kept; retry service install.");
  }
  // The old generation cannot be loaded now; its plist has been replaced.
  if (active && active.file !== file) removeFile(active.file);
  return { changed: true, environmentWarning };
}

export async function uninstallService(e = serviceEnvironment()): Promise<boolean> {
  const release = managementLock(e);
  try { return await uninstall(e); } finally { release(); }
}

async function uninstall(e: ServiceEnvironment): Promise<boolean> {
  const p = paths(e.home);
  const active = installation(e);
  const job = loadedJob(e);
  checkLoaded(e, job, active);
  if (!active) return false;
  ensureDirectory(p.dir, e.uid);
  ensureDirectory(dirname(p.plist), e.uid, false);
  bootout(e, active);
  // launchd can have lost the proxy before it cleaned up its detached agent.
  // Hold the same lock as the foreground and service until cleanup is proven.
  ensureLocalState(active.manifest.stateDir, e);
  const release = acquireLock(active.manifest.stateDir);
  try {
    await stopLeftovers(active.manifest.stateDir);
    rememberPins(active.manifest, e);
    // The job's file first, and for good: after a power cut it must not load again.
    removeFile(p.plist);
    removeFile(active.file);
    return true; // logs, event state and approved pins are retained
  } finally { release(); }
}

export function serviceStatus(e = serviceEnvironment()): { installed: boolean; loaded: boolean; running: boolean } {
  checkGui(e);
  const active = installation(e);
  const loaded = loadedJob(e);
  checkLoaded(e, loaded, active);
  return { installed: !!active, loaded: loaded.ok, running: loaded.ok && /^\s*state = running\s*$/m.test(loaded.stdout) };
}

export type NotificationKind = "dead-events" | "subscription-stopped" | "service-blocked" | "service-failed" | "poll-unauthorized" | "service-config-failed" | "service-lock-held";

/** Only fixed metadata reaches AppleScript: never a server, event or child error. */
export function notificationArguments(kind: NotificationKind): string[] {
  const message = kind === "dead-events"
    ? "Some events need attention. Run mcp-event-proxy status."
    : kind === "service-blocked"
      ? "The service stopped to protect pending events. Check mcp-event-proxy service status and its log."
      : kind === "service-failed"
        ? "The background service failed. Run mcp-event-proxy service status and check its log; reinstall if the config changed."
        : kind === "service-config-failed"
          ? "The background service configuration could not be loaded. Check the config and run mcp-event-proxy service install again."
          : kind === "service-lock-held"
            ? "Another proxy is using the state directory. Stop the foreground proxy before running the service."
            : kind === "poll-unauthorized"
              ? "A server refused its credentials. Sign in again with mcp-event-proxy login, or check its token."
              : "A subscription stopped. Run mcp-event-proxy status.";
  return ["-e", `display notification "${message}" with title "MCP Event Proxy"`];
}

export function notifyDesktop(kind: NotificationKind): void {
  try {
    // In its own group, because launchd ends ours as soon as the service exits.
    const child = spawn("/usr/bin/osascript", notificationArguments(kind), { stdio: "ignore", shell: false, detached: true });
    child.on("error", () => { /* Notification Center is best-effort. */ });
    child.unref();
  } catch { /* A notification never changes event processing. */ }
}
