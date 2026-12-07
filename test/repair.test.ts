import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  failingChecks,
  failureScore,
  failureSignature,
  restoreFiles,
  snapshotFiles,
  unrepairable,
} from "../src/repair.ts";
import type { CheckResult } from "../src/types.ts";

const check = (patch: Partial<CheckResult>): CheckResult =>
  ({ id: "unit", required: true, status: "failed", total: 2, failed: 1, ...patch });
const failure = (message: string) => ({ test: "AC-1 returns 42", message });

describe("repair progress measures", () => {
  it("counts only required checks that are not settled", () => {
    const checks = [
      check({ id: "a" }),
      check({ id: "b", status: "passed", failed: 0 }),
      check({ id: "c", status: "expected-red" }),
      check({ id: "d", required: false }),
    ];
    expect(failingChecks(checks).map((c) => c.id)).toEqual(["a"]);
  });
  it("scores failed tests, counting omitted digests and at least one per failing check", () => {
    expect(failureScore([])).toBe(0);
    expect(failureScore([check({ failed: 3 })])).toBe(3);
    expect(failureScore([check({ failed: undefined, reason: "Check timed out." })])).toBe(1);
    expect(failureScore([check({ failed: 2, failures: Array(8).fill(failure("x")), failuresOmitted: 4 })])).toBe(12);
    expect(failureScore([check({ id: "a", failed: 2 }), check({ id: "b", failed: 1 })])).toBe(3);
  });
  it("separates failures a code change can address from infrastructure", () => {
    const missingSetup = check({ status: "unverified", failed: 0, reason: "Local dependency setup failed; this is infrastructure, not behavioral RED." });
    const loadError = check({ status: "unverified", failures: [failure("Failed to load url ./answer")] });
    expect(unrepairable([check({}), loadError, missingSetup]).map((c) => c.reason)).toEqual([missingSetup.reason]);
  });
  it("changes signature only when the failures change, in any check order", () => {
    const a = check({ id: "a", failures: [failure("expected 41 to be 42")] });
    const b = check({ id: "b", failures: [failure("expected 'x' to be a number")] });
    expect(failureSignature([a, b])).toBe(failureSignature([b, { ...a, evidence: "elsewhere", durationMs: 5 }]));
    expect(failureSignature([a])).not.toBe(failureSignature([{ ...a, failures: [failure("expected 43 to be 42")] }]));
    expect(failureSignature([check({ status: "passed" })])).toBe("[]");
  });
});

describe("repair file snapshots", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });
  it("restores changed files exactly and removes files the repair created", () => {
    const root = mkdtempSync(path.join(tmpdir(), "kitchen-repair-"));
    roots.push(root);
    writeFileSync(path.join(root, "kept.ts"), "export const answer = 41;\r\n");
    const snapshot = snapshotFiles(root, ["kept.ts", "src/new.ts", "kept.ts"]);
    expect(snapshot).toHaveLength(2);
    writeFileSync(path.join(root, "kept.ts"), "broken");
    mkdirSync(path.join(root, "src"));
    writeFileSync(path.join(root, "src/new.ts"), "created by the repair");
    restoreFiles(root, snapshot);
    expect(readFileSync(path.join(root, "kept.ts"), "utf8")).toBe("export const answer = 41;\r\n");
    expect(existsSync(path.join(root, "src/new.ts"))).toBe(false);
  });
  it("refuses paths outside the worktree", () => {
    const root = mkdtempSync(path.join(tmpdir(), "kitchen-repair-"));
    roots.push(root);
    expect(() => snapshotFiles(root, ["../outside.ts"])).toThrow();
  });
});
