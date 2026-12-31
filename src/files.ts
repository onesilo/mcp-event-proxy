import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Replace a file in one step, readable only by this user. After a crash it holds the old or the new content. */
export function saveJson(file: string, data: unknown): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  // A new name each time, so nobody can have put a link in its place.
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(tmp, "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify(data));
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(tmp, file);
  } catch (err) { rmSync(tmp, { force: true }); throw err; }
  syncDir(dirname(file));
}

/** Remove a file so that it does not come back after a power cut. */
export function removeFile(file: string): void {
  rmSync(file, { force: true });
  syncDir(dirname(file));
}

/** A rename or removal is a change to the directory, which must reach the disk too. */
export function syncDir(dir: string): void {
  const fd = openSync(dir, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Make a directory for secrets, and refuse one that others can use. */
export function privateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  checkPrivateDir(dir);
}

/** The same check for a directory we only read from. A missing one is fine: there is nothing in it. */
export function checkPrivateDir(dir: string): void {
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (!st) return;
  if (!st.isDirectory() || st.uid !== process.getuid?.() || (st.mode & 0o077) !== 0) {
    throw new Error(`${dir} must be a directory that is yours alone (chmod 700)`);
  }
}

/** Read a file of secrets. Undefined when there is none; an error when others could have read or written it. */
export function readPrivate(file: string): string | undefined {
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw err; }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== process.getuid?.() || (st.mode & 0o077) !== 0) {
      throw new Error(`${file} must be a file that is yours alone (chmod 600)`);
    }
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}

/**
 * Make an empty file for SQLite, and refuse one that is not ours alone. An
 * existing file is looked at but not opened: closing it again would let go of
 * a lock that this process already holds on it.
 */
export function privateLockFile(file: string): void {
  try { closeSync(openSync(file, "wx", 0o600)); }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; }
  const st = lstatSync(file);
  if (!st.isFile() || st.uid !== process.getuid?.() || (st.mode & 0o077) !== 0) {
    throw new Error(`${file} must be a file that is yours alone (chmod 600)`);
  }
}
