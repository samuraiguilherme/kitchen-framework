import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildContext, carriedAttempt, planPathCheck, publishReviewContext, targetPaths } from "../src/context.ts";
import { instructionsForFingerprint, stationPrompt } from "../src/prompts.ts";
import type {
  AuthorOutput,
  FeatureState,
  StationRecord,
} from "../src/types.ts";

const roots: string[] = [];
const write = (root: string, file: string, content: string) => {
  const absolute = path.join(root, file);
  mkdirSync(path.dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
};
const output = (document: string): AuthorOutput => ({
  summary: "Compact summary",
  questions: [],
  document,
  files: [
    {
      path: "apps/demo-web/src/sort.ts",
      action: "write",
      kind: "implementation",
      content: "FULL_PROPOSED_SOURCE_MUST_NOT_REPEAT",
    },
  ],
  allowedPaths: ["apps/demo-web/src/sort.ts"],
  unitTestFiles: [],
  scaffoldFiles: [],
  checks: [],
});
const record = (document: string): StationRecord => ({
  status: "approved",
  runId: "accepted-run",
  rubricVersion: "1.0.0",
  profileVersions: {},
  findings: [],
  checks: [],
  summary: "Compact summary",
  artifactFiles: [],
  output: output(document),
});
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "kitchen-context-"));
  roots.push(root);
  for (const [file, content] of Object.entries({
    "AGENTS.md": "ROOT_REQUIRED_INSTRUCTION",
    "CLAUDE.md": "ROOT_CLAUDE_INSTRUCTION",
    "apps/demo-web/package.json": '{"name":"@example/demo-web"}',
    "apps/demo-web/AGENTS.md": "APP_REQUIRED_INSTRUCTION",
    "apps/demo-web/CLAUDE.md": "APP_CLAUDE_INSTRUCTION",
    "apps/demo-web/src/sort.ts": "export const order = 'original';\n",
    "kitchen.config.json": JSON.stringify({
      profiles: { observation: { kind: "manual" } },
    }),
  }))
    write(root, file, content);
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
  git("init", "--quiet");
  git("config", "user.name", "Context Tests");
  git("config", "user.email", "context@example.test");
  git("add", ".");
  git("commit", "--quiet", "-m", "baseline");
  const state: FeatureState = {
    version: 1,
    feature: "sort-items",
    request: "Add a column sort button in demo-web.",
    worktree: root,
    branch: "codex/kitchen/sort-items",
    baseCommit: git("rev-parse", "HEAD"),
    stations: {
      intent: record("STALE_INTENT_OUTPUT"),
      spec: record("STALE_SPEC_OUTPUT"),
      plan: record("STALE_PLAN_OUTPUT"),
    },
    conversation: [
      {
        role: "operator",
        station: "intent",
        text: "Sort only the selected column; keep other columns unchanged.",
        at: "TIMESTAMP_MUST_NOT_REPEAT",
      },
    ],
  };
  for (const name of ["intent", "spec", "plan", "test-plan"])
    write(
      root,
      `docs/features/${state.feature}/${name}.md`,
      `DOCUMENT_BODY_${name}\n`,
    );
  return {
    root,
    state,
    write: (file: string, content: string) => write(root, file, content),
  };
}
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

