import { loadConfig } from "./config.ts";
import { hash, stationOrder } from "./domain.ts";
import type { Kitchen } from "./kitchen.ts";
import type { AutopilotLimits } from "./product-types.ts";
import { budgetReached, unenforcedCostLimit } from "./progress.ts";
import type { FeatureState, Station } from "./types.ts";
import { readUsage, type UsageTotals } from "./usage.ts";

// kitchen autopilot: drives a product-active feature through its stations.
// It never holds the feature lock: every step is a public, locked Kitchen
// method, and state is re-read between steps, so a human or another process
// can act at any time (CAS and verdict checks handle the interleaving).

export type HaltReason =
  | "needs-human-answer"
  | "needs-approval"
  | "needs-human-decision"
  | "needs-manual-observation"
  | "needs-preparation"
  | "revision-cap"
  | "revision-stalled"
  | "budget-reached"
  | "failed"
  | "publish-blocked"
  | "publish-abandoned"
  | "busy"
  | "no-progress";
export interface AutopilotHalt {
  reason: HaltReason;
  station?: Station;
  detail?: string;
  next?: string;
}
export interface AutopilotResult {
  status: "done" | "halted" | "until-reached";
  halt?: AutopilotHalt;
  steps: string[];
  state: FeatureState;
}
type Action =
  | { kind: "run"; station: Station; resumeRevision?: string }
  | { kind: "ask"; station: Station }
  | { kind: "evaluate"; station: Station }
  | { kind: "approve"; station: Station; expected: { runId: string; fingerprint: string; verdictId: string } }
  | { kind: "revise"; station: Station; expected: { runId: string; fingerprint: string; verdictId: string } }
  | { kind: "retry"; station: Station; runId: string }
  | { kind: "preview" }
  | { kind: "publish" }
  | { kind: "done" }
  | { kind: "halt"; halt: AutopilotHalt };

// The first station that is not approved; publish last.
export function currentStation(state: FeatureState): Station | undefined {
  return stationOrder.find((station) => state.stations[station]?.status !== "approved");
}

// Usage across all of the feature's runs; a feature with no runs has none.
function featureUsage(kitchen: Kitchen, feature: string): UsageTotals | undefined {
  try {
    return readUsage(kitchen.root, { feature }).totals;
  } catch {
    return undefined;
  }
}

function digest(kitchen: Kitchen, state: FeatureState): string {
  return hash(JSON.stringify({
    stations: Object.fromEntries(Object.entries(state.stations).map(([station, record]) =>
      [station, [record?.status, record?.runId, record?.reviewFingerprint]])),
    product: state.product,
    pr: state.pr,
    events: kitchen.product.events(state).all().length,
  }));
}

