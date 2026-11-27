import { knownTopic, topicWithin } from "./product-authority.ts";
import type {
  Claim,
  ComplianceVerdict,
  ProductPolicy,
  Quote,
  SupportLevel,
  SupportVerdict,
} from "./product-types.ts";
import type { Station } from "./types.ts";

// Shared validation for product answers and candidate-decision assessments.
// Deterministic runner checks run first; the tool-free verifiers run only when
// those pass. Confidence never gates acceptance.

export interface ResolvedSource {
  // Full text of the cited file or decision; quotes are checked against lines.
  text: string;
  // authoritative: policy, brief, human decisions, human-approved documents.
  // agent: agent decisions and agent-derived document text.
  // repo: repository source; supports current-behavior claims only.
  authority: "authoritative" | "agent" | "repo";
  level: SupportLevel;
  label: string;
}
export type SourceResolver = (quote: Quote) => ResolvedSource | undefined;

export interface ClaimValidationInput {
  policy: ProductPolicy;
  station: Station;
  topic: string;
  subject: string;
  question: string;
  claims: Claim[];
  conflicts: string[];
  resolve: SourceResolver;
  verifySupport: (input: SupportInput) => Promise<SupportVerdict>;
  verifyCompliance: (input: ComplianceInput) => Promise<ComplianceVerdict>;
  // Context available to the compliance verifier for the whole authority.
  authorityText: string;
  maxComplianceBytes: number;
}
export interface SupportInput {
  question: string;
  rendered: string;
  claims: Array<Claim & { resolvedQuotes: Array<{ label: string; text: string }> }>;
}
export interface ComplianceInput {
  question: string;
  rendered: string;
  authorityText: string;
}
export interface ClaimValidationResult {
  accepted: boolean;
  level?: SupportLevel;
  claimLevels: Record<string, SupportLevel>;
  reasons: string[];
  // Escalate rather than revise: reserved topics, unknown topics, conflicts,
  // budget overruns and uncertain compliance need a human.
  escalate: boolean;
  support?: SupportVerdict;
  compliance?: ComplianceVerdict;
}

const order: SupportLevel[] = ["assumption", "inferred", "explicit"];
export const weaker = (a: SupportLevel, b: SupportLevel): SupportLevel =>
  order.indexOf(a) <= order.indexOf(b) ? a : b;
const normalize = (text: string) => text.replace(/\s+/g, " ").trim();

// The delivered answer is rendered from the claims, so nothing outside a
// declared claim can be delivered.
export const renderClaims = (claims: Claim[]) => claims.map((claim) => claim.text.trim()).join(" ");

export function quoteMatches(source: string, quote: Quote): boolean {
  const lines = source.split(/\r?\n/);
  if (quote.startLine < 1 || quote.endLine < quote.startLine || quote.endLine > lines.length) return false;
  const span = normalize(lines.slice(quote.startLine - 1, quote.endLine).join("\n"));
  const text = normalize(quote.text);
  return text.length > 0 && span.includes(text);
}

function deterministic(input: ClaimValidationInput): {
  reasons: string[];
  escalate: boolean;
  levels: Record<string, SupportLevel>;
  resolved: Map<string, Array<{ label: string; text: string }>>;
} {
  const reasons: string[] = [];
  let escalate = false;
  const { policy } = input;
  if (!input.topic || !knownTopic(policy, input.topic)) {
    reasons.push(`Topic "${input.topic}" is not in the policy taxonomy.`);
    escalate = true;
  } else {
    const reserved = policy.humanOnly.filter((rule) => rule.kind === "topic" && topicWithin(policy, input.topic, rule.match));
    if (reserved.length) {
      reasons.push(`Topic "${input.topic}" is reserved for humans (${reserved.map((rule) => rule.id).join(", ")}).`);
      escalate = true;
    }
  }
  if (input.conflicts.length) {
    reasons.push(`Conflicting decisions: ${input.conflicts.join(", ")}.`);
    escalate = true;
  }
  if (!input.claims.length) reasons.push("No claims support the answer.");
  const levels: Record<string, SupportLevel> = {};
  const resolved = new Map<string, Array<{ label: string; text: string }>>();
  const seen = new Set<string>();
  for (const claim of input.claims) {
    if (seen.has(claim.id)) reasons.push(`Duplicate claim id ${claim.id}.`);
    seen.add(claim.id);
    const quotes = claim.quotes.map((quote) => ({ quote, source: input.resolve(quote) }));
    const own: Array<{ label: string; text: string }> = [];
    let inherited: SupportLevel = "explicit";
    for (const [index, { quote, source }] of quotes.entries()) {
      const where = `${claim.id} quote ${index}`;
      if (!source) {
        reasons.push(`${where} cites an unknown ${quote.source} source.`);
        continue;
      }
      if (!quoteMatches(source.text, quote)) {
        reasons.push(`${where} is not found verbatim in ${source.label}:${quote.startLine}-${quote.endLine}.`);
        continue;
      }
      if (source.authority === "repo" && claim.kind === "intent")
        reasons.push(`${where}: repository code shows current behavior, not product intent.`);
      if (source.authority === "agent" && claim.kind === "intent")
        reasons.push(`${where}: agent-derived text cannot support a product-intent claim.`);
      inherited = weaker(inherited, source.level);
      own.push({ label: `${source.label}:${quote.startLine}-${quote.endLine}`, text: quote.text });
    }
    for (const premise of claim.premises) {
      if (/^quote:\d+$/.test(premise)) {
        if (Number(premise.slice(6)) >= claim.quotes.length) reasons.push(`${claim.id} premise ${premise} is out of range.`);
        continue;
      }
      // Premises must be earlier claims, which rules out cycles.
      const level = levels[premise];
      if (level === undefined) reasons.push(`${claim.id} premise ${premise} is not an earlier claim.`);
      else inherited = weaker(inherited, level);
    }
    if (claim.derivation === "direct" && !claim.quotes.length)
      reasons.push(`${claim.id} is direct but quotes nothing.`);
    if (claim.derivation === "inferred" && !claim.premises.length && !claim.quotes.length)
      reasons.push(`${claim.id} is inferred but names no premises.`);
    if (claim.derivation === "inferred" && !claim.reasoning?.trim())
      reasons.push(`${claim.id} is inferred but gives no reasoning.`);
    const derivationClass: SupportLevel =
      claim.derivation === "direct" ? "explicit" : claim.derivation === "inferred" ? "inferred" : "assumption";
    // A conclusion reasoned from explicit premises stays inferred.
    levels[claim.id] = weaker(derivationClass, inherited);
    resolved.set(claim.id, own);
  }
  return { reasons, escalate, levels, resolved };
}