describe("station-specific context", () => {
  it("compacts by role and removes only the repeated final revision request", () => {
    const { state } = fixture();
    state.conversation.push({ role: "operator", station: "plan", text: "Keep AC-1 and AC-2.", at: "now" });
    const prompt = stationPrompt(state, "plan", "author", "context", "Keep AC-1 and AC-2.", true, true);
    expect(prompt.match(/Keep AC-1 and AC-2\./g)).toHaveLength(1);
    // The approved intent document records the intent-station answer.
    expect(prompt).not.toContain(state.conversation[0]!.text);
    expect(prompt).toContain("turns from approved stations whose documents appear in Context are omitted: intent, spec");
    expect(prompt).toContain("- author:");
    expect(prompt).not.toContain("- reviewer:");
    const review = stationPrompt(state, "plan", "review", "context", "", true, true);
    expect(review).toContain("- reviewer:");
    expect(review).not.toContain("- author:");
    expect(review).toContain("self-contained document");
    state.conversation.push({ role: "operator", station: "plan", text: "Actually revise AC-1.", at: "later" });
    expect(stationPrompt(state, "plan", "author", "", "Keep AC-1 and AC-2.", false, true).match(/Keep AC-1 and AC-2\./g)).toHaveLength(2);
  });
  it("keeps a stable prompt prefix and sends the original request only once in compact mode", () => {
    const { state } = fixture();
    state.conversation.push({ role: "operator", station: "intent", text: state.request, at: "now" });
    const prompt = stationPrompt(state, "plan", "author", "context", "", false, true);
    expect(prompt.indexOf("Rubric:")).toBeLessThan(prompt.indexOf("Feature:"));
    expect(prompt.indexOf("Existing template")).toBeLessThan(prompt.indexOf("Original request:"));
    expect(prompt.match(/Add a column sort button in demo-web\./g)).toHaveLength(1);
    expect(prompt).not.toContain("Sort only the selected column");
    // Without compaction, and while intent is not yet approved, the turn stays.
    expect(stationPrompt(state, "plan", "author", "context", "", false, false)).toContain('"Sort only the selected column; keep other columns unchanged."');
    state.stations.intent!.status = "stale";
    expect(stationPrompt(state, "plan", "author", "context", "", false, true)).toContain('"Sort only the selected column; keep other columns unchanged."');
  });

  it("keeps only the status of approved stations whose documents are in the context", async () => {
    const { root, state } = fixture();
    state.stations.spec!.findings = [{ id: "old", rule: "AC-1", blocking: false, evidence: "APPROVED_SPEC_FINDING", consequence: "c", resolution: "r" }];
    state.stations.spec!.summary = "APPROVED_SPEC_SUMMARY";
    state.stations.plan!.status = "awaiting-approval";
    state.stations.plan!.findings = [{ id: "current", rule: "AC-1", blocking: true, evidence: "CURRENT_PLAN_FINDING", consequence: "c", resolution: "r" }];
    const compact = await buildContext(state, "plan", root, true);
    const runState = compact.split("LOCAL RUN STATE (full outputs/evidence remain in runner artifacts):\n")[1]!.split("\n")[0]!;
    expect(JSON.parse(runState).spec).toEqual({ status: "approved" });
    expect(compact).not.toContain("APPROVED_SPEC_FINDING");
    expect(compact).not.toContain("APPROVED_SPEC_SUMMARY");
    expect(compact).toContain("CURRENT_PLAN_FINDING");
    expect(await buildContext(state, "plan", root, false)).toContain("APPROVED_SPEC_FINDING");
  });

  it("checks plan paths against the worktree without reading outside it", () => {
    const { root, write } = fixture();
    write("apps/demo-web/src/sort.ts", "one\ntwo\nthree\n");
    const text = planPathCheck(root, [
      "apps/demo-web/src/sort.ts", "apps/demo-web/src/new.ts", "apps/demo-web/src/deep/er/new.ts",
      "apps/demo-web/src", "../outside.ts",
    ]);
    expect(text.split("\n")[0]).toContain("PLAN PATH CHECK");
    expect(JSON.parse(text.split("\n")[1]!)).toEqual([
      { path: "apps/demo-web/src/sort.ts", status: "exists", lines: 4 },
      { path: "apps/demo-web/src/new.ts", status: "new", parent: "exists" },
      { path: "apps/demo-web/src/deep/er/new.ts", status: "new", parent: "missing", nearestExistingAncestor: "apps/demo-web/src" },
      { path: "apps/demo-web/src", status: "directory" },
      { path: "../outside.ts", status: "invalid" },
    ]);
  });
  it("asks document stations to start from runner evidence and batch exploration", () => {
    const { state } = fixture();
    const rule = /- exploration: [^\n]*at most 6 tool rounds/;
    expect(stationPrompt(state, "plan", "review", "", "", true, true)).toMatch(/PLAN PATH CHECK, DISCOVERY[^\n]*at most 6 tool rounds/);
    expect(stationPrompt(state, "plan", "author", "", "", true, true)).toMatch(rule);
    expect(stationPrompt(state, "plan", "author", "", "", true, true)).not.toContain("PLAN PATH CHECK");
    expect(stationPrompt(state, "test-plan", "review", "", "", true, true)).toMatch(rule);
    expect(stationPrompt(state, "intent", "author", "", "", true, true)).not.toMatch(rule);
    expect(stationPrompt(state, "implementation", "author", "", "", true, true)).not.toMatch(rule);
  });
  it("sends identical instruction files once", async () => {
    const { root, state, write } = fixture();
    write("CLAUDE.md", "ROOT_REQUIRED_INSTRUCTION");
    const context = await buildContext(state, "intent", root);
    expect(context.match(/ROOT_REQUIRED_INSTRUCTION/g)).toHaveLength(1);
    expect(context).toContain("FILE CLAUDE.md (same content as AGENTS.md)");
    // Approval fingerprints hash the full rendering, so the dedupe does not
    // mark approvals stale in projects whose AGENTS.md and CLAUDE.md match.
    expect(instructionsForFingerprint(root)).toBe(
      ["FILE AGENTS.md", "ROOT_REQUIRED_INSTRUCTION", "", "FILE CLAUDE.md", "ROOT_REQUIRED_INSTRUCTION"].join("\n"),
    );
  });

  it("keeps cross-station blockers and required documents while pruning unrelated state and profiles", async () => {
    const { root, state, write } = fixture();
    state.stations.publish = record("unrelated");
    state.stations.publish.summary = "UNRELATED_PUBLISH_SUMMARY";
    state.stations.publish.findings = [{ id: "block", rule: "AC-1", blocking: true, evidence: "REQUIRED_BLOCKER", consequence: "wrong", resolution: "fix" }];
    state.stations.verify = record("irrelevant verify");
    state.stations.verify.output!.checks = [{ id: "ignored", profile: "unused", files: [], acIds: [], required: false, expectation: "green" }];
    state.stations["test-plan"] = record("STALE_TEST_PLAN_OUTPUT");
    write("kitchen.config.json", JSON.stringify({ profiles: {
      used: { kind: "manual" }, unused: { kind: "manual", env: { LARGE: "UNRELATED_PROFILE" } },
    } }));
    state.stations["test-plan"]!.output!.checks = [{ id: "unit", profile: "used", files: [], acIds: ["AC-1"], required: true, expectation: "red" }];
    const context = await buildContext(state, "implementation", root, true);
    expect(context).toContain("REQUIRED_BLOCKER");
    expect(context).not.toContain("UNRELATED_PUBLISH_SUMMARY");
    const profiles = context.split("CHECK PROFILES")[1]!.split("RUNNER PREPARATION")[0]!;
    expect(profiles).not.toContain("UNRELATED_PROFILE");
    expect(profiles).toContain('"used"');
    expect(profiles).not.toContain('"unused"');
    expect(context).not.toContain('"runId":"accepted-run"');
    expect(context).toContain("DOCUMENT_BODY_spec");
    expect(context).toContain("DOCUMENT_BODY_test-plan");
    expect(await buildContext(state, "test-plan", root, true)).toContain("UNRELATED_PROFILE");
    expect(await buildContext(state, "implementation", root, false)).toContain('"runId":"accepted-run"');
  });
  it("gives intent target instructions and an edited candidate without implementation context", async () => {
    const { root, state } = fixture();
    delete state.stations.plan;
    expect(targetPaths(state)).toContain("apps/demo-web/AGENTS.md");
    const context = await buildContext(state, "intent", root);
    for (const marker of [
      "ROOT_REQUIRED_INSTRUCTION",
      "ROOT_CLAUDE_INSTRUCTION",
      "APP_REQUIRED_INSTRUCTION",
      "APP_CLAUDE_INSTRUCTION",
      "DOCUMENT_BODY_intent",
    ])
      expect(context).toContain(marker);
    for (const marker of [
      "DOCUMENT_BODY_spec",
      "CHECK PROFILES",
      "LOCAL RUN STATE",
      "DIFF",
      "FULL_PROPOSED_SOURCE_MUST_NOT_REPEAT",
    ])
      expect(context).not.toContain(marker);
    const prompt = stationPrompt(state, "intent", "author", context);
    expect(prompt).toContain(state.conversation[0]!.text);
    expect(prompt).toContain('"role":"operator"');
    expect(prompt).not.toContain("TIMESTAMP_MUST_NOT_REPEAT");
    expect(prompt).toContain("Capture product intent only");
    expect(prompt).not.toContain("- implementation:");
    expect(prompt).not.toContain("- unit-tests:");
    expect(prompt).toContain("Fresh session. No exploration tools;");
  });

  it("keeps selected authoritative documents and compact evidence while excluding full proposals and document diffs", async () => {
    const { root, state, write: update } = fixture();
    state.stations.plan!.checks = [
      {
        id: "sort-unit",
        required: true,
        status: "passed",
        evidence: "raw-sort.json",
        evidenceHashes: { raw: "FULL_EVIDENCE_HASH_MUST_NOT_REPEAT" },
      },
    ];
    const featurePlan = `docs/features/${state.feature}/plan.md`;
    execFileSync("git", ["add", "docs"], { cwd: root, stdio: "pipe" });
    execFileSync("git", ["commit", "--quiet", "-m", "documents"], {
      cwd: root,
      stdio: "pipe",
    });
    update(featurePlan, "OPERATOR_EDITED_PLAN_BODY\n");
    update(
      "apps/demo-web/src/sort.ts",
      "export const order = 'SOURCE_CHANGE';\n",
    );
    const context = await buildContext(state, "plan", root);
    expect(context).toContain("DOCUMENT_BODY_intent");
    expect(context).toContain("DOCUMENT_BODY_spec");
    expect(context).toContain("OPERATOR_EDITED_PLAN_BODY");
    expect(context.match(/OPERATOR_EDITED_PLAN_BODY/g)).toHaveLength(1);
    expect(context).not.toContain("DOCUMENT_BODY_test-plan");
    expect(context).not.toContain("STALE_PLAN_OUTPUT");
    expect(context).not.toContain("FULL_PROPOSED_SOURCE_MUST_NOT_REPEAT");
    expect(context).not.toContain("FULL_EVIDENCE_HASH_MUST_NOT_REPEAT");
    expect(context).toContain('"evidence":"raw-sort.json"');
    const diff = context
      .split("DIFF (source only; documents appear above):\n")[1]!
      .split("UNTRACKED FILES:")[0]!;
    expect(diff).toContain("SOURCE_CHANGE");
    expect(diff).not.toContain(featurePlan);
    expect(diff).not.toContain("DOCUMENT_BODY_");
    const prompt = stationPrompt(state, "plan", "author", context);
    expect(prompt).toContain(
      "- plan: list exact repository-relative allowedPaths",
    );
    expect(prompt).not.toContain("- unit-tests:");
  });

  it("keeps implementation contracts and runtime evidence without unrelated station rules", async () => {
    const { root, state } = fixture();
    const context = await buildContext(state, "implementation", root);
    for (const name of ["spec", "plan", "test-plan"])
      expect(context).toContain(`DOCUMENT_BODY_${name}`);
    expect(context).not.toContain("DOCUMENT_BODY_intent");
    expect(context).toContain("RUNNER PREPARATION");
    expect(context).toContain("not prepared");
    expect(context).toContain("CHECK PROFILES");
    const prompt = stationPrompt(
      state,
      "implementation",
      "author",
      context,
      "Preserve AC-1.",
    );
    expect(prompt).toContain("Never rewrite/delete approved unit tests");
    expect(prompt).toContain("Preserve AC-1.");
    expect(prompt).not.toContain("- test-plan:");
    expect(prompt).not.toContain("- publish:");
  });
  it("builds the publication review context with the exact preview only once", () => {
    const { root, state } = fixture();
    write(root, `docs/features/${state.feature}/verification.md`, "DOCUMENT_BODY_verification\n");
    const preview = "# Exact preview\n\n## Exact candidate changes\n\nNEW FILE src/result.ts\nexport const result = 42;";
    const context = publishReviewContext(state, root, preview);
    expect(context).toContain("DOCUMENT_BODY_verification");
    expect(context).toContain("DOCUMENT_BODY_test-plan");
    expect(context).toContain("TESTS-FIRST COMMIT:");
    expect(context.match(/NEW FILE src\/result\.ts/g)).toHaveLength(1);
    expect(context).not.toContain("DIFF (source only; documents appear above)");
    expect(context.match(/EXACT PUBLICATION PREVIEW/g)).toHaveLength(1);
  });
});

