// Child process for lock tests. Usage:
//   node --import tsx lock-child.ts <mode> <lockDir> <workDir> <id> [faultPoint]
// mode: "new" uses src/file-lock.ts; "legacy" uses a copy of the previous
// Storage.lock algorithm. Both pause after observing a free/dead lock until
// every contender has observed it, which forces the stale-reclaim race.
import {
  closeSync, existsSync, openSync, readFileSync, readdirSync, unlinkSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import { FileLock } from "../../src/file-lock.ts";
import { setFaultHook } from "../../src/faults.ts";

const [mode, lockDir, workDir, id, crashPoint] = process.argv.slice(2) as [string, string, string, string, string?];
const sleeper = new Int32Array(new SharedArrayBuffer(4));
const sleep = (ms: number) => Atomics.wait(sleeper, 0, 0, ms);
const contenders = Number(process.env.LOCK_CONTENDERS ?? "2");

function barrier(name: string): void {
  writeFileSync(path.join(workDir, `${name}-${id}`), "");
  const deadline = Date.now() + 10000;
  while (readdirSync(workDir).filter((f) => f.startsWith(`${name}-`)).length < contenders) {
    if (Date.now() > deadline) break;
    sleep(10);
  }
}

function critical(): void {
  if (process.env.LOCK_PAUSE === "1" && !existsSync(path.join(workDir, "parent-released")))
    writeFileSync(path.join(workDir, `entered-early-${id}`), "");
  const inside = path.join(workDir, `inside-${id}`);
  writeFileSync(inside, "");
  if (readdirSync(workDir).some((f) => f.startsWith("inside-") && f !== `inside-${id}`))
    writeFileSync(path.join(workDir, `overlap-${id}`), "");
  sleep(300);
  if (readdirSync(workDir).some((f) => f.startsWith("inside-") && f !== `inside-${id}`))
    writeFileSync(path.join(workDir, `overlap-${id}`), "");
  unlinkSync(inside);
  writeFileSync(path.join(workDir, `done-${id}`), "");
}

async function legacy(): Promise<void> {
  // Previous algorithm (src/storage.ts before generation locks).
  const file = path.join(lockDir, "lock.json");
  if (existsSync(file)) {
    const owner = JSON.parse(readFileSync(file, "utf8"));
    let alive = true;
    try { process.kill(owner.pid, 0); } catch (error) {
      alive = (error as NodeJS.ErrnoException).code !== "ESRCH";
    }
    if (alive) throw new Error("busy");
    barrier("observed");
    // Acting on the earlier observation can delete another contender's live lock.
    try { unlinkSync(file); } catch { /* already removed */ }
  }
  // Give the other contender time to create its lock before ours.
  sleep(Number(id) * 100);
  let handle: number;
  try {
    handle = openSync(file, "wx");
  } catch {
    // The other contender won; act on the stale observation again.
    try { unlinkSync(file); } catch { /* ignore */ }
    handle = openSync(file, "wx");
  }
  writeFileSync(handle, JSON.stringify({ pid: process.pid }));
  closeSync(handle);
  try {
    critical();
  } finally {
    try { unlinkSync(file); } catch { writeFileSync(path.join(workDir, `cleanup-failed-${id}`), ""); }
  }
}

async function modern(): Promise<void> {
  setFaultHook((point) => {
    if (point === crashPoint) process.exit(91);
    if (point === "lock:observed-free" && process.env.LOCK_BARRIER === "1") barrier("observed");
    if (point === "lock:observed-free" && process.env.LOCK_PAUSE === "1" && !existsSync(path.join(workDir, "go"))) {
      // Pause between observing the lock free and claiming it, until the
      // parent has taken the lock in between.
      writeFileSync(path.join(workDir, `paused-${id}`), "");
      const deadline = Date.now() + 10000;
      while (!existsSync(path.join(workDir, "go")) && Date.now() < deadline) sleep(10);
    }
  });
  const lock = await FileLock.acquire(lockDir, { mode: "wait", timeoutMs: 20000 });
  try {
    critical();
  } finally {
    lock.release();
  }
}

await (mode === "legacy" ? legacy() : modern());
