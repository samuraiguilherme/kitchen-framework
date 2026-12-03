import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { acceptCandidate, assessDecisions, extractDecisions, sharedPromptContext, sourceResolver, verifiers, type ProductContext } from "../src/product-agent.ts";
import { loadConfig } from "../src/config.ts";
import type { DecisionEntry, ExtractedDecision } from "../src/product-types.ts";
import type { ComplianceInput, SupportInput } from "../src/product-claims.ts";
import type { FeatureState, ProviderRequest } from "../src/types.ts";
import { sampleBrief, samplePolicy } from "./helpers/product-fixture.ts";

function context(provider: (request: ProviderRequest) => Promise<unknown>, stations: FeatureState["stations"] = {}): ProductContext {
  const worktree = mkdtempSync(path.join(tmpdir(), "kitchen-agent-"));
  mkdirSync(path.join(worktree, "docs/features/answer"), { recursive: true });
  writeFileSync(path.join(worktree, "docs/features/answer/intent.md"), "# Intent\nCustomers get 42.\nThe answer may be cached.\n");
  const state = { feature: "answer", worktree, stations, conversation: [], request: "r" } as unknown as FeatureState;
  return {
    state, station: "spec", config: loadConfig(worktree), provider, runDir: path.join(worktree, ".runs"),
    loaded: {
      authority: { id: "auth-1", ref: "x", files: {}, policyFingerprint: "p", adoptedAt: "t", adoptedBy: "chef" },
      policy: samplePolicy(),
      files: new Map(Object.entries(sampleBrief)),
    },
    view: [], sourceFiles: new Set(), conversation: [],
  };
}
const decision = (ref: string, line: number, text: string): ExtractedDecision => ({
  ref, topic: "answers", subject: ref, statement: text,
  location: { path: "spec.md", startLine: line, endLine: line, text },
});
const candidate = [{ path: "spec.md", content: "# Spec\nReturn 42.\nCache for an hour.\n" }];

describe("candidate decision extraction", () => {
  it("adds decisions found by the completeness pass and stops when none remain", async () => {
    const prompts: string[] = [];
    const result = await extractDecisions(context(async (request) => {
      prompts.push(request.prompt);
      expect(request).toMatchObject({ isolated: true, noTools: true });
      if (!request.prompt.includes("Completeness pass")) return { decisions: [decision("d1", 2, "Return 42.")], omitted: [] };
      return prompts.length === 2
        ? { decisions: [], omitted: [decision("d2", 3, "Cache for an hour.")] }
        : { decisions: [], omitted: [] };
    }), candidate);
    expect(result.decisions.map((d) => d.ref)).toEqual(["d1", "d2"]);
    expect(result).toMatchObject({ escalate: false, completenessAdded: 1, reasons: [] });
    expect(prompts).toHaveLength(3);
  });

  it("escalates when omissions remain after the repeat and rejects unlocatable decisions", async () => {
    const persistent = await extractDecisions(context(async (request) =>
      request.prompt.includes("Completeness pass")
        ? { decisions: [], omitted: [decision(`o${Math.random()}`, 3, "Cache for an hour.")] }
        : { decisions: [], omitted: [] }), candidate);
    expect(persistent.escalate).toBe(true);
    expect(persistent.reasons.at(-1)).toMatch(/still finds omitted/);
    const wrong = await extractDecisions(context(async (request) =>
      request.prompt.includes("Completeness pass")
        ? { decisions: [], omitted: [] }
        : { decisions: [decision("d1", 3, "Return 42.")], omitted: [] }), candidate);
    expect(wrong.decisions).toEqual([]);
    expect(wrong).toMatchObject({ escalate: true });
    expect(wrong.reasons[0]).toMatch(/not found verbatim/);
  });
});

