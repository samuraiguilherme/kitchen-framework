import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { stationOrder, validateFeature } from "./domain.ts";
import type { FeatureState, Finding, Station, StationRecord } from "./types.ts";
import { readUsage } from "./usage.ts";

// What independent review changes, per station, so reviewEnabled can be
// decided from data. Each reviewed candidate's fate is appended to
// review-outcomes.jsonl when a human or the product agent decides it; the
// report joins those outcomes with the review findings and review-call usage
// kept in each run's evidence.

export type ReviewDecision =
  | "approved"
  | "agent-approved"
  | "revised"
  | "agent-revised"
  | "rejected"
  | "invalidated";

export interface ReviewOutcome {
  at: string;
  station: Station;
  runId: string;
  decision: ReviewDecision;
  // Blocking findings keep the reviewer's proposed resolution (bounded) as lesson material.
  findings: Array<{ id: string; rule: string; blocking: boolean; resolution?: string }>;
  // Review finding IDs the approver disputed.
  disputed: string[];
  // The approver's reasons for those disputes (bounded).
  reasons?: Record<string, string>;
  // Runner findings and failing required checks that also blocked approval.
  otherBlockers: number;
  // Human revision feedback that replaced the candidate (bounded).
  feedback?: string;
}

const settled = new Set(["passed", "expected-red", "not-applicable"]);
const ledgerFile = (featureDirectory: string) => path.join(featureDirectory, "review-outcomes.jsonl");
const clip = (text: string, limit: number) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
};

/** The independent review's findings for a run, or undefined when it was not reviewed. */
export function reviewFindings(featureDirectory: string, runId: string): Finding[] | undefined {
  const file = path.join(featureDirectory, "runs", runId, "review", "validated-output.json");
  if (!existsSync(file)) return undefined;
  try {
    const output = JSON.parse(readFileSync(file, "utf8"));
    return Array.isArray(output?.findings) ? output.findings as Finding[] : undefined;
  } catch {
    return undefined;
  }
}

export function reviewOutcome(
  featureDirectory: string,
  station: Station,
  record: StationRecord,
  decision: ReviewDecision,
  at = new Date().toISOString(),
  feedback?: string,
): ReviewOutcome | undefined {
  const findings = reviewFindings(featureDirectory, record.runId);
  if (!findings) return undefined;
  const ids = new Set(findings.map((finding) => finding.id));
  const resolutions = record.approval?.resolutions ?? {};
  const disputed = Object.keys(resolutions).filter((id) => ids.has(id));
  return {
    at,
    station,
    runId: record.runId,
    decision,
    findings: findings.map(({ id, rule, blocking, resolution }) => ({
      id, rule, blocking, ...(blocking && resolution?.trim() ? { resolution: clip(resolution, 300) } : {}),
    })),
    disputed,
    ...(disputed.length ? { reasons: Object.fromEntries(disputed.map((id) => [id, clip(resolutions[id]!, 300)])) } : {}),
    otherBlockers:
      record.findings.filter((finding) => finding.blocking && !ids.has(finding.id)).length +
      record.checks.filter((check) => check.required && !settled.has(check.status)).length,
    ...(feedback?.trim() ? { feedback: clip(feedback, 1000) } : {}),
  };
}

/** Appends a reviewed candidate's fate. Measurement only: it never fails the decision. */
export function recordReviewOutcome(
  featureDirectory: string,
  station: Station,
  record: StationRecord,
  decision: ReviewDecision,
  feedback?: string,
): void {
  try {
    const outcome = reviewOutcome(featureDirectory, station, record, decision, undefined, feedback);
    if (outcome) appendFileSync(ledgerFile(featureDirectory), `${JSON.stringify(outcome)}\n`);
  } catch {
    // A missing measurement must not undo an approval or a rerun.
  }
}

/** The decision a replaced candidate received, if it was still undecided. */
export function replacedDecision(
  pending: StationRecord | undefined,
  how: { agentRevision?: boolean; feedback?: string },
): ReviewDecision | undefined {
  if (!pending || pending.approval || !["awaiting-approval", "stale"].includes(pending.status)) return undefined;
  if (pending.status === "stale") return "invalidated";
  if (how.agentRevision) return "agent-revised";
  return how.feedback?.trim() ? "revised" : "rejected";
}

