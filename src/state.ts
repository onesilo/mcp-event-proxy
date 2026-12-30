import { randomUUID } from "node:crypto";
import { readPrivate, saveJson } from "./files.ts";
import type { EventOccurrence, QueuedEvent, Route } from "./types.ts";

const SEEN_LIMIT = 2000;

interface SubscriptionState {
  /** Changes when the event name, arguments or server change: old cursors do not carry over. */
  fingerprint: string;
  cursor: string | null;
  seen: string[];
  stopped?: string;
  lastPollAt?: string;
}

interface Data {
  version: 2;
  subscriptions: Record<string, SubscriptionState>;
  queue: QueuedEvent[];
  dead: QueuedEvent[];
  sessions: Record<string, { id: string; destination: string }>;
  /** Start times (epoch ms) of recent runs, per target, for the hourly limit. */
  runs: Record<string, number[]>;
}

/**
 * A save failed, perhaps after the new file was already in place. What is in
 * memory may then be older than the disk, so this object must not be used again.
 */
export class StorageError extends Error {}

const HOUR = 3_600_000;

/** When an event may be tried. No delay is this long, so a later time was saved before the clock was set back. */
const due = (e: QueuedEvent, now: number) => (e.notBefore > now + HOUR ? 0 : e.notBefore);

const sameRoute = (a: Route, b: Route | undefined) =>
  b !== undefined && a.target === b.target && a.source === b.source && a.destination === b.destination;

/**
 * The proxy's memory, in one file.
 *
 * The rule that matters: a cursor and the events it passed over are saved in
 * the same atomic write. A crash therefore either repeats a poll or keeps the
 * events. It cannot move the cursor and forget what came before it.
 */
