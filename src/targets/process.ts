import { execFileSync, spawn } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";

const OUTPUT_LIMIT = 4 * 1024 * 1024;
const KILL_AFTER_MS = 10_000;

export interface ProcessResult { code: number | null; stdout: string; stderr: string }

/** Run a program with no shell. Input goes to stdin, never into arguments. */
export function runProcess(command: string, args: string[], opts: {
  cwd: string; input: string; signal: AbortSignal; pidFile?: string;
}): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    if (opts.signal.aborted) return reject(abortReason(opts.signal));
    // Its own process group, so stopping it also stops what it started.
    const child = spawn(command, args, { cwd: opts.cwd, stdio: "pipe", detached: true });
    if (opts.pidFile && child.pid !== undefined) recordProcess(opts.pidFile, child.pid);
    const out = { stdout: "", stderr: "" };
    let killTimer: NodeJS.Timeout | undefined;
    const signalGroup = (name: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try { process.kill(-child.pid, name); } catch { /* already gone */ }
    };
    const stop = () => {
      signalGroup("SIGTERM");
      killTimer = setTimeout(() => signalGroup("SIGKILL"), KILL_AFTER_MS);
    };
    const done = () => { clearTimeout(killTimer); if (opts.pidFile) rmSync(opts.pidFile, { force: true }); opts.signal.removeEventListener("abort", stop); };
    opts.signal.addEventListener("abort", stop, { once: true });
    for (const name of ["stdout", "stderr"] as const) {
      child[name].setEncoding("utf8");
      child[name].on("data", (chunk: string) => { out[name] = (out[name] + chunk).slice(-OUTPUT_LIMIT); });
    }
    child.stdin.on("error", () => { /* it exited without reading */ });
    child.stdin.end(opts.input);
    child.on("error", (err) => { done(); reject(err); });
    child.on("close", (code) => {
      done();
      if (opts.signal.aborted) reject(abortReason(opts.signal));
      else resolve({ code, ...out });
    });
  });
}

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new Error("stopped");
}

/** Start time as the system reports it, so a reused process number is not mistaken for ours. */
function startedAt(pid: number): string {
  try { return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" }).trim(); }
  catch { return ""; }
}

function recordProcess(file: string, pid: number): void {
  writeFileSync(file, JSON.stringify({ pid, startedAt: startedAt(pid) }), { mode: 0o600 });
}

/**
 * If the proxy was killed outright, the agent it started may still be working.
 * Stop it before its events run again, so two agents never handle them at once.
 */
export async function stopLeftover(file: string): Promise<boolean> {
  let saved: { pid: number; startedAt: string };
  try { saved = JSON.parse(readFileSync(file, "utf8")); } catch { return false; }
  const running = () => saved.startedAt !== "" && startedAt(saved.pid) === saved.startedAt;
  const found = Number.isInteger(saved.pid) && saved.pid > 1 && running();
  if (found) {
    for (const [name, wait] of [["SIGTERM", KILL_AFTER_MS], ["SIGKILL", 2000]] as const) {
      try { process.kill(-saved.pid, name); } catch { break; }
      for (const end = Date.now() + wait; running() && Date.now() < end;) await new Promise((r) => setTimeout(r, 50));
      if (!running()) break;
    }
  }
  rmSync(file, { force: true });
  return found;
}
