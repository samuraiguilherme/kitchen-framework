import { describe, expect, it } from "vitest";
import { quoteMatches, renderClaims, validateClaims, weaker, type ClaimValidationInput, type ResolvedSource } from "../src/product-claims.ts";
import { conflictsIn, effectiveConversation, isRelevant, obsoleteReason, relevantView, viewHash, visibleDecisions } from "../src/product-view.ts";
import { foldDecisions } from "../src/product-decisions.ts";
import type { Claim, DecisionEntry, Quote, SupportVerdict } from "../src/product-types.ts";
import { sampleBrief, samplePolicy } from "./helpers/product-fixture.ts";

const policy = samplePolicy();
const vision = sampleBrief["docs/product/vision.md"]!;
const sources: Record<string, ResolvedSource> = {
  "docs/product/vision.md": { text: vision, authority: "authoritative", level: "explicit", label: "docs/product/vision.md" },
  "src/answer.ts": { text: "export const answer = 0;\n", authority: "repo", level: "explicit", label: "src/answer.ts" },
  "docs/features/answer/spec.md": { text: "# Spec\nThe answer may be cached.\n", authority: "agent", level: "assumption", label: "spec" },
};
const resolve = (quote: Quote) => sources[quote.path ?? ""];
const quote = (path: string, line: number, text: string): Quote => ({ source: "brief", path, startLine: line, endLine: line, text });
const claim = (overrides: Partial<Claim>): Claim => ({
  id: "c1", kind: "intent", text: "The answer is 42.", derivation: "direct",
  quotes: [quote("docs/product/vision.md", 3, "always returns 42")], premises: [], ...overrides,
});
const entailAll = async (input: { claims: Claim[] }): Promise<SupportVerdict> => ({
  claims: input.claims.map((c) => ({ id: c.id, verdict: "entailed", reason: "ok" })), coverage: "complete", reason: "ok",
});
function input(overrides: Partial<ClaimValidationInput> = {}): ClaimValidationInput {
  return {
    policy, station: "spec", topic: "answers", subject: "value", question: "What should the answer be?",
    claims: [claim({})], conflicts: [], resolve,
    verifySupport: entailAll,
    verifyCompliance: async () => ({ verdict: "compliant", refs: [], reason: "ok" }),
    authorityText: vision, maxComplianceBytes: 100000,
    ...overrides,
  };
}

