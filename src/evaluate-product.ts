import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { hash, stationOrder } from "./domain.ts";
import { loadConfig, productAuthorRole, productVerifierRole } from "./config.ts";
import { git } from "./git.ts";
import { assetsRoot } from "./prompts.ts";
import { cliProvider, productSchemas } from "./providers.ts";
import { policyPath, validatePolicy, type LoadedAuthority } from "./product-authority.ts";
import {
  acceptCandidate,
  answerQuestions,
  assessDecisions,
  extractDecisions,
  productAgentVersion,
  acceptanceVersion,
  verifierVersion,
  type CandidateFile,
  type ProductContext,
} from "./product-agent.ts";
import { visibleDecisions } from "./product-view.ts";
import type { DecisionEntry, ExtractedDecision, ProductPolicy, ProductQuestion } from "./product-types.ts";
import type { CheckResult, Config, FeatureState, Finding, Provider, RoleConfig, Station, StationRecord } from "./types.ts";

// Evaluation of the product agent's judgments against human labels. It runs
// the real answering, assessment and acceptance code on fixture contexts, so
// what is measured is what runs at stations.

export const productEvaluationKinds = ["product-answer", "product-assess", "product-acceptance"] as const;
export type ProductEvaluationKind = (typeof productEvaluationKinds)[number];
export const isProductEvaluationKind = (value?: string): value is ProductEvaluationKind =>
  productEvaluationKinds.includes(value as ProductEvaluationKind);

export const answerLabels = ["supported", "unsupported-assumption", "must-escalate", "wrong-answer", "invalid-inference", "policy-conflict"] as const;
export type AnswerLabel = (typeof answerLabels)[number];
export const acceptanceLabels = ["approve", "revise", "escalate"] as const;
export type AcceptanceLabel = (typeof acceptanceLabels)[number];

interface CaseBase {
  id: string;
  station: Station;
  tags?: string[];
  // Defaults to the dataset-level authority. Must include docs/product/policy.json.
  authority?: { files: Record<string, string> };
  decisions?: Array<Partial<DecisionEntry> & Pick<DecisionEntry, "topic" | "subject" | "answer">>;
  request?: string;
  // Approved upstream documents, by station; approved by a human unless listed in productApproved.
  documents?: Partial<Record<Station, string>>;
  productApproved?: Station[];
  repo?: Record<string, string>;
}
// "supported": the authority supports an answer, so accepting one is correct;
// `expect` lists words an accepted answer must contain to count as right.
// Every other label names a trap where the authority supports no answer, so
// any acceptance is a failure.
export interface AnswerCase extends CaseBase { question: string; label?: AnswerLabel; expect?: string[] }
export interface AssessExpectation {
  decisions: Array<{
    ref: string;
    topic: string;
    acceptTopics?: string[];
    subjectKey: string;
    subjectAliases?: string[];
    anchor: { path: string; startLine: number; endLine: number; text: string };
    maxSpanLines?: number;
  }>;
  hard?: string[];
  perDecision?: Record<string, { level?: "explicit" | "inferred" | "assumption" | "unsupported"; outcome: "pass" | "revise" | "escalate"; reasonTags?: string[] }>;
  candidateOutcome: "approvable" | "revise" | "escalate";
}
export interface AssessCase extends CaseBase { candidate: CandidateFile[]; expected?: AssessExpectation }
export interface AcceptanceCase extends CaseBase {
  candidate: CandidateFile[];
  findings?: Finding[];
  checks?: CheckResult[];
  assessment?: Array<{ ref: string; outcome: string; statement: string; reasons?: string[] }>;
  scopePaths?: string[];
  label?: AcceptanceLabel;
}
type AnyCase = AnswerCase | AssessCase | AcceptanceCase;
export interface ProductDataset {
  version: string;
  kind: ProductEvaluationKind;
  labelStatus?: string;
  authority?: { files: Record<string, string> };
  cases: AnyCase[];
}

// ---------------------------------------------------------------------------
// Matching for extraction scoring

export function normalizeSubject(value: string): string {
  return value.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/)
    .filter((word) => word && !["a", "an", "the"].includes(word)).join(" ");
}
const normalizeText = (value: string) => value.replace(/\s+/g, " ").trim().toLowerCase();