function permitted(input: ClaimValidationInput, level: SupportLevel): string | undefined {
  const { policy, station, topic } = input;
  if (level === "explicit") return undefined;
  if (level === "inferred") {
    const allowed = policy.assumptions.inference.some((entry) =>
      entry.stations.includes(station) && topicWithin(policy, topic, [entry.topic]));
    return allowed ? undefined : `Inference is not permitted for topic "${topic}" at ${station}.`;
  }
  const assumable = policy.assumptions.assumable.some((entry) =>
    entry.stations.includes(station) && topicWithin(policy, topic, [entry.topic]));
  if (!assumable) return `Assumptions are not permitted for topic "${topic}" at ${station}.`;
  const irreversible = input.claims.filter((claim) => claim.derivation === "assumption" && claim.reversible !== true);
  return irreversible.length ? `Assumptions must be reversible (${irreversible.map((c) => c.id).join(", ")}).` : undefined;
}

export async function validateClaims(input: ClaimValidationInput): Promise<ClaimValidationResult> {
  const { reasons, escalate, levels, resolved } = deterministic(input);
  if (reasons.length) return { accepted: false, claimLevels: levels, reasons, escalate };
  const level = Object.values(levels).reduce<SupportLevel>((weakest, value) => weaker(weakest, value), "explicit");
  const permission = permitted(input, level);
  if (permission) return { accepted: false, level, claimLevels: levels, reasons: [permission], escalate: false };
  const rendered = renderClaims(input.claims);
  const support = await input.verifySupport({
    question: input.question,
    rendered,
    claims: input.claims.map((claim) => ({ ...claim, resolvedQuotes: resolved.get(claim.id) ?? [] })),
  });
  const verdicts = new Map(support.claims.map((verdict) => [verdict.id, verdict]));
  const supportReasons: string[] = [];
  for (const claim of input.claims) {
    if (claim.derivation === "assumption") continue;
    const verdict = verdicts.get(claim.id);
    if (verdict?.verdict !== "entailed")
      supportReasons.push(`${claim.id} is ${verdict?.verdict ?? "unverified"}: ${verdict?.reason ?? "no verdict"}`);
  }
  if (support.coverage !== "complete") supportReasons.push(`Claims do not cover the answer: ${support.reason}`);
  if (supportReasons.length)
    return { accepted: false, level, claimLevels: levels, reasons: supportReasons, escalate: false, support };
  const complianceInput = { question: input.question, rendered, authorityText: input.authorityText };
  if (Buffer.byteLength(JSON.stringify(complianceInput)) > input.maxComplianceBytes)
    return {
      accepted: false, level, claimLevels: levels, support, escalate: true,
      reasons: ["The product authority exceeds the compliance verifier's context budget; escalating instead of truncating."],
    };
  const compliance = await input.verifyCompliance(complianceInput);
  if (compliance.verdict !== "compliant")
    return {
      accepted: false, level, claimLevels: levels, support, compliance,
      escalate: compliance.verdict === "uncertain",
      reasons: [`Compliance ${compliance.verdict}${compliance.refs.length ? ` (${compliance.refs.join(", ")})` : ""}: ${compliance.reason}`],
    };
  return { accepted: true, level, claimLevels: levels, reasons: [], escalate: false, support, compliance };
}
