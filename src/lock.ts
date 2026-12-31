import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { privateDir, privateLockFile } from "./files.ts";

// Node closes a database that nothing refers to any more, and that would let go of the lock.
const held = new Set<DatabaseSync>();

/**
 * One proxy per state directory: two would overwrite each other's state.
 *
 * Node has no file lock of its own, so this holds SQLite's. The system lets go
 * of it when the process ends, however it ends, so there is no stale lock file
 * to judge and no moment when two processes both think they took it over.
 */
export class LockHeldError extends Error {}

export function acquireLock(dir: string): () => void {
  const release = tryLock(dir, "lock.db");
  if (!release) throw new LockHeldError("already running for this state directory");
  return release;
}

/** Returns undefined when someone else holds it. */
export function tryLock(dir: string, name: string): (() => void) | undefined {
  // What is in here decides which processes are stopped, so nobody else may write to it.
  privateDir(dir);
  const file = join(dir, name);
  privateLockFile(file);
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE");
  } catch (err) {
    db.close();
    if (/locked|busy/i.test((err as Error).message)) return undefined;
    throw err;
  }
  held.add(db);
  return () => { if (held.delete(db)) db.close(); };
}
