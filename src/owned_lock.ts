import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Publish the complete owner record without replacing an existing lock. */
export function acquireOwnedLock(
  lock: string, owner: number | { pid: number; batchRecoveryToken?: string; runDirectory?: string },
): () => void {
  const staged = path.join(path.dirname(lock), `.lock-owner-${randomUUID()}.tmp`);
  const fd = fs.openSync(staged, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(owner));
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    // A hard link makes the existing bytes visible in one exclusive filesystem operation.
    fs.linkSync(staged, lock);
  } finally {
    // A leftover staging file cannot claim the lock if the process stops here.
    try { fs.unlinkSync(staged); } catch { /* The staged name is unique and is never read as a lock. */ }
  }
  return () => fs.unlinkSync(lock);
}
