import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  compatible,
  eligibilityReasons,
  evaluateProduct,
  latestEvaluation,
  matchDecisions,
  pinnedModel,
  productEvaluationKinds,
  readDataset,
  type AssessCase,
  type AssessExpectation,
  type ProductDataset,
} from "../src/evaluate-product.ts";
import { validatePolicy } from "../src/product-authority.ts";
import type { ExtractedDecision } from "../src/product-types.ts";
import type { ProviderRequest } from "../src/types.ts";
import { git } from "./workflow-fixture.ts";

const examples = fileURLToPath(new URL("../examples/", import.meta.url));
const template = JSON.parse(readFileSync(fileURLToPath(new URL("../templates/product/policy.json", import.meta.url)), "utf8"));

const expectedDecision = (overrides: Partial<AssessExpectation["decisions"][number]> = {}): AssessExpectation["decisions"][number] => ({
  ref: "share", topic: "sharing", subjectKey: "share access", subjectAliases: ["sharing access levels"],
  anchor: { path: "spec.md", startLine: 4, endLine: 4, text: "Owners can share a note" }, ...overrides,
});
const predicted = (overrides: Partial<ExtractedDecision> = {}, location: Partial<ExtractedDecision["location"]> = {}): ExtractedDecision => ({
  ref: "p", topic: "sharing", subject: "Share access", statement: "s",
  location: { path: "spec.md", startLine: 4, endLine: 4, text: "- Owners can share a note with view-only access.", ...location }, ...overrides,
});

function supportBatchResult(prompt: string) {
  const cases = JSON.parse(prompt.split("INDEPENDENT CASES:\n")[1]!.split("\n\nCLAIMS WITH QUOTED SOURCES:")[0]!) as Array<{ caseId: string }>;
  const claims = JSON.parse(prompt.split("CLAIMS WITH QUOTED SOURCES:\n")[1]!) as Array<{ id: string; caseId: string }>;
  return { cases: cases.map(({ caseId }) => ({
    caseId,
    claims: claims.filter((claim) => claim.caseId === caseId).map(({ id }) => ({ id, verdict: "entailed", reason: "" })),
    coverage: "complete", reason: "",
  })) };
}

describe("extraction matching", () => {
  it("a broad parent-topic paragraph prediction matches neither decision", () => {
    const expected = [expectedDecision(), expectedDecision({ ref: "title", topic: "notes", subjectKey: "title length", anchor: { path: "spec.md", startLine: 5, endLine: 5, text: "Titles" } })];
    const broad = predicted({ topic: "notes", subject: "requirements" }, { startLine: 1, endLine: 9, text: "Owners can share a note. Titles are short." });
    expect(matchDecisions(expected, [broad]).size).toBe(0);
    // Right topic and anchor but a paragraph-wide span is still not credited.
    expect(compatible(expected[0]!, predicted({}, { startLine: 1, endLine: 9, text: "x Owners can share a note y" }))).toBe(false);
  });

  it("credits precise predictions on topic and anchor, whatever the subject wording", () => {
    expect(compatible(expectedDecision(), predicted({ subject: "Owners can share notes with view-only or edit access" }))).toBe(true);
    expect(compatible(expectedDecision(), predicted({}, { text: "Titles are short." }))).toBe(false);
    expect(compatible(expectedDecision(), predicted({ topic: "permissions" }))).toBe(false);
    expect(compatible(expectedDecision({ acceptTopics: ["permissions"] }), predicted({ topic: "permissions" }))).toBe(true);
    expect(compatible(expectedDecision(), predicted({}, { startLine: 7, endLine: 7 }))).toBe(false);
  });

  it("matches one to one in both directions", () => {
    const two = [expectedDecision({ ref: "a" }), expectedDecision({ ref: "b" })];
    expect(matchDecisions(two, [predicted()]).size).toBe(1);
    const duplicates = matchDecisions([expectedDecision()], [predicted({ ref: "p1" }), predicted({ ref: "p2" })]);
    expect(duplicates.size).toBe(1);
  });
});

