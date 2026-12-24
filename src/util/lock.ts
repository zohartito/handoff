import { promises as fs } from "node:fs";
import { assertSafeStatePath, readOrEmpty } from "./fs.js";
import { dirname } from "node:path";

/**
 * Cross-process advisory file lock for markdown read-modify-write paths.
 *
 * Uses `fs.open(path, 'wx')` — atomic exclusive create, supported on POSIX and
 * NTFS. On contention, retries with exponential backoff. Stale locks (process
 * crashed without cleanup) are reclaimed after STALE_MS only if their owner
 * is no longer alive. The age of the acquiring process is irrelevant.
 *
 * Only wrap RMW on markdown files. JSONL paths use fs.appendFile which is its
 * own sync boundary for single-line small writes.
 */

const INITIAL_BACKOFF_MS = 20;
const MAX_BACKOFF_MS = 500;
const RETRY_BUDGET_MS = 5000;
const STALE_MS = 10_000;
const PROCESS_START_MS = Date.now();

/** Exposed for tests so they can override timing. */
export const __lockConfig = {
  initialBackoffMs: INITIAL_BACKOFF_MS,
  maxBackoffMs: MAX_BACKOFF_MS,
  retryBudgetMs: RETRY_BUDGET_MS,
  staleMs: STALE_MS,
  processStartMs: PROCESS_START_MS,
};

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function tryCreateLock(lockPath: string): Promise<boolean> {
  await assertSafeStatePath(lockPath);
  await fs.mkdir(dirname(lockPath), { recursive: true });
  try {
    const handle = await fs.open(lockPath, "wx");
    // Write our pid + timestamp so a debugger can see who owns it.
    await handle.writeFile(
      JSON.stringify({ pid: process.pid, ts: Date.now() }),
      "utf8",
    );
    await handle.close();
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
}

async function maybeStealStaleLock(lockPath: string): Promise<boolean> {
  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    await assertSafeStatePath(lockPath);
    stat = await fs.lstat(lockPath);
  } catch {
    // Lock disappeared between the failed create and now — caller will retry
    // the create.
    return false;
  }
  const now = Date.now();
  const lockAgeMs = now - stat.mtimeMs;
  if (lockAgeMs <= __lockConfig.staleMs) return false;
  let owner: { pid?: number } = {};
  try { owner = JSON.parse(await readOrEmpty(lockPath)); } catch { /* old malformed lock */ }
  if (Number.isInteger(owner.pid) && owner.pid! > 0) {
    try {
      process.kill(owner.pid!, 0); // existence check only; does not send a signal
      return false;
    } catch (err) {
      // EPERM means the process exists but belongs to somebody else.
      if ((err as NodeJS.ErrnoException).code !== "ESRCH") return false;
    }
  }
  try {
    // Do not remove a replacement written while ownership was being checked.
    const current = await fs.lstat(lockPath);
    if (current.ino !== stat.ino || current.mtimeMs !== stat.mtimeMs) return false;
    await fs.unlink(lockPath);
    return true;
  } catch { /* another writer already released/reclaimed it */ }
  return false;
}

/**
 * Acquire an advisory lock on `<filePath>.lock`, run `fn`, release the lock.
 *
 * The lock is released whether `fn` resolves or rejects. If the lock cannot
 * be acquired within the retry budget, throws an Error.
 */
export class LockError extends Error {}

export async function withFileLock<T>(
  filePath: string,
  fn: () => Promise<T>,
): Promise<T> {
  await assertSafeStatePath(filePath);
  const lockPath = `${filePath}.lock`;
  const startedAt = Date.now();
  let backoff = __lockConfig.initialBackoffMs;

  while (true) {
    let acquired = false;
    try {
      acquired = await tryCreateLock(lockPath);
    } catch (err) {
      // Windows answers EPERM while the last owner's unlink is still finishing,
      // so retry. A real permission problem surfaces once the budget is spent.
      const maybeDeleting =
        process.platform === "win32" && (err as NodeJS.ErrnoException).code === "EPERM";
      if (!maybeDeleting || Date.now() - startedAt >= __lockConfig.retryBudgetMs) throw err;
    }
    if (acquired) {
      try {
        await assertSafeStatePath(filePath);
        return await fn();
      } finally {
        try {
          await fs.unlink(lockPath);
        } catch {
          // Best-effort. If the file is already gone (e.g. stolen), ignore.
        }
      }
    }

    // Contention: try stealing stale, otherwise back off.
    if (await maybeStealStaleLock(lockPath)) {
      // Immediate retry on next loop iteration — we just cleared it.
      continue;
    }

    const elapsed = Date.now() - startedAt;
    if (elapsed >= __lockConfig.retryBudgetMs) {
      throw new LockError(
        `withFileLock: could not acquire lock on ${filePath} within ` +
          `${__lockConfig.retryBudgetMs}ms (held by another process at ${lockPath}). ` +
          "Retry after the active writer finishes; stale locks are reclaimed only when their owner is gone.",
      );
    }

    await sleep(backoff);
    backoff = Math.min(backoff * 2, __lockConfig.maxBackoffMs);
  }
}
