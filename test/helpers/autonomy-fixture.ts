import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect } from "vitest";
import { Kitchen } from "../../src/kitchen.ts";
import { loadConfig } from "../../src/config.ts";
import { stationOrder } from "../../src/domain.ts";
import { evaluationFingerprint, productEvaluationKinds } from "../../src/evaluate-product.ts";
import { FeatureEvents } from "../../src/feature-events.ts";
import type { FeatureState, ProviderRequest, PullRequest, Station } from "../../src/types.ts";
import { fixture, git } from "../workflow-fixture.ts";
import { samplePolicy, writeBrief } from "./product-fixture.ts";

type Request = ProviderRequest & { [key: string]: unknown };
export type Mode = "human" | "shadow" | "product";

function supportBatchResult(prompt: string) {
  const cases = JSON.parse(prompt.split("INDEPENDENT CASES:\n")[1]!.split("\n\nCLAIMS WITH QUOTED SOURCES:")[0]!) as Array<{ caseId: string }>;
  const claims = JSON.parse(prompt.split("CLAIMS WITH QUOTED SOURCES:\n")[1]!) as Array<{ id: string; caseId: string }>;
  return { cases: cases.map(({ caseId }) => ({
    caseId,
    claims: claims.filter((claim) => claim.caseId === caseId).map(({ id }) => ({ id, verdict: "entailed", reason: "" })),
    coverage: "complete", reason: "",
  })) };
}

export interface AutonomyOptions {
  approval?: Partial<Record<Station, Mode>>;
  acceptance?: (request: Request) => unknown;
  questions?: (request: Request, count: number) => Array<{ id: string; text: string }>;
  maxRevisions?: number;
  pinned?: boolean;
  // Adjusts a station author's candidate; count is that station's author call number.
  authorOutput?: (output: Record<string, unknown>, count: number, request: Request) => void;
}

