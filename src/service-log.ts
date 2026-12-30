import { closeSync, constants, fstatSync, lstatSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ensureDirectory, ownedFile, type NotificationKind } from "./service.ts";
import type { ServiceActivity } from "./service-activity.ts";

/** A failure may last all night: one notice an hour is enough. */
const REPEAT_MS = 60 * 60_000;

type Lifecycle = { kind: "service-started" | "service-stopped" | "service-failed" | "service-config-failed" | "service-lock-held" }
  | { kind: "service-blocked"; reason: "process" | "storage" };
export type Diagnostic = ServiceActivity | Lifecycle;
const LIMIT = 256 * 1024;
type ThrottledNotice = Exclude<NotificationKind, "dead-events">;
const markerSuffix: Record<ThrottledNotice, string> = {
  "service-blocked": ".blocked", "service-failed": ".failed", "poll-unauthorized": ".unauthorized",
  "subscription-stopped": ".subscription-stopped", "service-config-failed": ".config", "service-lock-held": ".lock-held",
};

function exists(file: string): boolean {
  try { lstatSync(file); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

/** Whitelist fields, including at runtime; never accept arbitrary text or extra fields. */
function line(event: Diagnostic): string | undefined {
  const at = new Date().toISOString();
  switch (event.kind) {
    case "poll": case "run-started": case "dead-events":
      return JSON.stringify({ at, kind: event.kind, count: Number.isSafeInteger(event.count) && event.count >= 0 ? event.count : 0 }) + "\n";
    case "poll-failed":
      return JSON.stringify({ at, kind: event.kind, unauthorized: event.unauthorized === true }) + "\n";
    case "service-blocked":
      return JSON.stringify({ at, kind: event.kind, reason: event.reason === "process" ? "process" : "storage" }) + "\n";
    case "subscription-stopped": case "run-finished": case "run-failed": case "rate-limited":
    case "service-started": case "service-stopped": case "service-failed": case "service-config-failed": case "service-lock-held":
      return JSON.stringify({ at, kind: event.kind }) + "\n";
    default: return undefined;
  }
}

/** At most two private files, each bounded; no subprocess output or error text. */
export class ServiceLog {
  private readonly file: string;
  private readonly uid: number;
  private readonly limit: number;
  constructor(file: string, uid: number, limit = LIMIT) {
    this.file = file;
    this.uid = uid;
    this.limit = limit;
  }
  /** Repeated failures may survive a launchd restart; throttle each reason independently. */
  shouldNotify(kind: ThrottledNotice, now = Date.now()): boolean {
    const marker = this.file + markerSuffix[kind];
    ensureDirectory(dirname(this.file), this.uid);
    if (exists(marker) && now - ownedFile(marker, this.uid).mtimeMs < REPEAT_MS) return false;
    const fd = openSync(marker, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.uid !== this.uid || (st.mode & 0o077) !== 0) throw new Error("Unsafe service notice marker.");
      writeFileSync(fd, "1");
    } finally { closeSync(fd); }
    return true;
  }
  write(event: Diagnostic): void {
    const entry = line(event);
    if (entry === undefined || Buffer.byteLength(entry) > this.limit) return;
    ensureDirectory(dirname(this.file), this.uid);
    const bytes = Buffer.byteLength(entry);
    const backup = this.file + ".1";
    // With an old, oversized log, discard it instead of rotating an oversized file.
    if (exists(backup) && ownedFile(backup, this.uid).size > this.limit) rmSync(backup);
    if (exists(this.file)) {
      const prev = ownedFile(this.file, this.uid);
      if (prev.size + bytes > this.limit) {
        if (exists(backup)) { ownedFile(backup, this.uid); rmSync(backup); }
        if (prev.size <= this.limit) renameSync(this.file, backup);
        else rmSync(this.file);
      }
    }
    const fd = openSync(this.file, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.uid !== this.uid || (st.mode & 0o077) !== 0 || st.size + bytes > this.limit) {
        throw new Error("Unsafe service log.");
      }
      writeFileSync(fd, entry, "utf8");
    } finally { closeSync(fd); }
  }
}

/** `spare` remembers the last notice when the service's own folder cannot be used. */
export function reporter(log: ServiceLog, notify: (kind: NotificationKind) => void, spare?: ServiceLog) {
  const lastNotice = new Map<NotificationKind, number>();
  return (event: Diagnostic): void => {
    try { log.write(event); } catch { /* Do not fail polling or agents over diagnostics. */ }
    const kind = event.kind === "poll-failed" && event.unauthorized === true ? "poll-unauthorized" : event.kind;
    if (kind === "dead-events" || kind === "subscription-stopped" || kind === "service-blocked" || kind === "service-failed" || kind === "poll-unauthorized" || kind === "service-config-failed" || kind === "service-lock-held") {
      if (kind !== "dead-events") {
        const now = Date.now();
        if (now - (lastNotice.get(kind) ?? -Infinity) < REPEAT_MS) return;
        try { if (!log.shouldNotify(kind, now)) return; }
        catch {
          // launchd starts a failing service every 30 seconds. If nothing can
          // remember the last notice, say nothing rather than that often.
          try { if (!spare?.shouldNotify(kind, now)) return; } catch { return; }
        }
        lastNotice.set(kind, now);
      }
      try { notify(kind); } catch { /* desktop notifications are best-effort */ }
    }
  };
}
