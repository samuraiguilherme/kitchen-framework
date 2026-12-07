import { describe, expect, it } from "vitest";
import {
  billableTokens,
  budgetReached,
  feedbackOverlap,
  revisionStall,
  unenforcedCostLimit,
} from "../src/progress.ts";
import type { RevisionItem } from "../src/product-types.ts";
import type { UsageTotals } from "../src/usage.ts";

const failing = '[{"id":"unit","status":"failed","failures":[["AC-1 returns 42","expected 41 to be 42"]]}]';
const revision = (patch: Partial<RevisionItem> = {}): RevisionItem => ({
  verdictId: "v1", status: "completed", runId: "run-2", candidateRunId: "run-1", candidateFingerprint: "f1",
  feedback: "Mention that callers always get 42 and explain the rounding rule.",
  progress: { content: "content-1", problems: "[]" },
  ...patch,
});

describe("revision stall detection", () => {
  it("measures repeated feedback by shared distinct words, ignoring case, punctuation and short words", () => {
    expect(feedbackOverlap("Mention 42 to callers.", "mention 42, TO callers")).toBe(1);
    expect(feedbackOverlap("", "")).toBe(1);
    expect(feedbackOverlap("explain rounding", "describe pricing")).toBe(0);
    expect(feedbackOverlap("explain the rounding rule", "explain the pricing rule")).toBeCloseTo(3 / 5);
  });
  it("stalls when the revision left the candidate unchanged", () => {
    expect(revisionStall(revision(), { content: "content-1", problems: "[]" }, "Something entirely different now."))
      .toBe("The last revision produced the same candidate it was asked to change.");
  });
  it("stalls when the agent repeats its request against a changed candidate", () => {
    expect(revisionStall(revision(), { content: "content-2", problems: "[]" },
      "Please mention that callers always get 42, and explain the rounding rule."))
      .toMatch(/^The product agent asked for the same changes again \(\d+% of the words/);
  });
  it("stalls when the same required checks still fail", () => {
    const before = revision({ progress: { content: "content-1", problems: failing } });
    expect(revisionStall(before, { content: "content-2", problems: failing }, "Handle negative inputs."))
      .toBe("The last revision left the same required checks failing.");
  });
  it("lets a revision continue when it changed the candidate and the request moved on", () => {
    expect(revisionStall(revision(), { content: "content-2", problems: "[]" }, "Handle negative inputs.")).toBeUndefined();
    const fixed = revision({ progress: { content: "content-1", problems: failing } });
    expect(revisionStall(fixed, { content: "content-2", problems: "[]" }, "Handle negative inputs.")).toBeUndefined();
  });
  it("does not judge the first revision, or one recorded before progress was kept", () => {
    expect(revisionStall(undefined, { content: "content-1", problems: "[]" }, "anything")).toBeUndefined();
    expect(revisionStall(revision({ progress: undefined }), { content: "content-1", problems: "[]" }, "anything")).toBeUndefined();
  });
});

describe("autopilot usage limits", () => {
  const totals = (patch: Partial<UsageTotals> = {}): UsageTotals => ({
    calls: 4, costUsd: 1.25, callsWithoutCost: 0, uncachedInputTokens: 1000, cacheWriteTokens: 200,
    cacheReadTokens: 50000, outputTokens: 300, turns: 4, toolCount: 0, ...patch,
  });
  it("counts uncached input, cache writes and output, not cache reads", () => {
    expect(billableTokens(totals())).toBe(1500);
  });
  it("reports the first limit reached", () => {
    expect(budgetReached(totals(), {})).toBeUndefined();
    expect(budgetReached(totals(), { costUsd: 2, tokens: 1501 })).toBeUndefined();
    expect(budgetReached(totals(), { costUsd: 1.25 }))
      .toBe("The feature has used $1.25 of reported provider cost; the autopilot limit is $1.25.");
    expect(budgetReached(totals(), { tokens: 1500 }))
      .toBe("The feature has used 1,500 billable tokens; the autopilot limit is 1,500.");
  });
  it("warns when calls without a reported cost escape a cost limit", () => {
    expect(unenforcedCostLimit(totals({ callsWithoutCost: 3 }), { tokens: 10 })).toBeUndefined();
    expect(unenforcedCostLimit(totals(), { costUsd: 5 })).toBeUndefined();
    expect(unenforcedCostLimit(totals({ callsWithoutCost: 3 }), { costUsd: 5 }))
      .toBe("3 of 4 provider calls reported no cost, so the $5.00 limit counts only the rest. Set a token limit to bound them.");
  });
});
