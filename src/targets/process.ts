import { execFileSync, spawn } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { uptime } from "node:os";

const OUTPUT_LIMIT = 4 * 1024 * 1024;

/** How long a stopped program may take before it is killed. Tests shorten it. */
export const limits = { termMs: 10_000, killMs: 5_000 };

export interface ProcessResult { code: number | null; stdout: string; stderr: string }

/** An agent may still be running. Starting another could make two act at once. */
export class StillRunningError extends Error {}

/**
 * Run a program with no shell. Input goes to stdin, never into arguments.
 *
 * It gets its own process group. The run is over only when that whole group is
 * gone, so nothing it started in the background outlives it.
 */
export async function runProcess(command: string, args: string[], opts: {
  cwd: string; input: string; signal: AbortSignal; pidFile?: string; env?: NodeJS.ProcessEnv;
}): Promise<ProcessResult> {
  if (opts.signal.aborted) throw abortReason(opts.signal);
  const child = spawn(command, args, { cwd: opts.cwd, env: opts.env ?? process.env, stdio: "pipe", detached: true });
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
  try {
    // Written before the input is sent: a program we lost track of got no work.
    if (opts.pidFile) recordProcess(opts.pidFile, pid);
    child.stdin.end(opts.input);
    const result = await Promise.race([exited, aborted]);
    await stopGroup(pid);
    if (opts.pidFile) rmSync(opts.pidFile, { force: true });
    if (result === "aborted" || opts.signal.aborted) throw abortReason(opts.signal);
    if ("error" in result) throw result.error;
    await closed;
    return { code: result.code, ...out };
  } catch (err) {
    if (!(err instanceof StillRunningError)) await stopGroup(pid);
    throw err;
  } finally {
    opts.signal.removeEventListener("abort", stop);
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

/** Start time as the system reports it, or "" when no such process exists. */
function startedAt(pid: number): string {
  try { return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); }
  catch (err) {
    if ((err as { status?: number }).status === 1) return "";
    throw err;
  }
}

function recordProcess(file: string, pid: number): void {
  writeFileSync(file, JSON.stringify({ pid, startedAt: startedAt(pid), savedAt: Date.now() }), { mode: 0o600 });
}

/**
 * If the proxy was killed outright, the agent it started may still be working.
 * Stop it before its events run again. Throws when that cannot be made certain.
 */
export async function stopLeftover(file: string): Promise<boolean> {
  let text: string;
  try { text = readFileSync(file, "utf8"); }
  catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") return false; throw err; }
  let saved: { pid?: unknown; startedAt?: unknown; savedAt?: unknown } = {};
  // An unreadable note was cut off while being written, before any input was sent.
  try { saved = JSON.parse(text); } catch { /* handled as no process */ }
  const { pid } = saved;
  let found = false;
  const beforeBoot = typeof saved.savedAt === "number" && saved.savedAt < Date.now() - uptime() * 1000 - 5000;
  if (typeof pid === "number" && Number.isInteger(pid) && pid > 1 && !beforeBoot && groupAlive(pid)) {
    const now = startedAt(pid);
    // A number is not given out again while its group lives. So a leader that
    // is gone, or that started when ours did, means the group is ours.
    if (now === "" || now === saved.startedAt) { await stopGroup(pid); found = true; }
    else if (!saved.startedAt) throw new StillRunningError(`cannot tell whether process ${pid} is a leftover run; check it, then delete ${file}`);
  }
  rmSync(file, { force: true });
  return found;
}
