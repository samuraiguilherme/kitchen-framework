import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { safePath } from "./domain.ts";
import type { CheckResult } from "./types.ts";

// Runner repair at implementation: when required checks fail with evidence a
// code change can address, the author gets another pass with that evidence.
// Only objective check results drive it; review findings never do.

const settled = new Set(["passed", "expected-red"]);

/** Required checks that are not passing. */
export function failingChecks(checks: CheckResult[]): CheckResult[] {
  return checks.filter((check) => check.required && !settled.has(check.status));
}

/** A failure the author can act on: a failed run, or one with a digest. */
export function repairable(check: CheckResult): boolean {
  return check.status === "failed" || Boolean(check.failures?.length);
}

/** Failing required checks a code change cannot address, such as missing infrastructure. */
export function unrepairable(checks: CheckResult[]): CheckResult[] {
  return failingChecks(checks).filter((check) => !repairable(check));
}

/** How much is failing: failed tests per required check, at least one each. */
export function failureScore(checks: CheckResult[]): number {
  return failingChecks(checks).reduce((sum, check) => sum + Math.max(
    1,
    check.failed ?? 0,
    (check.failures?.length ?? 0) + (check.failuresOmitted ?? 0),
  ), 0);
}

/** Identifies the failures; an unchanged signature means no progress. */
export function failureSignature(checks: CheckResult[]): string {
  return JSON.stringify(failingChecks(checks)
    .map((check) => ({
      id: check.id,
      status: check.status,
      reason: check.reason,
      failures: (check.failures ?? []).map((failure) => [failure.test, failure.message]),
    }))
    .sort((a, b) => a.id.localeCompare(b.id)));
}

export type FileSnapshot = Array<{ path: string; content: Buffer | null }>;

/** Records the current contents (or absence) of files a proposal will touch. */
export function snapshotFiles(root: string, files: string[]): FileSnapshot {
  return [...new Set(files)].map((file) => {
    const absolute = safePath(root, file);
    return { path: file, content: existsSync(absolute) ? readFileSync(absolute) : null };
  });
}

/** Puts every snapshotted file back exactly as it was. */
export function restoreFiles(root: string, snapshot: FileSnapshot): void {
  for (const { path: file, content } of snapshot) {
    const absolute = safePath(root, file);
    if (content === null) {
      if (existsSync(absolute)) unlinkSync(absolute);
    } else {
      mkdirSync(path.dirname(absolute), { recursive: true });
      writeFileSync(absolute, content);
    }
  }
}