export function decide(kitchen: Kitchen, state: FeatureState, invocation = "kitchen"): Action {
  const station = currentStation(state);
  const feature = state.feature;
  if (!station) return state.pr ? { kind: "done" } : { kind: "publish" };
  const record = state.stations[station];
  const product = state.product?.stations[station];
  const halt = (reason: HaltReason, detail?: string, next?: string): Action =>
    ({ kind: "halt", halt: { reason, station, detail, next } });
  // A requested revision takes priority over the station's status.
  for (const [id, item] of Object.entries(product?.revisions.items ?? {}))
    if (item.status === "pending" || (item.status === "started" && record?.runId === item.candidateRunId))
      return { kind: "run", station, resumeRevision: id };
  if (record?.status === "running")
    return halt("busy", "Another process is running this station.", `${invocation} status ${feature}`);
  if (station === "publish" && (!record || record.status === "stale" || record.status === "failed"))
    return { kind: "preview" };
  if (!record || record.status === "stale") return { kind: "run", station };
  if (record.status === "failed") {
    if (/kitchen prepare|preparation/i.test(record.error ?? ""))
      return halt("needs-preparation", record.error, `${invocation} prepare ${feature} --preparation <json>`);
    if (Object.values(product?.questions ?? {}).some((question) => question.epoch === product!.epoch && question.status === "recorded"))
      return { kind: "ask", station };
    // One persisted retry per station; a second failure needs a human.
    if ((state.autopilot?.retries?.[station] ?? 0) < 1) return { kind: "retry", station, runId: record.runId };
    return halt("failed", record.error, `${invocation} run ${feature} ${station}`);
  }
  if (record.status === "awaiting-input") {
    const current = Object.values(product?.questions ?? {}).filter((question) => question.epoch === product?.epoch);
    if (current.some((question) => question.status === "recorded")) return { kind: "ask", station };
    if (current.some((question) => question.status === "escalated") || (record.escalations ?? []).length)
      return halt("needs-human-answer", (record.output?.questions ?? []).map((question) => question.text).join(" | "),
        `${invocation} run ${feature} ${station}`);
    return { kind: "run", station };
  }
  if (record.status === "awaiting-approval") {
    const manual = record.checks.filter((check) => check.required && check.status === "unverified" && /human observation/i.test(check.reason ?? ""));
    if (manual.length)
      return halt("needs-manual-observation", manual.map((check) => check.id).join(", "),
        `${invocation} run ${feature} ${station} --observations <json>`);
    const eligibility = kitchen.product.eligibility(state, station);
    const verdicts = kitchen.product.verdictsFor(state, station, record.runId)
      .filter((verdict) => verdict.candidateFingerprint === record.reviewFingerprint);
    const approve = station === "publish" ? `${invocation} approve ${feature} publish --actor <name>` : `${invocation} approve ${feature} ${station} --actor <name>`;
    if (!eligibility.eligible) {
      if (eligibility.mode !== "human" && !verdicts.length) return { kind: "evaluate", station };
      return halt("needs-approval", eligibility.reasons.join(" "), approve);
    }
    const verdict = verdicts.find((candidate) => candidate.eligibilityHash === eligibility.eligibilityHash);
    if (!verdict) return { kind: "evaluate", station };
    const expected = { runId: record.runId, fingerprint: record.reviewFingerprint!, verdictId: verdict.verdictId as string };
    if (verdict.verdict === "approve") return { kind: "approve", station, expected };
    if (verdict.verdict === "revise") return { kind: "revise", station, expected };
    return halt("needs-human-decision", [verdict.rationale, ...((verdict.forced as string[]) ?? [])].filter(Boolean).join(" "), approve);
  }
  if (record.status === "approved" && station === "publish") return state.pr ? { kind: "done" } : { kind: "publish" };
  return halt("failed", `Unexpected status ${record.status}.`);
}