// A product-active feature where every station is set to "product" with
// independent review enabled and pinned product models.
export function autonomyFixture(options: AutonomyOptions = {}) {
  const stations = Object.fromEntries(stationOrder.map((station) => [station, { reviewEnabled: true }]));
  const setup = fixture(0, stations);
  const approval = Object.fromEntries(stationOrder.map((station) => [station, options.approval?.[station] ?? "product"]));
  writeBrief(setup.root, samplePolicy({ approval }));
  git(setup.root, "add", "docs/product");
  git(setup.root, "commit", "-m", "product brief");
  git(setup.root, "update-ref", "refs/remotes/origin/develop", "HEAD");
  git(setup.root, "push", "-q", "origin", "develop");
  const configFile = path.join(setup.root, "kitchen.config.json");
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  const model = options.pinned === false ? {} : null;
  config.product = {
    enabled: true,
    author: { provider: "claude", ...(model ?? { model: "claude-author-1" }) },
    verifier: { provider: "codex", ...(model ?? { model: "codex-verifier-1" }) },
    ...(options.maxRevisions !== undefined ? { maxRevisions: options.maxRevisions } : {}),
  };
  writeFileSync(configFile, JSON.stringify(config));
  const calls: Request[] = [];
  const authorCalls: Record<string, number> = {};
  const provider = async (request: Request) => {
    calls.push(request);
    if (request.kind === "product-answer") {
      const questions = JSON.parse(request.prompt.split("QUESTIONS (answer each by questionKey):\n")[1]!) as Array<{ questionKey: string }>;
      return {
        answers: questions.map(({ questionKey }) => ({
          questionKey, topic: "answers", subject: "value", appliesTo: { topics: ["answers"], global: false }, conflicts: [], escalate: false,
          reason: "brief", confidence: "high",
          claims: [{ id: "c1", kind: "intent", text: "The answer is 42.", derivation: "direct", premises: [],
            quotes: [{ source: "brief", path: "docs/product/vision.md", startLine: 3, endLine: 3, text: "always returns 42" }] }],
        })),
      };
    }
    if (request.kind === "product-support") {
      return supportBatchResult(request.prompt);
    }
    if (request.kind === "product-compliance") {
      const cases = JSON.parse(request.prompt.split("INDEPENDENT CASES:\n")[1]!) as Array<{ caseId: string }>;
      return { cases: cases.map(({ caseId }) => ({ caseId, verdict: "compliant", refs: [], reason: "" })) };
    }
    if (request.kind === "product-extract") return { decisions: [], omitted: [] };
    if (request.kind === "product-assess") return { evidence: [], assessments: [] };
    if (request.kind === "product-acceptance") {
      expect(request).toMatchObject({ isolated: true, noTools: true });
      expect(readdirSync(request.cwd)).toEqual([]);
      return options.acceptance?.(request) ?? { verdict: "approve", feedback: "", rationale: "Serves the request and the brief.", claims: [] };
    }
    if (request.role === "author" && !request.kind) {
      const count = (authorCalls[request.station] = (authorCalls[request.station] ?? 0) + 1);
      const questions = options.questions?.(request, count) ?? [];
      if (questions.length)
        return { summary: "Need input", questions, document: null, files: [], allowedPaths: [], checks: [], unitTestFiles: [], scaffoldFiles: [] };
      if (options.authorOutput) {
        const output = await setup.provider(request) as Record<string, unknown>;
        options.authorOutput(output, count, request);
        return output;
      }
    }
    return setup.provider(request);
  };
  // A GitHub double that tracks pushes and PRs like the real service.
  const github = {
    pushed: 0,
    created: 0,
    pushedSha: null as string | null,
    prs: [] as PullRequest[],
    getError: undefined as Error | undefined,
    identity: async () => "chef",
    find: async () => github.prs[0]?.url ?? null,
    push: async (cwd: string) => {
      github.pushed++;
      github.pushedSha = git(cwd, "rev-parse", "HEAD");
    },
    create: async (input: { repository: string; base: string; head: string; title: string; bodyFile: string }) => {
      github.created++;
      const pr: PullRequest = {
        url: `https://github.com/example/project/pull/${100 + github.created}`, number: 100 + github.created,
        headRef: input.head, headSha: github.pushedSha ?? "", baseRef: input.base, state: "open", draft: true,
        title: input.title, body: readFileSync(input.bodyFile, "utf8"),
      };
      github.prs.push(pr);
      return pr.url;
    },
    get: async () => {
      if (github.getError) throw github.getError;
      return github.prs[0] ?? null;
    },
    remoteHead: async () => github.pushedSha,
  };
  const kitchen = new Kitchen({ root: setup.root, provider: provider as never, github });
  const events = () => new FeatureEvents(path.join(setup.root, ".kitchen/features/answer")).all();
  return { ...setup, kitchen, calls, authorCalls, github, events };
}

// Stores eligible evaluation results under the exact fingerprints
// eligibility recomputes, as if kitchen evaluate --live had passed.
export function writeEligibleEvaluations(root: string, state: FeatureState, stations: readonly Station[] = stationOrder): void {
  const config = loadConfig(root);
  for (const kind of productEvaluationKinds) {
    const scopes = kind === "product-acceptance" ? stations : [undefined];
    for (const station of scopes) {
      const fingerprint = evaluationFingerprint({
        kind, station, roleStation: station ?? "spec", datasetHash: "dataset", labelsHash: "labels", repeats: 3,
        policyFingerprint: state.authority!.policyFingerprint, config,
      });
      const directory = path.join(root, ".kitchen", "evaluations", kind, station ?? "all");
      mkdirSync(directory, { recursive: true });
      writeFileSync(path.join(directory, "latest.json"), JSON.stringify({
        kind, station, measured: true, eligible: true, reasons: [], repeats: 3,
        evaluationFingerprint: fingerprint.fingerprint, fingerprintInputs: fingerprint.inputs,
        coverage: { total: 1, labeled: 1, perLabel: {}, perTag: {} }, evidence: directory,
      }));
    }
  }
}

export const commitsSince = (worktree: string, base: string) =>
  git(worktree, "log", "--format=%H%x00%B%x01", `${base}..HEAD`).split("\u0001").map((entry) => entry.trim()).filter(Boolean)
    .map((entry) => {
      const [sha, message] = entry.split("\u0000");
      return { sha: sha!, message: message!.trim() };
    });