describe("claim validation", () => {
  it("accepts an explicit, entailed, compliant claim", async () => {
    const result = await validateClaims(input());
    expect(result).toMatchObject({ accepted: true, level: "explicit" });
  });

  it("rejects a quote that is not verbatim in the cited lines", async () => {
    expect(quoteMatches(vision, quote("x", 3, "always   returns\n42"))).toBe(true);
    const result = await validateClaims(input({ claims: [claim({ quotes: [quote("docs/product/vision.md", 4, "always returns 42")] })] }));
    expect(result.accepted).toBe(false);
    expect(result.reasons[0]).toMatch(/not found verbatim/);
  });

  it("a wrong answer with a valid citation is rejected by the support verifier", async () => {
    const result = await validateClaims(input({
      claims: [claim({ text: "The answer depends on the caller.", quotes: [quote("docs/product/vision.md", 4, "Administrators manage accounts.")] })],
      verifySupport: async () => ({ claims: [{ id: "c1", verdict: "not-entailed", reason: "unrelated" }], coverage: "complete", reason: "" }),
    }));
    expect(result).toMatchObject({ accepted: false, escalate: false });
    expect(result.reasons[0]).toMatch(/not-entailed/);
  });

  it("repository quotes cannot support intent, only current behavior", async () => {
    const repo = { ...quote("src/answer.ts", 1, "answer = 0"), source: "repo" as const };
    expect((await validateClaims(input({ claims: [claim({ quotes: [repo] })] }))).reasons[0]).toMatch(/current behavior/);
    const current = await validateClaims(input({ claims: [claim({ kind: "current-behavior", text: "Today it returns 0.", quotes: [repo] })] }));
    expect(current.accepted).toBe(true);
  });

  it("agent-derived document text cannot support intent (no laundering)", async () => {
    const result = await validateClaims(input({
      claims: [claim({ quotes: [{ ...quote("docs/features/answer/spec.md", 2, "may be cached"), source: "document" }] })],
    }));
    expect(result.reasons[0]).toMatch(/agent-derived/);
  });

  it("an inference from explicit premises stays inferred and needs permission", async () => {
    const claims = [
      claim({}),
      claim({ id: "c2", text: "Administrators may permanently delete accounts.", derivation: "inferred", quotes: [], premises: ["c1"], reasoning: "managing implies deleting" }),
    ];
    const accounts = await validateClaims(input({ topic: "accounts", claims }));
    expect(accounts.accepted).toBe(false);
    expect(accounts.claimLevels.c2).toBe("inferred");
    expect(accounts.reasons[0]).toMatch(/Inference is not permitted/);
    // Where inference is permitted, the verifier still rejects widened scope.
    const answers = await validateClaims(input({
      claims,
      verifySupport: async () => ({
        claims: [{ id: "c1", verdict: "entailed", reason: "" }, { id: "c2", verdict: "not-entailed", reason: "manage does not imply delete" }],
        coverage: "complete", reason: "",
      }),
    }));
    expect(answers.level).toBe("inferred");
    expect(answers.reasons[0]).toMatch(/manage does not imply delete/);
  });

  it("assumptions need an assumable topic and reversibility", async () => {
    const assumption = claim({ derivation: "assumption", quotes: [], text: "Use the word 'result'." });
    expect((await validateClaims(input({ claims: [assumption] }))).reasons[0]).toMatch(/Assumptions are not permitted/);
    expect((await validateClaims(input({ topic: "copy", claims: [assumption] }))).reasons[0]).toMatch(/reversible/);
    expect((await validateClaims(input({ topic: "copy", claims: [{ ...assumption, reversible: true }] }))).accepted).toBe(true);
  });

  it("escalates reserved and unknown topics, conflicts and budget overruns", async () => {
    expect(await validateClaims(input({ topic: "billing" }))).toMatchObject({ accepted: false, escalate: true });
    expect(await validateClaims(input({ topic: "mystery" }))).toMatchObject({ accepted: false, escalate: true });
    expect(await validateClaims(input({ conflicts: ["LD-1"] }))).toMatchObject({ accepted: false, escalate: true });
    expect(await validateClaims(input({ maxComplianceBytes: 10 }))).toMatchObject({ accepted: false, escalate: true });
  });

  it("an omitted policy exception fails compliance; uncertain compliance escalates", async () => {
    const violation = await validateClaims(input({ verifyCompliance: async () => ({ verdict: "violation", refs: ["rules.md:4"], reason: "export required" }) }));
    expect(violation).toMatchObject({ accepted: false, escalate: false });
    const uncertain = await validateClaims(input({ verifyCompliance: async () => ({ verdict: "uncertain", refs: [], reason: "" }) }));
    expect(uncertain).toMatchObject({ accepted: false, escalate: true });
  });

  it("incomplete coverage, missing premises and direct claims without quotes fail", async () => {
    expect((await validateClaims(input({ verifySupport: async (i) => ({ ...(await entailAll(i)), coverage: "incomplete" }) }))).accepted).toBe(false);
    expect((await validateClaims(input({ claims: [claim({ derivation: "inferred", quotes: [], premises: ["c9"], reasoning: "x" })] }))).reasons[0])
      .toMatch(/not an earlier claim/);
    expect((await validateClaims(input({ claims: [claim({ quotes: [] })] }))).reasons[0]).toMatch(/quotes nothing/);
  });

  it("renders the answer only from claims and orders levels", () => {
    expect(renderClaims([claim({}), claim({ id: "c2", text: " More. " })])).toBe("The answer is 42. More.");
    expect(weaker("explicit", "inferred")).toBe("inferred");
    expect(weaker("assumption", "explicit")).toBe("assumption");
  });
});

let seq = 0;
const entry = (overrides: Partial<DecisionEntry>): DecisionEntry => ({
  seq: ++seq, id: `LD-${seq}`, idempotencyKey: `k${seq}`, op: "add", kind: "human", scope: "feature",
  appliesTo: { topics: ["answers"], global: false }, feature: "answer", station: "spec", topic: "answers",
  subject: "value", answer: "42", claims: [], derivedFrom: [], authorityId: "auth-1", actor: "chef", at: "t",
  ...overrides,
});