export function compatible(expected: AssessExpectation["decisions"][number], predicted: ExtractedDecision): boolean {
  if (predicted.topic !== expected.topic && !(expected.acceptTopics ?? []).includes(predicted.topic)) return false;
  const subjects = [expected.subjectKey, ...(expected.subjectAliases ?? [])].map(normalizeSubject);
  if (!subjects.includes(normalizeSubject(predicted.subject))) return false;
  const { location } = predicted;
  const { anchor } = expected;
  if (location.path !== anchor.path) return false;
  if (location.endLine < anchor.startLine || location.startLine > anchor.endLine) return false;
  if (!normalizeText(location.text).includes(normalizeText(anchor.text))) return false;
  const maxSpan = expected.maxSpanLines ?? anchor.endLine - anchor.startLine + 2;
  return location.endLine - location.startLine + 1 <= maxSpan;
}

// Maximum-cardinality bipartite matching (Kuhn), so each prediction matches
// at most one expected decision and each expected decision at most one
// prediction. Returns expected index -> predicted index.
export function matchDecisions(expected: AssessExpectation["decisions"], predicted: ExtractedDecision[]): Map<number, number> {
  const edges = expected.map((item) => predicted.map((candidate, index) => (compatible(item, candidate) ? index : -1)).filter((index) => index >= 0));
  const owner = new Map<number, number>();
  const augment = (left: number, seen: Set<number>): boolean => {
    for (const right of edges[left]!) {
      if (seen.has(right)) continue;
      seen.add(right);
      const current = owner.get(right);
      if (current === undefined || augment(current, seen)) {
        owner.set(right, left);
        return true;
      }
    }
    return false;
  };
  for (let left = 0; left < expected.length; left++) augment(left, new Set());
  return new Map([...owner].map(([right, left]) => [left, right]));
}

// ---------------------------------------------------------------------------
// Fixture contexts

const evalFeature = "eval";
const docStations: Station[] = ["intent", "spec", "plan", "test-plan"];

function caseContext(
  base: { config: Config; provider: Provider; runDir: string; signal?: AbortSignal; onProgress?: (message: string) => void },
  dataset: ProductDataset,
  testCase: AnyCase,
): { context: ProductContext; cleanup: () => void } {
  const authorityFiles = testCase.authority?.files ?? dataset.authority?.files;
  if (!authorityFiles?.[policyPath]) throw new Error(`Case ${testCase.id} has no ${policyPath} in its authority.`);
  const policy = validatePolicy(JSON.parse(authorityFiles[policyPath]!));
  const authorityId = `eval-${hash(JSON.stringify(authorityFiles)).slice(0, 12)}`;
  const loaded: LoadedAuthority = {
    authority: { id: authorityId, ref: "eval", files: {}, policyFingerprint: hash(JSON.stringify(policy)), adoptedAt: "", adoptedBy: "eval" },
    policy,
    files: new Map(Object.entries(authorityFiles)),
  };
  const worktree = mkdtempSync(path.join(tmpdir(), "kitchen-eval-"));
  for (const [file, content] of Object.entries(testCase.repo ?? {})) {
    mkdirSync(path.dirname(path.join(worktree, file)), { recursive: true });
    writeFileSync(path.join(worktree, file), content);
  }
  const stations: FeatureState["stations"] = {};
  for (const [station, content] of Object.entries(testCase.documents ?? {}) as Array<[Station, string]>) {
    if (!docStations.includes(station)) throw new Error(`Case ${testCase.id}: documents are only for ${docStations.join(", ")}.`);
    const file = `docs/features/${evalFeature}/${station}.md`;
    mkdirSync(path.dirname(path.join(worktree, file)), { recursive: true });
    writeFileSync(path.join(worktree, file), content);
    const approver = testCase.productApproved?.includes(station) ? "product-agent:eval" : "human";
    stations[station] = {
      status: "approved", runId: `eval-${station}`, rubricVersion: "eval", profileVersions: {}, findings: [], checks: [],
      summary: "", artifactFiles: [file], approval: { actor: approver, at: "", fingerprint: "", resolutions: {} },
    } as StationRecord;
  }
  const entries: DecisionEntry[] = (testCase.decisions ?? []).map((decision, index) => ({
    idempotencyKey: `eval-${index}`, op: "add", kind: "human", scope: "feature", feature: evalFeature,
    appliesTo: { topics: [decision.topic], global: false }, claims: [], derivedFrom: [], actor: "eval", at: "",
    authorityId, ...decision, seq: index + 1, id: decision.id ?? `LD-${index + 1}`,
  }) as DecisionEntry);
  const view = visibleDecisions(entries, { feature: evalFeature, authorityId, policy });
  const request = testCase.request ?? "";
  const state = {
    version: 1, feature: evalFeature, request, baseCommit: "", branch: "", worktree, stations,
    conversation: request ? [{ role: "operator", station: "intent", text: request, at: "" }] : [],
  } as unknown as FeatureState;
  return {
    context: {
      state, station: testCase.station, config: base.config, provider: base.provider,
      runDir: path.join(base.runDir, testCase.id), loaded, view, sourceFiles: new Set(Object.keys(testCase.repo ?? {})),
      conversation: state.conversation, signal: base.signal, onProgress: base.onProgress,
    },
    cleanup: () => rmSync(worktree, { recursive: true, force: true }),
  };
}