export interface StationReviewValue {
  station: Station;
  // Candidates that had an independent review.
  reviewed: number;
  // Reviewed candidates a human or the product agent approved, revised or rejected.
  decided: number;
  // Decided with a blocking review finding, then rerun instead of approved.
  caught: number;
  // ...of which nothing else (runner findings, failing checks) blocked approval.
  caughtAlone: number;
  // Approved over a disputed blocking review finding.
  overridden: number;
  // Decided with no blocking review finding.
  clean: number;
  pending: number;
  invalidated: number;
  // Reviewed before outcomes were recorded, or failed after review.
  unrecorded: number;
  blockingFindings: number;
  disputedFindings: number;
  advisoryFindings: number;
  calls: number;
  costUsd: number;
  callsWithoutCost: number;
  tokens: number;
  signal: string;
}

export interface ReviewValueReport {
  features: string[];
  stations: StationReviewValue[];
  warnings: string[];
}

/** Decided candidates needed before the report suggests anything. */
export const minimumDecided = 5;

/** Each reviewed run's recorded fate: an approval is final, otherwise the latest decision wins. */
export function readReviewOutcomes(featureDirectory: string, warnings: string[] = []): Map<string, ReviewOutcome> {
  const outcomes = new Map<string, ReviewOutcome>();
  if (!existsSync(ledgerFile(featureDirectory))) return outcomes;
  for (const line of readFileSync(ledgerFile(featureDirectory), "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const outcome = JSON.parse(line) as ReviewOutcome;
      // An approval is final; a later invalidation of the approved candidate does not change what review did.
      const previous = outcomes.get(outcome.runId);
      if (!previous || !previous.decision.endsWith("approved")) outcomes.set(outcome.runId, outcome);
    } catch {
      warnings.push(`Unreadable review outcome in ${path.basename(featureDirectory)}.`);
    }
  }
  return outcomes;
}

function readState(featureDirectory: string): FeatureState | undefined {
  const file = path.join(featureDirectory, "state.json");
  try {
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as FeatureState : undefined;
  } catch {
    return undefined;
  }
}

function runStation(featureDirectory: string, runId: string): Station | undefined {
  try {
    return JSON.parse(readFileSync(path.join(featureDirectory, "runs", runId, "metrics.json"), "utf8")).station;
  } catch {
    return undefined;
  }
}

function signal(value: StationReviewValue): string {
  if (value.decided < minimumDecided)
    return `Too few decided candidates to judge (${value.decided} of ${minimumDecided}).`;
  const perCatch = value.caught && !value.callsWithoutCost ? ` at $${(value.costUsd / value.caught).toFixed(2)} per catch` : "";
  if (!value.caught)
    return `Review blocked none of ${value.decided} decided candidates that were then rerun; consider turning it off.`;
  if (value.overridden > value.caught)
    return `Approvers overrode review blockers (${value.overridden}) more often than they acted on them (${value.caught}); check the rubric or reviewer model.`;
  return `Review changed the outcome of ${value.caught} of ${value.decided} decided candidates (${value.caughtAlone} on its own)${perCatch}.`;
}