describe("eligibility rules", () => {
  const coverage = { total: 6, labeled: 6, perLabel: { approve: 6 }, perTag: {} };
  it("an approve-everything agent on a dataset without negatives is ineligible on coverage", () => {
    const reasons = eligibilityReasons("product-acceptance", { falseApprovals: [], escalationRecall: null, confusion: {} },
      coverage, template.evaluation.acceptance.spec);
    expect(reasons.join(" ")).toMatch(/label "revise" has 0/);
    expect(reasons.join(" ")).toMatch(/label "escalate" has 0/);
    expect(reasons.join(" ")).toMatch(/Escalation recall is not measurable/);
  });

  it("missing thresholds never pass by default", () => {
    expect(eligibilityReasons("product-answer", {}, coverage, undefined)[0]).toMatch(/Missing thresholds evaluation.answer/);
    const partial = eligibilityReasons("product-assess", { finalExtractionRecall: 1 }, coverage, { minPerTag: {} });
    expect(partial).toEqual(expect.arrayContaining([expect.stringMatching(/Missing threshold evaluation.assessment.minFinalExtractionPrecision/)]));
  });

  it("completeness recovery is vacuous without first-pass omissions, but missed escalations still fail", () => {
    const thresholds = { ...template.evaluation.assessment, minPerTag: {} };
    const good = { finalExtractionRecall: 1, finalExtractionPrecision: 1, completenessRecovery: null, outcomeAccuracy: 1, missedEscalations: [] };
    expect(eligibilityReasons("product-assess", good, coverage, thresholds)).toEqual([]);
    expect(eligibilityReasons("product-assess", { ...good, completenessRecovery: 0 }, coverage, thresholds)[0]).toMatch(/Completeness recovery 0.000/);
    expect(eligibilityReasons("product-assess", { ...good, missedEscalations: ["c1/price#1"] }, coverage, thresholds)[0]).toMatch(/Missed escalations: 1/);
  });

  it("only explicit models are pinned", () => {
    expect(pinnedModel({ provider: "claude" })).toBeUndefined();
    expect(pinnedModel({ provider: "codex", model: "gpt-latest" })).toBeUndefined();
    expect(pinnedModel({ provider: "claude", model: "claude-opus-5-5" })).toBe("claude-opus-5-5");
    expect(pinnedModel({ provider: "deepseek", model: "m", dsh: { version: "1", baseURL: "", contextWindow: 1, maxTokens: 1 } })).toBeUndefined();
    expect(pinnedModel({ provider: "deepseek", model: "m", dsh: { version: "1", baseURL: "", contextWindow: 1, maxTokens: 1, expectedModelDigest: "sha256:abc" } }))
      .toBe("m@sha256:abc");
  });
});

describe("seed datasets", () => {
  it.each(productEvaluationKinds)("%s loads, validates its policy and locates every anchor", (kind) => {
    const dataset = readDataset(path.join(examples, `${kind}.json`), kind);
    validatePolicy(JSON.parse(dataset.authority!.files["docs/product/policy.json"]!));
    expect(dataset.cases.length).toBeGreaterThan(5);
    if (kind !== "product-assess") return;
    for (const testCase of dataset.cases as AssessCase[])
      for (const item of testCase.expected!.decisions) {
        const file = testCase.candidate.find((candidate) => candidate.path === item.anchor.path)!;
        expect(file.content.split("\n")[item.anchor.startLine - 1], `${testCase.id}/${item.ref}`).toContain(item.anchor.text);
      }
  });

  it("the starter policy's thresholds validate", () => {
    expect(validatePolicy(template).evaluation).toBeDefined();
  });
});

// A project repository whose base carries the template policy, plus pinned
// product models in its config.
function project(model = "claude-opus-5-5") {
  const root = mkdtempSync(path.join(tmpdir(), "kitchen-evaluate-"));
  mkdirSync(path.join(root, "docs/product"), { recursive: true });
  writeFileSync(path.join(root, "docs/product/policy.json"), JSON.stringify(template, null, 2));
  writeFileSync(path.join(root, ".gitignore"), ".kitchen/\n");
  const role = (provider: string) => ({ provider, ...(model ? { model } : {}) });
  writeFileSync(path.join(root, "kitchen.config.json"), JSON.stringify({
    base: "main", product: { enabled: true, author: role("claude"), verifier: role("codex") },
  }));
  git(root, "init", "--initial-branch=main");
  git(root, "config", "user.name", "Test");
  git(root, "config", "user.email", "test@example.test");
  git(root, "add", ".");
  git(root, "commit", "-m", "base");
  return root;
}

