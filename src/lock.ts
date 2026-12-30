import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * One proxy per state directory: two would overwrite each other's state.
 *
 * Node has no file lock of its own, so this holds SQLite's. The system lets go
 * of it when the process ends, however it ends, so there is no stale lock file
 * to judge and no moment when two processes both think they took it over.
 */
export function acquireLock(dir: string): () => void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "lock.db");
  const db = new DatabaseSync(file);
  try {
    chmodSync(file, 0o600);
    db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE");
  } catch (err) {
    db.close();
    if (/locked|busy/i.test((err as Error).message)) throw new Error("already running for this state directory");
    throw err;
  }
  return () => db.close();
}
