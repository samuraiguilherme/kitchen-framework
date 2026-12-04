import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Kitchen } from "../src/kitchen.ts";
import { DecisionStore } from "../src/product-decisions.ts";
import { FeatureEvents } from "../src/feature-events.ts";
import { setFaultHook } from "../src/faults.ts";
import { documents, fixture, git } from "./workflow-fixture.ts";
import { samplePolicy, writeBrief } from "./helpers/product-fixture.ts";
import type { ProviderRequest } from "../src/types.ts";

type Request = ProviderRequest & { [key: string]: unknown };
const claim = (text = "The answer is 42 for every caller.") => ({
  id: "c1", kind: "intent", text, derivation: "direct",
  quotes: [{ source: "brief", path: "docs/product/vision.md", startLine: 3, endLine: 3, text: "always returns 42" }],
  premises: [],
});

function compactAssessment(value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  const record = value as { evidence?: unknown; assessments?: Array<Record<string, unknown>> };
  if (!Array.isArray(record.assessments)) return value;
  if (Array.isArray(record.evidence)) return value;
  const evidence: Array<{ id: string; quote: unknown }> = [];
  const ids = new Map<string, string>();
  const assessments = record.assessments.map((assessment) => ({
    ...assessment,
    claims: (Array.isArray(assessment.claims) ? assessment.claims : []).map((raw) => {
      const item = raw as Record<string, unknown>;
      const quoteRefs = (Array.isArray(item.quotes) ? item.quotes : []).map((quote) => {
        const key = JSON.stringify(quote);
        let id = ids.get(key);
        if (!id) {
          id = `e${evidence.length + 1}`;
          ids.set(key, id);
          evidence.push({ id, quote });
        }
        return id;
      });
      const { quotes: _quotes, ...claim } = item;
      return { ...claim, quoteRefs };
    }),
  }));
  return { evidence, assessments };
}

function supportBatchResult(prompt: string) {
  const cases = JSON.parse(prompt.split("INDEPENDENT CASES:\n")[1]!.split("\n\nCLAIMS WITH QUOTED SOURCES:")[0]!) as Array<{ caseId: string }>;
  const claims = JSON.parse(prompt.split("CLAIMS WITH QUOTED SOURCES:\n")[1]!) as Array<{ id: string; caseId: string }>;
  return { cases: cases.map(({ caseId }) => ({
    caseId,
    claims: claims.filter((claim) => claim.caseId === caseId).map(({ id }) => ({ id, verdict: "entailed", reason: "ok" })),
    coverage: "complete", reason: "ok",
  })) };
}

function complianceBatchResult(prompt: string) {
  const cases = JSON.parse(prompt.split("INDEPENDENT CASES:\n")[1]!) as Array<{ caseId: string }>;
  return { cases: cases.map(({ caseId }) => ({ caseId, verdict: "compliant", refs: [], reason: "ok" })) };
}

interface Options {
  enabled?: boolean;
  brief?: boolean;
  questions?: (request: Request, count: number) => Array<{ id: string; text: string }>;
  answer?: (question: { questionKey: string; question: string }) => unknown;
  extract?: (request: Request) => unknown;
  assess?: (request: Request) => unknown;
  support?: (request: Request) => unknown;
  acceptance?: (request: Request) => unknown;
  stations?: Parameters<typeof fixture>[1];
  // Defaults to "run" so these tests observe analysis with the station.
  analysisTiming?: "run" | "decision" | "approval";
  shadowSampleRate?: number;
  models?: Record<string, string>;
}

