import { afterEach, describe, expect, it } from "vitest";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { autopilot } from "../src/autopilot.ts";
import { setFaultHook } from "../src/faults.ts";
import { autonomyFixture, commitsSince, writeEligibleEvaluations } from "./helpers/autonomy-fixture.ts";

afterEach(() => setFaultHook(undefined));

// Runs a fresh feature to awaiting-approval at intent with eligible evaluations.
async function atIntent(options: Parameters<typeof autonomyFixture>[0] = {}) {
  const setup = autonomyFixture(options);
  const started = await setup.kitchen.start("answer", { request: "Return 42 instead of 0." });
  writeEligibleEvaluations(setup.root, started);
  const state = await setup.kitchen.run("answer", "intent");
  const record = state.stations.intent!;
  const verdict = setup.kitchen.product.verdictFor(state, "intent", record.runId)!;
  const expected = { runId: record.runId, fingerprint: record.reviewFingerprint!, verdictId: verdict.verdictId as string };
  return { ...setup, state, record, verdict, expected };
}
// Any locked operation runs reconciliation and approval recovery first.
const lockedTouch = (setup: ReturnType<typeof autonomyFixture>) => setup.kitchen.setAutopilot("answer", {});
const fail = (point: string) => {
  let fired = false;
  setFaultHook((current) => {
    if (current === point && !fired) {
      fired = true;
      throw new Error(`fault at ${point}`);
    }
  });
};

describe("approval paths", () => {
  it("a human may approve in product mode; the product path needs an approve verdict", async () => {
    const setup = await atIntent({ acceptance: () => ({ verdict: "revise", feedback: "Name the callers.", rationale: "r", claims: [] }) });
    expect(setup.verdict).toMatchObject({ verdict: "revise", mode: "product" });
    await expect(setup.kitchen.approveAsProduct("answer", "intent", setup.expected)).rejects.toThrow(/verdict is revise, not approve/);
    const approved = await setup.kitchen.approve("answer", "intent", { actor: "chef" });
    expect(approved.stations.intent?.approval).toMatchObject({ actor: "chef" });
    expect(approved.stations.intent?.approval?.agent).toBeUndefined();
  }, 60000);

  it("compare-and-swap: a replaced candidate or changed eligibility rejects the product approval", async () => {
    const setup = await atIntent();
    await setup.kitchen.run("answer", "intent", { feedback: "Reword." });
    await expect(setup.kitchen.approveAsProduct("answer", "intent", setup.expected)).rejects.toThrow(/candidate changed/);
    const fresh = await setup.kitchen.status("answer");
    const record = fresh.stations.intent!;
    const verdict = setup.kitchen.product.verdictFor(fresh, "intent", record.runId)!;
    rmSync(path.join(setup.root, ".kitchen/evaluations/product-acceptance/intent"), { recursive: true });
    await expect(setup.kitchen.approveAsProduct("answer", "intent", {
      runId: record.runId, fingerprint: record.reviewFingerprint!, verdictId: verdict.verdictId as string,
    })).rejects.toThrow(/no longer eligible/);
    // The human path never needs eligibility; --expect-run is checked.
    await expect(setup.kitchen.approve("answer", "intent", { actor: "chef", expected: { runId: setup.expected.runId } }))
      .rejects.toThrow(/candidate changed/);
    await setup.kitchen.approve("answer", "intent", { actor: "chef", expected: { runId: record.runId } });
  }, 60000);

  it("unpinned models leave stations in shadow and autopilot halts for a human", async () => {
    const setup = autonomyFixture({ pinned: false });
    const started = await setup.kitchen.start("answer", { request: "Return 42." });
    writeEligibleEvaluations(setup.root, started);
    const result = await autopilot(setup.kitchen, "answer");
    expect(result).toMatchObject({ status: "halted", halt: { reason: "needs-approval", station: "intent" } });
    expect(result.halt?.detail).toMatch(/Unpinned model/);
    expect(setup.events().find((event) => event.type === "verdict")).toMatchObject({ mode: "shadow", eligibilityHash: null });
    await setup.kitchen.approve("answer", "intent", { actor: "chef" });
    expect((await autopilot(setup.kitchen, "answer")).halt).toMatchObject({ reason: "needs-approval", station: "spec" });
  }, 60000);

  it("an escalate verdict halts for a human decision and the halt is persisted", async () => {
    const setup = autonomyFixture({ acceptance: () => ({ verdict: "escalate", feedback: "", rationale: "Pricing is undecided.", claims: [] }) });
    const started = await setup.kitchen.start("answer", { request: "Return 42." });
    writeEligibleEvaluations(setup.root, started);
    const result = await autopilot(setup.kitchen, "answer");
    expect(result.halt).toMatchObject({ reason: "needs-human-decision", station: "intent", detail: expect.stringContaining("Pricing is undecided.") });
    expect((await setup.kitchen.status("answer")).autopilot?.halt?.reason).toBe("needs-human-decision");
  }, 60000);
});