describe("batched product verifiers", () => {
  it("keeps support verdicts independent when cases fail, duplicate, or go missing", async () => {
    const calls: ProviderRequest[] = [];
    const checks = verifiers(context(async (request) => {
      calls.push(request);
      const cases = JSON.parse(request.prompt.split("INDEPENDENT CASES:\n")[1]!.split("\n\nCLAIMS WITH QUOTED SOURCES:")[0]!) as Array<{ caseId: string }>;
      const claims = JSON.parse(request.prompt.split("CLAIMS WITH QUOTED SOURCES:\n")[1]!) as Array<{ caseId: string; id: string }>;
      const first = cases[0]!.caseId;
      const second = cases[1]!.caseId;
      return { cases: [
        { caseId: first, claims: claims.filter((claim) => claim.caseId === first).map(({ id }) => ({ id, verdict: "entailed", reason: "supported" })), coverage: "complete", reason: "covered" },
        { caseId: second, claims: [
          ...claims.filter((claim) => claim.caseId === second).map(({ id }) => ({ id, verdict: "entailed", reason: "supported" })),
          ...claims.filter((claim) => claim.caseId === second).map(({ id }) => ({ id, verdict: "entailed", reason: "duplicate" })),
        ], coverage: "complete", reason: "duplicate claim results" },
      ] };
    }), "test");
    const input = (id: string): SupportInput => ({
      question: `question ${id}`, rendered: `answer ${id}`,
      claims: [{ id, kind: "intent", text: `answer ${id}`, derivation: "direct", quotes: [], premises: [], resolvedQuotes: [] }],
    });
    const [first, second, third] = await Promise.all(["one", "two", "three"].map((id) => checks.verifySupport(input(id))));
    expect(calls).toHaveLength(1);
    expect(first).toMatchObject({ coverage: "complete", claims: [{ id: "one", verdict: "entailed" }] });
    expect(second).toMatchObject({ coverage: "incomplete", claims: [{ id: "two", verdict: "entailed" }] });
    expect(third).toMatchObject({ coverage: "incomplete", claims: [], reason: expect.stringContaining("Missing verifier result") });
  });

  it("keeps compliance results independent and treats malformed cases as uncertain", async () => {
    const checks = verifiers(context(async (request) => {
      const cases = JSON.parse(request.prompt.split("INDEPENDENT CASES:\n")[1]!) as Array<{ caseId: string }>;
      return { cases: [
        { caseId: cases[0]!.caseId, verdict: "compliant", refs: [], reason: "clear" },
        { caseId: cases[1]!.caseId, verdict: "violation", refs: ["LD-2"], reason: "conflict" },
        { caseId: cases[2]!.caseId, verdict: "unknown", refs: [], reason: "bad schema" },
      ] };
    }), "test");
    const input = (id: string): ComplianceInput => ({ question: `question ${id}`, rendered: `answer ${id}`, authorityText: "authority" });
    const results = await Promise.all(["one", "two", "three"].map((id) => checks.verifyCompliance(input(id))));
    expect(results.map(({ verdict }) => verdict)).toEqual(["compliant", "violation", "uncertain"]);
    expect(results[2]!.reason).toContain("Malformed compliance result");
  });
});

