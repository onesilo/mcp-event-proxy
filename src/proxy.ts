import { readdirSync } from "node:fs";
import { join } from "node:path";
import { type Config, type SubscriptionConfig, type TargetConfig, routes, targetEnv } from "./config.ts";
import { McpClient, McpError } from "./mcp.ts";
import { SignInChangedError } from "./oauth.ts";
import { type State, StorageError } from "./state.ts";
import { StillRunningError, stopLeftover } from "./targets/process.ts";
import { withSignIns } from "./token.ts";
import type { Route, Target } from "./types.ts";
import { waitForPoll, type PollWake, type ServiceActivity } from "./service-activity.ts";

export interface ProxyOptions {
  config: Config;
  state: State;
  /** `signIn` is the OAuth sign-in this start began with, null for none. Its tokens must come from that one. */
  client(server: string, signIn?: string | null): McpClient;
  target(name: string, config: TargetConfig): Target;
  log(level: "info" | "warn" | "error", message: string): void;
  /** The OAuth sign-in a server has now, if it uses one. */
  signIn?(server: string): string | undefined;
  /** Tests shorten the waits. */
  minPollMs?: number;
  retryBaseMs?: number;
  signInCheckMs?: number;
  finishMs?: number;
  now?(): number;
  /** Metadata-only diagnostics for the unattended service. */
  activity?(event: ServiceActivity): void;
  pollWake?: PollWake;
  /** The service pins executable paths for execution, but keeps the written configuration's routes. */
  routeConfig?: Config;
}

const MAX_RETRY_MS = 30 * 60_000;

/** One poll loop per subscription, one worker per target, and the state between them. */
export class Proxy {
  private readonly o: ProxyOptions;
  private readonly wakes = new Map<string, () => void>();
  private readonly routes: Map<string, Route>;
  private readonly signIns = new Map<string, string | undefined>();
  constructor(options: ProxyOptions) {
    this.o = options;
    for (const name of Object.keys(options.config.servers)) this.signIns.set(name, options.signIn?.(name));
    this.routes = routes(options.routeConfig ?? options.config, (name) => this.signIns.get(name));
  }

  /** The sign-in of each OAuth server when this proxy started. */
  private began(): Map<string, string | null> {
    return new Map([...this.signIns].filter(([name]) => this.o.config.servers[name]!.auth === "oauth").map(([name, id]) => [name, id ?? null]));
  }

  private checkSignIn(server: string): void {
    if (this.o.signIn && this.o.signIn(server) !== this.signIns.get(server)) {
      throw new SignInChangedError(`the sign-in for ${server} changed; start again to use it`);
    }
  }

  /**
   * Runs until `signal` aborts. Events in progress then stay queued. If one
   * loop fails for good, the others are stopped and waited for before this
   * throws, so nothing is still running when the caller gives up the lock.
   */
  async run(outer: AbortSignal): Promise<void> {
    const failed = new AbortController();
    const signal = AbortSignal.any([outer, failed.signal]);
    // When a loop fails, a delivery on its way gets a little longer: cut off, it would be sent twice.
    const late = new AbortController();
    failed.signal.addEventListener("abort", () => { setTimeout(() => late.abort(), this.o.finishMs ?? 30_000).unref(); });
    const delivery = AbortSignal.any([outer, late.signal]);
    // Also for targets that are no longer used: their events may be queued for another one.
    for (const file of readdirSync(this.o.config.stateDir).filter((f) => f.endsWith(".pid"))) {
      if (await stopLeftover(join(this.o.config.stateDir, file))) this.o.log("warn", `${decodeURIComponent(file.slice(0, -4))}: stopped a run left over from before a crash`);
    }
    if (signal.aborted) return;
    const lost = this.o.state.reconcile(this.routes);
    if (lost) {
      this.o.activity?.({ kind: "dead-events", count: lost });
      this.o.log("warn", `set aside ${lost} event(s) whose subscription or target was changed or removed`);
    }
    let first: unknown;
    const guard = (loop: Promise<void>) => loop.catch((err: unknown) => {
      // A sign-in change is a normal restart, not a reason to hide a failed
      // save or a group that we couldn't stop during that restart.
      if (first === undefined || (first instanceof SignInChangedError && !(err instanceof SignInChangedError))) first = err;
      failed.abort();
    });
    const used = new Set(this.o.config.subscriptions.map((s) => s.target));
    await Promise.all([
      ...this.o.config.subscriptions.map((s) => guard(this.pollLoop(s, signal))),
      ...[...used].map((name) => guard(this.workLoop(name, signal, delivery))),
      guard(this.signInLoop(signal)),
    ]);
    if (first !== undefined) throw first;
  }