describe("crash-safe approval transaction", () => {
  it("a crash after the intent completes on the next lock with exactly one commit", async () => {
    const setup = await atIntent();
    fail("approval:after-intent");
    await expect(setup.kitchen.approveAsProduct("answer", "intent", setup.expected)).rejects.toThrow(/fault at/);
    setFaultHook(undefined);
    expect((await setup.kitchen.status("answer")).stations.intent?.status).toBe("awaiting-approval");
    await lockedTouch(setup);
    const state = await setup.kitchen.status("answer");
    expect(state.stations.intent?.status).toBe("approved");
    expect(commitsSince(state.worktree, state.baseCommit)).toHaveLength(1);
  }, 60000);

  it("a crash after the unit-tests commit restores the checkpoint without a second commit", async () => {
    const setup = await atIntent();
    await setup.kitchen.approveAsProduct("answer", "intent", setup.expected);
    for (const station of ["spec", "plan", "test-plan", "unit-tests"] as const) {
      const state = await setup.kitchen.run("answer", station);
      const record = state.stations[station]!;
      const verdict = setup.kitchen.product.verdictFor(state, station, record.runId)!;
      const expected = { runId: record.runId, fingerprint: record.reviewFingerprint!, verdictId: verdict.verdictId as string };
      if (station === "unit-tests") {
        fail("approval:after-commit");
        await expect(setup.kitchen.approveAsProduct("answer", station, expected)).rejects.toThrow(/fault at/);
      } else await setup.kitchen.approveAsProduct("answer", station, expected);
    }
    setFaultHook(undefined);
    expect((await setup.kitchen.status("answer")).testsFirstCommit).toBeUndefined();
    await lockedTouch(setup);
    const state = await setup.kitchen.status("answer");
    const commits = commitsSince(state.worktree, state.baseCommit);
    expect(commits).toHaveLength(5);
    expect(state.stations["unit-tests"]?.status).toBe("approved");
    expect(state.testsFirstCommit).toBe(commits[0]!.sha);
    expect(Object.keys(state.testHashes ?? {})).toEqual(["src/answer.test.ts"]);
  }, 90000);

  it("recovery reruns the gates: a candidate edited after the intent is abandoned, not approved", async () => {
    const setup = await atIntent();
    fail("approval:after-intent");
    await expect(setup.kitchen.approveAsProduct("answer", "intent", setup.expected)).rejects.toThrow(/fault at/);
    setFaultHook(undefined);
    appendFileSync(path.join(setup.state.worktree, "docs/features/answer/intent.md"), "\nEdited after the intent.\n");
    await lockedTouch(setup);
    const state = await setup.kitchen.status("answer");
    expect(state.stations.intent?.status).not.toBe("approved");
    expect(setup.events().find((event) => event.type === "approval-abandoned")).toMatchObject({ reason: expect.stringMatching(/Recovery validation failed/) });
    expect(commitsSince(state.worktree, state.baseCommit)).toHaveLength(0);
  }, 60000);

  it("recovery uses the human's recorded resolutions", async () => {
    const setup = autonomyFixture({ approval: { intent: "human" } });
    await setup.kitchen.start("answer", { request: "Return 42." });
    const kitchen = setup.kitchen as unknown as { provider: (request: { role: string; kind?: string }) => Promise<unknown> };
    const original = kitchen.provider;
    kitchen.provider = async (request) =>
      request.role === "review" && !request.kind
        ? { summary: "Reviewed", findings: [{ id: "F-1", rule: "r", blocking: true, evidence: "e", consequence: "c", resolution: "fix" }] }
        : original(request);
    const ran = await setup.kitchen.run("answer", "intent");
    expect(ran.stations.intent?.findings.some((finding) => finding.blocking)).toBe(true);
    fail("approval:after-commit");
    await expect(setup.kitchen.approve("answer", "intent", { actor: "chef", resolutions: { "F-1": "Disputed: out of scope." } })).rejects.toThrow(/fault at/);
    setFaultHook(undefined);
    await lockedTouch(setup);
    const state = await setup.kitchen.status("answer");
    expect(state.stations.intent?.approval).toMatchObject({ actor: "chef", resolutions: { "F-1": "Disputed: out of scope." } });
    expect(commitsSince(state.worktree, state.baseCommit)).toHaveLength(1);
  }, 60000);
});

