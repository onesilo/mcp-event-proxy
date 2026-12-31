import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkPrivateDir, readPrivate } from "../files.ts";

const OUTPUT_LIMIT = 4 * 1024 * 1024;

/** How long a stopped program may take before it is killed. Tests shorten it. */
export const limits = { termMs: 10_000, authTermMs: 35_000, killMs: 5_000, drainMs: 2_000 };
const termGrace = (authGrace?: boolean) => authGrace ? Math.max(limits.termMs, limits.authTermMs) : limits.termMs;

export interface ProcessResult { code: number | null; stdout: string; stderr: string }

/** An agent may still be running. Starting another could make two act at once. */
export class StillRunningError extends Error {}

/**
 * Waits for a line on stdin, then becomes the program. The script is fixed and
 * the program and its arguments are passed as parameters, so the shell never
 * interprets them. If the proxy dies before it has noted the process, the line
 * never comes and the program never starts.
 */
const GATE = 'read -r go && [ "$go" = go ] && exec "$@"';

/**
 * Run a program. Input goes to stdin, never into arguments.
 *
 * It gets its own process group. The run is over only when that whole group is
 * gone, so nothing it started in the background outlives it. A program that
 * moves itself to another group on purpose cannot be followed.
 */
export async function runProcess(command: string, args: string[], opts: {
  cwd: string; input: string; signal: AbortSignal; pidFile?: string; env?: NodeJS.ProcessEnv; authGrace?: boolean;
}): Promise<ProcessResult> {
  if (opts.signal.aborted) throw abortReason(opts.signal);
  const child = spawn("/bin/sh", ["-c", GATE, "gate", command, ...args], { cwd: opts.cwd, env: opts.env ?? process.env, stdio: "pipe", detached: true });
  const out = { stdout: "", stderr: "" };
  for (const name of ["stdout", "stderr"] as const) {
    child[name].setEncoding("utf8");
    child[name].on("data", (chunk: string) => { out[name] = (out[name] + chunk).slice(-OUTPUT_LIMIT); });
  }
  child.stdin.on("error", () => { /* it exited without reading */ });
  const closed = new Promise<void>((r) => child.once("close", () => r()));
  const exited = new Promise<{ code: number | null } | { error: Error }>((r) => {
    child.once("error", (error) => r({ error }));
    child.once("exit", (code) => r({ code }));
  });
  const pid = child.pid;
  if (pid === undefined) {
    const result = await exited;
    throw "error" in result ? result.error : new Error(`could not start ${command}`);
  }
  let stop = () => { /* replaced below */ };
  const aborted = new Promise<"aborted">((r) => { stop = () => r("aborted"); });
  opts.signal.addEventListener("abort", stop, { once: true });
  // Once the group is gone its number can be given to others: never signal it again.
  let gone = false;
  try {
    if (opts.pidFile) recordProcess(opts.pidFile, pid, opts.authGrace);
    child.stdin.end(`go\n${opts.input}`);
    const result = await Promise.race([exited, aborted]);
    await stopGroup(pid, termGrace(opts.authGrace));
    gone = true;
    // The program is over, so a note that stays must not turn its result into a
    // failure and run it again. The next start clears it.
    if (opts.pidFile) try { rmSync(opts.pidFile, { force: true }); } catch { /* as above */ }
    if (result === "aborted" || opts.signal.aborted) throw abortReason(opts.signal);
    if ("error" in result) throw result.error;
    // What is left in the pipes arrives at once. If they stay open, a program
    // that left the group holds them, and it could hold them forever.
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([closed, new Promise((r) => { timer = setTimeout(r, limits.drainMs); })]);
    clearTimeout(timer);
    return { code: result.code, ...out };
  } catch (err) {
    if (!gone && !(err instanceof StillRunningError)) await stopGroup(pid, termGrace(opts.authGrace));
    throw err;
  } finally {
    opts.signal.removeEventListener("abort", stop);
    // However the run ended, an open pipe must not keep the proxy itself alive.
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    // Nor may a program that could not be stopped. Its note stays for the next start.
    child.unref();
  }
}

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new Error("stopped");
}

function groupAlive(pid: number): boolean {
  try { process.kill(-pid, 0); return true; }
  // EPERM is not proof that it is gone.
  catch (err) { return (err as NodeJS.ErrnoException).code !== "ESRCH"; }
}

/** The fields of /proc/<pid>/stat after the program's name, or none when it is gone. Linux only. */
function stat(pid: number | string): string[] {
  try { return readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\)/s, "").trim().split(" "); }
  catch (err) {
    if (["ENOENT", "ESRCH"].includes((err as NodeJS.ErrnoException).code ?? "")) return [];
    throw err;
  }
}

/** Process group and state of every process. Replaceable for tests. */
export const processTable = {
  read(): [group: number, state: string][] {
    if (process.platform !== "linux") {
      return execFileSync("/bin/ps", ["-A", "-o", "pgid=,stat="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024 })
        .trim().split("\n").map((line) => { const [group, state] = line.trim().split(/\s+/); return [Number(group), state ?? ""]; });
    }
    return readdirSync("/proc").filter((name) => /^\d+$/.test(name)).map((name) => { const [state, , group] = stat(name); return [Number(group), state ?? ""]; });
  },
};

/**
 * Whether all that is left of the group has ended and only waits for its parent
 * to collect it. Such a process still accepts signals, and its parent may take
 * its time. When this cannot be seen, the answer is no.
 */
function onlyEnded(pid: number): boolean {
  try {
    const members = processTable.read().filter(([group]) => group === pid);
    return members.length > 0 && members.every(([, state]) => /^[ZX]/.test(state));
  } catch { return false; }
}

