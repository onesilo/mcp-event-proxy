import { closeSync, constants, fstatSync, lstatSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ensureDirectory, ownedFile, type NotificationKind } from "./service.ts";
import type { ServiceActivity } from "./service-activity.ts";

type Lifecycle = { kind: "service-started" | "service-stopped" | "service-failed" }
  | { kind: "service-blocked"; reason: "process" | "storage" };
export type Diagnostic = ServiceActivity | Lifecycle;
const LIMIT = 256 * 1024;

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
    case "service-started": case "service-stopped": case "service-failed":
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
  /** A permanently blocked service restarts under launchd; don't spam its owner. */
  shouldNotifyBlocked(now = Date.now()): boolean {
    const marker = this.file + ".blocked";
    ensureDirectory(dirname(this.file), this.uid);
    if (exists(marker) && now - ownedFile(marker, this.uid).mtimeMs < 5 * 60_000) return false;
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

export function reporter(log: ServiceLog, notify: (kind: NotificationKind) => void) {
  return (event: Diagnostic): void => {
    try { log.write(event); } catch { /* Do not fail polling or agents over diagnostics. */ }
    if (event.kind === "dead-events" || event.kind === "subscription-stopped" || event.kind === "service-blocked") {
      if (event.kind === "service-blocked") {
        try { if (!log.shouldNotifyBlocked()) return; } catch { /* Still notify if the marker is unavailable. */ }
      }
      try { notify(event.kind); } catch { /* desktop notifications are best-effort */ }
    }
  };
}