describe("product prompt compaction", () => {
  it("omits only turns represented by effective decisions, the request, or accepted human text", () => {
    const entry = {
      id: "LD-1", kind: "human", question: "What should the default be?", answer: "Keep the microphone off by default.",
      topic: "answers", subject: "microphone", appliesTo: { topics: ["answers"], global: false },
    } as DecisionEntry;
    const effective = { entry, status: "active", scope: "feature", appliesTo: entry.appliesTo } as const;
    const provenance = {
      authorityId: "a", policyFingerprint: "p", exposure: { authorityId: "a", storeSeq: 0, decisions: [], viewHash: "h" },
      provenance: [],
    };
    const approvedStations = {
      intent: {
        status: "approved", runId: "r", rubricVersion: "1", profileVersions: {}, findings: [], checks: [],
        summary: "", artifactFiles: [], approval: { actor: "chef", at: "t", fingerprint: "f", resolutions: {} },
        productContext: provenance,
      },
    } as unknown as FeatureState["stations"];
    const base = context(async () => ({}), approvedStations);
    base.state.request = "The UI must show the current action.";
    base.view = [effective as never];
    base.conversation = [
      { role: "model", station: "spec", text: entry.question!, at: "t" },
      { role: "operator", station: "spec", text: entry.answer, decisionId: entry.id, at: "t" },
      { role: "operator", station: "intent", text: "The UI must show the current action.", at: "t" },
      { role: "operator", station: "intent", text: "Customers get 42.", at: "t" },
      { role: "operator", station: "spec", text: "Retain an unrepresented human constraint.", at: "t" },
    ];
    const prompt = sharedPromptContext(base);
    const conversationHeader = "CONVERSATION (effective view; roles are significant; turns already represented by a decision, the request, or an accepted human document are omitted):\n";
    const conversation = JSON.parse(prompt.split(conversationHeader)[1]!) as Array<{ text: string }>;
    expect(conversation.map((item) => item.text)).toEqual([
      entry.question,
      "Retain an unrepresented human constraint.",
    ]);
    expect(prompt).toContain(entry.answer);
  });

  it("expands shared quote IDs exactly and escalates duplicate or missing references", async () => {
    const quote = { source: "brief", path: "docs/product/vision.md", startLine: 3, endLine: 3, text: "The answer service always returns 42." };
    const source = decision("d1", 1, "The answer service returns 42.");
    const run = async (assessment: unknown) => {
      const result = await assessDecisions(context(async (request) => {
        if (request.kind === "product-assess") return assessment;
        if (request.kind === "product-support") return { cases: [{
          caseId: "case-1", claims: [{ id: "case-1::c1", verdict: "entailed", reason: "supported" }], coverage: "complete", reason: "covered",
        }] };
        if (request.kind === "product-compliance") return { cases: [{ caseId: "case-1", verdict: "compliant", refs: [], reason: "clear" }] };
        throw new Error(`unexpected ${request.kind}`);
      }), [source]);
      return result[0]!;
    };
    const complete = await run({
      evidence: [{ id: "e1", quote }],
      assessments: [{ ref: "d1", topic: "answers", subject: "value", appliesTo: { topics: ["answers"], global: false }, conflicts: [],
        claims: [{ id: "c1", kind: "intent", text: "The answer service returns 42.", derivation: "direct", premises: [], quoteRefs: ["e1"] }] }],
    });
    expect(complete.outcome).toBe("pass");
    expect(complete.assessment?.claims[0]?.quotes).toEqual([quote]);
    const duplicateReference = await run({
      evidence: [{ id: "e1", quote }],
      assessments: [{ ref: "d1", topic: "answers", subject: "value", appliesTo: { topics: ["answers"], global: false }, conflicts: [],
        claims: [{ id: "c1", kind: "intent", text: "The answer service returns 42.", derivation: "direct", premises: [], quoteRefs: ["e1", "e1"] }] }],
    });
    expect(duplicateReference.outcome).toBe("escalate");
    expect(duplicateReference.result.reasons[0]).toContain("repeated an evidence reference");
    const duplicateQuote = await run({
      evidence: [{ id: "e1", quote }, { id: "e2", quote }],
      assessments: [{ ref: "d1", topic: "answers", subject: "value", appliesTo: { topics: ["answers"], global: false }, conflicts: [],
        claims: [{ id: "c1", kind: "intent", text: "The answer service returns 42.", derivation: "direct", premises: [], quoteRefs: ["e1"] }] }],
    });
    expect(duplicateQuote.outcome).toBe("escalate");
    expect(duplicateQuote.result.reasons[0]).toContain("ambiguous evidence");
  });

  it("reuses cached assessments of unchanged decisions and assesses only the rest", async () => {
    const quote = { source: "brief", path: "docs/product/vision.md", startLine: 3, endLine: 3, text: "The answer service always returns 42." };
    const assessed: string[][] = [];
    const provider = async (request: ProviderRequest) => {
      if (request.kind === "product-assess") {
        const refs = [...request.prompt.matchAll(/"ref": "(d\d+)"/g)].map((match) => match[1]!);
        assessed.push(refs);
        return {
          evidence: [{ id: "e1", quote }],
          assessments: refs.map((ref) => ({ ref, topic: "answers", subject: "value", appliesTo: { topics: ["answers"], global: false }, conflicts: [],
            claims: [{ id: "c1", kind: "intent", text: "The answer service returns 42.", derivation: "direct", premises: [], quoteRefs: ["e1"] }] })),
        };
      }
      if (request.kind === "product-support") {
        const cases = [...request.prompt.matchAll(/"caseId": "(case-\d+)"/g)].map((match) => match[1]!);
        return { cases: [...new Set(cases)].map((caseId) => ({ caseId, claims: [{ id: `${caseId}::c1`, verdict: "entailed", reason: "ok" }], coverage: "complete", reason: "ok" })) };
      }
      if (request.kind === "product-compliance") {
        const cases = [...request.prompt.matchAll(/"caseId": "(case-\d+)"/g)].map((match) => match[1]!);
        return { cases: [...new Set(cases)].map((caseId) => ({ caseId, verdict: "compliant", refs: [], reason: "ok" })) };
      }
      throw new Error(`unexpected ${request.kind}`);
    };
    const store = new Map<string, Awaited<ReturnType<typeof assessDecisions>>[number]>();
    const cache = { get: (key: string) => store.get(key), put: (key: string, outcome: Awaited<ReturnType<typeof assessDecisions>>[number]) => { store.set(key, outcome); } };
    const first = await assessDecisions(context(provider), [decision("d1", 1, "The answer service returns 42.")], cache);
    expect(first[0]!.outcome).toBe("pass");
    expect(store.size).toBe(1);
    // The same decision moved down a line and a new one appeared.
    const moved = { ...decision("d1", 1, "The answer service returns 42."), ref: "d2", location: { ...decision("d1", 1, "The answer service returns 42.").location, startLine: 2, endLine: 2 } };
    const second = await assessDecisions(context(provider), [moved, decision("d3", 3, "Callers get 42 on every request.")], cache);
    expect(assessed).toEqual([["d1"], ["d3"]]);
    expect(second.map((outcome) => [outcome.decision.ref, outcome.decision.location.startLine, outcome.outcome])).toEqual([["d2", 2, "pass"], ["d3", 3, "pass"]]);
  });

  it("sends acceptance only the pass count plus every non-passing assessment", async () => {
    let prompt = "";
    await acceptCandidate(context(async (request) => {
      prompt = request.prompt;
      return { verdict: "approve", feedback: "", rationale: "ok", claims: [] };
    }), {
      candidate: [], findings: [], checks: [], scopePaths: [], assessment: [
        { ref: "pass-1", outcome: "pass", statement: "passing details should be omitted" },
        { ref: "revise-1", outcome: "revise", statement: "Keep the missing detail.", reasons: ["unsupported"] },
        { ref: "escalate-1", outcome: "escalate", statement: "Preserve human decision.", reasons: ["reserved"] },
      ],
    });
    expect(prompt).toContain('"passingDecisionCount":1');
    expect(prompt).toContain("Keep the missing detail.");
    expect(prompt).toContain("Preserve human decision.");
    expect(prompt).not.toContain("passing details should be omitted");
  });

  it("verifies approval quotes of the candidate it was shown", async () => {
    const candidate = [{ path: "CANDIDATE.diff", content: "diff --git a/src/a.ts b/src/a.ts\n+export const answer = 42;\n" }];
    const approve = (text: string) => async () => ({
      verdict: "approve", feedback: "", rationale: "ok",
      claims: [{ id: "c1", kind: "current-behavior", text: "The candidate returns 42.", derivation: "direct", premises: [],
        quotes: [{ source: "repo", path: "CANDIDATE.diff", startLine: 2, endLine: 2, text }] }],
    });
    const input = { candidate, findings: [], checks: [], scopePaths: [] };
    expect((await acceptCandidate(context(approve("+export const answer = 42;")), input)).verdict).toBe("approve");
    const misquoted = await acceptCandidate(context(approve("+export const answer = 41;")), input);
    expect(misquoted.verdict).toBe("escalate");
    expect(misquoted.forced[0]).toMatch(/not found verbatim/);
  });
});