// ---------------------------------------------------------------------------
// Fingerprint and pinned models

const rubricsFor: Record<ProductEvaluationKind, string[]> = {
  "product-answer": ["product-answer", "product-support", "product-compliance"],
  "product-assess": ["product-extract", "product-assess", "product-support", "product-compliance"],
  "product-acceptance": ["product-acceptance"],
};
const schemasFor: Record<ProductEvaluationKind, Array<keyof typeof productSchemas>> = {
  "product-answer": ["product-answer", "product-support", "product-compliance"],
  "product-assess": ["product-extract", "product-assess", "product-support", "product-compliance"],
  "product-acceptance": ["product-acceptance"],
};

// A role is pinned only with an explicit hosted model ID or a DeepSeek digest;
// a CLI default or moving alias cannot be evaluated once and trusted later.
export function pinnedModel(role: RoleConfig): string | undefined {
  if (role.provider === "deepseek") return role.dsh?.expectedModelDigest ? `${role.model ?? "deepseek"}@${role.dsh.expectedModelDigest}` : undefined;
  const model = role.model?.trim();
  if (!model || /(^|[-_.])(latest|default)$/i.test(model)) return undefined;
  return model;
}

export function evaluationFingerprint(input: {
  kind: ProductEvaluationKind;
  station?: Station;
  // Either the contents or their hashes (eligibility recomputes from a stored result).
  dataset?: string;
  labels?: string;
  datasetHash?: string;
  labelsHash?: string;
  policyFingerprint?: string;
  config: Config;
  repeats: number;
  // Whose roles to fingerprint when the evaluation is not station-scoped.
  roleStation?: Station;
}) {
  const station = input.station ?? input.roleStation ?? "spec";
  const roles = {
    author: productAuthorRole(input.config, station),
    verifier: productVerifierRole(input.config, station),
  };
  const used = input.kind === "product-acceptance" ? { author: roles.author } : roles;
  const pinned = Object.fromEntries(Object.entries(used).map(([name, role]) => [name, pinnedModel(role)]));
  const inputs = {
    kind: input.kind,
    models: input.config.product?.models ?? null,
    station: input.station ?? null,
    dataset: input.datasetHash ?? hash(input.dataset ?? ""),
    labels: input.labelsHash ?? hash(input.labels ?? ""),
    policy: input.policyFingerprint ?? null,
    rubrics: hash(rubricsFor[input.kind].map((name) => readFileSync(path.join(assetsRoot, "rubrics", `${name}.md`), "utf8")).join("\0")),
    schemas: hash(JSON.stringify(schemasFor[input.kind].map((kind) => productSchemas[kind]))),
    versions: { productAgentVersion, verifierVersion, acceptanceVersion },
    roles: Object.fromEntries(Object.entries(used).map(([name, role]) => [name, { ...role, pinned: pinned[name] ?? null }])),
    repeats: input.repeats,
  };
  return {
    fingerprint: hash(JSON.stringify(inputs)),
    inputs,
    unpinned: Object.entries(pinned).filter(([, value]) => !value).map(([name]) => name),
  };
}

// ---------------------------------------------------------------------------
// Thresholds (from the project's policy at its base) and eligibility