export async function autopilot(
  kitchen: Kitchen,
  feature: string,
  options: {
    until?: Station;
    signal?: AbortSignal;
    onProgress?: (message: string) => void;
    maxSteps?: number;
    invocation?: string;
    // Overrides product.autopilotLimits for this invocation.
    limits?: AutopilotLimits;
  } = {},
): Promise<AutopilotResult> {
  const steps: string[] = [];
  let state = await kitchen.status(feature);
  if (!kitchen.product.active(state))
    throw new Error("Autopilot needs a product-active feature: enable product support and pin a product authority.");
  await kitchen.setAutopilot(feature, { halt: undefined });
  let previous: string | undefined;
  const limits: AutopilotLimits = { ...loadConfig(kitchen.root).product?.autopilotLimits, ...options.limits };
  const limited = limits.costUsd !== undefined || limits.tokens !== undefined;
  let warned = false;
  const stop = async (halt: AutopilotHalt): Promise<AutopilotResult> => {
    state = await kitchen.setAutopilot(feature, { halt });
    options.onProgress?.(`Autopilot halted: ${halt.reason}${halt.station ? ` at ${halt.station}` : ""}.`);
    return { status: "halted", halt, steps, state };
  };
  for (let step = 0; step < (options.maxSteps ?? 200); step++) {
    if (options.signal?.aborted) throw new Error("Autopilot cancelled.");
    state = await kitchen.status(feature);
    const station = currentStation(state);
    if (options.until && station && stationOrder.indexOf(station) > stationOrder.indexOf(options.until))
      return { status: "until-reached", steps, state };
    const current = digest(kitchen, state);
    if (current === previous)
      return stop({ reason: "no-progress", station, detail: `The last step (${steps.at(-1)}) changed nothing.` });
    previous = current;
    const action = decide(kitchen, state, options.invocation);
    if (action.kind === "done") return { status: "done", steps, state };
    if (action.kind === "halt") return stop(action.halt);
    // Checked before each step, so a step that starts under the limit may end over it.
    const usage = limited ? featureUsage(kitchen, feature) : undefined;
    if (usage) {
      const reached = budgetReached(usage, limits);
      if (reached)
        return stop({ reason: "budget-reached", station, detail: reached,
          next: `${options.invocation ?? "kitchen"} usage ${feature}` });
      const unenforced = warned ? undefined : unenforcedCostLimit(usage, limits);
      if (unenforced) {
        warned = true;
        options.onProgress?.(`Autopilot: ${unenforced}`);
      }
    }
    const label = "station" in action ? `${action.kind} ${action.station}` : action.kind;
    steps.push(label);
    options.onProgress?.(`Autopilot: ${label}.`);
    const io = { signal: options.signal, onProgress: options.onProgress };
    try {
      if (action.kind === "run") await kitchen.run(feature, action.station, { ...io, resumeRevision: action.resumeRevision });
      else if (action.kind === "retry") {
        await kitchen.setAutopilot(feature, { retries: { ...state.autopilot?.retries, [action.station]: (state.autopilot?.retries?.[action.station] ?? 0) + 1 } });
        await kitchen.run(feature, action.station, io);
      } else if (action.kind === "ask") await kitchen.productAsk(feature, action.station, io);
      else if (action.kind === "evaluate") await kitchen.evaluateCandidate(feature, action.station, io);
      else if (action.kind === "approve") await kitchen.approveAsProduct(feature, action.station, action.expected);
      else if (action.kind === "revise") {
        const result = await kitchen.requestRevision(feature, action.station, action.expected);
        if (result.outcome === "autonomy-unavailable") return stop({ reason: "needs-approval", station: action.station, detail: result.reason });
        if (result.outcome === "cap-reached") return stop({ reason: "revision-cap", station: action.station, detail: result.reason });
        if (result.outcome === "stalled")
          return stop({
            reason: "revision-stalled", station: action.station,
            detail: `${result.reason} Approve the candidate or rerun the station with your own --feedback-file.`,
            next: `${options.invocation ?? "kitchen"} approve ${feature} ${action.station} --actor <name>`,
          });
        // requested and already-pending resume next step; candidate-changed redispatches.
        if (result.outcome === "candidate-changed") previous = undefined;
      } else if (action.kind === "preview") await kitchen.publish(feature, { ...io, preview: true });
      else if (action.kind === "publish") await kitchen.publish(feature, io);
    } catch (error) {
      if (options.signal?.aborted) throw error;
      const message = error instanceof Error ? error.message : String(error);
      if (/Feature is busy/.test(message)) return stop({ reason: "busy", station, detail: message });
      if (/Publication abandoned/.test(message)) return stop({ reason: "publish-abandoned", station: "publish", detail: message });
      if (/Pull request lookup failed/.test(message)) return stop({ reason: "publish-blocked", station: "publish", detail: message });
      const after = await kitchen.status(feature);
      // A failed run leaves a failed record, which the next step handles.
      if (station && after.stations[station]?.status === "failed" && digest(kitchen, after) !== current) continue;
      return stop({ reason: "failed", station, detail: message });
    }
  }
  return stop({ reason: "no-progress", detail: "Step limit reached." });
}
