import { join } from "node:path";
import { type Config, type SubscriptionConfig, type TargetConfig, routes, targetEnv } from "./config.ts";
import { McpClient, McpError } from "./mcp.ts";
import { type State, StorageError } from "./state.ts";
import { StillRunningError, stopLeftover } from "./targets/process.ts";
import type { Route, Target } from "./types.ts";
import { waitForPoll, type PollWake, type ServiceActivity } from "./service-activity.ts";

export interface ProxyOptions {
  config: Config;
  state: State;
  client(server: string): McpClient;
  target(name: string, config: TargetConfig): Target;
  log(level: "info" | "warn" | "error", message: string): void;
  /** Tests shorten the waits. */
  minPollMs?: number;
  retryBaseMs?: number;
  now?(): number;
  /** Metadata-only diagnostics for the unattended service. */
  activity?(event: ServiceActivity): void;
  pollWake?: PollWake;
  /** The service pins executable paths for execution, but keeps the written configuration's routes. */
  routeMap?: ReadonlyMap<string, Route>;
}

const MAX_RETRY_MS = 30 * 60_000;

/** One poll loop per subscription, one worker per target, and the state between them. */
export class Proxy {
  private readonly o: ProxyOptions;
  private readonly wakes = new Map<string, () => void>();
  private readonly routes: Map<string, Route>;
  constructor(options: ProxyOptions) { this.o = options; this.routes = new Map(options.routeMap ?? routes(options.config)); }

  /**
   * Runs until `signal` aborts. Events in progress then stay queued. If one
   * loop fails for good, the others are stopped and waited for before this
   * throws, so nothing is still running when the caller gives up the lock.
   */
  async run(outer: AbortSignal): Promise<void> {
    const failed = new AbortController();
    const signal = AbortSignal.any([outer, failed.signal]);
    const lost = this.o.state.reconcile(this.routes);
    if (lost) {
      this.o.activity?.({ kind: "dead-events", count: lost });
      this.o.log("warn", `set aside ${lost} event(s) whose subscription or target was changed or removed`);
    }
    let first: unknown;
    const guard = (loop: Promise<void>) => loop.catch((err: unknown) => { first ??= err; failed.abort(); });
    const used = new Set(this.o.config.subscriptions.map((s) => s.target));
    await Promise.all([
      ...this.o.config.subscriptions.map((s) => guard(this.pollLoop(s, signal))),
      ...[...used].map((name) => guard(this.workLoop(name, signal))),
    ]);
    if (first !== undefined) throw first;
  }

  private now(): number { return this.o.now?.() ?? Date.now(); }

  private async pollLoop(sub: SubscriptionConfig, signal: AbortSignal): Promise<void> {
    const { state, log } = this.o;
    const client = this.o.client(sub.server);
    const route = this.routes.get(sub.id)!;
    state.subscription(sub.id, route.source);
    let failures = 0;
    while (!signal.aborted) {
      let wait: number;
      const generation = this.o.pollWake?.generation;
      try {
        const poll = await client.poll({
          name: sub.event, arguments: sub.arguments, cursor: state.subscription(sub.id, route.source).cursor,
          ...(sub.maxAgeMinutes ? { maxAgeMs: Math.round(sub.maxAgeMinutes * 60_000) } : {}),
        }, signal);
        const added = state.recordPoll(sub.id, route, poll);
        this.o.activity?.({ kind: "poll", count: added });
        if (failures) log("info", `${sub.id}: connected again`);
        failures = 0;
        if (added) { log("info", `${sub.id}: ${added} new`); this.wakes.get(sub.target)?.(); }
        const floor = this.o.minPollMs ?? 1000;
        wait = poll.hasMore ? floor : Math.max(floor, poll.nextPollMs);
      } catch (err) {
        if (err instanceof StorageError) throw err;
        if (signal.aborted) return;
        const message = (err as Error).message;
        if (err instanceof McpError && err.final) {
          state.stop(sub.id, message);
          this.o.activity?.({ kind: "subscription-stopped" });
          log("error", `${sub.id}: stopped, the server refused the subscription: ${message}`);
          return;
        }
        failures++;
        this.o.activity?.({ kind: "poll-failed", unauthorized: err instanceof McpError && err.unauthorized });
        wait = this.backoff(failures);
        log(err instanceof McpError && err.unauthorized ? "error" : "warn", `${sub.id}: ${message}; next try in ${Math.round(wait / 1000)}s`);
      }
      await waitForPoll(wait, signal, this.o.pollWake, generation);
    }
  }