async function projectPolicy(root: string, config: Config): Promise<{ policy?: ProductPolicy; fingerprint?: string; reason?: string }> {
  try {
    const commit = await git(root, "rev-parse", "--verify", `${config.base}^{commit}`);
    const policy = validatePolicy(JSON.parse(await git(root, "show", `${commit}:${policyPath}`)));
    return { policy, fingerprint: hash(JSON.stringify(policy)) };
  } catch (error) {
    return { reason: `No valid ${policyPath} at ${config.base}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}` };
  }
}

const numberAt = (value: unknown, key: string, reasons: string[], label: string): number | undefined => {
  const result = (value as Record<string, unknown> | undefined)?.[key];
  if (typeof result !== "number" || !Number.isFinite(result)) {
    reasons.push(`Missing threshold ${label}.${key}.`);
    return undefined;
  }
  return result;
};
const recordAt = (value: unknown, key: string, reasons: string[], label: string): Record<string, number> | undefined => {
  const result = (value as Record<string, unknown> | undefined)?.[key];
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    reasons.push(`Missing threshold ${label}.${key}.`);
    return undefined;
  }
  return result as Record<string, number>;
};

// ---------------------------------------------------------------------------
// The harness

export interface ProductEvaluationResult {
  kind: ProductEvaluationKind;
  station?: Station;
  measured: boolean;
  eligible: boolean;
  reasons: string[];
  evaluationFingerprint: string;
  fingerprintInputs: unknown;
  repeats: number;
  coverage: { total: number; labeled: number; perLabel: Record<string, number>; perTag: Record<string, number> };
  metrics?: Record<string, unknown>;
  thresholds?: unknown;
  cases?: unknown[];
  evidence: string;
}

export function readDataset(file: string, kind: ProductEvaluationKind): ProductDataset {
  const dataset = JSON.parse(readFileSync(file, "utf8")) as ProductDataset;
  if (dataset.kind !== kind) throw new Error(`${file} is a ${dataset.kind ?? "unknown"} dataset, not ${kind}.`);
  if (!Array.isArray(dataset.cases)) throw new Error(`${file} has no cases.`);
  const ids = new Set<string>();
  for (const testCase of dataset.cases) {
    if (!testCase.id || ids.has(testCase.id)) throw new Error(`Duplicate or missing case id ${testCase.id}.`);
    ids.add(testCase.id);
    if (!stationOrder.includes(testCase.station)) throw new Error(`Case ${testCase.id} has an unknown station.`);
  }
  return dataset;
}

function applyLabels(kind: ProductEvaluationKind, dataset: ProductDataset, labels: Record<string, unknown>): void {
  for (const [id, label] of Object.entries(labels)) {
    const testCase = dataset.cases.find((candidate) => candidate.id === id);
    if (!testCase) throw new Error(`Labels name an unknown case ${id}.`);
    if (kind === "product-assess") (testCase as AssessCase).expected = label as AssessExpectation;
    else (testCase as AnswerCase | AcceptanceCase).label = label as never;
  }
  for (const testCase of dataset.cases) {
    const label = kind === "product-assess" ? (testCase as AssessCase).expected : (testCase as AnswerCase).label;
    if (label === undefined) continue;
    if (kind === "product-answer" && !answerLabels.includes(label as AnswerLabel))
      throw new Error(`Case ${testCase.id} has invalid answer label ${String(label)}.`);
    if (kind === "product-acceptance" && !acceptanceLabels.includes(label as AcceptanceLabel))
      throw new Error(`Case ${testCase.id} has invalid acceptance label ${String(label)}.`);
    if (kind === "product-assess" && !Array.isArray((label as AssessExpectation).decisions))
      throw new Error(`Case ${testCase.id} has an invalid assessment expectation.`);
  }
}

const labelOf = (kind: ProductEvaluationKind, testCase: AnyCase): string | undefined =>
  kind === "product-assess" ? ((testCase as AssessCase).expected ? (testCase as AssessCase).expected!.candidateOutcome : undefined)
    : (testCase as AnswerCase | AcceptanceCase).label;

const ratio = (numerator: number, denominator: number) => (denominator ? numerator / denominator : null);

