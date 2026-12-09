// Private state files (OAuth client and refresh-token hashes). One server
// process owns each file. Reads refuse anything that is not a regular file
// owned by this user and closed to group and others; writes go to a fresh
// 0600 temp file, fsync, rename, then fsync the directory.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** A private state file could not be read or written safely. */
export class PrivateStateError extends Error {}

const MAX_BYTES = 1_000_000;

/** Parse a private JSON file, or undefined when it does not exist. Throws PrivateStateError otherwise. */
export function loadPrivateJson(file: string): unknown {
  let fd: number | undefined;
  try {
    if (!fs.lstatSync(file).isFile()) throw new Error("not a regular file");
    fd = fs.openSync(
      file,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error("not a regular file");
    if ((st.mode & 0o077) !== 0)
      throw new Error(`mode ${(st.mode & 0o777).toString(8)} is open to group or others`);
    if (process.getuid && st.uid !== process.getuid()) throw new Error("owned by another user");
    if (st.size > MAX_BYTES) throw new Error("larger than 1 MB");
    return JSON.parse(fs.readFileSync(fd, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new PrivateStateError(`${file}: ${(e as Error).message}`);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Atomically replace a private JSON file. Throws PrivateStateError on failure. */
export function savePrivateJson(file: string, value: unknown): void {
  const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fd = fs.openSync(
      temp,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
      0o600,
    );
    fs.writeFileSync(fd, JSON.stringify(value));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temp, file);
    const dir = fs.openSync(path.dirname(file), fs.constants.O_RDONLY);
    try {
      fs.fsyncSync(dir);
    } finally {
      fs.closeSync(dir);
    }
  } catch (e) {
    throw new PrivateStateError(`${file}: could not be saved (${(e as Error).message})`);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try {
      fs.unlinkSync(temp);
    } catch {
      // The rename consumed it, or it was never created.
    }
  }
}
