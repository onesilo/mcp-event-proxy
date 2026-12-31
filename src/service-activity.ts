/** Service diagnostics carry only fixed codes and counts, never event content. */
export type ServiceActivity =
  | { kind: "poll"; count: number }
  | { kind: "poll-failed"; unauthorized: boolean }
  | { kind: "subscription-stopped" }
  | { kind: "run-started"; count: number }
  | { kind: "run-finished" }
  | { kind: "run-failed" }
  | { kind: "dead-events"; count: number }
  | { kind: "rate-limited" };

/** Poll delays may be interrupted by a sleep/wake observation. */
export interface PollWake {
  generation: number;
  subscribe(listener: () => void): () => void;
}

/**
 * Timers cannot fire while the laptop is asleep. A large wall-clock gap
 * between regular ticks is a conservative wake signal (clock changes or
 * event-loop stalls may also cause an extra poll, which is harmless).
 */
export class WakeMonitor implements PollWake {
  generation = 0;
  private last: number;
  private listeners = new Set<() => void>();
  private readonly now: () => number;
  private readonly thresholdMs: number;
  constructor(now: () => number = Date.now, thresholdMs = 2_000) {
    this.now = now;
    this.thresholdMs = thresholdMs;
    this.last = now();
  }
  tick(): void {
    const at = this.now();
    const elapsed = at - this.last;
    this.last = at;
    if (elapsed <= this.thresholdMs && elapsed >= 0) return;
    this.generation += 1;
    for (const listener of this.listeners) listener();
  }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  start(): () => void {
    this.last = this.now();
    const timer = setInterval(() => this.tick(), 1_000);
    timer.unref();
    return () => clearInterval(timer);
  }
}

/** If the wake happened during the in-flight poll, skip the following delay. */
export function waitForPoll(ms: number, signal: AbortSignal, wake?: PollWake, generation?: number): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted || (wake && wake.generation !== generation)) return resolve();
    let unsubscribe: (() => void) | undefined;
    const end = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", end);
      unsubscribe?.();
      resolve();
    };
    const timer = setTimeout(end, Math.min(ms, 2 ** 31 - 1));
    signal.addEventListener("abort", end, { once: true });
    unsubscribe = wake?.subscribe(end);
  });
}
