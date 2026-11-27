import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { FeatureEvents } from "./feature-events.ts";
import { loadAuthority } from "./product-authority.ts";
import type { FeatureState, Station } from "./types.ts";

// How often the agent's hidden shadow verdicts agreed with the human's actual
// decisions, over every candidate a human decided (approved, revised or
// rejected), not just the approved ones.

export type Verdict = "approve" | "revise" | "escalate";
export type Outcome = "approved" | "revised" | "rejected";
export interface ShadowPair {
  feature: string;
  station: Station;
  runId: string;
  verdict?: Verdict;
  outcome?: Outcome | "invalidated" | "agent-approved" | "agent-revised";
  skipped?: string;
  candidateFile?: string;
  rationale?: string;
}
export interface AgreementReport {
  features: string[];
  decided: ShadowPair[];
  // Verdicts still waiting for a human. Hidden unless revealed.
  pending: ShadowPair[];
  invalidated: number;
  // Candidates the product agent itself approved or revised: not human judgments.
  agentDecided: number;
  skipped: number;
  matrix: Record<Verdict, Record<Outcome, number>>;
  agreement: number | null;
  falseApprovals: ShadowPair[];
  missedApprovals: ShadowPair[];
}

const emptyRow = (): Record<Outcome, number> => ({ approved: 0, revised: 0, rejected: 0 });

export function shadowAgreement(root: string, feature?: string): AgreementReport {
  const base = path.join(root, ".kitchen", "features");
  const features = (existsSync(base) ? readdirSync(base) : [])
    .filter((name) => (!feature || name === feature) && existsSync(path.join(base, name, "events.jsonl")))
    .sort();
  if (feature && !features.includes(feature)) throw new Error(`Feature ${feature} has no product events.`);
  const pairs: ShadowPair[] = [];
  for (const name of features) {
    const events = new FeatureEvents(path.join(base, name)).all();
    const outcomes = new Map(events.filter((event) => event.type === "outcome").map((event) => [event.runId as string, event.outcome as ShadowPair["outcome"]]));
    // Only the first (blind) verdict per candidate counts.
    const seen = new Set<string>();
    for (const event of events) {
      if (event.type !== "verdict" && event.type !== "shadow-skipped") continue;
      if (seen.has(event.runId as string)) continue;
      seen.add(event.runId as string);
      pairs.push({
        feature: name,
        station: event.station as Station,
        runId: event.runId as string,
        outcome: outcomes.get(event.runId as string),
        candidateFile: event.candidateFile as string | undefined,
        ...(event.type === "verdict"
          ? { verdict: event.verdict as Verdict, rationale: event.rationale as string }
          : { skipped: event.reason as string }),
      });
    }
  }
  const matrix: Record<Verdict, Record<Outcome, number>> = { approve: emptyRow(), revise: emptyRow(), escalate: emptyRow() };
  const human = (outcome?: ShadowPair["outcome"]): outcome is Outcome => outcome === "approved" || outcome === "revised" || outcome === "rejected";
  const decided = pairs.filter((pair) => pair.verdict && human(pair.outcome));
  for (const pair of decided) matrix[pair.verdict!][pair.outcome as Outcome]++;
  // Agreement: the agent approves exactly what the human approved; revise and
  // escalate both mean "not as is", matching a revised or rejected candidate.
  const agrees = (pair: ShadowPair) => (pair.verdict === "approve") === (pair.outcome === "approved");
  return {
    features,
    decided,
    pending: pairs.filter((pair) => pair.verdict && !pair.outcome),
    invalidated: pairs.filter((pair) => pair.outcome === "invalidated").length,
    agentDecided: pairs.filter((pair) => pair.outcome === "agent-approved" || pair.outcome === "agent-revised").length,
    skipped: pairs.filter((pair) => pair.skipped).length,
    matrix,
    agreement: decided.length ? decided.filter(agrees).length / decided.length : null,
    falseApprovals: decided.filter((pair) => pair.verdict === "approve" && pair.outcome !== "approved"),
    missedApprovals: decided.filter((pair) => pair.verdict !== "approve" && pair.outcome === "approved"),
  };
}

// Writes disagreements as a product-acceptance dataset, labelled from the
// human outcome, for review and reuse in evaluation.
export function exportDisagreements(root: string, report: AgreementReport, file: string): number {
  const cases = [...report.falseApprovals, ...report.missedApprovals].flatMap((pair) => {
    if (!pair.candidateFile || !existsSync(pair.candidateFile)) return [];
    const directory = path.join(root, ".kitchen", "features", pair.feature);
    const state = JSON.parse(readFileSync(path.join(directory, "state.json"), "utf8")) as FeatureState;
    if (!state.authority) return [];
    const authority = loadAuthority(directory, state.authority);
    const snapshot = JSON.parse(readFileSync(pair.candidateFile, "utf8"));
    return [{
      id: `${pair.feature}-${pair.station}-${pair.runId.slice(0, 8)}`,
      station: pair.station,
      tags: ["shadow-disagreement", `agent-${pair.verdict}`, `human-${pair.outcome}`],
      label: pair.outcome === "approved" ? "approve" : "revise",
      request: state.request,
      authority: { files: Object.fromEntries(authority.files) },
      ...snapshot,
    }];
  });
  writeFileSync(file, JSON.stringify({
    version: "1.0.0",
    kind: "product-acceptance",
    labelStatus: "Derived from human outcomes in shadow mode. Rejected or revised candidates are labelled revise; change a label to escalate where the candidate needed a human product decision.",
    cases,
  }, null, 2) + "\n");
  return cases.length;
}