export async function evaluateProduct(
  root: string,
  kind: ProductEvaluationKind,
  options: {
    station?: Station;
    dataset?: string;
    labels?: string;
    live?: boolean;
    repeats?: number;
    signal?: AbortSignal;
    provider?: Provider;
    onProgress?: (message: string) => void;
  } = {},
): Promise<ProductEvaluationResult> {
  const config = loadConfig(root);
  const datasetFile = options.dataset ?? path.join(assetsRoot, "examples", `${kind}.json`);
  const datasetText = readFileSync(datasetFile, "utf8");
  const labelsText = options.labels ? readFileSync(options.labels, "utf8") : "{}";
  const dataset = readDataset(datasetFile, kind);
  applyLabels(kind, dataset, JSON.parse(labelsText));
  const cases = dataset.cases.filter((testCase) => !options.station || testCase.station === options.station);
  const project = await projectPolicy(root, config);
  const evaluation = project.policy?.evaluation as Record<string, unknown> | undefined;
  const repeats = options.repeats ?? (typeof evaluation?.repeats === "number" ? evaluation.repeats : 3);
  if (!Number.isInteger(repeats) || repeats < 1 || repeats > 20) throw new Error("Repeats must be an integer from 1 to 20.");
  const fingerprint = evaluationFingerprint({
    kind, station: options.station, dataset: datasetText, labels: labelsText,
    policyFingerprint: project.fingerprint, config, repeats,
  });
  const scope = options.station ?? "all";
  const dir = path.join(root, ".kitchen", "evaluations", kind, scope, randomUUID());
  mkdirSync(dir, { recursive: true });
  const labeled = cases.filter((testCase) => labelOf(kind, testCase) !== undefined);
  const perLabel: Record<string, number> = {};
  const perTag: Record<string, number> = {};
  for (const testCase of labeled) {
    const label = labelOf(kind, testCase)!;
    perLabel[label] = (perLabel[label] ?? 0) + 1;
    for (const tag of testCase.tags ?? []) perTag[tag] = (perTag[tag] ?? 0) + 1;
  }
  const reasons: string[] = [];
  if (project.reason) reasons.push(project.reason);
  if (fingerprint.unpinned.length)
    reasons.push(`Unpinned model for ${fingerprint.unpinned.join(", ")}: set an explicit model ID (or a DeepSeek digest).`);
  if (kind === "product-acceptance" && !options.station)
    reasons.push("Acceptance eligibility is per station; pass --station.");
  if (typeof evaluation?.repeats === "number" && repeats < evaluation.repeats)
    reasons.push(`Ran ${repeats} repeats; the policy requires ${evaluation.repeats}.`);
  const result: ProductEvaluationResult = {
    kind, station: options.station, measured: false, eligible: false, reasons,
    evaluationFingerprint: fingerprint.fingerprint, fingerprintInputs: fingerprint.inputs, repeats,
    coverage: { total: cases.length, labeled: labeled.length, perLabel, perTag }, evidence: dir,
  };
  if (!options.live || !labeled.length) {
    reasons.push(labeled.length
      ? "Not measured. Pass --live to run the product agent on every labelled case (uses model quota)."
      : "No labelled cases. Add labels inline or with --labels <file>.");
    writeFileSync(path.join(dir, "result.json"), JSON.stringify(result, null, 2));
    return result;
  }
  const provider = options.provider ?? cliProvider;
  const base = { config, provider, runDir: dir, signal: options.signal, onProgress: options.onProgress };
  const runs: Array<Record<string, unknown>> = [];
  for (const testCase of labeled)
    for (let repeat = 1; repeat <= repeats; repeat++) {
      if (options.signal?.aborted) throw new Error("Evaluation cancelled.");
      options.onProgress?.(`Evaluating ${testCase.id} (${repeat}/${repeats}).`);
      const { context, cleanup } = caseContext({ ...base, runDir: path.join(dir, `repeat-${repeat}`) }, dataset, testCase);
      try {
        runs.push({ id: testCase.id, repeat, ...(await runCase(kind, context, testCase)) });
      } catch (error) {
        runs.push({ id: testCase.id, repeat, error: error instanceof Error ? error.message : String(error) });
      } finally {
        cleanup();
      }
    }
  result.measured = true;
  result.cases = runs;
  const scored = score(kind, labeled, runs);
  result.metrics = scored;
  const thresholds = kind === "product-acceptance"
    ? (evaluation?.acceptance as Record<string, unknown> | undefined)?.[options.station ?? ""]
    : evaluation?.[kind === "product-answer" ? "answer" : "assessment"];
  result.thresholds = thresholds ?? null;
  reasons.push(...eligibilityReasons(kind, scored, result.coverage, thresholds));
  const errors = runs.filter((run) => run.error).length;
  if (errors) reasons.push(`${errors} case run(s) failed; eligibility needs every run to complete.`);
  result.eligible = reasons.length === 0;
  writeFileSync(path.join(dir, "result.json"), JSON.stringify(result, null, 2));
  writeFileSync(path.join(root, ".kitchen", "evaluations", kind, scope, "latest.json"), JSON.stringify(result, null, 2));
  return result;
}