function productFixture(options: Options = {}) {
  const setup = fixture(0, options.stations ?? {});
  if (options.brief !== false) {
    writeBrief(setup.root);
    git(setup.root, "add", "docs/product");
    git(setup.root, "commit", "-m", "product brief");
    git(setup.root, "update-ref", "refs/remotes/origin/develop", "HEAD");
  }
  const configFile = path.join(setup.root, "kitchen.config.json");
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  if (options.enabled !== false) config.product = {
    enabled: true, maxQuestionRounds: 2, analysisTiming: options.analysisTiming ?? "run",
    ...(options.shadowSampleRate === undefined ? {} : { shadowSampleRate: options.shadowSampleRate }),
    ...(options.models ? { models: options.models } : {}),
  };
  writeFileSync(configFile, JSON.stringify(config));
  const calls: Request[] = [];
  const authorCalls: Record<string, number> = {};
  const provider = async (request: Request) => {
    calls.push(request);
    if (request.kind === "product-answer") {
      const questions = JSON.parse(request.prompt.split("QUESTIONS (answer each by questionKey):\n")[1]!) as Array<{ questionKey: string; question: string }>;
      return {
        answers: questions.map((question) => options.answer?.(question) ?? (/billing|price/i.test(question.question)
          ? { questionKey: question.questionKey, topic: "billing", subject: "price", appliesTo: { topics: ["billing"], global: false }, claims: [], conflicts: [], escalate: true, reason: "Billing is reserved for humans.", confidence: "high" }
          : { questionKey: question.questionKey, topic: "answers", subject: "value", appliesTo: { topics: ["answers"], global: false }, claims: [claim()], conflicts: [], escalate: false, reason: "brief", confidence: "high" })),
      };
    }
    if (request.kind === "product-support") {
      // The verifier must run isolated: tool-free in an empty scratch directory.
      expect(request.isolated).toBe(true);
      expect(request.noTools).toBe(true);
      expect(readdirSync(request.cwd)).toEqual([]);
      return options.support?.(request) ?? supportBatchResult(request.prompt);
    }
    if (request.kind === "product-compliance") {
      expect(request.isolated).toBe(true);
      return complianceBatchResult(request.prompt);
    }
    if (request.kind === "product-extract")
      return options.extract?.(request) ?? { decisions: [], omitted: [] };
    if (request.kind === "product-assess") return compactAssessment(options.assess?.(request) ?? { assessments: [] });
    if (request.kind === "product-acceptance") {
      // The acceptance judge is the product agent, isolated and tool-free.
      expect(request).toMatchObject({ isolated: true, noTools: true, role: "review" });
      expect(readdirSync(request.cwd)).toEqual([]);
      return options.acceptance?.(request) ?? { verdict: "approve", feedback: "", rationale: "Matches the brief.", claims: [] };
    }
    if (request.role === "author") {
      const count = (authorCalls[request.station] = (authorCalls[request.station] ?? 0) + 1);
      const questions = options.questions?.(request, count) ?? [];
      if (questions.length)
        return { summary: "Need input", questions, document: null, files: [], allowedPaths: [], checks: [], unitTestFiles: [], scaffoldFiles: [] };
    }
    return setup.provider(request);
  };
  const kitchen = new Kitchen({ root: setup.root, provider: provider as never, github: setup.gateway });
  const store = new DecisionStore(setup.root);
  const events = () => new FeatureEvents(path.join(setup.root, ".kitchen/features/answer")).all();
  return { ...setup, kitchen, calls, authorCalls, store, events };
}

const firstQuestion = (_request: Request, count: number) =>
  count === 1 ? [{ id: "value", text: "What should the answer be?" }] : [];

afterEach(() => setFaultHook(undefined));