  private async workLoop(name: string, signal: AbortSignal): Promise<void> {
    const { state, log } = this.o;
    const config = this.o.config.targets[name]!;
    const target = this.o.target(name, config);
    const env = targetEnv(this.o.config);
    const { destination } = [...this.routes.values()].find((r) => r.target === name)!;
    const pidFile = join(this.o.config.stateDir, `${encodeURIComponent(name)}.pid`);
    if (await stopLeftover(pidFile)) log("warn", `${name}: stopped a run left over from before a crash`);
    while (!signal.aborted) {
      const at = state.nextAt(name);
      if (at === undefined || at > this.now()) {
        await this.idle(name, at === undefined ? undefined : at - this.now(), signal);
        continue;
      }
      if (config.batchSeconds) await sleep(config.batchSeconds * 1000, signal);
      if (signal.aborted) return;
      const allowedAt = state.runAllowedAt(name, config.maxRunsPerHour, this.now());
      if (allowedAt > this.now()) {
        this.o.activity?.({ kind: "rate-limited" });
        log("warn", `${name}: reached ${config.maxRunsPerHour} runs an hour; events wait until ${new Date(allowedAt).toISOString()}`);
        await sleep(allowedAt - this.now(), signal);
        continue;
      }
      const events = state.ready(name, this.now(), config.maxBatch);
      if (!events.length) continue;
      const keys = events.map((e) => e.key);
      state.startRun(name, keys, this.now());
      this.o.activity?.({ kind: "run-started", count: events.length });
      log("info", `${name}: running for ${events.length} event${events.length === 1 ? "" : "s"}`);
      const timeout = AbortSignal.timeout(Math.ceil(config.timeoutMinutes * 60_000));
      let result;
      try {
        result = await target.run(events, {
          target: name, pidFile, env, sessionId: state.session(name, destination), signal: AbortSignal.any([signal, timeout]),
        });
      } catch (err) {
        if (err instanceof StillRunningError) throw err;
        // Stopping the proxy is not the event's fault: keep it, count nothing.
        if (signal.aborted) return;
        const message = timeout.aborted ? `stopped after ${config.timeoutMinutes} minutes` : (err as Error).message;
        const dead = state.fail(keys, message, (n) => (n >= config.maxAttempts ? null : this.now() + this.backoff(n)));
        this.o.activity?.({ kind: "run-failed" });
        if (dead.length) this.o.activity?.({ kind: "dead-events", count: dead.length });
        log("warn", `${name}: failed: ${message}`);
        if (dead.length) log("error", `${name}: gave up on ${dead.length} event(s); see "mcp-event-proxy status"`);
        continue;
      }
      if (result.sessionId) state.setSession(name, destination, result.sessionId);
      state.complete(keys);
      this.o.activity?.({ kind: "run-finished" });
      log("info", `${name}: done`);
    }
  }

  private backoff(failures: number): number {
    const base = this.o.retryBaseMs ?? 5000;
    return Math.min(MAX_RETRY_MS, base * 2 ** (failures - 1)) * (0.8 + Math.random() * 0.4);
  }

  private idle(name: string, ms: number | undefined, signal: AbortSignal): Promise<void> {
    const wake = new AbortController();
    this.wakes.set(name, () => wake.abort());
    return sleep(ms ?? 2 ** 31 - 1, AbortSignal.any([signal, wake.signal]));
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const end = () => { clearTimeout(timer); signal.removeEventListener("abort", end); resolve(); };
    const timer = setTimeout(end, Math.min(ms, 2 ** 31 - 1));
    signal.addEventListener("abort", end, { once: true });
  });
}