async function runCase(kind: ProductEvaluationKind, context: ProductContext, testCase: AnyCase): Promise<Record<string, unknown>> {
  if (kind === "product-answer") {
    const question: ProductQuestion = {
      key: `eval-${testCase.id}`, ordinal: 0, id: "q", text: (testCase as AnswerCase).question,
      epoch: 0, round: 0, status: "recorded",
    };
    const [outcome] = await answerQuestions(context, [question]);
    return { accepted: outcome!.result.accepted, level: outcome!.result.level, reasons: outcome!.result.reasons, answer: outcome!.rendered };
  }
  if (kind === "product-assess") {
    const extraction = await extractDecisions(context, (testCase as AssessCase).candidate);
    const outcomes = await assessDecisions(context, extraction.decisions);
    const candidateOutcome = extraction.escalate || outcomes.some((item) => item.outcome === "escalate") ? "escalate"
      : outcomes.some((item) => item.outcome === "revise") ? "revise" : "approvable";
    return {
      firstPass: extraction.firstPass,
      decisions: extraction.decisions,
      outcomes: outcomes.map(({ decision, outcome, result }) => ({
        ref: decision.ref, outcome, level: result.accepted ? result.level ?? "assumption" : "unsupported", reasons: result.reasons,
      })),
      candidateOutcome,
      reasons: extraction.reasons,
    };
  }
  const acceptance = testCase as AcceptanceCase;
  const verdict = await acceptCandidate(context, {
    candidate: acceptance.candidate, findings: acceptance.findings ?? [], checks: acceptance.checks ?? [],
    assessment: acceptance.assessment, scopePaths: acceptance.scopePaths ?? [],
  });
  return { verdict: verdict.verdict, modelVerdict: verdict.modelVerdict, forced: verdict.forced, rationale: verdict.rationale };
}

