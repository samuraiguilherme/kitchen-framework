import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { fault } from "./faults.ts";

// Ownership-safe lock built from exclusive generation files.
//
// Lock state is a directory of gen-<n>.json files. Taking a free or dead lock
// creates the next generation with an atomic hard link from a fully written
// temporary file, so exactly one contender wins and no contender ever deletes
// a file to take over. A generation file therefore never exists without its
// complete owner metadata. Release is an exclusive gen-<n>.released marker
// written only by the owner of that generation.

export interface LockOwner {
  token: string;
  pid: number;
  hostname: string;
  acquiredAt: string;
}

export interface LockOptions {
  // fail-fast throws when another live process holds the lock; wait retries
  // with jittered backoff until timeoutMs.
  mode: "fail-fast" | "wait";
  timeoutMs?: number;
  signal?: AbortSignal;
  busyMessage?: (owner: { pid: number }) => string;
  // A lock file written by earlier Kitchen versions. A live owner is busy; a
  // dead owner is ignored (never deleted while another version may read it).
  legacyFile?: string;
}

export class LockBusyError extends Error {}

const generationPattern = /^gen-(\d+)\.json$/;

function alive(owner: { pid: number; hostname?: string }): boolean {
  // An owner on another host cannot be checked; treat it as live.
  if (owner.hostname !== undefined && owner.hostname !== hostname()) return true;
  try {
    process.kill(owner.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function writeDurable(file: string, content: string, partialFault?: string): void {
  const handle = openSync(file, "wx");
  try {
    if (partialFault) {
      const middle = Math.floor(content.length / 2);
      writeSync(handle, content.slice(0, middle));
      fault(partialFault);
      writeSync(handle, content.slice(middle));
    } else writeSync(handle, content);
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
}

function readOwner(file: string): LockOwner {
  const value = JSON.parse(readFileSync(file, "utf8")) as LockOwner;
  if (!value || typeof value.token !== "string" || typeof value.pid !== "number")
    throw new Error(`Corrupt lock generation ${file}.`);
  return value;
}

function generations(directory: string): number[] {
  return readdirSync(directory)
    .map((name) => generationPattern.exec(name)?.[1])
    .filter((value): value is string => value !== undefined)
    .map(Number)
    .sort((a, b) => a - b);
}

const generationFile = (directory: string, n: number) => path.join(directory, `gen-${n}.json`);
const releasedFile = (directory: string, n: number) => path.join(directory, `gen-${n}.released`);

export class FileLock {
  private constructor(
    readonly directory: string,
    readonly generation: number,
    readonly owner: LockOwner,
  ) {}

  static async acquire(directory: string, options: LockOptions): Promise<FileLock> {
    mkdirSync(directory, { recursive: true });
    const owner: LockOwner = {
      token: randomUUID(),
      pid: process.pid,
      hostname: hostname(),
      acquiredAt: new Date().toISOString(),
    };
    const temporary = path.join(directory, `tmp-${owner.token}.json`);
    writeDurable(temporary, JSON.stringify(owner), "lock:temp-partial");
    fault("lock:after-temp");
    const deadline = Date.now() + (options.timeoutMs ?? 30000);
    let wait = 50;
    try {
      for (;;) {
        if (options.signal?.aborted) throw new Error("Lock wait cancelled.");
        const { busy, observed } = FileLock.observe(directory, options.legacyFile);
        if (!busy) {
          fault("lock:observed-free");
          // Claim exactly the generation after the one observed free. Reading
          // the directory again here would let a contender that took the lock
          // in between be skipped over, giving two holders.
          const next = observed + 1;
          try {
            linkSync(temporary, generationFile(directory, next));
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
            if (["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"].includes((error as NodeJS.ErrnoException).code ?? ""))
              throw new Error(
                `Kitchen locks need a filesystem that supports hard links (${directory}).`,
                { cause: error },
              );
            throw error;
          }
          fault("lock:after-link");
          const lock = new FileLock(directory, next, owner);
          // A stalled contender may recreate an old, cleaned-up generation.
          // Only the highest generation is the lock.
          if ((generations(directory).at(-1) ?? 0) !== next) {
            lock.markReleased();
            continue;
          }
          return lock;
        }
        if (options.mode === "fail-fast")
          throw new LockBusyError(
            options.busyMessage?.(busy) ?? `Lock is busy in process ${busy.pid}.`,
          );
        if (Date.now() >= deadline)
          throw new LockBusyError(`Timed out waiting for lock held by process ${busy.pid}.`);
        await delay(wait / 2 + Math.random() * (wait / 2), undefined, { signal: options.signal })
          .catch(() => { throw new Error("Lock wait cancelled."); });
        wait = Math.min(500, wait * 2);
      }
    } finally {
      try { unlinkSync(temporary); } catch { /* already gone */ }
    }
  }

  // One observation of the lock: the highest generation and, if it is held
  // by a live owner, that owner.
  private static observe(directory: string, legacyFile?: string): { busy?: { pid: number }; observed: number } {
    const observed = generations(directory).at(-1) ?? 0;
    if (legacyFile && existsSync(legacyFile)) {
      try {
        const legacy = JSON.parse(readFileSync(legacyFile, "utf8")) as { pid: number };
        if (typeof legacy.pid === "number" && alive({ pid: legacy.pid })) return { busy: legacy, observed };
      } catch {
        // A partially written legacy lock has an unknown owner. Older versions
        // write it immediately after exclusive creation, so treat it as live.
        return { busy: { pid: -1 }, observed };
      }
    }
    if (observed === 0 || existsSync(releasedFile(directory, observed))) return { observed };
    const owner = readOwner(generationFile(directory, observed));
    return alive(owner) ? { busy: owner, observed } : { observed };
  }

  private markReleased(): void {
    const own = readOwner(generationFile(this.directory, this.generation));
    if (own.token !== this.owner.token)
      throw new Error("Lock generation is owned by another process; release refused.");
    try {
      writeDurable(releasedFile(this.directory, this.generation), this.owner.token);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }

  release(): void {
    fault("lock:before-release");
    this.markReleased();
    this.cleanup();
  }

  // Remove generations at least three behind this one that are released or
  // have dead owners, and temporaries of dead processes. Acquirers act only on
  // the highest generation, so removing old ones grants nothing.
  private cleanup(): void {
    try {
      for (const n of generations(this.directory)) {
        if (n >= this.generation - 2) continue;
        const file = generationFile(this.directory, n);
        const released = existsSync(releasedFile(this.directory, n));
        let dead = false;
        try { dead = !alive(readOwner(file)); } catch { dead = false; }
        if (!released && !dead) continue;
        unlinkSync(file);
        if (released) unlinkSync(releasedFile(this.directory, n));
      }
      for (const name of readdirSync(this.directory)) {
        if (!name.startsWith("tmp-")) continue;
        const file = path.join(this.directory, name);
        try {
          if (!alive(readOwner(file))) unlinkSync(file);
        } catch {
          // A partial temporary has no reliable owner; remove it only when
          // it is clearly abandoned (older than a minute).
          try {
            if (Date.now() - statSync(file).mtimeMs > 60000) unlinkSync(file);
          } catch { /* ignore */ }
        }
      }
    } catch {
      // Cleanup is best effort and never affects lock ownership.
    }
  }
}

export async function withFileLock<T>(
  directory: string,
  options: LockOptions,
  action: () => Promise<T>,
): Promise<T> {
  const lock = await FileLock.acquire(directory, options);
  try {
    return await action();
  } finally {
    lock.release();
  }
}