  /** Polls may be hours apart or have stopped for good, so look at the saved sign-ins on their own. */
  private async signInLoop(signal: AbortSignal): Promise<void> {
    const names = [...this.began().keys()];
    if (!this.o.signIn || !names.length) return;
    for (;;) {
      await sleep(this.o.signInCheckMs ?? 5000, signal);
      if (signal.aborted) return;
      for (const name of names) this.checkSignIn(name);
    }
  }

  private now(): number { return this.o.now?.() ?? Date.now(); }

  private async pollLoop(sub: SubscriptionConfig, signal: AbortSignal): Promise<void> {
    const { state, log } = this.o;
    const client = this.o.client(sub.server, this.began().get(sub.server));
    const route = this.routes.get(sub.id)!;
    state.subscription(sub.id, route.source);
    let failures = 0;
    while (!signal.aborted) {
      let wait: number;
      const generation = this.o.pollWake?.generation;
      const wake = new AbortController();
      const unsubscribe = this.o.pollWake?.subscribe(() => wake.abort());
      const polling = AbortSignal.any([signal, wake.signal]);
      try {
        const poll = await client.poll({
          name: sub.event, arguments: sub.arguments, cursor: state.subscription(sub.id, route.source).cursor,
          ...(sub.maxAgeMinutes ? { maxAgeMs: Math.round(sub.maxAgeMinutes * 60_000) } : {}),
        }, polling);
        this.checkSignIn(sub.server);
        const added = state.recordPoll(sub.id, route, poll);
        this.o.activity?.({ kind: "poll", count: added });
        if (failures) log("info", `${sub.id}: connected again`);
        failures = 0;
        if (added) { log("info", `${sub.id}: ${added} new`); this.wakes.get(sub.target)?.(); }
        const floor = this.o.minPollMs ?? 1000;
        wait = poll.hasMore ? floor : Math.max(floor, poll.nextPollMs);
      } catch (err) {
        if (err instanceof StorageError || err instanceof StillRunningError || err instanceof SignInChangedError) throw err;
        this.checkSignIn(sub.server);
        if (signal.aborted) return;
        // A wake interrupted this request, not the subscription. Retry now;
        // token refreshes already sent finish and save before this happens.
        if (wake.signal.aborted) continue;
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
      } finally { unsubscribe?.(); }
      await waitForPoll(wait, signal, this.o.pollWake, generation);
    }
  }

  private async workLoop(name: string, signal: AbortSignal, delivery: AbortSignal): Promise<void> {
    const { state, log } = this.o;
    const config = this.o.config.targets[name]!;
    const target = this.o.target(name, config);
    const env = withSignIns(targetEnv(this.o.config), this.began());
    // An agent gets all sign-ins, also for servers that send it no events. A webhook gets
    // none, so what it has accepted is done, whatever changed meanwhile.
    const given = config.type === "webhook" ? [] : [...this.began().keys()];
    const checkSignIns = () => { for (const server of given) this.checkSignIn(server); };
    const feeding = this.o.config.subscriptions.filter((s) => s.target === name).map((s) => s.server);
    const { destination } = [...this.routes.values()].find((r) => r.target === name)!;
    const pidFile = join(this.o.config.stateDir, `${encodeURIComponent(name)}.pid`);
    while (!signal.aborted) {
      const at = state.nextAt(name, this.now());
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
      for (const server of [...given, ...feeding]) this.checkSignIn(server);
      state.startRun(name, keys, this.now());
      this.o.activity?.({ kind: "run-started", count: events.length });
      log("info", `${name}: running for ${events.length} event${events.length === 1 ? "" : "s"}`);
      const timeout = AbortSignal.timeout(Math.ceil(config.timeoutMinutes * 60_000));
      let result;
      try {
        result = await target.run(events, {
          target: name, pidFile, env, authGrace: given.length > 0, sessionId: state.session(name, destination),
          signal: AbortSignal.any([config.type === "webhook" ? delivery : signal, timeout]),
        });
      } catch (err) {
        if (err instanceof StillRunningError) throw err;
        // Stopping the proxy is not the event's fault: keep it, count nothing.
        if (signal.aborted) return;
        checkSignIns();
        const message = timeout.aborted ? `stopped after ${config.timeoutMinutes} minutes` : (err as Error).message;
        const dead = state.fail(keys, message, (n) => (n >= config.maxAttempts ? null : this.now() + this.backoff(n)));
        this.o.activity?.({ kind: "run-failed" });
        if (dead.length) this.o.activity?.({ kind: "dead-events", count: dead.length });
        log("warn", `${name}: failed: ${message}`);
        if (dead.length) log("error", `${name}: gave up on ${dead.length} event(s); see "mcp-event-proxy status"`);
        continue;
      }
      // The agent may have lost its access half way: keep the events, for the person to decide.
      checkSignIns();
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