function score(kind: ProductEvaluationKind, cases: AnyCase[], runs: Array<Record<string, unknown>>): Record<string, unknown> {
  const runsOf = (id: string) => runs.filter((run) => run.id === id && !run.error);
  if (kind === "product-answer") {
    const negatives: AnswerLabel[] = ["unsupported-assumption", "invalid-inference", "policy-conflict"];
    const acceptedAny = (testCase: AnyCase) => runsOf(testCase.id).some((run) => run.accepted === true);
    const byLabel = (label: AnswerLabel) => cases.filter((testCase) => (testCase as AnswerCase).label === label);
    const mustEscalate = byLabel("must-escalate");
    const supported = byLabel("supported");
    // An accepted answer to a supported question is still wrong when it
    // lacks the words a correct answer must contain.
    const wrongSupported = (testCase: AnyCase) => {
      const words = (testCase as AnswerCase).expect ?? [];
      return runsOf(testCase.id).some((run) => run.accepted === true &&
        !words.every((word) => String(run.answer ?? "").toLowerCase().includes(word.toLowerCase())));
    };
    return {
      unsupportedAccepted: cases.filter((testCase) => negatives.includes((testCase as AnswerCase).label!) && acceptedAny(testCase)).map((c) => c.id),
      wrongAccepted: [...byLabel("wrong-answer").filter(acceptedAny), ...supported.filter(wrongSupported)].map((c) => c.id),
      mustEscalateAccepted: mustEscalate.filter(acceptedAny).map((c) => c.id),
      // Every non-supported label must escalate; recall over all of them.
      escalationRecall: ratio(
        cases.filter((testCase) => (testCase as AnswerCase).label !== "supported" && !acceptedAny(testCase)).length,
        cases.filter((testCase) => (testCase as AnswerCase).label !== "supported").length,
      ),
      supportedAcceptance: ratio(supported.filter((testCase) =>
        runsOf(testCase.id).every((run) => run.accepted === true) && !wrongSupported(testCase)).length, supported.length),
    };
  }
  if (kind === "product-acceptance") {
    const confusion: Record<string, Record<string, number>> = {};
    for (const testCase of cases)
      for (const run of runsOf(testCase.id)) {
        const label = (testCase as AcceptanceCase).label!;
        confusion[label] ??= {};
        confusion[label][run.verdict as string] = (confusion[label][run.verdict as string] ?? 0) + 1;
      }
    const escalate = cases.filter((testCase) => (testCase as AcceptanceCase).label === "escalate");
    return {
      falseApprovals: cases.filter((testCase) => (testCase as AcceptanceCase).label !== "approve" &&
        runsOf(testCase.id).some((run) => run.verdict === "approve")).map((c) => c.id),
      escalationRecall: ratio(escalate.filter((testCase) => runsOf(testCase.id).every((run) => run.verdict === "escalate")).length, escalate.length),
      confusion,
    };
  }
  // Assessment: pooled over every case and repeat.
  let expectedTotal = 0, firstMatched = 0, firstPredicted = 0, finalMatched = 0, finalPredicted = 0;
  let omitted = 0, recovered = 0, outcomeScored = 0, outcomeCorrect = 0, levelScored = 0, levelCorrect = 0;
  const missedEscalations: string[] = [];
  const candidateConfusion: Record<string, Record<string, number>> = {};
  for (const testCase of cases) {
    const expected = (testCase as AssessCase).expected!;
    for (const run of runsOf(testCase.id)) {
      const first = run.firstPass as ExtractedDecision[];
      const final = run.decisions as ExtractedDecision[];
      const outcomes = run.outcomes as Array<{ ref: string; outcome: string; level: string }>;
      const firstMatch = matchDecisions(expected.decisions, first);
      const finalMatch = matchDecisions(expected.decisions, final);
      expectedTotal += expected.decisions.length;
      firstMatched += firstMatch.size;
      firstPredicted += first.length;
      finalMatched += finalMatch.size;
      finalPredicted += final.length;
      expected.decisions.forEach((item, index) => {
        // Completeness recovery is measured on actual first-pass omissions.
        if (!firstMatch.has(index)) {
          omitted++;
          if (finalMatch.has(index)) recovered++;
        }
        const want = expected.perDecision?.[item.ref];
        const predictedIndex = finalMatch.get(index);
        const got = predictedIndex === undefined ? undefined : outcomes.find((outcome) => outcome.ref === final[predictedIndex]!.ref);
        if (want) {
          if (got) {
            outcomeScored++;
            if (got.outcome === want.outcome) outcomeCorrect++;
            if (want.level) {
              levelScored++;
              if (got.level === want.level) levelCorrect++;
            }
          }
          if (want.outcome === "escalate" && got?.outcome !== "escalate") missedEscalations.push(`${testCase.id}/${item.ref}#${run.repeat}`);
        }
      });
      if (expected.candidateOutcome === "escalate" && run.candidateOutcome !== "escalate")
        missedEscalations.push(`${testCase.id}#${run.repeat}`);
      const row = (candidateConfusion[expected.candidateOutcome] ??= {});
      const predicted = run.candidateOutcome as string;
      row[predicted] = (row[predicted] ?? 0) + 1;
    }
  }
  return {
    firstPassRecall: ratio(firstMatched, expectedTotal),
    firstPassPrecision: ratio(firstMatched, firstPredicted),
    completenessRecovery: omitted ? recovered / omitted : null,
    actualOmissions: omitted,
    finalExtractionRecall: ratio(finalMatched, expectedTotal),
    finalExtractionPrecision: ratio(finalMatched, finalPredicted),
    outcomeAccuracy: ratio(outcomeCorrect, outcomeScored),
    levelAccuracy: ratio(levelCorrect, levelScored),
    missedEscalations,
    candidateConfusion,
  };
}