/** Wait for the group to be gone. The clock of the computer may be changed meanwhile, so it is not used. */
async function gone(pid: number, ms: number): Promise<boolean> {
  for (const end = performance.now() + ms; ;) {
    if (!groupAlive(pid)) return true;
    if (performance.now() >= end) return false;
    await new Promise((r) => setTimeout(r, 20));
  }
}

/**
 * Whether only ended processes are left in a group that we may not signal. One
 * list can miss a process that was started while the list was read, so ask for
 * several in a row.
 */
async function staysEnded(pid: number): Promise<boolean> {
  for (let i = 0; i < 5; i++) {
    if (!groupAlive(pid)) return true;
    if (!onlyEnded(pid)) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
}

/** Signal the group. "failed" when it cannot be known that every member of it got the signal. */
function signalGroup(pid: number, name: "SIGTERM" | "SIGKILL"): "sent" | "gone" | "failed" {
  try { process.kill(-pid, name); return "sent"; }
  catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    if (code === "ESRCH") return "gone";
    // macOS refuses to signal a group in which every process has ended.
    return process.platform === "darwin" && code === "EPERM" ? "sent" : "failed";
  }
}

/** Stop every process in the group, and return only when none is left running. */
export async function stopGroup(pid: number, termMs = limits.termMs): Promise<void> {
  // Once the group was seen to be gone, return at once: its number may be given
  // to another group, so it must not be looked at or signalled again.
  if (!groupAlive(pid) || signalGroup(pid, "SIGTERM") === "gone") return;
  for (const end = performance.now() + termMs; ;) {
    if (await gone(pid, 200)) return;
    // A process may start another while the list is read, so before SIGKILL
    // the list proves nothing and only shortens the wait.
    if (performance.now() >= end || onlyEnded(pid)) break;
  }
  const kill = signalGroup(pid, "SIGKILL");
  if (kill === "gone") return;
  for (const end = performance.now() + limits.killMs; ;) {
    if (await gone(pid, 200) || (kill === "sent" && onlyEnded(pid))) return;
    if (performance.now() >= end) throw new StillRunningError(`process group ${pid} could not be stopped`);
  }
}

/**
 * When a process started, or "" when no such process exists. The same process
 * must always give the same text, whatever happens to the clock or the locale.
 */
function startedAt(pid: number): string {
  // Clock ticks since boot. `ps` would convert them with the current clock.
  if (process.platform === "linux") return stat(pid)[19] ?? "";
  try {
    return execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000, killSignal: "SIGKILL", env: { PATH: process.env.PATH, LC_ALL: "C", TZ: "UTC" },
    }).trim();
  }
  catch (err) {
    if ((err as { status?: number }).status === 1) return "";
    throw err;
  }
}

/** Which start of the computer this is, or "" when it cannot be told. */
function bootId(): string {
  try {
    return (process.platform === "linux" ? readFileSync("/proc/sys/kernel/random/boot_id", "utf8")
      : execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000, killSignal: "SIGKILL" })).trim();
  } catch { return ""; }
}

function recordProcess(file: string, pid: number, authGrace?: boolean): void {
  writeFileSync(file, JSON.stringify({ pid, startedAt: startedAt(pid), boot: bootId(), authGrace }), { mode: 0o600 });
}

/**
 * If the proxy was killed outright, the agent it started may still be working.
 * Stop it before its events run again. Throws when that cannot be made certain.
 */
export async function stopLeftover(file: string): Promise<boolean> {
  const text = readPrivate(file);
  if (text === undefined) return false;
  let saved: { pid?: unknown; startedAt?: unknown; boot?: unknown; authGrace?: unknown } = {};
  // An unreadable note was cut off while being written, before the program started.
  try { saved = JSON.parse(text); } catch { /* handled as no process */ }
  const { pid } = saved;
  let found = false;
  // No process outlives a restart of the computer. When in doubt, look for it.
  const boot = bootId();
  const beforeBoot = boot !== "" && typeof saved.boot === "string" && saved.boot !== "" && saved.boot !== boot;
  if (typeof pid === "number" && Number.isInteger(pid) && pid > 1 && !beforeBoot && groupAlive(pid)) {
    let now: string;
    try { now = startedAt(pid); }
    catch (err) { throw new StillRunningError(`cannot tell whether process group ${pid} is left over from an earlier run: ${(err as Error).message}`); }
    // The leader is gone but its group is not. That may be what is left of our
    // run, or a later group that was given the same number. Wait for it to end,
    // but never stop something we cannot identify.
    if (now !== "" && now === saved.startedAt) { await stopGroup(pid, termGrace(saved.authGrace === true)); found = true; }
    else if ((now === "" || !saved.startedAt) && !(await gone(pid, limits.termMs)) && !(await staysEnded(pid))) {
      throw new StillRunningError(`process group ${pid} may be left over from an earlier run; look at it with "ps -g ${pid}", stop it if it is, then delete ${file}`);
    }
  }
  rmSync(file, { force: true });
  return found;
}

/** Notes and prompts of runs. Nothing else is kept here, so all of it may be cleaned up. */
export const runsDir = (stateDir: string): string => join(stateDir, "runs");

/** The caller must hold the state lock. Stop every recorded group before
 * retiring temporary prompt files or starting any new work. */
export async function stopLeftovers(stateDir: string, stopped?: (name: string) => void): Promise<void> {
  const dir = runsDir(stateDir);
  if (!existsSync(dir)) return;
  checkPrivateDir(dir);
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".pid"))) {
    if (await stopLeftover(join(dir, file))) stopped?.(decodeURIComponent(file.slice(0, -4)));
  }
  // A crash can leave a private prompt before a PID is recorded or after the
  // note is removed. Once all groups are confirmed stopped, it is safe to remove.
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".pid.prompt"))) rmSync(join(dir, file), { force: true });
}
