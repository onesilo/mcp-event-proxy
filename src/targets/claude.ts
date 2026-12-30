import type { ClaudeTargetConfig } from "../config.ts";
import { buildPrompt } from "../prompt.ts";
import type { QueuedEvent, Target, TargetContext, TargetResult } from "../types.ts";
import { runProcess } from "./process.ts";

interface ClaudeOutput { session_id?: string; is_error?: boolean; subtype?: string; result?: string }

/** Runs `claude -p` and continues one session, separate from any you have open. */
export class ClaudeTarget implements Target {
  private readonly config: ClaudeTargetConfig;
  constructor(config: ClaudeTargetConfig) { this.config = config; }

  async run(events: QueuedEvent[], ctx: TargetContext): Promise<TargetResult> {
    const input = buildPrompt(this.config.prompt, events);
    const resume = this.config.keepSession ? ctx.sessionId : undefined;
    const first = await this.attempt(input, resume, ctx);
    if (first.kind === "ok") return first.result;
    // A deleted session would otherwise fail every event from now on.
    if (resume && /no conversation found/i.test(first.error)) {
      const second = await this.attempt(input, undefined, ctx);
      if (second.kind === "ok") return second.result;
      throw new Error(second.error);
    }
    throw new Error(first.error);
  }

  private async attempt(input: string, resume: string | undefined, ctx: TargetContext):
    Promise<{ kind: "ok"; result: TargetResult } | { kind: "failed"; error: string }> {
    const c = this.config;
    const args = ["-p", "--output-format", "json", "--permission-mode", c.permissionMode, "--permission-prompts", "none"];
    if (resume) args.push("--resume", resume);
    if (c.model) args.push("--model", c.model);
    if (c.mcpConfig) args.push("--mcp-config", c.mcpConfig);
    if (c.maxBudgetUsd) args.push("--max-budget-usd", String(c.maxBudgetUsd));
    if (c.allowedTools.length) args.push("--allowedTools", c.allowedTools.join(","));
    if (c.disallowedTools.length) args.push("--disallowedTools", c.disallowedTools.join(","));
    const run = await runProcess(c.command, args, { cwd: c.cwd, input, signal: ctx.signal, pidFile: ctx.pidFile });
    let output: ClaudeOutput | undefined;
    try { output = JSON.parse(run.stdout) as ClaudeOutput; } catch { /* reported below */ }
    if (run.code === 0 && output && output.is_error !== true) {
      return { kind: "ok", result: { sessionId: c.keepSession ? output.session_id : undefined, summary: output.result } };
    }
    const detail = output?.result ?? output?.subtype ?? (run.stderr.trim() || run.stdout.trim());
    return { kind: "failed", error: `claude stopped with code ${run.code}: ${detail.slice(-400) || "no output"}` };
  }
}
