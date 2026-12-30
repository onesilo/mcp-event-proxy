import { execFileSync, spawn } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";

const OUTPUT_LIMIT = 4 * 1024 * 1024;

/** How long a stopped program may take before it is killed. Tests shorten it. */
export const limits = { termMs: 10_000, killMs: 5_000, drainMs: 2_000 };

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
  cwd: string; input: string; signal: AbortSignal; pidFile?: string; env?: NodeJS.ProcessEnv;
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
    if (opts.pidFile) recordProcess(opts.pidFile, pid);
    child.stdin.end(`go\n${opts.input}`);
    const result = await Promise.race([exited, aborted]);
    await stopGroup(pid);
    gone = true;
    if (opts.pidFile) rmSync(opts.pidFile, { force: true });
    if (result === "aborted" || opts.signal.aborted) throw abortReason(opts.signal);
    if ("error" in result) throw result.error;
    // What is left in the pipes arrives at once. If they stay open, a program
    // that left the group holds them, and it could hold them forever.
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([closed, new Promise((r) => { timer = setTimeout(r, limits.drainMs); })]);
    clearTimeout(timer);
    return { code: result.code, ...out };
  } catch (err) {
    if (!gone && !(err instanceof StillRunningError)) await stopGroup(pid);
    throw err;
  } finally {
    opts.signal.removeEventListener("abort", stop);
    // However the run ended, an open pipe must not keep the proxy itself alive.
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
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

/** Stop every process in the group, and return only when none is left. */
async function stopGroup(pid: number): Promise<void> {
  for (const [name, wait] of [["SIGTERM", limits.termMs], ["SIGKILL", limits.killMs]] as const) {
    if (!groupAlive(pid)) return;
    try { process.kill(-pid, name); } catch { /* checked below */ }
    for (const end = Date.now() + wait; groupAlive(pid) && Date.now() < end;) await new Promise((r) => setTimeout(r, 20));
  }
  if (groupAlive(pid)) throw new StillRunningError(`process group ${pid} could not be stopped`);
}

/**
 * When a process started, or "" when no such process exists. The same process
 * must always give the same text, whatever happens to the clock or the locale.
 */
function startedAt(pid: number): string {
  if (process.platform === "linux") {
    // Clock ticks since boot. `ps` would convert them with the current clock.
    try { return readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\)/s, "").trim().split(" ")[19] ?? ""; }
    catch (err) {
      if (["ENOENT", "ESRCH"].includes((err as NodeJS.ErrnoException).code ?? "")) return "";
      throw err;
    }
  }
  try {
    return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { PATH: process.env.PATH, LC_ALL: "C", TZ: "UTC" },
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
      : execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })).trim();
  } catch { return ""; }
}

function recordProcess(file: string, pid: number): void {
  writeFileSync(file, JSON.stringify({ pid, startedAt: startedAt(pid), boot: bootId() }), { mode: 0o600 });
}

/**
 * If the proxy was killed outright, the agent it started may still be working.
 * Stop it before its events run again. Throws when that cannot be made certain.
 */
export async function stopLeftover(file: string): Promise<boolean> {
  let text: string;
  try { text = readFileSync(file, "utf8"); }
  catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") return false; throw err; }
  let saved: { pid?: unknown; startedAt?: unknown; boot?: unknown } = {};
  // An unreadable note was cut off while being written, before the program started.
  try { saved = JSON.parse(text); } catch { /* handled as no process */ }
  const { pid } = saved;
  let found = false;
  // No process outlives a restart of the computer. When in doubt, look for it.
  const boot = bootId();
  const beforeBoot = boot !== "" && typeof saved.boot === "string" && saved.boot !== "" && saved.boot !== boot;
  if (typeof pid === "number" && Number.isInteger(pid) && pid > 1 && !beforeBoot && groupAlive(pid)) {
    let now = startedAt(pid);
    // The leader is gone but its group is not. That may be what is left of our
    // run, or a later group that was given the same number. Wait for it to end,
    // but never stop something we cannot identify.
    for (const end = Date.now() + limits.termMs; now === "" && groupAlive(pid) && Date.now() < end;) {
      await new Promise((r) => setTimeout(r, 50));
      now = startedAt(pid);
    }
    if (now !== "" && now === saved.startedAt) { await stopGroup(pid); found = true; }
    else if ((now === "" || !saved.startedAt) && groupAlive(pid)) {
      throw new StillRunningError(`process group ${pid} may be left over from an earlier run; look at it with "ps -g ${pid}", stop it if it is, then delete ${file}`);
    }
  }
  rmSync(file, { force: true });
  return found;
}