describe("product agent workflow", () => {
  it("is off by default: no snapshot, events or product prompt text", async () => {
    const { kitchen, calls, root } = productFixture({ enabled: false });
    const state = await kitchen.start("answer", { request: "Return 42." });
    expect(state.authority).toBeUndefined();
    expect(state.product).toBeUndefined();
    await kitchen.run("answer", "intent");
    expect(calls.some((call) => call.kind?.startsWith("product"))).toBe(false);
    expect(calls.every((call) => !call.prompt.includes("PRODUCT AGENT ANSWERS"))).toBe(true);
    expect(existsSync(path.join(root, ".kitchen/features/answer/events.jsonl"))).toBe(false);
  });

  it("without a brief at the base the feature stays inactive and questions go to a human", async () => {
    const { kitchen, calls } = productFixture({ brief: false, questions: firstQuestion });
    const state = await kitchen.start("answer", { request: "Return 42." });
    expect(state.authority).toBeNull();
    const after = await kitchen.run("answer", "intent");
    expect(after.stations.intent?.status).toBe("awaiting-input");
    expect(calls.some((call) => call.kind === "product-answer")).toBe(false);
  });

  it("answers author questions from the brief and continues without a human", async () => {
    const { kitchen, calls, store, events, authorCalls } = productFixture({ questions: firstQuestion });
    const started = await kitchen.start("answer", { request: "Return 42." });
    expect(started.authority?.id).toMatch(/^auth-/);
    const state = await kitchen.run("answer", "intent");
    expect(state.stations.intent?.status).toBe("awaiting-approval");
    expect(authorCalls.intent).toBe(2);
    const decisions = store.entries();
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({ id: "LD-1", kind: "agent", scope: "feature", supportLevel: "explicit", feature: "answer" });
    const turn = state.conversation.find((entry) => entry.decisionId === "LD-1")!;
    expect(turn).toMatchObject({ role: "product", kind: "answer", text: "The answer is 42 for every caller." });
    const secondAuthor = calls.filter((call) => call.role === "author" && !call.kind && call.station === "intent")[1]!;
    expect(secondAuthor.prompt).toContain("The answer is 42 for every caller.");
    expect(secondAuthor.prompt).toContain("PRODUCT AGENT ANSWERS");
    expect(state.stations.intent?.productContext?.exposure.decisions.map((d) => d.id)).toEqual(["LD-1"]);
    expect(events().map((event) => event.type)).toEqual(expect.arrayContaining([
      "adopt", "questions-recorded", "answer-prepared", "answer-committed", "exposure", "extraction", "assessment",
    ]));
    const approved = await kitchen.approve("answer", "intent", { actor: "chef" });
    expect(approved.stations.intent?.status).toBe("approved");
    expect(await kitchen.report("answer")).toContain("## Product decisions");
  });

  it.each([
    ["accepts", "masks page should have its own page", "awaiting-approval"],
    ["escalates a misquote of", "masks share the main page", "awaiting-input"],
  ])("%s the feature request as a quoted source", async (_label, text, status) => {
    const request = [
      "Simplify the desktop UI.",
      "The masks page should have its own page for CRUD.",
      "Keep the components.",
    ].join("\n");
    const { kitchen, store } = productFixture({
      questions: (_request, count) => count === 1 ? [{ id: "masks", text: "Where do mask CRUD operations live?" }] : [],
      answer: (question) => ({
        questionKey: question.questionKey, topic: "answers", subject: "masks page", appliesTo: { topics: ["answers"], global: false },
        claims: [{ id: "c1", kind: "intent", text: "Masks get a dedicated CRUD page.", derivation: "direct",
          quotes: [{ source: "request", startLine: 2, endLine: 2, text }], premises: [] }],
        conflicts: [], escalate: false, reason: "request", confidence: "high",
      }),
    });
    await kitchen.start("answer", { request });
    const state = await kitchen.run("answer", "intent");
    expect(state.stations.intent?.status).toBe(status);
    if (status === "awaiting-approval")
      expect(store.entries()[0]).toMatchObject({ kind: "agent", supportLevel: "explicit" });
    else expect(state.stations.intent?.escalations?.[0]?.reason).toMatch(/not found verbatim in request:2-2/);
  });

  it("escalates a reserved question, pauses non-interactively, and records a human answer", async () => {
    const billing = (_request: Request, count: number) => count === 1 ? [{ id: "price", text: "What billing price applies?" }] : [];
    const { kitchen, store, authorCalls } = productFixture({ questions: billing });
    await kitchen.start("answer", { request: "Return 42." });
    const paused = await kitchen.run("answer", "intent");
    expect(paused.stations.intent).toMatchObject({ status: "awaiting-input" });
    expect(paused.stations.intent?.escalations?.[0]?.reason).toMatch(/reserved/i);
    expect(paused.stations.intent?.output?.questions).toEqual([{ id: "price", text: "What billing price applies?" }]);
    // A further non-interactive run does not call the author again.
    await kitchen.run("answer", "intent");
    expect(authorCalls.intent).toBe(1);
    const asked: string[] = [];
    const resumed = await kitchen.run("answer", "intent", { ask: async (question) => { asked.push(question); return "Free for everyone."; } });
    expect(asked[0]).toMatch(/billing price[^]*escalated/);
    expect(resumed.stations.intent?.status).toBe("awaiting-approval");
    expect(store.entries()).toEqual([expect.objectContaining({ kind: "human", scope: "feature", answer: "Free for everyone.", actor: "operator" })]);
    expect(resumed.conversation.find((entry) => entry.decisionId === "LD-1")).toMatchObject({ role: "operator", kind: "answer" });
  });

  it("a human answer supersedes the agent's answer on the same subject and stales what relied on it", async () => {
    const ask = (request: Request, count: number) => count === 1
      ? [{ id: "value", text: request.station === "spec" ? "Confirm the answer value for the spec?" : "What should the answer be?" }]
      : [];
    const { kitchen, store } = productFixture({
      questions: ask,
      answer: (question) => question.question.startsWith("Confirm")
        ? { questionKey: question.questionKey, topic: "answers", subject: "value", appliesTo: { topics: ["answers"], global: false }, claims: [], conflicts: [], escalate: true, reason: "Needs the owner.", confidence: "low" }
        : undefined,
    });
    await kitchen.start("answer", { request: "Return 42." });
    await kitchen.run("answer", "intent");
    await kitchen.approve("answer", "intent", { actor: "chef" });
    const state = await kitchen.run("answer", "spec", { ask: async () => "It is 43 now." });
    expect(state.stations.spec?.status).toBe("awaiting-approval");
    const entries = store.entries();
    expect(entries.find((entry) => entry.op === "supersede")).toMatchObject({ target: "LD-1", derivedFrom: ["LD-2"] });
    const after = await kitchen.status("answer");
    expect(after.stations.intent?.status).toBe("stale");
  });

  it("changed inputs start a new epoch instead of re-asking stale escalations", async () => {
    const billing = (_request: Request, count: number) => count === 1 ? [{ id: "price", text: "What billing price applies?" }] : [];
    const { kitchen, root, authorCalls } = productFixture({ questions: billing });
    await kitchen.start("answer", { request: "Return 42." });
    expect((await kitchen.run("answer", "intent")).stations.intent?.status).toBe("awaiting-input");
    writeBrief(root, samplePolicy({ authorityPaths: [] }));
    git(root, "commit", "-am", "brief v2");
    await kitchen.adopt("answer", "HEAD", "chef");
    const state = await kitchen.run("answer", "intent");
    expect(state.stations.intent?.status).toBe("awaiting-approval");
    expect(authorCalls.intent).toBe(2);
    expect(state.product!.stations.intent!.epoch).toBeGreaterThan(0);
  });

  it("rejects an invalid policy before creating a worktree", async () => {
    const { kitchen, root } = productFixture({});
    writeFileSync(path.join(root, "docs/product/policy.json"), JSON.stringify({ version: 1 }));
    git(root, "commit", "-am", "break policy");
    git(root, "update-ref", "refs/remotes/origin/develop", "HEAD");
    await expect(kitchen.start("answer", { request: "Return 42." })).rejects.toThrow(/Invalid docs\/product\/policy.json/);
    expect(existsSync(path.join(root, ".kitchen/worktrees/answer"))).toBe(false);
  });

  it("bounds question rounds and escalates what is left", async () => {
    const always = (_request: Request, count: number) => [{ id: `q${count}`, text: `What should the answer be, part ${count}?` }];
    const { kitchen, authorCalls } = productFixture({ questions: always });
    await kitchen.start("answer", { request: "Return 42." });
    const state = await kitchen.run("answer", "intent");
    expect(state.stations.intent?.status).toBe("awaiting-input");
    expect(authorCalls.intent).toBe(3);
    expect(state.stations.intent?.escalations?.[0]?.reason).toBe("round limit");
  });

  it.each([
    "product:after-questions-recorded",
    "product:after-prepared",
    "product:after-store",
    "product:after-committed",
    "product:after-project",
  ])("recovers an interruption at %s with exactly one decision and turn", async (point) => {
    const { kitchen, store, authorCalls } = productFixture({ questions: firstQuestion });
    await kitchen.start("answer", { request: "Return 42." });
    let fired = false;
    setFaultHook((current) => {
      if (current === point && !fired) {
        fired = true;
        throw new Error(`fault at ${point}`);
      }
    });
    await expect(kitchen.run("answer", "intent")).rejects.toThrow(/fault at/);
    setFaultHook(undefined);
    const state = await kitchen.run("answer", "intent");
    expect(state.stations.intent?.status).toBe("awaiting-approval");
    expect(store.entries().filter((entry) => entry.op === "add")).toHaveLength(1);
    expect(state.conversation.filter((entry) => entry.kind === "answer")).toHaveLength(1);
    expect(state.conversation.filter((entry) => entry.kind === "question")).toHaveLength(1);
    // The recorded round is answered without asking the author again.
    expect(authorCalls.intent).toBe(2);
    const product = state.product!.stations.intent!;
    expect(product.epoch).toBe(0);
  });

  it("retracting an exposed decision stales the approval; an unrelated change does not", async () => {
    const { kitchen, store } = productFixture({ questions: firstQuestion });
    await kitchen.start("answer", { request: "Return 42." });
    await kitchen.run("answer", "intent");
    await kitchen.approve("answer", "intent", { actor: "chef" });
    const base = { op: "add" as const, kind: "human" as const, scope: "product" as const, feature: "other", derivedFrom: [], claims: [], actor: "pat", at: "t" };
    await store.append({ ...base, idempotencyKey: "u", topic: "copy", subject: "tone", answer: "Friendly.", appliesTo: { topics: ["copy"], global: false } });
    expect((await kitchen.status("answer")).stations.intent?.status).toBe("approved");
    await kitchen.run("answer", "spec");
    expect((await kitchen.status("answer")).stations.intent?.status).toBe("approved");
    await store.append({ ...base, idempotencyKey: "r", op: "retract", target: "LD-1", topic: "answers", subject: "value", answer: "", appliesTo: { topics: [], global: false } });
    const state = await kitchen.status("answer");
    expect(state.stations.intent?.status).toBe("stale");
    expect(state.stations.spec?.status).toBe("stale");
  });

  it("a decision the author never saw blocks approval through the view check", async () => {
    const { kitchen, store } = productFixture({ questions: firstQuestion });
    await kitchen.start("answer", { request: "Return 42." });
    const state = await kitchen.run("answer", "intent");
    // Simulate a store change that reconciliation already consumed (cursor
    // advanced) but the candidate's exposure predates: the approval-time view
    // check still rejects it.
    await store.append({
      op: "add", kind: "human", scope: "product", feature: "other", derivedFrom: [], claims: [], actor: "pat", at: "t",
      idempotencyKey: "late", topic: "answers", subject: "format", answer: "Always an integer.", appliesTo: { topics: ["answers"], global: true },
    });
    const file = path.join(state.worktree, "..", "..", "features", "answer", "state.json");
    const saved = JSON.parse(readFileSync(file, "utf8"));
    saved.product.storeCursor = store.head();
    writeFileSync(file, JSON.stringify(saved));
    await expect(kitchen.approve("answer", "intent", { actor: "chef" })).rejects.toThrow(/Product decisions changed since this candidate[^]*LD-2/);
  });

  it("a relevant decision added elsewhere blocks approval of a waiting candidate", async () => {
    const { kitchen, store, events } = productFixture({ questions: firstQuestion });
    await kitchen.start("answer", { request: "Return 42." });
    await kitchen.run("answer", "intent");
    await store.append({
      op: "add", kind: "human", scope: "product", feature: "other", derivedFrom: [], claims: [], actor: "pat", at: "t",
      idempotencyKey: "g", topic: "answers", subject: "format", answer: "Always an integer.", appliesTo: { topics: ["answers"], global: true },
    });
    // Reconciliation at lock acquisition delivers the store change first.
    await expect(kitchen.approve("answer", "intent", { actor: "chef" })).rejects.toThrow(/status: stale/);
    const state = await kitchen.status("answer");
    expect(state.stations.intent?.status).toBe("stale");
    expect(events().some((event) => event.type === "view-change")).toBe(true);
    // Rerunning shows the author the new decision and can be approved.
    const rerun = await kitchen.run("answer", "intent");
    expect(rerun.stations.intent?.productContext?.exposure.decisions.map((d) => d.id)).toContain("LD-2");
    await kitchen.approve("answer", "intent", { actor: "chef" });
  });

  it("a station's first author sees the decisions on topics its upstream stations settled", async () => {
    const { kitchen } = productFixture({
      questions: (request, count) => request.station === "intent" && count === 1 ? [{ id: "value", text: "What should the answer be?" }] : [],
    });
    await kitchen.start("answer", { request: "Return 42." });
    await kitchen.run("answer", "intent");
    await kitchen.approve("answer", "intent", { actor: "chef" });
    // Spec asks nothing, so only the inherited "answers" topic makes the
    // intent decision (LD-1, not global) part of what its author sees.
    const state = await kitchen.run("answer", "spec");
    expect(state.product?.stations.spec?.topics).toEqual(["answers"]);
    expect(state.stations.spec?.productContext?.exposure.decisions.map((d) => d.id)).toEqual(["LD-1"]);
    await kitchen.approve("answer", "spec", { actor: "chef" });
  });

  it("reruns a candidate whose check added a topic its author never saw decisions on", async () => {
    const line = documents.spec!.split("\n").findIndex((text) => text.includes("Return 42.")) + 1;
    const { kitchen, store } = productFixture({
      questions: (request, count) => request.station === "intent" && count === 1 ? [{ id: "value", text: "What should the answer be?" }] : [],
      extract: (request) => request.station !== "spec" || request.prompt.includes("Completeness pass")
        ? { decisions: [], omitted: [] }
        : { decisions: [{ ref: "d1", topic: "copy", subject: "tone", statement: "Return 42.", location: { path: "docs/features/answer/spec.md", startLine: line, endLine: line, text: "Return 42." } }], omitted: [] },
      assess: () => ({ assessments: [{ ref: "d1", topic: "copy", subject: "tone", appliesTo: { topics: ["copy"], global: false }, claims: [claim("Return 42.")], conflicts: [] }] }),
    });
    await kitchen.start("answer", { request: "Return 42." });
    await kitchen.run("answer", "intent");
    await kitchen.approve("answer", "intent", { actor: "chef" });
    await store.append({
      op: "add", kind: "human", scope: "product", feature: "other", derivedFrom: [], claims: [], actor: "pat", at: "t",
      idempotencyKey: "tone", topic: "copy", subject: "tone", answer: "Friendly.", appliesTo: { topics: ["copy"], global: false },
    });
    // Spec's author saw only LD-1; checking its candidate adds "copy", which
    // makes LD-2 relevant without any store change.
    const first = await kitchen.run("answer", "spec");
    expect(first.stations.spec?.productContext?.exposure.decisions.map((d) => d.id)).toEqual(["LD-1"]);
    await expect(kitchen.approve("answer", "spec", { actor: "chef" })).rejects.toThrow(/Product decisions changed[^]*LD-2[^]*Rerun spec/);
    // The rerun the error asks for is not refused as unchanged.
    const rerun = await kitchen.run("answer", "spec");
    expect(rerun.stations.spec?.runId).not.toBe(first.stations.spec?.runId);
    expect(rerun.stations.spec?.productContext?.exposure.decisions.map((d) => d.id)).toEqual(["LD-1", "LD-2"]);
    await kitchen.approve("answer", "spec", { actor: "chef" });
  });

  it("protects the authority from plan scope and candidate edits", async () => {
    const { kitchen, root } = productFixture({ questions: firstQuestion });
    const started = await kitchen.start("answer", { request: "Return 42." });
    for (const station of ["intent", "spec"] as const) {
      await kitchen.run("answer", station);
      await kitchen.approve("answer", station, { actor: "chef" });
    }
    void root;
    mkdirSync(path.join(started.worktree, "docs/product"), { recursive: true });
    writeFileSync(path.join(started.worktree, "docs/product/new-rule.md"), "Agents may change prices.\n");
    await expect(kitchen.run("answer", "plan")).rejects.toThrow(/protected/);
  });

  it("rejects plan scope that includes the product authority", async () => {
    const setup = productFixture({});
    const original = setup.kitchen;
    await original.start("answer", { request: "Return 42." });
    for (const station of ["intent", "spec"] as const) {
      await original.run("answer", station);
      await original.approve("answer", station, { actor: "chef" });
    }
    const sneaky = new Kitchen({
      root: setup.root,
      github: setup.gateway,
      provider: (async (request: Request) => {
        const output = await (original as unknown as { provider: (r: Request) => Promise<Record<string, unknown>> }).provider(request);
        if (request.station === "plan" && request.role === "author" && !request.kind)
          return { ...output, allowedPaths: ["src/answer.ts", "docs/product/rules.md"] };
        return output;
      }) as never,
    });
    await expect(sneaky.run("answer", "plan")).rejects.toThrow(/protected product authority/);
  });

  it("flags candidate decisions on reserved topics as needing a human", async () => {
    const line = documents.spec!.split("\n").findIndex((text) => text.includes("Return 42.")) + 1;
    const { kitchen } = productFixture({
      extract: (request) => request.prompt.includes("Completeness pass")
        ? { decisions: [], omitted: [] }
        : { decisions: [{ ref: "d1", topic: "billing", subject: "price", statement: "Return 42.", location: { path: "docs/features/answer/spec.md", startLine: line, endLine: line, text: "Return 42." } }], omitted: [] },
      assess: () => ({ assessments: [{ ref: "d1", topic: "billing", subject: "price", appliesTo: { topics: ["billing"], global: false }, claims: [claim("Return 42.")], conflicts: [] }] }),
    });
    await kitchen.start("answer", { request: "Return 42." });
    await kitchen.run("answer", "intent");
    await kitchen.approve("answer", "intent", { actor: "chef" });
    const state = await kitchen.run("answer", "spec");
    const finding = state.stations.spec?.findings.find((f) => f.rule === "product-decision-needs-human");
    expect(finding).toMatchObject({ blocking: false });
    expect(state.stations.spec?.productContext?.provenance?.[0]).toMatchObject({ level: "unsupported", startLine: line });
    // Advisory only in Phase 1: a human can still approve.
    await kitchen.approve("answer", "spec", { actor: "chef" });
  });

  it("adopting a newer authority stales product-context stations and obsoletes old agent decisions", async () => {
    const { kitchen, root, calls } = productFixture({ questions: firstQuestion });
    await kitchen.start("answer", { request: "Return 42." });
    await kitchen.run("answer", "intent");
    await kitchen.approve("answer", "intent", { actor: "chef" });
    writeBrief(root, samplePolicy({ authorityPaths: [] }));
    git(root, "commit", "-am", "brief v2");
    const { state, staled } = await kitchen.adopt("answer", "HEAD", "chef");
    expect(staled).toEqual(["intent"]);
    expect(state.stations.intent?.status).toBe("stale");
    const rerun = await kitchen.run("answer", "intent");
    // The old agent answer stays in history but leaves the author's view.
    expect(rerun.conversation.filter((entry) => entry.decisionId === "LD-1")).toHaveLength(1);
    expect(rerun.stations.intent?.productContext?.exposure.decisions.map((d) => d.id)).not.toContain("LD-1");
    const last = calls.filter((call) => call.role === "author" && !call.kind && call.station === "intent").at(-1)!;
    expect(last.prompt).not.toContain("The answer is 42 for every caller.");
    expect(await kitchen.report("answer")).toContain("LD-1 (obsolete)");
  });
});