describe("effective decision view", () => {
  const context = { feature: "answer", authorityId: "auth-1", policy };
  it("scopes human and agent decisions and applies retraction and supersession", () => {
    seq = 0;
    const entries = [
      entry({}),
      entry({ feature: "other" }),
      entry({ feature: "other", kind: "agent" }),
      entry({ kind: "agent" }),
      entry({ kind: "agent", authorityId: "auth-0" }),
      entry({ feature: "other", subject: "general" }),
    ];
    entries.push({ ...entry({ op: "generalize", target: "LD-6", appliesTo: { topics: ["answers"], global: false } }), id: "generalize-7" });
    expect(visibleDecisions(entries, context).map((d) => d.entry.id)).toEqual(["LD-1", "LD-4", "LD-6"]);
    expect(obsoleteReason(entries, "LD-5", context)).toBe("adopted away");
    expect(obsoleteReason(entries, "LD-2", context)).toBe("other feature");
    entries.push({ ...entry({ op: "retract", target: "LD-1" }), id: "retract-8" });
    expect(visibleDecisions(entries, context).map((d) => d.entry.id)).toEqual(["LD-4", "LD-6"]);
    expect(obsoleteReason(entries, "LD-1", context)).toBe("retracted");
    expect(foldDecisions(entries).get("LD-1")?.status).toBe("retracted");
  });

  it("relevance follows topic ancestry, globals, stations and unknown topics", () => {
    seq = 100;
    const [deletion, global, unrelated, unknown, named] = [
      entry({ topic: "account-deletion", appliesTo: { topics: ["account-deletion"], global: false } }),
      entry({ topic: "copy", appliesTo: { topics: ["copy"], global: true } }),
      entry({ topic: "copy", appliesTo: { topics: ["copy"], global: false } }),
      entry({ topic: "mystery", appliesTo: { topics: ["mystery"], global: false } }),
      entry({ topic: "copy", appliesTo: { topics: ["copy"], stations: ["plan"], global: false } }),
    ].map((value) => foldDecisions([value]).get(value.id)!);
    expect(isRelevant(deletion!, "spec", ["accounts"], policy)).toBe(true);
    expect(isRelevant(global!, "spec", ["answers"], policy)).toBe(true);
    expect(isRelevant(unrelated!, "spec", ["answers"], policy)).toBe(false);
    expect(isRelevant(unknown!, "spec", ["answers"], policy)).toBe(true);
    expect(isRelevant(named!, "plan", ["answers"], policy)).toBe(true);
  });

  it("view hash changes on retraction and relevant generalization only", () => {
    seq = 200;
    const own = entry({ feature: "answer" });
    const other = entry({ feature: "other", topic: "copy", subject: "tone", appliesTo: { topics: ["copy"], global: false } });
    const base = [own, other];
    const before = viewHash(relevantView(base, context, "spec", ["answers"]));
    const unrelated = [...base, { ...entry({ op: "generalize", target: other.id, appliesTo: { topics: ["copy"], global: false } }), id: "g" }];
    expect(viewHash(relevantView(unrelated, context, "spec", ["answers"]))).toBe(before);
    const global = [...base, { ...entry({ op: "generalize", target: other.id, appliesTo: { topics: ["copy"], global: true } }), id: "g" }];
    expect(viewHash(relevantView(global, context, "spec", ["answers"]))).not.toBe(before);
    const retracted = [...base, { ...entry({ op: "retract", target: own.id }), id: "r" }];
    expect(viewHash(relevantView(retracted, context, "spec", ["answers"]))).not.toBe(before);
  });

  it("detects conflicts and filters obsolete turns from prompts", () => {
    seq = 300;
    const a = entry({ answer: "42" });
    const b = entry({ answer: "43", kind: "agent" });
    expect(conflictsIn([...foldDecisions([a, b]).values()])).toEqual([[a.id, b.id]]);
    const conversation = [
      { role: "operator" as const, station: "spec" as const, text: "start", at: "t" },
      { role: "product" as const, station: "spec" as const, text: "old", at: "t", decisionId: "LD-1" },
      { role: "product" as const, station: "spec" as const, text: "new", at: "t", decisionId: "LD-2" },
    ];
    expect(effectiveConversation(conversation, new Set(["LD-2"])).map((e) => e.text)).toEqual(["start", "new"]);
  });
});
