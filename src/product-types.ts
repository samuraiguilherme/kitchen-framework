import type { RoleConfig, Station } from "./types.ts";

// ---------------------------------------------------------------------------
// Configuration (kitchen.config.json / kitchen.config.local.json, main checkout)

export interface ProductConfig {
  enabled?: boolean;
  // Role for answering, extraction and assessment. Defaults to the global author.
  author?: RoleConfig;
  // Role for the support and compliance verifiers. Defaults to the global reviewer.
  verifier?: RoleConfig;
  maxQuestionRounds?: number;
  // Autonomous revisions per station before autopilot halts for a human.
  maxRevisions?: number;
  // Feature-wide usage at which autopilot halts before its next step.
  autopilotLimits?: AutopilotLimits;
  storeLockTimeoutMs?: number;
  // When candidate analysis (extraction, assessment) and the blind verdict
  // run on human- and shadow-mode stations. Product-mode stations always use
  // "run", because their verdict gates approval.
  //  - "run": with the station, before the human sees the candidate.
  //  - "decision" (default): when a human approves the candidate or reruns
  //    the station (revise or reject); every decided candidate still gets a
  //    verdict.
  //  - "approval": only when the candidate is approved; reruns
  //    never pay for it, but shadow agreement then covers approvals only.
  analysisTiming?: "run" | "decision" | "approval";
  // Fraction of shadow-mode candidates that get a blind verdict, chosen
  // deterministically from the run ID before any human outcome is known.
  // Unsampled candidates are analyzed at approval only. Default 1.
  shadowSampleRate?: number;
  // Model override per product call kind, applied to the role that makes the
  // call (for example "product-extract": "claude-haiku-5-5"). Keys are
  // product-answer, product-extract, product-assess, product-support,
  // product-compliance and product-acceptance. Changing it invalidates stored
  // product evaluations, so product mode needs a fresh evaluation.
  models?: Partial<Record<ProductCallKind, string>>;
}
export const productCallKinds = [
  "product-answer", "product-extract", "product-assess",
  "product-support", "product-compliance", "product-acceptance",
] as const;
export type ProductCallKind = typeof productCallKinds[number];

// ---------------------------------------------------------------------------
// Pinned authority (docs/product/policy.json and brief, read from git objects)

export interface PolicyTopic {
  id: string;
  description: string;
  parent?: string;
}
export interface HumanOnlyRule {
  id: string;
  kind: "topic" | "path" | "station" | "dependency";
  match: string[];
  reason: string;
}
export interface ProductPolicy {
  version: 1;
  topics: PolicyTopic[];
  humanOnly: HumanOnlyRule[];
  assumptions: {
    inference: Array<{ topic: string; stations: Station[] }>;
    assumable: Array<{ topic: string; stations: Station[]; reversibleOnly: true }>;
  };
  authorityPaths: string[];
  approval: Partial<Record<Station, "human" | "shadow" | "product">>;
  evaluation?: Record<string, unknown>;
}

export interface ProductAuthority {
  id: string;
  ref: string;
  files: Record<string, string>;
  policyFingerprint: string;
  adoptedAt: string;
  adoptedBy: string;
}

// ---------------------------------------------------------------------------
// Claims (shared by answers and candidate assessments)

// "request" is the feature request the operator wrote at kitchen start.
export type QuoteSource = "policy" | "brief" | "request" | "decision" | "document" | "repo";
export interface Quote {
  source: QuoteSource;
  path?: string;
  decisionId?: string;
  startLine: number;
  endLine: number;
  text: string;
}
export interface Claim {
  id: string;
  kind: "intent" | "current-behavior";
  text: string;
  derivation: "direct" | "inferred" | "assumption";
  quotes: Quote[];
  // Claim IDs, or quote:<index> for this claim's own quotes.
  premises: string[];
  reasoning?: string;
  reversible?: boolean;
}
export type SupportLevel = "explicit" | "inferred" | "assumption";
export interface AppliesTo {
  topics: string[];
  stations?: Station[];
  global: boolean;
}