describe("blind shadow verdicts", () => {
  const verdicts = (events: () => Array<Record<string, unknown>>) => events().filter((event) => event.type === "verdict");
  const outcomes = (events: () => Array<Record<string, unknown>>) =>
    events().filter((event) => event.type === "outcome").map((event) => `${event.station}:${event.outcome}`);

  it("records a hidden verdict before the human decides, then links the approval", async () => {
    const { kitchen, events, root } = productFixture();
    await kitchen.start("answer", { request: "Return 42." });
    const state = await kitchen.run("answer", "intent");
    expect(state.stations.intent?.status).toBe("awaiting-approval");
    const [verdict] = verdicts(events);
    expect(verdict).toMatchObject({ station: "intent", verdict: "approve", mode: "shadow", runId: state.stations.intent!.runId });
    expect(verdict!.candidateFingerprint).toBe(state.stations.intent!.reviewFingerprint);
    // Hidden from state, status output and reports.
    expect(JSON.stringify(state)).not.toContain("Matches the brief.");
    expect(await kitchen.report("answer")).not.toContain("Matches the brief.");
    expect(outcomes(events)).toEqual([]);
    await kitchen.approve("answer", "intent", { actor: "chef" });
    expect(outcomes(events)).toEqual(["intent:approved"]);
    const { shadowAgreement } = await import("../src/product-agreement.ts");
    expect(shadowAgreement(root).matrix.approve.approved).toBe(1);
  });

  it("links revised, rejected and invalidated candidates too", async () => {
    const { kitchen, events, root } = productFixture({ acceptance: () => ({ verdict: "revise", feedback: "Tighten AC-1.", rationale: "r", claims: [] }) });
    await kitchen.start("answer", { request: "Return 42." });
    await kitchen.run("answer", "intent");
    await kitchen.run("answer", "intent", { feedback: "Mention callers." });
    // Rejecting an unchanged candidate is an explicit forced rerun.
    await kitchen.run("answer", "intent", { force: true });
    expect(outcomes(events)).toEqual(["intent:revised", "intent:rejected"]);
    writeBrief(root, samplePolicy({ authorityPaths: [] }));
    git(root, "commit", "-am", "brief v2");
    await kitchen.adopt("answer", "HEAD", "chef");
    await kitchen.run("answer", "intent");
    expect(outcomes(events)).toEqual(["intent:revised", "intent:rejected", "intent:invalidated"]);
    const { shadowAgreement } = await import("../src/product-agreement.ts");
    const report = shadowAgreement(root);
    expect(report).toMatchObject({ invalidated: 1, agreement: 1 });
    expect(report.matrix.revise).toEqual({ approved: 0, revised: 1, rejected: 1 });
    expect(report.pending).toHaveLength(1);
  });

  it("a failed verdict call is recorded as skipped and never blocks the station", async () => {
    const { kitchen, events } = productFixture({ acceptance: () => { throw new Error("judge unavailable"); } });
    await kitchen.start("answer", { request: "Return 42." });
    const state = await kitchen.run("answer", "intent");
    expect(state.stations.intent?.status).toBe("awaiting-approval");
    expect(events().find((event) => event.type === "shadow-skipped")).toMatchObject({ reason: expect.stringContaining("judge unavailable") });
    await kitchen.approve("answer", "intent", { actor: "chef" });
    expect(outcomes(events)).toEqual(["intent:approved"]);
  });

  it("human-mode stations get no verdict, and runner rules override the judge", async () => {
    const line = documents.spec!.split("\n").findIndex((text) => text.includes("Return 42.")) + 1;
    const { kitchen, events, calls } = productFixture({
      extract: (request) => request.prompt.includes("Completeness pass")
        ? { decisions: [], omitted: [] }
        : { decisions: [{ ref: "d1", topic: "billing", subject: "price", statement: "Return 42.", location: { path: "docs/features/answer/spec.md", startLine: line, endLine: line, text: "Return 42." } }], omitted: [] },
      assess: () => ({ assessments: [{ ref: "d1", topic: "billing", subject: "price", appliesTo: { topics: ["billing"], global: false }, claims: [], conflicts: [] }] }),
    });
    await kitchen.start("answer", { request: "Return 42." });
    await kitchen.run("answer", "intent");
    await kitchen.approve("answer", "intent", { actor: "chef" });
    await kitchen.run("answer", "spec");
    const spec = verdicts(events).find((event) => event.station === "spec")!;
    // The judge said approve; the reserved candidate decision forces escalate.
    expect(spec).toMatchObject({ modelVerdict: "approve", verdict: "escalate" });
    expect((spec.forced as string[])[0]).toMatch(/needs a human/);
    await kitchen.approve("answer", "spec", { actor: "chef" });
    // plan is "human" in the sample policy: no acceptance call at all.
    const before = calls.filter((call) => call.kind === "product-acceptance").length;
    await kitchen.run("answer", "plan");
    expect(calls.filter((call) => call.kind === "product-acceptance")).toHaveLength(before);
    expect(verdicts(events).some((event) => event.station === "plan")).toBe(false);
  });

  it("exports disagreements as labelled acceptance cases", async () => {
    const { kitchen, root } = productFixture();
    await kitchen.start("answer", { request: "Return 42." });
    await kitchen.run("answer", "intent");
    await kitchen.run("answer", "intent", { feedback: "Not ready." });
    const { exportDisagreements, shadowAgreement } = await import("../src/product-agreement.ts");
    const report = shadowAgreement(root);
    expect(report.falseApprovals).toHaveLength(1);
    const file = path.join(root, "disagreements.json");
    expect(exportDisagreements(root, report, file)).toBe(1);
    const dataset = JSON.parse(readFileSync(file, "utf8"));
    expect(dataset.cases[0]).toMatchObject({
      station: "intent", label: "revise", request: "Return 42.", tags: ["shadow-disagreement", "agent-approve", "human-revised"],
    });
    expect(dataset.cases[0].authority.files["docs/product/policy.json"]).toBeDefined();
    expect(dataset.cases[0].candidate[0].content).toContain("# Answer");
    const { readDataset } = await import("../src/evaluate-product.ts");
    expect(readDataset(file, "product-acceptance").cases).toHaveLength(1);
  });
});