export class State {
  private data: Data;
  private broken = false;
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
    this.data = load(file);
  }

  subscription(id: string, fingerprint: string): SubscriptionState {
    const found = this.data.subscriptions[id];
    if (found && found.fingerprint === fingerprint) return found;
    this.mutate((d) => { d.subscriptions[id] = { fingerprint, cursor: null, seen: [] }; });
    return this.data.subscriptions[id]!;
  }

  /** Set aside waiting events that came from, or would go to, something else than is configured now. */
  reconcile(routes: Map<string, Route>): number {
    const lost = (e: QueuedEvent) => !sameRoute(e, routes.get(e.subscription));
    const count = this.data.queue.filter(lost).length;
    if (count) this.mutate((d) => setAside(d, lost, "its subscription or target was changed or removed"));
    return count;
  }

  /** Save a poll's answer. Returns how many events were new. */
  recordPoll(id: string, route: Route, poll: {
    events: EventOccurrence[]; cursor: string | null; truncated: boolean;
  }): number {
    const queuedAt = new Date().toISOString();
    const known = this.data.subscriptions[id];
    if (known && !poll.events.length && !poll.truncated && poll.cursor === known.cursor && known.stopped === undefined) {
      // Nothing to save. Most polls are like this, so do not copy everything for them.
      this.usable();
      known.lastPollAt = queuedAt;
      return 0;
    }
    let added = 0;
    this.mutate((d) => {
      const sub = d.subscriptions[id];
      if (!sub) throw new Error(`unknown subscription ${id}`);
      const seen = new Set(sub.seen);
      const push = (kind: QueuedEvent["kind"], event: EventOccurrence) => {
        d.queue.push({
          key: randomUUID(), subscription: id, ...route, kind, event,
          queuedAt, attempts: 0, starts: 0, notBefore: 0,
        });
        added++;
      };
      // An event type without history has no cursor, and then no gap to report.
      // Losing a cursor we had is one.
      if (poll.cursor !== null ? poll.truncated : sub.cursor !== null) push("gap", { eventId: `gap-${randomUUID()}`, name: "gap", timestamp: queuedAt });
      for (const event of poll.events) {
        if (seen.has(event.eventId)) continue;
        seen.add(event.eventId);
        push("event", event);
      }
      sub.seen = [...seen].slice(-SEEN_LIMIT);
      sub.cursor = poll.cursor;
      sub.lastPollAt = queuedAt;
      delete sub.stopped;
    });
    return added;
  }

  stop(id: string, reason: string): void {
    this.mutate((d) => { const s = d.subscriptions[id]; if (s) s.stopped = reason; });
  }

  ready(target: string, now: number, max: number): QueuedEvent[] {
    return this.data.queue.filter((e) => e.target === target && due(e, now) <= now).slice(0, max);
  }

  /** When the next waiting event for this target may be tried. */
  nextAt(target: string, now: number): number | undefined {
    let next: number | undefined;
    for (const e of this.data.queue) {
      if (e.target !== target) continue;
      const at = due(e, now);
      if (next === undefined || at < next) next = at;
    }
    return next;
  }

  complete(keys: string[]): void {
    const done = new Set(keys);
    this.mutate((d) => { d.queue = d.queue.filter((e) => !done.has(e.key)); });
  }

  /** Put events back for later, or set them aside after the last attempt. */
  fail(keys: string[], error: string, retryAt: (attempts: number) => number | null): QueuedEvent[] {
    const failed = new Set(keys);
    const dead: QueuedEvent[] = [];
    this.mutate((d) => {
      d.queue = d.queue.filter((e) => {
        if (!failed.has(e.key)) return true;
        e.attempts++;
        e.lastError = error.slice(0, 500);
        const at = retryAt(e.attempts);
        if (at === null) { dead.push(e); return false; }
        e.notBefore = at;
        return true;
      });
      for (const e of dead) d.dead.push(e);
    });
    return dead;
  }

  /**
   * Queue failed events again. Those from before a settings change stay set
   * aside, unless `adopt` says to send them where the subscription goes now.
   */
  retryDead(routes: Map<string, Route>, adopt = false): { queued: number; kept: number } {
    let queued = 0;
    // Events from before the change may still be waiting, when nothing ran since.
    if (adopt) this.reconcile(routes);
    this.mutate((d) => {
      d.dead = d.dead.filter((e) => {
        const route = routes.get(e.subscription);
        if (!route || (!adopt && !sameRoute(e, route))) return true;
        d.queue.push({ ...e, ...route, attempts: 0, notBefore: 0 });
        queued++;
        return false;
      });
    });
    return { queued, kept: this.data.dead.length };
  }

  session(target: string, destination: string): string | undefined {
    const saved = this.data.sessions[target];
    return saved?.destination === destination ? saved.id : undefined;
  }
  setSession(target: string, destination: string, id: string): void {
    if (this.session(target, destination) === id) return;
    this.mutate((d) => { d.sessions[target] = { id, destination }; });
  }

  startRun(target: string, keys: string[], now: number): void {
    const begun = new Set(keys);
    this.mutate((d) => {
      for (const e of d.queue) if (begun.has(e.key)) e.starts++;
      d.runs[target] = [...(d.runs[target] ?? []).filter((t) => t > now - HOUR && t <= now + HOUR), now];
    });
  }

  /** Epoch ms when a run is allowed again, or 0 for now. */
  runAllowedAt(target: string, perHour: number, now: number): number {
    const recent = (this.data.runs[target] ?? []).filter((t) => t > now - HOUR && t <= now + HOUR).sort((a, b) => a - b);
    return recent.length < perHour ? 0 : recent[recent.length - perHour]! + HOUR;
  }

  snapshot(): Readonly<Data> { return this.data; }

  private usable(): void {
    if (this.broken) throw new StorageError("the state could not be saved earlier");
  }

  private mutate(change: (d: Data) => void): void {
    this.usable();
    const next = structuredClone(this.data);
    change(next);
    try { saveJson(this.file, next); }
    catch (err) {
      this.broken = true;
      throw new StorageError(`the state could not be saved: ${(err as Error).message}`);
    }
    this.data = next;
  }
}

function setAside(d: Data, match: (e: QueuedEvent) => boolean, reason: string): void {
  // One by one: a call cannot take a very long list of arguments.
  for (const e of d.queue) if (match(e)) d.dead.push({ ...e, lastError: reason });
  d.queue = d.queue.filter((e) => !match(e));
}

function load(file: string): Data {
  const text = readPrivate(file);
  if (text === undefined) return { version: 2, subscriptions: {}, queue: [], dead: [], sessions: {}, runs: {} };
  const data = JSON.parse(text) as Data;
  // Version 1 was only ever a prototype, and its event ids could collide.
  if (data.version !== 2) throw new Error(`${file} was written by another version of mcp-event-proxy; move it away to start again`);
  return data;
}