export interface ProductAnswer {
  questionKey: string;
  topic: string;
  subject: string;
  appliesTo: AppliesTo;
  claims: Claim[];
  conflicts: string[];
  escalate: boolean;
  reason: string;
  confidence: "high" | "medium" | "low";
}
export interface ExtractedDecision {
  ref: string;
  topic: string;
  subject: string;
  statement: string;
  location: { path: string; startLine: number; endLine: number; text: string };
}
export interface DecisionAssessment {
  ref: string;
  topic: string;
  subject: string;
  appliesTo: AppliesTo;
  claims: Claim[];
  conflicts: string[];
}
export interface AssessmentEvidence {
  id: string;
  quote: Quote;
}
export interface CompactDecisionAssessment extends Omit<DecisionAssessment, "claims"> {
  claims: Array<Omit<Claim, "quotes"> & { quoteRefs: string[] }>;
}
export interface CompactAssessmentOutput {
  evidence: AssessmentEvidence[];
  assessments: CompactDecisionAssessment[];
}
export interface SupportVerdict {
  claims: Array<{ id: string; verdict: "entailed" | "partial" | "not-entailed"; reason: string }>;
  coverage: "complete" | "incomplete";
  reason: string;
}
export interface SupportBatchCase extends SupportVerdict {
  caseId: string;
}
export interface SupportBatchVerdict {
  cases: SupportBatchCase[];
}
export type AcceptanceVerdictValue = "approve" | "revise" | "escalate";
export interface AcceptanceVerdict {
  // The final verdict after runner rules; modelVerdict is what the agent said.
  verdict: AcceptanceVerdictValue;
  modelVerdict: AcceptanceVerdictValue;
  forced: string[];
  feedback: string;
  rationale: string;
  claims: Claim[];
}
export interface ComplianceVerdict {
  verdict: "compliant" | "violation" | "uncertain";
  refs: string[];
  reason: string;
}
export interface ComplianceBatchCase extends ComplianceVerdict {
  caseId: string;
}
export interface ComplianceBatchVerdict {
  cases: ComplianceBatchCase[];
}

// ---------------------------------------------------------------------------
// Shared decision store (.kitchen/product/decisions.jsonl)

export interface DecisionEntry extends Record<string, unknown> {
  seq: number;
  id: string;
  idempotencyKey: string;
  op: "add" | "generalize" | "supersede" | "retract";
  kind: "policy" | "human" | "agent";
  scope: "feature" | "product";
  appliesTo: AppliesTo;
  feature: string;
  station?: Station;
  epoch?: number;
  round?: number;
  questionKey?: string;
  topic: string;
  subject: string;
  question?: string;
  answer: string;
  claims: Claim[];
  supportLevel?: SupportLevel;
  derivedFrom: string[];
  target?: string;
  authorityId?: string;
  actor: string;
  at: string;
}

export type DecisionStatus = "active" | "superseded" | "retracted" | "obsolete";

// ---------------------------------------------------------------------------
// Feature state additions

export interface ProductQuestion {
  key: string;
  ordinal: number;
  id: string;
  text: string;
  epoch: number;
  round: number;
  status: "recorded" | "committed" | "escalated" | "answered-by-human";
  decisionId?: string;
  escalation?: string;
  topic?: string;
  subject?: string;
}
// A recoverable autonomous revision, projected from revision-* events.
export interface RevisionItem {
  verdictId: string;
  status: "pending" | "started" | "completed" | "abandoned";
  runId?: string;
  candidateRunId: string;
  candidateFingerprint: string;
  feedback: string;
  reason?: string;
  // The candidate this revision was asked to change (absent on older events).
  progress?: RevisionProgress;
}
// Runner-observable state of a candidate, compared across revisions.
export interface RevisionProgress {
  // Hash of the candidate content the product agent judged.
  content: string;
  // Signature of failing required checks ("[]" when none fail).
  problems: string;
}
export interface AutopilotLimits {
  // Reported provider cost across all of the feature's runs.
  costUsd?: number;
  // Uncached input, cache-write and output tokens across all of the feature's runs.
  tokens?: number;
}
export interface ProductStationState {
  epoch: number;
  round: number;
  questions: Record<string, ProductQuestion>;
  // Topics this station has touched (questions, extraction); used for relevance.
  topics: string[];
  revisions: { count: number; items: Record<string, RevisionItem> };
  lastInputs?: string;
}
export interface ProductFeatureState {
  storeCursor: number;
  stations: Partial<Record<Station, ProductStationState>>;
}

export interface ProductExposure {
  authorityId: string;
  storeSeq: number;
  decisions: Array<{ id: string; contentHash: string; stateHash: string }>;
  viewHash: string;
}
export interface ProductRecordContext {
  authorityId: string;
  policyFingerprint: string;
  exposure: ProductExposure;
  extractionHash?: string;
  assessmentHash?: string;
  provenance?: ProvenanceSpan[];
}
export interface ProvenanceSpan {
  path: string;
  startLine: number;
  endLine: number;
  level: SupportLevel | "unsupported";
  sources: string[];
}

// ---------------------------------------------------------------------------
// Feature events (.kitchen/features/<f>/events.jsonl)

export interface FeatureEvent extends Record<string, unknown> {
  eventId: string;
  seq: number;
  type: string;
  key?: string;
  station?: Station;
  at: string;
}
