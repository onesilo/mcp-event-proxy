import { randomUUID } from "node:crypto";
import { mkdirSync, openSync, writeFileSync, fsyncSync, closeSync, renameSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { EventOccurrence, QueuedEvent } from "./types.ts";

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
  version: 1;
  subscriptions: Record<string, SubscriptionState>;
  queue: QueuedEvent[];
  dead: QueuedEvent[];
  sessions: Record<string, string>;
  /** Start times (epoch ms) of recent runs, per target, for the hourly limit. */
  runs: Record<string, number[]>;
}

/**
 * The proxy's memory, in one file.
 *
 * The rule that matters: a cursor and the events it passed over are saved in
 * the same atomic write. A crash therefore either repeats a poll or keeps the
 * events. It cannot move the cursor and forget what came before it.
 */
export class State {
  private data: Data;
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
    this.data = load(file);
  }

  subscription(id: string, fingerprint: string): SubscriptionState {
    const found = this.data.subscriptions[id];
    if (found && found.fingerprint === fingerprint) return found;
    this.mutate((d) => {
      d.subscriptions[id] = { fingerprint, cursor: null, seen: [] };
      setAside(d, (e) => e.subscription === id, "the subscription's settings changed");
    });
    return this.data.subscriptions[id]!;
  }

  /** Set aside waiting events that no configured subscription and target would run. */
  reconcile(targets: Map<string, string>): number {
    const lost = (e: QueuedEvent) => targets.get(e.subscription) !== e.target;
    const count = this.data.queue.filter(lost).length;
    if (count) this.mutate((d) => setAside(d, lost, "its subscription or target is no longer configured"));
    return count;
  }

  /** Save a poll's answer. Returns how many events were new. */
  recordPoll(id: string, target: string, poll: {
    events: EventOccurrence[]; cursor: string | null; truncated: boolean;
  }): number {
    const queuedAt = new Date().toISOString();
    let added = 0;
    this.mutate((d) => {
      const sub = d.subscriptions[id];
      if (!sub) throw new Error(`unknown subscription ${id}`);
      const seen = new Set(sub.seen);
      const push = (kind: QueuedEvent["kind"], event: EventOccurrence) => {
        d.queue.push({
          key: randomUUID(), subscription: id, target, kind, event,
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
    }, poll.events.length > 0 || poll.truncated || poll.cursor !== this.data.subscriptions[id]?.cursor
      || this.data.subscriptions[id]?.stopped !== undefined);
    return added;
  }

  stop(id: string, reason: string): void {
    this.mutate((d) => { const s = d.subscriptions[id]; if (s) s.stopped = reason; });
  }

  ready(target: string, now: number, max: number): QueuedEvent[] {
    return this.data.queue.filter((e) => e.target === target && e.notBefore <= now).slice(0, max);
  }

  /** When the next waiting event for this target may be tried. */
  nextAt(target: string): number | undefined {
    const times = this.data.queue.filter((e) => e.target === target).map((e) => e.notBefore);
    return times.length ? Math.min(...times) : undefined;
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
      d.dead.push(...dead);
    });
    return dead;
  }

  retryDead(): number {
    const count = this.data.dead.length;
    this.mutate((d) => {
      d.queue.push(...d.dead.map((e) => ({ ...e, attempts: 0, notBefore: 0 })));
      d.dead = [];
    });
    return count;
  }

  session(target: string): string | undefined { return this.data.sessions[target]; }
  setSession(target: string, id: string | undefined): void {
    if (this.data.sessions[target] === id) return;
    this.mutate((d) => { if (id) d.sessions[target] = id; else delete d.sessions[target]; });
  }

  startRun(target: string, keys: string[], now: number): void {
    const begun = new Set(keys);
    this.mutate((d) => {
      for (const e of d.queue) if (begun.has(e.key)) e.starts++;
      d.runs[target] = [...(d.runs[target] ?? []).filter((t) => t > now - 3_600_000), now];
    });
  }

  /** Epoch ms when a run is allowed again, or 0 for now. */
  runAllowedAt(target: string, perHour: number, now: number): number {
    const recent = (this.data.runs[target] ?? []).filter((t) => t > now - 3_600_000);
    return recent.length < perHour ? 0 : recent[recent.length - perHour]! + 3_600_000;
  }

  snapshot(): Readonly<Data> { return this.data; }

  private mutate(change: (d: Data) => void, persist = true): void {
    // Change a copy, so a failed write leaves memory and disk agreeing.
    const next = structuredClone(this.data);
    change(next);
    if (persist) save(this.file, next);
    this.data = next;
  }
}

function setAside(d: Data, match: (e: QueuedEvent) => boolean, reason: string): void {
  d.dead.push(...d.queue.filter(match).map((e) => ({ ...e, lastError: reason })));
  d.queue = d.queue.filter((e) => !match(e));
}

function load(file: string): Data {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return { version: 1, subscriptions: {}, queue: [], dead: [], sessions: {}, runs: {} };
  }
  const data = JSON.parse(text) as Data;
  if (data.version !== 1) throw new Error(`${file} was written by a different version of mcp-event-proxy`);
  return data;
}

function save(file: string, data: Data): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(data));
    fsyncSync(fd);
  } finally { closeSync(fd); }
  renameSync(tmp, file);
  // The rename itself must reach the disk too.
  const dir = openSync(dirname(file), "r");
  try { fsyncSync(dir); } finally { closeSync(dir); }
}
