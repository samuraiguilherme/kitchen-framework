import { mkdirSync, mkdtempSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  readReviewValue,
  renderReviewValue,
  replacedDecision,
  reviewOutcome,
  type ReviewDecision,
} from "../src/review-value.ts";
import type { Finding, StationRecord } from "../src/types.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const finding = (id: string, blocking: boolean): Finding =>
  ({ id, rule: "AC-1", blocking, evidence: "e", consequence: "c", resolution: "r" });
const record = (runId: string, patch: Partial<StationRecord> = {}): StationRecord => ({
  status: "awaiting-approval", runId, rubricVersion: "1", profileVersions: {}, findings: [], checks: [],
  summary: "", artifactFiles: [], ...patch,
});

function project() {
  const root = mkdtempSync(path.join(tmpdir(), "kitchen-review-value-"));
  roots.push(root);
  const feature = (name: string) => {
    const directory = path.join(root, ".kitchen/features", name);
    mkdirSync(path.join(directory, "runs"), { recursive: true });
    const run = (runId: string, station: string, findings: Finding[] | null, cost?: number) => {
      const dir = path.join(directory, "runs", runId);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "metrics.json"), JSON.stringify({
        runId, station, startedAt: `2026-12-01T00:00:0${roots.length}.000Z`,
        providers: [
          { station, role: "author", attempt: "author", durationMs: 1, reportedCostUsd: 1, usage: { input_tokens: 10, output_tokens: 10 } },
          ...(findings ? [{ station, role: "review", attempt: "review", durationMs: 1,
            ...(cost === undefined ? {} : { reportedCostUsd: cost }),
            usage: { input_tokens: 100, cache_read_input_tokens: 5000, output_tokens: 20 } }] : []),
        ],
      }));
      if (findings) {
        mkdirSync(path.join(dir, "review"), { recursive: true });
        writeFileSync(path.join(dir, "review", "validated-output.json"), JSON.stringify({ summary: "s", findings }));
      }
    };
    const decide = (station: string, rec: StationRecord, decision: ReviewDecision) => {
      const outcome = reviewOutcome(directory, station as never, rec, decision);
      if (outcome) appendFileSync(path.join(directory, "review-outcomes.jsonl"), `${JSON.stringify(outcome)}\n`);
    };
    const state = (stations: Record<string, StationRecord>) =>
      writeFileSync(path.join(directory, "state.json"), JSON.stringify({ feature: name, stations }));
    return { directory, run, decide, state };
  };
  return { root, feature };
}

describe("reviewed candidate outcomes", () => {
  it("records only review findings, the disputed ones, and what else blocked approval", () => {
    const { feature } = project();
    const f = feature("answer");
    f.run("r1", "spec", [finding("R-1", true), finding("R-2", false)]);
    const candidate = record("r1", {
      findings: [finding("R-1", true), finding("R-2", false), finding("lint-x", true), finding("lint-y", false)],
      checks: [
        { id: "unit", required: true, status: "failed" },
        { id: "red", required: true, status: "expected-red" },
        { id: "optional", required: false, status: "failed" },
      ],
      approval: { actor: "chef", at: "t", fingerprint: "f", resolutions: { "R-1": "wrong", "lint-x": "n/a" } },
    });
    expect(reviewOutcome(f.directory, "spec", candidate, "approved", "t")).toEqual({
      at: "t", station: "spec", runId: "r1", decision: "approved",
      findings: [{ id: "R-1", rule: "AC-1", blocking: true, resolution: "r" }, { id: "R-2", rule: "AC-1", blocking: false }],
      disputed: ["R-1"], reasons: { "R-1": "wrong" }, otherBlockers: 2,
    });
    expect(reviewOutcome(f.directory, "spec", record("not-reviewed"), "approved")).toBeUndefined();
  });

  it("keeps bounded lesson material: the reviewer's fix and the human's revision feedback", () => {
    const { feature } = project();
    const f = feature("answer");
    f.run("r1", "spec", [{ ...finding("R-1", true), resolution: `Name\nthe   recipient. ${"x".repeat(400)}` }]);
    const outcome = reviewOutcome(f.directory, "spec", record("r1"), "revised", "t", "  Name the\nrecipient.  ")!;
    expect(outcome.findings[0]!.resolution).toMatch(/^Name the recipient\. x+…$/);
    expect(outcome.findings[0]!.resolution).toHaveLength(301);
    expect(outcome.feedback).toBe("Name the recipient.");
    expect(outcome.reasons).toBeUndefined();
    expect(reviewOutcome(f.directory, "spec", record("r1"), "rejected", "t", "   ")!.feedback).toBeUndefined();
  });

  it("names how a replaced candidate was decided", () => {
    expect(replacedDecision(undefined, {})).toBeUndefined();
    expect(replacedDecision(record("r", { status: "failed" }), {})).toBeUndefined();
    expect(replacedDecision(record("r", { status: "awaiting-input" }), {})).toBeUndefined();
    expect(replacedDecision(record("r", { status: "stale",
      approval: { actor: "chef", at: "t", fingerprint: "f", resolutions: {} } }), {})).toBeUndefined();
    expect(replacedDecision(record("r", { status: "stale" }), { feedback: "x" })).toBe("invalidated");
    expect(replacedDecision(record("r"), { agentRevision: true, feedback: "x" })).toBe("agent-revised");
    expect(replacedDecision(record("r"), { feedback: " fix AC-1 " })).toBe("revised");
    expect(replacedDecision(record("r"), { feedback: "  " })).toBe("rejected");
  });
});

