/** One event as a server delivered it. `data` is untrusted text from outside. */
export interface EventOccurrence {
  eventId: string;
  name: string;
  timestamp?: string;
  data?: unknown;
}

/** Where a subscription's events come from and go to, as configured now. */
export interface Route {
  target: string;
  /** The server, event and arguments. */
  source: string;
  /** What the target name stands for: a program and folder, or a URL. */
  destination: string;
}

export interface QueuedEvent extends Route {
  /** Our own id for this entry. */
  key: string;
  subscription: string;
  /** `gap`: the server said it skipped events, so the agent should catch up. */
  kind: "event" | "gap";
  event: EventOccurrence;
  queuedAt: string;
  /** Runs that failed. */
  attempts: number;
  /** Runs that began, finished or not. */
  starts: number;
  /** Epoch ms before which this is not tried again. */
  notBefore: number;
  lastError?: string;
}

export interface TargetContext {
  target: string;
  /** Agent session to continue, when the target keeps one. */
  sessionId?: string;
  signal: AbortSignal;
  /** The environment for a program, without the proxy's own secrets. */
  env?: NodeJS.ProcessEnv;
  /** Where a target notes the program it started. */
  pidFile?: string;
  /** Give an already-sent OAuth refresh time to save its response when stopping. */
  authGrace?: boolean;
}

/** Resolving means the agent finished its run. Anything else is a throw. */
export interface TargetResult {
  sessionId?: string;
  summary?: string;
}

export interface Target {
  run(events: QueuedEvent[], ctx: TargetContext): Promise<TargetResult>;
}