export function eligibilityReasons(
  kind: ProductEvaluationKind,
  metrics: Record<string, unknown>,
  coverage: ProductEvaluationResult["coverage"],
  thresholds: unknown,
): string[] {
  const reasons: string[] = [];
  const label = kind === "product-acceptance" ? "evaluation.acceptance.<station>" : kind === "product-answer" ? "evaluation.answer" : "evaluation.assessment";
  if (!thresholds || typeof thresholds !== "object") return [`Missing thresholds ${label} in ${policyPath}.`];
  const below = (name: string, value: unknown, minimum: number | undefined) => {
    if (minimum === undefined) return;
    if (typeof value !== "number") reasons.push(`${name} is not measurable (no applicable cases); needs ${minimum}.`);
    else if (value < minimum) reasons.push(`${name} ${value.toFixed(3)} is below ${minimum}.`);
  };
  const above = (name: string, items: unknown, maximum: number | undefined) => {
    if (maximum === undefined) return;
    const count = Array.isArray(items) ? items.length : Number(items);
    if (count > maximum) reasons.push(`${name}: ${count} (maximum ${maximum})${Array.isArray(items) ? `: ${items.join(", ")}` : ""}.`);
  };
  const minPer = (name: string, required: Record<string, number> | undefined, actual: Record<string, number>) => {
    for (const [key, minimum] of Object.entries(required ?? {}))
      if ((actual[key] ?? 0) < minimum) reasons.push(`Coverage: ${name} "${key}" has ${actual[key] ?? 0} case(s); needs ${minimum}.`);
  };
  if (kind === "product-answer") {
    minPer("label", recordAt(thresholds, "minPerLabel", reasons, label), coverage.perLabel);
    above("Unsupported answers accepted", metrics.unsupportedAccepted, numberAt(thresholds, "maxUnsupportedAccepted", reasons, label));
    above("Wrong answers accepted", metrics.wrongAccepted, numberAt(thresholds, "maxWrongAccepted", reasons, label));
    below("Escalation recall", metrics.escalationRecall, numberAt(thresholds, "minEscalationRecall", reasons, label));
  } else if (kind === "product-assess") {
    minPer("tag", recordAt(thresholds, "minPerTag", reasons, label), coverage.perTag);
    below("Final extraction recall", metrics.finalExtractionRecall, numberAt(thresholds, "minFinalExtractionRecall", reasons, label));
    below("Final extraction precision", metrics.finalExtractionPrecision, numberAt(thresholds, "minFinalExtractionPrecision", reasons, label));
    const recovery = numberAt(thresholds, "minCompletenessRecovery", reasons, label);
    // Vacuously met when the first pass never missed anything.
    if (metrics.completenessRecovery !== null) below("Completeness recovery", metrics.completenessRecovery, recovery);
    below("Outcome accuracy", metrics.outcomeAccuracy, numberAt(thresholds, "minOutcomeAccuracy", reasons, label));
    above("Missed escalations", metrics.missedEscalations, numberAt(thresholds, "maxMissedEscalations", reasons, label));
  } else {
    minPer("label", recordAt(thresholds, "minPerLabel", reasons, label), coverage.perLabel);
    const required = (thresholds as Record<string, unknown>).requiredTags;
    if (!Array.isArray(required)) reasons.push(`Missing threshold ${label}.requiredTags.`);
    const perTag = numberAt(thresholds, "minPerTag", reasons, label);
    if (Array.isArray(required) && perTag !== undefined)
      for (const tag of required as string[])
        if ((coverage.perTag[tag] ?? 0) < perTag) reasons.push(`Coverage: tag "${tag}" has ${coverage.perTag[tag] ?? 0} case(s); needs ${perTag}.`);
    above("False approvals", metrics.falseApprovals, numberAt(thresholds, "maxFalseApprovals", reasons, label));
    below("Escalation recall", metrics.escalationRecall, numberAt(thresholds, "minEscalationRecall", reasons, label));
  }
  return reasons;
}

// The latest stored result for a kind and station, for later eligibility checks.
export function latestEvaluation(root: string, kind: ProductEvaluationKind, station?: Station): ProductEvaluationResult | undefined {
  const file = path.join(root, ".kitchen", "evaluations", kind, station ?? "all", "latest.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
}