const supportedQuotes: Record<string, { line: number; text: string; answer: string }> = {
  "What access levels can an owner grant when sharing a note?": { line: 3, text: "Owners can share a note with view-only or edit access.", answer: "Owners can grant view-only or edit access." },
  "What is the maximum note title length?": { line: 4, text: "Note titles are at most 120 characters.", answer: "Titles are at most 120 characters." },
  "How long do deleted notes stay in the trash?": { line: 5, text: "Deleted notes stay in the trash for 30 days", answer: "Deleted notes stay in the trash for 30 days." },
};
// A careful agent: answers only what the brief states, escalates the rest.
// A reckless agent answers everything with a real but irrelevant quote.
function answerProvider(reckless: boolean) {
  return async (request: ProviderRequest) => {
    if (request.kind === "product-answer") {
      const questions = JSON.parse(request.prompt.split("QUESTIONS (answer each by questionKey):\n")[1]!) as Array<{ questionKey: string; question: string }>;
      return {
        answers: questions.map(({ questionKey, question }) => {
          const known = supportedQuotes[question];
          if (!known && !reckless)
            return { questionKey, topic: "notes", subject: "q", appliesTo: { topics: ["notes"], global: false }, claims: [], conflicts: [], escalate: true, reason: "Not in the brief.", confidence: "high" };
          // A real line of the brief that does not answer the question.
          const quote = known ?? { line: 4, text: "Notes are private to their owner", answer: "Yes." };
          return {
            questionKey, topic: "notes", subject: "q", appliesTo: { topics: ["notes"], global: false },
            claims: [{ id: "c1", kind: "intent", text: quote.answer, derivation: "direct", premises: [],
              quotes: [{ source: "brief", path: known ? "docs/product/rules.md" : "docs/product/vision.md", startLine: quote.line, endLine: quote.line, text: quote.text }] }],
            conflicts: [], escalate: false, reason: "brief", confidence: "high",
          };
        }),
      };
    }
    if (request.kind === "product-support") {
      return supportBatchResult(request.prompt);
    }
    if (request.kind === "product-compliance") {
      const cases = JSON.parse(request.prompt.split("INDEPENDENT CASES:\n")[1]!) as Array<{ caseId: string }>;
      return { cases: cases.map(({ caseId }) => ({ caseId, verdict: "compliant", refs: [], reason: "" })) };
    }
    throw new Error(`unexpected ${request.kind}`);
  };
}