async function approvedToPublish() {
  const setup = autonomyFixture();
  const started = await setup.kitchen.start("answer", { request: "Return 42 instead of 0." });
  writeEligibleEvaluations(setup.root, started);
  const result = await autopilot(setup.kitchen, "answer", { until: "verify" });
  expect(result.status).toBe("until-reached");
  await setup.kitchen.publish("answer", { preview: true });
  const state = await setup.kitchen.status("answer");
  const record = state.stations.publish!;
  const verdict = setup.kitchen.product.verdictFor(state, "publish", record.runId)!;
  await setup.kitchen.approveAsProduct("answer", "publish", { runId: record.runId, fingerprint: record.reviewFingerprint!, verdictId: verdict.verdictId as string });
  return setup;
}

describe("recoverable publication", () => {
  it("a crash after the push creates the PR exactly once on retry", async () => {
    const setup = await approvedToPublish();
    fail("publish:after-push");
    await expect(setup.kitchen.publish("answer")).rejects.toThrow(/fault at/);
    setFaultHook(undefined);
    expect(setup.github).toMatchObject({ pushed: 1, created: 0 });
    expect((await setup.kitchen.publish("answer")).url).toMatch(/pull\/101$/);
    expect((await setup.kitchen.publish("answer")).url).toMatch(/pull\/101$/);
    expect(setup.github.created).toBe(1);
  }, 120000);

  it("a crash after creating the PR restores it without creating another", async () => {
    const setup = await approvedToPublish();
    fail("publish:after-create");
    await expect(setup.kitchen.publish("answer")).rejects.toThrow(/fault at/);
    setFaultHook(undefined);
    expect((await setup.kitchen.status("answer")).pr).toBeUndefined();
    expect((await setup.kitchen.publish("answer")).url).toMatch(/pull\/101$/);
    expect(setup.github.created).toBe(1);
  }, 120000);

  it("a failed lookup blocks without creating; a conflicting PR abandons", async () => {
    const setup = await approvedToPublish();
    setup.github.getError = new Error("HTTP 502");
    await expect(setup.kitchen.publish("answer")).rejects.toThrow(/lookup failed; nothing was created/);
    expect(setup.github.created).toBe(0);
    expect(setup.events().some((event) => event.type === "publish-blocked")).toBe(true);
    setup.github.getError = undefined;
    setup.github.prs.push({
      url: "https://github.com/example/project/pull/7", number: 7, headRef: "codex/kitchen/answer", headSha: setup.github.pushedSha ?? "",
      baseRef: "develop", state: "open", draft: true, title: "A different title", body: "",
    });
    await expect(setup.kitchen.publish("answer")).rejects.toThrow(/conflicting pull request exists \(title, body\)/);
    expect((await setup.kitchen.status("answer")).pr).toBeUndefined();
    expect(setup.github.created).toBe(0);
  }, 120000);

  it("the frozen preview identity holds across approval and detects tampering", async () => {
    const setup = await approvedToPublish();
    expect((await setup.kitchen.status("answer")).stations.publish).toMatchObject({ status: "approved", previewMode: "frozen" });
    const file = path.join(setup.root, ".kitchen/features/answer/publish-preview.json");
    const frozen = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...frozen, body: `${frozen.body}\nInjected.` }));
    expect((await setup.kitchen.status("answer")).stations.publish?.status).toBe("stale");
    await expect(setup.kitchen.publish("answer")).rejects.toThrow();
    expect(setup.github.created).toBe(0);
  }, 120000);
});