describe("deferred product analysis (product.analysisTiming)", () => {
  const productCalls = (calls: Request[]) =>
    calls.filter((call) => call.kind === "product-extract" || call.kind === "product-assess" || call.kind === "product-acceptance").length;
  const ofType = (events: () => Array<Record<string, unknown>>, type: string) => events().filter((event) => event.type === type);
  const outcomes = (events: () => Array<Record<string, unknown>>) =>
    ofType(events, "outcome").map((event) => `${event.station}:${event.outcome}`);

  it("defaults to decision timing for verdicts and approval timing for analysis without one", async () => {
    const { kitchen, root } = productFixture();
    const configFile = path.join(root, "kitchen.config.json");
    const config = JSON.parse(readFileSync(configFile, "utf8"));
    delete config.product.analysisTiming;
    writeFileSync(configFile, JSON.stringify(config));
    const state = await kitchen.start("answer", { request: "Return 42." });
    expect(kitchen.product.analysisPlan(state, "intent", "run-1")).toEqual({ timing: "decision", verdict: true });
    expect(kitchen.product.analysisPlan(state, "plan", "run-1")).toEqual({ timing: "approval", verdict: false });
  });

  it("runs each product call kind on its configured model and keys cached assessments by it", async () => {
    const { kitchen, calls } = productFixture({ models: { "product-extract": "small-model", "product-acceptance": "judge-model" } });
    await kitchen.start("answer", { request: "Return 42." });
    await kitchen.run("answer", "intent");
    const models = (kind: string) => [...new Set(calls.filter((call) => call.kind === kind).map((call) => call.config.model))];
    expect(models("product-extract")).toEqual(["small-model"]);
    expect(models("product-acceptance")).toEqual(["judge-model"]);
    expect(models("product-assess")).not.toContain("small-model");
    expect(calls.filter((call) => !call.kind).every((call) => call.config.model !== "small-model")).toBe(true);
  });

  it("approval timing skips the analysis at run time and records the blind verdict at approval", async () => {
    const { kitchen, calls, events, root } = productFixture({ analysisTiming: "approval" });
    await kitchen.start("answer", { request: "Return 42." });
    const run = await kitchen.run("answer", "intent");
    const record = run.stations.intent!;
    expect(record.status).toBe("awaiting-approval");
    expect(productCalls(calls)).toBe(0);
    expect(ofType(events, "assessment")).toEqual([]);
    expect(ofType(events, "verdict")).toEqual([]);

    const approved = await kitchen.approve("answer", "intent", { actor: "chef" });
    expect(approved.stations.intent?.status).toBe("approved");
    expect(productCalls(calls)).toBeGreaterThan(0);
    expect(ofType(events, "assessment")).toHaveLength(1);
    const [verdict] = ofType(events, "verdict");
    expect(verdict).toMatchObject({ station: "intent", mode: "shadow", runId: record.runId });
    // Judged before the approval was recorded, against the analyzed candidate.
    expect(outcomes(events)).toEqual(["intent:approved"]);
    expect(verdict!.candidateFingerprint).toBe(approved.stations.intent!.approval!.fingerprint);
    // The deferred cost is accounted to the candidate's own run.
    const metrics = JSON.parse(readFileSync(path.join(root, ".kitchen/features/answer/runs", record.runId, "metrics.json"), "utf8"));
    expect(metrics.phases.map((phase: { phase: string }) => phase.phase)).toEqual(expect.arrayContaining([
      "deferred product decisions (approval)", "deferred shadow verdict (approval)",
    ]));
  });

  it("approval timing never judges a candidate that is rerun instead", async () => {
    const { kitchen, calls, events } = productFixture({ analysisTiming: "approval" });
    await kitchen.start("answer", { request: "Return 42." });
    await kitchen.run("answer", "intent");
    await kitchen.run("answer", "intent", { feedback: "Mention callers." });
    // Rejecting an unchanged candidate is an explicit forced rerun.
    await kitchen.run("answer", "intent", { force: true });
    expect(productCalls(calls)).toBe(0);
    expect(ofType(events, "verdict")).toEqual([]);
    expect(outcomes(events)).toEqual([]);
  });

  it("decision timing judges each candidate when a human revises, rejects or approves it", async () => {
    const { kitchen, events } = productFixture({ analysisTiming: "decision" });
    await kitchen.start("answer", { request: "Return 42." });
    await kitchen.run("answer", "intent");
    expect(ofType(events, "verdict")).toEqual([]);
    await kitchen.run("answer", "intent", { feedback: "Mention callers." });
    // Rejecting an unchanged candidate is an explicit forced rerun.
    await kitchen.run("answer", "intent", { force: true });
    await kitchen.approve("answer", "intent", { actor: "chef" });
    expect(ofType(events, "verdict")).toHaveLength(3);
    expect(outcomes(events)).toEqual(["intent:revised", "intent:rejected", "intent:approved"]);
  });

  it("unsampled shadow candidates get no verdict, only the analysis at approval", async () => {
    const { kitchen, calls, events } = productFixture({ analysisTiming: "decision", shadowSampleRate: 0 });
    await kitchen.start("answer", { request: "Return 42." });
    await kitchen.run("answer", "intent");
    await kitchen.run("answer", "intent", { feedback: "Mention callers." });
    expect(productCalls(calls)).toBe(0);
    await kitchen.approve("answer", "intent", { actor: "chef" });
    expect(ofType(events, "assessment")).toHaveLength(1);
    expect(ofType(events, "verdict")).toEqual([]);
    expect(calls.some((call) => call.kind === "product-acceptance")).toBe(false);
  });

  it("a changed candidate is not analyzed; approval still rejects it", async () => {
    const { kitchen, calls } = productFixture({ analysisTiming: "approval" });
    await kitchen.start("answer", { request: "Return 42." });
    const state = await kitchen.run("answer", "intent");
    const document = path.join(state.worktree, "docs/features/answer/intent.md");
    writeFileSync(document, readFileSync(document, "utf8") + "\nEdited after validation.\n");
    await expect(kitchen.approve("answer", "intent", { actor: "chef" })).rejects.toThrow(/not awaiting approval/);
    expect(productCalls(calls)).toBe(0);
  });
});

describe("shadow sampling", () => {
  it("is deterministic per run and close to the configured rate", async () => {
    const { sampledForShadow } = await import("../src/product-runtime.ts");
    const ids = Array.from({ length: 2000 }, (_, index) => `run-${index}`);
    expect(ids.map((id) => sampledForShadow(id, 0.25))).toEqual(ids.map((id) => sampledForShadow(id, 0.25)));
    const rate = ids.filter((id) => sampledForShadow(id, 0.25)).length / ids.length;
    expect(rate).toBeGreaterThan(0.2);
    expect(rate).toBeLessThan(0.3);
    expect(sampledForShadow("x", 1)).toBe(true);
    expect(sampledForShadow("x", 0)).toBe(false);
  });
});