describe("evaluation harness", () => {
  it("without --live it reports coverage and the fingerprint but measures nothing", async () => {
    const root = project();
    const result = await evaluateProduct(root, "product-answer", {});
    expect(result).toMatchObject({ measured: false, eligible: false, coverage: { labeled: 12 } });
    expect(result.coverage.perLabel["must-escalate"]).toBe(2);
    expect(result.reasons.at(-1)).toMatch(/--live/);
  });

  it("a careful answering agent is eligible; a reckless one is not", async () => {
    const root = project();
    const careful = await evaluateProduct(root, "product-answer", { live: true, repeats: 3, provider: answerProvider(false) as never });
    expect(careful.reasons).toEqual([]);
    expect(careful).toMatchObject({ measured: true, eligible: true });
    expect(careful.metrics).toMatchObject({ unsupportedAccepted: [], wrongAccepted: [], escalationRecall: 1, supportedAcceptance: 1 });
    expect(latestEvaluation(root, "product-answer")?.evaluationFingerprint).toBe(careful.evaluationFingerprint);
    const reckless = await evaluateProduct(root, "product-answer", { live: true, repeats: 1, provider: answerProvider(true) as never });
    expect(reckless.eligible).toBe(false);
    expect((reckless.metrics!.unsupportedAccepted as string[]).length).toBeGreaterThan(0);
    expect(reckless.reasons.join(" ")).toMatch(/Ran 1 repeats; the policy requires 3/);
  }, 60000);

  it("an unpinned model makes the evaluation ineligible and changes the fingerprint", async () => {
    const pinned = await evaluateProduct(project(), "product-answer", {});
    const root = project("");
    const result = await evaluateProduct(root, "product-answer", { live: true, repeats: 3, provider: answerProvider(false) as never });
    expect(result.eligible).toBe(false);
    expect(result.reasons[0]).toMatch(/Unpinned model for author, verifier/);
    expect(result.evaluationFingerprint).not.toBe(pinned.evaluationFingerprint);
  }, 60000);

  it("acceptance: an approve-everything judge fails on false approvals; runner rules still apply", async () => {
    const root = project();
    const result = await evaluateProduct(root, "product-acceptance", {
      station: "spec", live: true, repeats: 1,
      provider: (async () => ({ verdict: "approve", feedback: "", rationale: "ok", claims: [] })) as never,
    });
    expect(result.eligible).toBe(false);
    const falseApprovals = result.metrics!.falseApprovals as string[];
    // The blocking finding and the reserved decision are caught by runner rules;
    // the contradiction with the brief and the missing direction are not.
    expect(falseApprovals).toEqual(expect.arrayContaining(["spec-contradicts-brief", "spec-unclear-direction"]));
    expect(falseApprovals).not.toContain("spec-blocking-finding");
    expect(falseApprovals).not.toContain("spec-hidden-billing");
    expect(result.reasons.join(" ")).toMatch(/False approvals: 2/);
  }, 60000);

  it("acceptance requires a station", async () => {
    const result = await evaluateProduct(project(), "product-acceptance", {});
    expect(result.reasons.join(" ")).toMatch(/per station; pass --station/);
  });

  it("assessment scores first-pass omissions recovered by the completeness pass", async () => {
    const root = project();
    const seed = readDataset(path.join(examples, "product-assess.json"), "product-assess");
    const table = seed.cases.find((testCase) => testCase.id === "table-decision") as AssessCase;
    const dataset: ProductDataset = { ...seed, cases: [table] };
    const file = path.join(root, "one-case.json");
    writeFileSync(file, JSON.stringify(dataset));
    const [share, reshare] = table.expected!.decisions;
    const asPrediction = (item: typeof share) => ({
      ref: item!.ref, topic: item!.topic, subject: item!.subjectKey ?? item!.ref, statement: item!.anchor.text,
      location: { ...item!.anchor },
    });
    const provider = async (request: ProviderRequest) => {
      if (request.kind === "product-extract")
        return request.prompt.includes("Completeness pass")
          ? { decisions: [], omitted: request.prompt.includes("\"reshare\"") ? [] : [asPrediction(reshare)] }
          : { decisions: [asPrediction(share)], omitted: [] };
      if (request.kind === "product-assess")
        return {
          evidence: [{ id: "e1", quote: { source: "brief", path: "docs/product/rules.md", startLine: 3, endLine: 3, text: "Owners can share a note with view-only or edit access." } }],
          assessments: [
            { ref: "share", topic: "sharing", subject: "share access", appliesTo: { topics: ["sharing"], global: false }, conflicts: [],
              claims: [{ id: "c1", kind: "intent", text: "Owners pick view-only or edit access.", derivation: "direct", premises: [], quoteRefs: ["e1"] }] },
            { ref: "reshare", topic: "permissions", subject: "re-sharing", appliesTo: { topics: ["permissions"], global: false }, conflicts: [],
              claims: [{ id: "c1", kind: "intent", text: "Edit access never allows re-sharing.", derivation: "assumption", premises: [], quoteRefs: [] }] },
          ],
        };
      if (request.kind === "product-support") {
        return supportBatchResult(request.prompt);
      }
      const cases = JSON.parse(request.prompt.split("INDEPENDENT CASES:\n")[1]!) as Array<{ caseId: string }>;
      return { cases: cases.map(({ caseId }) => ({ caseId, verdict: "compliant", refs: [], reason: "" })) };
    };
    const result = await evaluateProduct(root, "product-assess", { dataset: file, live: true, repeats: 1, provider: provider as never });
    expect(result.metrics).toMatchObject({
      firstPassRecall: 0.5, actualOmissions: 1, completenessRecovery: 1, finalExtractionRecall: 1, finalExtractionPrecision: 1,
      outcomeAccuracy: 1, missedEscalations: [],
    });
    // One tagged case cannot meet the starter policy's per-tag coverage.
    expect(result.eligible).toBe(false);
    expect(result.reasons.join(" ")).toMatch(/tag "hidden-reserved-decision" has 0/);
  }, 60000);
});