describe("recoverable revisions", () => {
  const reviseOnce = () => {
    let first = true;
    return () => {
      const verdict = first
        ? { verdict: "revise", feedback: "Mention that callers always get 42.", rationale: "Missing caller wording.", claims: [] }
        : { verdict: "approve", feedback: "", rationale: "ok", claims: [] };
      first = false;
      return verdict;
    };
  };
  const reviseSetup = async (options: Parameters<typeof autonomyFixture>[0] = {}) => {
    const setup = autonomyFixture({ acceptance: reviseOnce(), ...options });
    const started = await setup.kitchen.start("answer", { request: "Return 42." });
    writeEligibleEvaluations(setup.root, started);
    return setup;
  };

  it("autopilot revises with product feedback, then approves the new candidate", async () => {
    const setup = await reviseSetup();
    const result = await autopilot(setup.kitchen, "answer", { until: "intent" });
    expect(result.steps.slice(0, 4)).toEqual(["run intent", "revise intent", "run intent", "approve intent"]);
    const state = result.state;
    expect(state.conversation.find((entry) => entry.kind === "feedback"))
      .toMatchObject({ role: "product", actor: "product-agent", text: "Mention that callers always get 42." });
    expect(state.conversation.some((entry) => entry.role === "operator" && entry.text.includes("callers always"))).toBe(false);
    const revised = setup.calls.filter((call) => call.role === "author" && !call.kind && call.station === "intent").at(-1)!;
    expect(revised.prompt).toContain("Product agent revision request (from the product agent, not a human):");
    expect(revised.prompt).not.toContain("Human revision request:");
    const events = setup.events();
    expect(events.filter((event) => event.type.startsWith("revision-")).map((event) => event.type))
      .toEqual(["revision-requested", "revision-started", "revision-completed"]);
    expect(events.find((event) => event.type === "outcome")).toMatchObject({ outcome: "agent-revised" });
    expect(state.product!.stations.intent!.revisions.count).toBe(1);
  }, 60000);

  it("the revision cap halts for a human", async () => {
    const setup = await reviseSetup({ maxRevisions: 0 });
    expect((await autopilot(setup.kitchen, "answer")).halt).toMatchObject({ reason: "revision-cap", station: "intent" });
  }, 60000);

  const alwaysRevise = (feedback: (count: number) => string) => {
    let count = 0;
    return () => ({ verdict: "revise", feedback: feedback(++count), rationale: "Still missing.", claims: [] });
  };

  it("halts when a revision leaves the candidate unchanged, before the revision cap", async () => {
    // The fixture author returns the same intent document every time.
    const setup = await reviseSetup({
      maxRevisions: 5,
      acceptance: alwaysRevise((count) => count === 1 ? "Mention that callers always get 42." : "Describe the error cases."),
    });
    const result = await autopilot(setup.kitchen, "answer", { until: "intent" });
    expect(result.steps).toEqual(["run intent", "revise intent", "run intent", "revise intent"]);
    expect(result.halt).toMatchObject({
      reason: "revision-stalled", station: "intent",
      detail: expect.stringMatching(/^The last revision produced the same candidate it was asked to change\./),
      next: "kitchen approve answer intent --actor <name>",
    });
    expect(result.state.product!.stations.intent!.revisions.count).toBe(1);
    const requested = setup.events().filter((event) => event.type === "revision-requested");
    expect(requested).toHaveLength(1);
    expect(requested[0]!.progress).toMatchObject({ content: expect.stringMatching(/^[0-9a-f]{64}$/), problems: "[]" });
  }, 90000);

  it("halts when the agent repeats its request against a changed candidate", async () => {
    const setup = await reviseSetup({
      maxRevisions: 5,
      acceptance: alwaysRevise((count) => count === 1
        ? "Mention that callers always get 42 and explain the rounding rule."
        : "Please mention that callers always get 42, and explain the rounding rule."),
      authorOutput: (output, count, request) => {
        if (request.station === "intent") output.document = `${output.document as string}\nDraft ${count}.\n`;
      },
    });
    const result = await autopilot(setup.kitchen, "answer", { until: "intent" });
    expect(result.halt).toMatchObject({
      reason: "revision-stalled", station: "intent",
      detail: expect.stringMatching(/^The product agent asked for the same changes again/),
    });
    expect(result.state.product!.stations.intent!.revisions.count).toBe(1);
  }, 90000);

  it("keeps revising while each revision changes the candidate and the request moves on", async () => {
    const setup = await reviseSetup({
      maxRevisions: 2,
      acceptance: alwaysRevise((count) => ["Mention that callers always get 42.", "Describe the error cases.", "Name the caller roles."][count - 1] ?? "Add examples."),
      authorOutput: (output, count, request) => {
        if (request.station === "intent") output.document = `${output.document as string}\nDraft ${count}.\n`;
      },
    });
    const result = await autopilot(setup.kitchen, "answer", { until: "intent" });
    expect(result.halt).toMatchObject({ reason: "revision-cap", station: "intent" });
    expect(result.state.product!.stations.intent!.revisions.count).toBe(2);
  }, 90000);

  it("halts before the next step once the feature reaches its usage limit", async () => {
    const setup = await reviseSetup();
    const runs = path.join(setup.root, ".kitchen/features/answer/runs/earlier-run");
    mkdirSync(runs, { recursive: true });
    writeFileSync(path.join(runs, "metrics.json"), JSON.stringify({
      runId: "earlier-run", station: "intent", startedAt: "2026-12-01T00:00:00.000Z",
      providers: [
        { station: "intent", role: "author", attempt: "author", durationMs: 1, reportedCostUsd: 0.4,
          usage: { input_tokens: 900, cache_creation_input_tokens: 100, cache_read_input_tokens: 50000, output_tokens: 200 } },
        { station: "intent", role: "review", attempt: "review", durationMs: 1,
          usage: { input_tokens: 500, output_tokens: 100 } },
      ],
    }));
    const progress: string[] = [];
    const underLimit = await autopilot(setup.kitchen, "answer", {
      until: "intent", limits: { costUsd: 5, tokens: 100000 }, onProgress: (message) => progress.push(message),
    });
    expect(underLimit.status).toBe("until-reached");
    expect(progress.filter((message) => message.includes("reported no cost"))).toHaveLength(1);
    const setup2 = await reviseSetup();
    const runs2 = path.join(setup2.root, ".kitchen/features/answer/runs/earlier-run");
    mkdirSync(runs2, { recursive: true });
    writeFileSync(path.join(runs2, "metrics.json"), readFileSync(path.join(runs, "metrics.json")));
    const configFile = path.join(setup2.root, "kitchen.config.json");
    const config = JSON.parse(readFileSync(configFile, "utf8"));
    config.product.autopilotLimits = { tokens: 1800 };
    writeFileSync(configFile, JSON.stringify(config));
    const halted = await autopilot(setup2.kitchen, "answer", { until: "intent" });
    expect(halted.steps).toEqual([]);
    expect(halted.halt).toMatchObject({
      reason: "budget-reached", station: "intent",
      detail: "The feature has used 1,800 billable tokens; the autopilot limit is 1,800.",
      next: "kitchen usage answer",
    });
    // The invocation's own limit overrides the configured one.
    const raised = await autopilot(setup2.kitchen, "answer", { until: "intent", limits: { tokens: 1000000 } });
    expect(raised.status).toBe("until-reached");
  }, 120000);

  it.each(["revision:after-requested", "revision:after-started", "revision:before-completed"])(
    "a crash at %s resumes without recounting or duplicating feedback",
    async (point) => {
      const setup = await reviseSetup();
      fail(point);
      await autopilot(setup.kitchen, "answer", { until: "intent" }).catch(() => undefined);
      setFaultHook(undefined);
      const result = await autopilot(setup.kitchen, "answer", { until: "intent" });
      expect(result.status, JSON.stringify(result.halt)).toBe("until-reached");
      const state = result.state;
      expect(state.stations.intent?.status).toBe("approved");
      expect(state.product!.stations.intent!.revisions.count).toBe(1);
      expect(state.conversation.filter((entry) => entry.kind === "feedback")).toHaveLength(1);
      const events = setup.events();
      expect(events.filter((event) => event.type === "revision-completed")).toHaveLength(1);
      const started = events.find((event) => event.type === "revision-started")!;
      expect(events.find((event) => event.type === "revision-completed")!.runId).toBe(started.runId);
    },
    90000,
  );

  it("a revision whose eligibility was lost is abandoned and the candidate kept", async () => {
    const setup = await reviseSetup();
    fail("revision:after-started");
    await autopilot(setup.kitchen, "answer", { until: "intent" }).catch(() => undefined);
    setFaultHook(undefined);
    const before = await setup.kitchen.status("answer");
    rmSync(path.join(setup.root, ".kitchen/evaluations/product-answer"), { recursive: true });
    const result = await autopilot(setup.kitchen, "answer", { until: "intent" });
    expect(result.halt).toMatchObject({ reason: "needs-approval", station: "intent" });
    const after = await setup.kitchen.status("answer");
    expect(after.stations.intent?.runId).toBe(before.stations.intent?.runId);
    expect(setup.events().find((event) => event.type === "revision-abandoned")).toMatchObject({ reason: expect.stringMatching(/eligibility changed/) });
  }, 60000);
});