describe("feature request source", () => {
  it("resolves the operator's request as authoritative explicit text", () => {
    const base = context(async () => ({}));
    const request = ["Line one.", "Masks get their own page."].join("\n");
    const resolve = sourceResolver({ ...base, state: { ...base.state, request } });
    expect(resolve({ source: "request", startLine: 2, endLine: 2, text: "own page" }))
      .toMatchObject({ authority: "authoritative", level: "explicit", label: "request", text: request });
  });
});

describe("document provenance", () => {
  const approved = (actor: string, provenance: NonNullable<FeatureState["stations"]["intent"]>["productContext"]) => ({
    intent: {
      status: "approved", runId: "r", rubricVersion: "1", profileVersions: {}, findings: [], checks: [], summary: "", artifactFiles: [],
      approval: { actor, at: "t", fingerprint: "f", resolutions: {} }, productContext: provenance,
    },
  }) as FeatureState["stations"];
  const quote = (line: number, text: string) => ({ source: "document" as const, path: "docs/features/answer/intent.md", startLine: line, endLine: line, text });
  const span = { authorityId: "a", policyFingerprint: "p", exposure: { authorityId: "a", storeSeq: 0, decisions: [], viewHash: "h" },
    provenance: [{ path: "docs/features/answer/intent.md", startLine: 3, endLine: 3, level: "assumption" as const, sources: ["agent:LD-1"] }] };

  it("a quote inherits the provenance of its span, so assumptions are not laundered", () => {
    const resolve = sourceResolver(context(async () => ({}), approved("chef", span)));
    expect(resolve(quote(3, "may be cached"))).toMatchObject({ authority: "agent", level: "assumption" });
    // Unmapped text in a human-approved document is human authority.
    expect(resolve(quote(2, "Customers get 42."))).toMatchObject({ authority: "authoritative", level: "explicit" });
  });

  it("unmapped text in a product-approved document is agent-derived", () => {
    const resolve = sourceResolver(context(async () => ({}), approved("product-agent:claude/x", span)));
    expect(resolve(quote(2, "Customers get 42."))).toMatchObject({ authority: "agent", level: "assumption" });
  });

  it("an explicit span backed only by authoritative sources stays authoritative", () => {
    const explicit = { ...span, provenance: [{ ...span.provenance[0]!, level: "explicit" as const, sources: ["authoritative:docs/product/vision.md"] }] };
    const resolve = sourceResolver(context(async () => ({}), approved("chef", explicit)));
    expect(resolve(quote(3, "may be cached"))).toMatchObject({ authority: "authoritative", level: "explicit" });
  });
});
