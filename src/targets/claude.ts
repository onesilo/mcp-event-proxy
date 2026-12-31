import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClaudeTargetConfig } from "../config.ts";
import { buildPrompt } from "../prompt.ts";
import type { QueuedEvent, Target, TargetContext, TargetResult } from "../types.ts";
import { runProcess } from "./process.ts";

interface ClaudeOutput { type?: string; session_id?: string; is_error?: boolean; subtype?: string; result?: string }
type Attempt = { result: TargetResult } | { error: string; noSession: boolean };

/** Runs `claude -p` and continues one session, separate from any you have open. */
export class ClaudeTarget implements Target {
  private readonly config: ClaudeTargetConfig;
  constructor(config: ClaudeTargetConfig) { this.config = config; }

  async run(events: QueuedEvent[], ctx: TargetContext): Promise<TargetResult> {
    const resume = this.config.keepSession ? ctx.sessionId : undefined;
    let done = await this.attempt(events, resume, ctx);
    // Claude stopped before doing anything, because the session was deleted.
    // Without this, every later event would fail the same way.
    if ("error" in done && done.noSession && resume) done = await this.attempt(events, undefined, ctx);
    if ("error" in done) throw new Error(done.error);
    return done.result;
  }

  private async attempt(events: QueuedEvent[], resume: string | undefined, ctx: TargetContext): Promise<Attempt> {
    const c = this.config;
    const { system, input } = buildPrompt(c.prompt, events);
    // Keep trusted instructions separate from event data, without exposing
    // the instructions themselves in a process listing. The normal worker
    // has a private state dir and clears crash leftovers on its next start.
    const scratch = ctx.pidFile ? undefined : mkdtempSync(join(tmpdir(), "mcp-event-prompt-"));
    const prompt = ctx.pidFile ? ctx.pidFile + ".prompt" : join(scratch!, "prompt");
    let run;
    try {
      rmSync(prompt, { force: true }); // if an earlier cleanup failed
      const fd = openSync(prompt, "wx", 0o600);
      try { writeFileSync(fd, system, "utf8"); } finally { closeSync(fd); }
      run = await runProcess(c.command, [...claudeArgs(c), "--append-system-prompt-file", prompt, ...(resume ? ["--resume", resume] : [])],
        { cwd: c.cwd, input, signal: ctx.signal, pidFile: ctx.pidFile, env: ctx.env, authGrace: ctx.authGrace });
    } finally {
      // A failure here must not replace what happened to the run: "still running"
      // has to stop the proxy. What stays behind is private and removed later.
      try { rmSync(scratch ?? prompt, { recursive: true, force: true }); } catch { /* next run or start */ }
    }
    let output: ClaudeOutput | undefined;
    try { output = JSON.parse(run.stdout) as ClaudeOutput; } catch { /* reported below */ }
    // Anything but the full success answer means the events are tried again.
    if (run.code === 0 && output?.type === "result" && output.subtype === "success" && output.is_error === false
      && typeof output.session_id === "string" && output.session_id) {
      return { result: { sessionId: c.keepSession ? output.session_id : undefined, summary: output.result } };
    }
    const detail = String(output?.result || output?.subtype || run.stderr.trim() || run.stdout.trim());
    return {
      error: `claude stopped with code ${run.code}: ${detail.slice(-400) || "no output"}`,
      noSession: !output && run.stdout.trim() === "" && run.stderr.trim() === `No conversation found with session ID: ${resume}`,
    };
  }
}

/**
 * `--allowedTools` only skips the question; it does not limit anything. The
 * limit comes from the rest: `--tools` removes every built-in tool that is not
 * listed, `dontAsk` refuses other calls, and no settings file can add to them.
 */
export function claudeArgs(c: ClaudeTargetConfig): string[] {
  const builtIn = [...new Set(c.allowedTools.filter((t) => !t.startsWith("mcp__")).map((t) => t.replace(/\(.*$/s, "").trim()))];
  const args = [
    "-p", "--output-format", "json",
    "--permission-mode", c.permissionMode, "--permission-prompts", "none",
    "--tools", builtIn.join(","),
    // Our instructions are sent on every run, so an edited prompt takes effect.
    "--system-prompt-snapshot", "off",
  ];
  if (!c.inheritSettings) args.push("--setting-sources", "");
  if (c.mcpConfig) args.push("--mcp-config", c.mcpConfig, "--strict-mcp-config");
  if (c.model) args.push("--model", c.model);
  if (c.maxBudgetUsd) args.push("--max-budget-usd", String(c.maxBudgetUsd));
  if (c.allowedTools.length) args.push("--allowedTools", c.allowedTools.join(","));
  if (c.disallowedTools.length) args.push("--disallowedTools", c.disallowedTools.join(","));
  return args;
}
