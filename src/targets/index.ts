import { createHmac, randomUUID } from "node:crypto";
import type { CommandTargetConfig, TargetConfig, WebhookTargetConfig } from "../config.ts";
import type { QueuedEvent, Target, TargetContext, TargetResult } from "../types.ts";
import { ClaudeTarget } from "./claude.ts";
import { runProcess } from "./process.ts";

export function createTarget(config: TargetConfig): Target {
  switch (config.type) {
    case "claude": return new ClaudeTarget(config);
    case "command": return new CommandTarget(config);
    case "webhook": return new WebhookTarget(config);
  }
}

function body(events: QueuedEvent[]): string {
  return JSON.stringify({
    events: events.map((e) => ({
      subscription: e.subscription, kind: e.kind, earlierRuns: e.starts,
      eventId: e.event.eventId, name: e.event.name, timestamp: e.event.timestamp, data: e.event.data })),
  });
}

/** Any program: the events arrive as JSON on stdin, and exit code 0 means handled. */
class CommandTarget implements Target {
  private readonly config: CommandTargetConfig;
  constructor(config: CommandTargetConfig) { this.config = config; }
  async run(events: QueuedEvent[], ctx: TargetContext): Promise<TargetResult> {
    const [program, ...args] = this.config.command;
    const run = await runProcess(program!, args, { cwd: this.config.cwd, input: body(events), signal: ctx.signal, pidFile: ctx.pidFile, env: ctx.env, authGrace: ctx.authGrace });
    if (run.code !== 0) throw new Error(`${program} stopped with code ${run.code}: ${run.stderr.trim().slice(-400)}`);
    return { summary: run.stdout.trim().slice(0, 500) };
  }
}

/** POST to a URL, signed as Standard Webhooks when a secret is set. A 2xx means accepted. */
class WebhookTarget implements Target {
  private readonly config: WebhookTargetConfig;
  constructor(config: WebhookTargetConfig) { this.config = config; }
  async run(events: QueuedEvent[], ctx: TargetContext): Promise<TargetResult> {
    const payload = body(events);
    const id = `msg_${randomUUID()}`;
    const at = String(Math.floor(Date.now() / 1000));
    const headers: Record<string, string> = { "content-type": "application/json", "webhook-id": id, "webhook-timestamp": at };
    if (this.config.secretEnv) {
      const secret = process.env[this.config.secretEnv];
      if (!secret) throw new Error(`${this.config.secretEnv} is not set`);
      const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
      headers["webhook-signature"] = `v1,${createHmac("sha256", key).update(`${id}.${at}.${payload}`).digest("base64")}`;
    }
    const response = await fetch(this.config.url, { method: "POST", headers, body: payload, redirect: "error", signal: ctx.signal });
    // An observed response status is enough. Discarding a broken response
    // body must not turn an already accepted delivery into a retry.
    void response.body?.cancel().catch(() => {});
    if (!response.ok) throw new Error(`the webhook answered HTTP ${response.status}`);
    return {};
  }
}