export function readReviewValue(root: string, options: { feature?: string; station?: string } = {}): ReviewValueReport {
  const base = path.join(root, ".kitchen/features");
  if (options.feature) validateFeature(options.feature);
  const features = options.feature
    ? [options.feature]
    : existsSync(base) ? readdirSync(base, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name) : [];
  const warnings: string[] = [];
  const values = new Map<Station, StationReviewValue>();
  const value = (station: Station) => {
    let entry = values.get(station);
    if (!entry) {
      entry = {
        station, reviewed: 0, decided: 0, caught: 0, caughtAlone: 0, overridden: 0, clean: 0, pending: 0, invalidated: 0,
        unrecorded: 0, blockingFindings: 0, disputedFindings: 0, advisoryFindings: 0, calls: 0, costUsd: 0,
        callsWithoutCost: 0, tokens: 0, signal: "",
      };
      values.set(station, entry);
    }
    return entry;
  };
  for (const feature of features) {
    const directory = path.join(base, feature);
    const runs = path.join(directory, "runs");
    if (!existsSync(runs)) continue;
    const ledger = readReviewOutcomes(directory, warnings);
    const state = readState(directory);
    for (const entry of readdirSync(runs, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const runId = entry.name;
      const findings = reviewFindings(directory, runId);
      if (!findings) continue;
      let outcome = ledger.get(runId);
      let pending = false;
      if (!outcome) {
        const current = Object.entries(state?.stations ?? {}).find(([, record]) => record?.runId === runId);
        if (current?.[1]?.status === "approved")
          outcome = reviewOutcome(directory, current[0] as Station, current[1],
            current[1].approval?.agent ? "agent-approved" : "approved");
        else if (current && ["awaiting-approval", "running"].includes(current[1]!.status)) pending = true;
      }
      const station = outcome?.station ?? runStation(directory, runId);
      if (!station || (options.station && station !== options.station)) continue;
      const totals = value(station);
      totals.reviewed++;
      totals.blockingFindings += findings.filter((finding) => finding.blocking).length;
      totals.advisoryFindings += findings.filter((finding) => !finding.blocking).length;
      if (pending) totals.pending++;
      else if (!outcome) totals.unrecorded++;
      else if (outcome.decision === "invalidated") totals.invalidated++;
      else {
        totals.decided++;
        totals.disputedFindings += outcome.disputed.length;
        const blocked = outcome.findings.some((finding) => finding.blocking);
        if (outcome.decision.endsWith("approved")) {
          if (blocked) totals.overridden++;
          else totals.clean++;
        } else if (blocked) {
          totals.caught++;
          if (!outcome.otherBlockers) totals.caughtAlone++;
        } else totals.clean++;
      }
    }
  }
  if (features.length) {
    let calls: ReturnType<typeof readUsage>["calls"] = [];
    try {
      calls = readUsage(root, { feature: options.feature }).calls;
    } catch {
      // No saved runs: no review cost.
    }
    for (const call of calls) {
      if (call.call !== "review" || !call.station || (options.station && call.station !== options.station)) continue;
      const totals = value(call.station as Station);
      totals.calls++;
      if (call.costUsd === undefined) totals.callsWithoutCost++;
      else totals.costUsd += call.costUsd;
      totals.tokens += call.uncachedInputTokens + call.cacheWriteTokens + call.outputTokens;
    }
  }
  const stations = [...values.values()].sort((a, b) => stationOrder.indexOf(a.station) - stationOrder.indexOf(b.station));
  for (const entry of stations) entry.signal = signal(entry);
  return { features, stations, warnings };
}

export function renderReviewValue(report: ReviewValueReport): string {
  const usd = (value: StationReviewValue) =>
    `$${value.costUsd.toFixed(2)}${value.callsWithoutCost ? ` (+${value.callsWithoutCost} unpriced)` : ""}`;
  if (!report.stations.length)
    return [
      `# Review value: ${report.features.join(", ") || "no features"}`,
      "No reviewed candidates yet. Enable review with stations.<station>.reviewEnabled.",
      ...report.warnings,
    ].join("\n\n");
  return [
    `# Review value: ${report.features.join(", ") || "no features"}`,
    [
      "| Station | Reviewed | Decided | Caught (alone) | Overridden | Clean | Pending | Invalidated | Unrecorded | Review cost | Review tokens |",
      "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
      ...report.stations.map((value) =>
        `| ${value.station} | ${value.reviewed} | ${value.decided} | ${value.caught} (${value.caughtAlone}) | ${value.overridden} | ${value.clean} | ${value.pending} | ${value.invalidated} | ${value.unrecorded} | ${usd(value)} | ${value.tokens.toLocaleString("en-US")} |`),
    ].join("\n"),
    report.stations.map((value) => `- ${value.station}: ${value.signal}`).join("\n"),
    [
      "Caught: a blocking review finding, then the station was rerun instead of approved; alone means no runner finding or failing check also blocked it.",
      "Overridden: approved after disputing a blocking review finding. Clean: decided with no blocking review finding.",
      "Unrecorded: reviewed before outcomes were recorded, or replaced without a recorded decision.",
      "Review tokens exclude cache reads.",
    ].join("\n"),
    ...report.warnings,
  ].join("\n\n");
}