describe("review value report", () => {
  it("classifies each reviewed candidate and prices the review calls", () => {
    const { root, feature } = project();
    const f = feature("answer");
    // Caught alone, then caught alongside a failing check.
    f.run("caught", "implementation", [finding("R-1", true)], 0.5);
    f.decide("implementation", record("caught", { findings: [finding("R-1", true)] }), "revised");
    f.run("caught-2", "implementation", [finding("R-2", true)], 0.5);
    f.decide("implementation", record("caught-2", { findings: [finding("R-2", true)],
      checks: [{ id: "unit", required: true, status: "failed" }] }), "agent-revised");
    // Overridden, clean approval, clean rerun, invalidated.
    f.run("overridden", "implementation", [finding("R-3", true)], 0.5);
    f.decide("implementation", record("overridden", { findings: [finding("R-3", true)],
      approval: { actor: "chef", at: "t", fingerprint: "f", resolutions: { "R-3": "not a defect" } } }), "approved");
    f.run("clean", "implementation", [finding("A-1", false)], 0.5);
    f.decide("implementation", record("clean"), "agent-approved");
    f.run("rerun", "implementation", [], 0.5);
    f.decide("implementation", record("rerun"), "rejected");
    f.run("stale", "implementation", [finding("R-4", true)]);
    f.decide("implementation", record("stale"), "invalidated");
    // An approval stays final when its candidate is later invalidated.
    f.decide("implementation", record("clean"), "invalidated");
    // Unreviewed runs are ignored; a reviewed run without a decision is unrecorded.
    f.run("no-review", "implementation", null);
    f.run("old", "implementation", [finding("R-5", true)], 0.5);
    // The current candidates come from state: one approved before the ledger existed, one pending.
    f.run("legacy", "spec", [], 0.25);
    f.run("waiting", "plan", [finding("R-6", true)], 0.25);
    f.state({
      spec: record("legacy", { status: "approved", approval: { actor: "chef", at: "t", fingerprint: "f", resolutions: {} } }),
      plan: record("waiting"),
    });
    const report = readReviewValue(root);
    expect(report.features).toEqual(["answer"]);
    const implementation = report.stations.find((value) => value.station === "implementation")!;
    expect(implementation).toMatchObject({
      reviewed: 7, decided: 5, caught: 2, caughtAlone: 1, overridden: 1, clean: 2,
      pending: 0, invalidated: 1, unrecorded: 1,
      blockingFindings: 5, advisoryFindings: 1, disputedFindings: 1,
      calls: 7, costUsd: 3, callsWithoutCost: 1, tokens: 840,
      signal: "Review changed the outcome of 2 of 5 decided candidates (1 on its own).",
    });
    expect(report.stations.map((value) => value.station)).toEqual(["spec", "plan", "implementation"]);
    expect(report.stations[0]).toMatchObject({ reviewed: 1, decided: 1, clean: 1, costUsd: 0.25 });
    expect(report.stations[1]).toMatchObject({ reviewed: 1, decided: 0, pending: 1 });
    expect(report.stations[1]!.signal).toBe("Too few decided candidates to judge (0 of 5).");
    expect(readReviewValue(root, { station: "plan" }).stations.map((value) => value.station)).toEqual(["plan"]);
    const text = renderReviewValue(report);
    expect(text).toContain("| implementation | 7 | 5 | 2 (1) | 1 | 2 | 0 | 1 | 1 | $3.00 (+1 unpriced) | 840 |");
    expect(text).toContain("- implementation: Review changed the outcome of 2 of 5 decided candidates (1 on its own).");
  });

  it("suggests turning review off only after enough decided candidates caught nothing", () => {
    const { root, feature } = project();
    const f = feature("answer");
    for (const id of ["a", "b", "c", "d", "e"]) {
      f.run(id, "spec", [], 0.2);
      f.decide("spec", record(id), "approved");
    }
    expect(readReviewValue(root).stations[0]!.signal)
      .toBe("Review blocked none of 5 decided candidates that were then rerun; consider turning it off.");
  });

  it("flags review whose blockers approvers mostly override, and prices each catch", () => {
    const { root, feature } = project();
    const f = feature("answer");
    const disputed = { actor: "chef", at: "t", fingerprint: "f", resolutions: { "R-1": "wrong" } };
    for (const id of ["a", "b", "c", "d"]) {
      f.run(id, "spec", [finding("R-1", true)], 1);
      f.decide("spec", record(id, { approval: disputed }), "approved");
    }
    f.run("e", "spec", [finding("R-1", true)], 1);
    f.decide("spec", record("e"), "revised");
    expect(readReviewValue(root).stations[0]!.signal)
      .toBe("Approvers overrode review blockers (4) more often than they acted on them (1); check the rubric or reviewer model.");
    f.run("f", "spec", [finding("R-1", true)], 1);
    f.decide("spec", record("f"), "revised");
    f.run("g", "spec", [finding("R-1", true)], 1);
    f.decide("spec", record("g"), "revised");
    f.run("h", "spec", [finding("R-1", true)], 1);
    f.decide("spec", record("h"), "revised");
    f.run("i", "spec", [finding("R-1", true)], 1);
    f.decide("spec", record("i"), "revised");
    expect(readReviewValue(root).stations[0]!.signal)
      .toBe("Review changed the outcome of 5 of 9 decided candidates (5 on its own) at $1.80 per catch.");
  });

  it("reports nothing for a project without reviewed runs", () => {
    const { root, feature } = project();
    feature("answer").run("r", "spec", null);
    const report = readReviewValue(root);
    expect(report.stations).toEqual([]);
    expect(renderReviewValue(report)).toContain("No reviewed candidates yet.");
    expect(renderReviewValue(report)).not.toContain("| Station |");
    expect(readReviewValue(path.join(root, "missing")).features).toEqual([]);
  });
});