describe("evidence from the candidate a rerun replaces", () => {
  const failing = {
    id: "answer-unit", required: true, status: "failed", reason: "Required GREEN was not established.",
    total: 1, failed: 1, evidence: "C:/evidence/check-answer-unit.json", evidenceHashes: { a: "b" },
    failures: [{ test: "AC-1 returns 42", message: "AssertionError: expected 0 to be 42", location: "src/answer.test.ts:6:54" }],
  };
  const candidate = (patch: Partial<StationRecord>): StationRecord =>
    ({ ...record("candidate"), runId: "previous-run", status: "awaiting-approval", ...patch });
  it("carries failing checks with their digests, without evidence paths or passing checks", () => {
    const passing = { id: "regression", required: true, status: "passed", total: 3, failed: 0 };
    expect(carriedAttempt(candidate({ checks: [failing, passing] }))).toEqual({
      runId: "previous-run",
      status: "awaiting-approval",
      checks: [{
        id: "answer-unit", required: true, status: "failed", reason: "Required GREEN was not established.",
        total: 1, failed: 1, failures: failing.failures, failuresOmitted: undefined,
      }],
    });
  });
  it("carries the runner error of a candidate that failed validation", () => {
    expect(carriedAttempt(candidate({ status: "failed", error: "Change outside accepted plan: src/other.ts" })))
      .toEqual({ runId: "previous-run", status: "failed", error: "Change outside accepted plan: src/other.ts", checks: [] });
  });
  it("carries nothing for a clean candidate, approved or stale work, or review-only objections", () => {
    expect(carriedAttempt(undefined)).toBeUndefined();
    expect(carriedAttempt(candidate({}))).toBeUndefined();
    expect(carriedAttempt(candidate({
      findings: [{ id: "R-1", rule: "AC-1", blocking: true, evidence: "opinion", consequence: "c", resolution: "r" }],
    }))).toBeUndefined();
    expect(carriedAttempt(candidate({ status: "approved", checks: [failing] }))).toBeUndefined();
    expect(carriedAttempt(candidate({ status: "stale", checks: [failing] }))).toBeUndefined();
    const manual = { id: "manual-visual", required: true, status: "unverified", reason: "Observation missing." };
    expect(carriedAttempt(candidate({ checks: [manual] }))).toBeUndefined();
  });
  it("keeps the earlier evidence across a question pause or a run that produced no candidate", () => {
    const earlier = { runId: "earlier-run", status: "awaiting-approval" as const, checks: [] };
    expect(carriedAttempt(candidate({ status: "awaiting-input", previousAttempt: earlier }))).toBe(earlier);
    const { output: _output, ...withoutOutput } = candidate({ status: "failed", error: "Provider timed out", previousAttempt: earlier });
    expect(carriedAttempt(withoutOutput)).toBe(earlier);
  });
  it("shows the carried evidence to the station that is running again", async () => {
    const { root, state } = fixture();
    state.stations.implementation = {
      ...candidate({ status: "running", checks: [] }),
      previousAttempt: carriedAttempt(candidate({ checks: [failing] })),
    };
    for (const compact of [true, false]) {
      const context = await buildContext(state, "implementation", root, compact);
      const section = context.split("PREVIOUS CANDIDATE FAILURES")[1]!.split("\n\n")[0]!;
      expect(section).toContain("previous-run");
      expect(section).toContain("AssertionError: expected 0 to be 42");
      expect(section).toContain("src/answer.test.ts:6:54");
      expect(section).not.toContain("check-answer-unit.json");
    }
    expect(await buildContext(state, "plan", root, true)).not.toContain("PREVIOUS CANDIDATE FAILURES");
  });
});
