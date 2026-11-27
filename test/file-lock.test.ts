import { describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FileLock, LockBusyError, withFileLock } from "../src/file-lock.ts";
import { Storage } from "../src/storage.ts";

const child = fileURLToPath(new URL("./helpers/lock-child.ts", import.meta.url));
const deadPid = 2147483647;

function run(args: string[], env: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const processHandle = spawn(process.execPath, ["--import", "tsx", child, ...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    let stderr = "";
    processHandle.stderr.on("data", (chunk) => (stderr += chunk));
    processHandle.once("error", reject);
    processHandle.once("exit", (code) => {
      if (code !== 0 && code !== 91 && process.env.DEBUG_LOCK) console.error(stderr);
      resolve(code ?? 1);
    });
  });
}

function setup() {
  const root = mkdtempSync(path.join(tmpdir(), "kitchen-lock-"));
  const lockDir = path.join(root, "test.lock.d");
  const workDir = path.join(root, "work");
  mkdirSync(lockDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  return { root, lockDir, workDir };
}

const deadGeneration = (lockDir: string, n: number) =>
  writeFileSync(
    path.join(lockDir, `gen-${n}.json`),
    JSON.stringify({ token: `dead-${n}`, pid: deadPid, hostname: hostname(), acquiredAt: "x" }),
  );
const files = (dir: string, prefix: string) => readdirSync(dir).filter((f) => f.startsWith(prefix));

describe("ownership-safe file lock", () => {
  it("excludes a second holder and releases for the next", async () => {
    const { lockDir } = setup();
    await withFileLock(lockDir, { mode: "fail-fast" }, async () => {
      await expect(FileLock.acquire(lockDir, { mode: "fail-fast" })).rejects.toBeInstanceOf(LockBusyError);
    });
    const again = await FileLock.acquire(lockDir, { mode: "fail-fast" });
    expect(again.generation).toBe(2);
    again.release();
  });

  it("waits for a held lock, times out cleanly and honors abort", async () => {
    const { lockDir } = setup();
    const held = await FileLock.acquire(lockDir, { mode: "fail-fast" });
    await expect(FileLock.acquire(lockDir, { mode: "wait", timeoutMs: 200 })).rejects.toThrow(/Timed out/);
    const controller = new AbortController();
    const waiting = FileLock.acquire(lockDir, { mode: "wait", timeoutMs: 10000, signal: controller.signal });
    controller.abort();
    await expect(waiting).rejects.toThrow(/cancelled/);
    const later = FileLock.acquire(lockDir, { mode: "wait", timeoutMs: 10000 });
    setTimeout(() => held.release(), 150);
    const next = await later;
    expect(next.generation).toBe(2);
    next.release();
    expect(files(lockDir, "tmp-")).toEqual([]);
  });

  it("reclaims a dead owner's generation without deleting it", async () => {
    const { lockDir } = setup();
    deadGeneration(lockDir, 1);
    const lock = await FileLock.acquire(lockDir, { mode: "fail-fast" });
    expect(lock.generation).toBe(2);
    expect(existsSync(path.join(lockDir, "gen-1.json"))).toBe(true);
    lock.release();
  });

  it("garbage-collects old released or dead generations only behind the holder", async () => {
    const { lockDir } = setup();
    for (let n = 1; n <= 5; n++) deadGeneration(lockDir, n);
    const lock = await FileLock.acquire(lockDir, { mode: "fail-fast" });
    expect(lock.generation).toBe(6);
    lock.release();
    expect(files(lockDir, "gen-").filter((f) => f.endsWith(".json")).sort()).toEqual(
      ["gen-4.json", "gen-5.json", "gen-6.json"],
    );
  });

  it("treats a live legacy lock.json as busy and ignores a dead one", async () => {
    const { root, lockDir } = setup();
    const legacy = path.join(root, "lock.json");
    writeFileSync(legacy, JSON.stringify({ pid: process.pid }));
    await expect(FileLock.acquire(lockDir, { mode: "fail-fast", legacyFile: legacy })).rejects.toThrow(/busy/);
    writeFileSync(legacy, JSON.stringify({ pid: deadPid }));
    (await FileLock.acquire(lockDir, { mode: "fail-fast", legacyFile: legacy })).release();
    expect(existsSync(legacy)).toBe(true);
  });

  it("the previous algorithm lets two reclaimers both enter (reproduction)", async () => {
    const { lockDir, workDir } = setup();
    writeFileSync(path.join(lockDir, "lock.json"), JSON.stringify({ pid: deadPid }));
    const codes = await Promise.all(["1", "2"].map((id) => run(["legacy", lockDir, workDir, id])));
    const overlapped = files(workDir, "overlap-").length > 0;
    const cleanupFailed = files(workDir, "cleanup-failed-").length > 0;
    expect(codes.some((code) => code !== 0) || overlapped || cleanupFailed).toBe(true);
  }, 30000);

  it("two processes reclaiming one stale lock never both enter", async () => {
    const { lockDir, workDir } = setup();
    deadGeneration(lockDir, 1);
    const codes = await Promise.all(
      ["1", "2"].map((id) => run(["new", lockDir, workDir, id], { LOCK_BARRIER: "1" })),
    );
    expect(codes).toEqual([0, 0]);
    expect(files(workDir, "observed-").length).toBe(2);
    expect(files(workDir, "overlap-")).toEqual([]);
    expect(files(workDir, "done-").length).toBe(2);
    // Each holder released its own generation; nothing was deleted to take over.
    expect(existsSync(path.join(lockDir, "gen-1.json"))).toBe(true);
    expect(files(lockDir, "gen-").filter((f) => f.endsWith(".released")).length).toBe(2);
  }, 30000);

  it("a contender that saw the lock free never skips past a holder who took it meanwhile", async () => {
    const { lockDir, workDir } = setup();
    deadGeneration(lockDir, 1);
    const child = run(["new", lockDir, workDir, "1"], { LOCK_PAUSE: "1" });
    // Wait until the child has observed gen-1 as free and paused before claiming.
    const deadline = Date.now() + 15000;
    while (!files(workDir, "paused-").length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    expect(files(workDir, "paused-")).toHaveLength(1);
    const held = await FileLock.acquire(lockDir, { mode: "fail-fast" });
    expect(held.generation).toBe(2);
    writeFileSync(path.join(workDir, "go"), "");
    await new Promise((r) => setTimeout(r, 600));
    writeFileSync(path.join(workDir, "parent-released"), "");
    held.release();
    expect(await child).toBe(0);
    expect(files(workDir, "entered-early-")).toEqual([]);
    expect(files(workDir, "done-")).toHaveLength(1);
  }, 30000);

  it.each(["lock:temp-partial", "lock:after-temp"])(
    "a crash at %s leaves no generation without metadata and does not block",
    async (point) => {
      const { lockDir, workDir } = setup();
      expect(await run(["new", lockDir, workDir, "1", point])).toBe(91);
      expect(files(lockDir, "gen-")).toEqual([]);
      const lock = await FileLock.acquire(lockDir, { mode: "fail-fast" });
      expect(lock.generation).toBe(1);
      lock.release();
      if (point === "lock:after-temp") expect(files(lockDir, "tmp-")).toEqual([]);
    },
    30000,
  );

  it("a holder that dies after linking is reclaimed by the next process", async () => {
    const { lockDir, workDir } = setup();
    expect(await run(["new", lockDir, workDir, "1", "lock:after-link"])).toBe(91);
    expect(files(lockDir, "gen-")).toEqual(["gen-1.json"]);
    const lock = await FileLock.acquire(lockDir, { mode: "fail-fast" });
    expect(lock.generation).toBe(2);
    lock.release();
  }, 30000);

  it("Storage.lock keeps failing fast with the busy message", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "kitchen-storage-lock-"));
    const storage = new Storage(root);
    await storage.lock("answer", async () => {
      await expect(storage.lock("answer", async () => {})).rejects.toThrow(/Feature is busy/);
    });
    await storage.lock("answer", async () => {});
  });
});
