import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { doctor } from "../src/doctor.ts";
import { loadConfig } from "../src/config.ts";
import { hostedProvider } from "../src/providers.ts";
import { runProcess } from "../src/process.ts";
import type { ProcessOptions, ProcessResult } from "../src/process.ts";
import { stationOrder } from "../src/domain.ts";

vi.mock("../src/process.ts", () => ({ runProcess: vi.fn() }));
const run = vi.mocked(runProcess);
const success: ProcessResult = {
  code: 0,
  stdout: "",
  stderr: "",
  timedOut: false,
  cancelled: false,
};
const rejection =
  "The 'unavailable-model' model is not supported when using Codex with a ChatGPT account.";
let root: string;
const authorProbe = { summary: "Kitchen model probe OK", questions: [], document: null, files: [], allowedPaths: [], unitTestFiles: [], scaffoldFiles: [], checks: [] };

function config(overrides = {}) {
  writeFileSync(
    path.join(root, "kitchen.config.json"),
    JSON.stringify(overrides),
  );
}
function isProbe(options: ProcessOptions) {
  return (
    options.args.includes("--output-schema") ||
    options.args.includes("--json-schema")
  );
}
async function fakeProcess(options: ProcessOptions): Promise<ProcessResult> {
  if (isProbe(options)) {
    const schemaIndex = options.args.indexOf("--output-schema");
    const schema = JSON.parse(schemaIndex >= 0 ? readFileSync(options.args[schemaIndex + 1]!, "utf8") : options.args[options.args.indexOf("--json-schema") + 1]!);
    const output = schema.properties.answers ? { answers: [] }
      : schema.properties.coverage ? { claims: [], coverage: "complete", reason: "Kitchen model probe OK" }
      : schema.properties.document ? authorProbe : schema.properties.questions
      ? { summary: "Kitchen model probe OK", questions: [], files: [] } : schema.properties.evidence
      ? { summary: "Kitchen model probe OK", evidence: [], unresolved: [] }
      : { summary: "Kitchen model probe OK", findings: [] };
    const index = options.args.indexOf("--output-last-message");
    if (index >= 0) {
      writeFileSync(options.args[index + 1]!, JSON.stringify(output));
      return { ...success, stdout: '{"type":"turn.completed"}' };
    }
    return {
      ...success,
      stdout: JSON.stringify({ structured_output: output, is_error: false }),
    };
  }
  return {
    ...success,
    stdout:
      options.command === "pnpm"
        ? "9.15.9"
        : options.args.includes("--json")
          ? '{"loggedIn":true}'
          : "Available",
  };
}
function probes() {
  return run.mock.calls.map(([options]) => options).filter(isProbe);
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "kitchen doctor "));
  writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ packageManager: "pnpm@9.15.9" }),
  );
  run.mockImplementation(fakeProcess);
  vi.spyOn(globalThis, "fetch").mockRejectedValue(
    new Error("Ollama is not running"),
  );
});
afterEach(() => {
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

describe("live model readiness diagnostics", () => {
  it("checks the product brief at the base, lock support and product contracts when enabled", async () => {
    config({ product: { enabled: true, verifier: { provider: "codex", model: "verifier-x" } } });
    const results = await doctor(root);
    // The mocked git returns no policy at the base, so the required brief check fails.
    expect(results.find(check => check.id === "product-brief")).toMatchObject({
      required: true, status: "failed", reason: expect.stringContaining("kitchen product init"),
    });
    expect(results.find(check => check.id === "product-locks")).toMatchObject({ required: true, status: "passed" });
    const schemas = probes().map(probe => {
      const index = probe.args.indexOf("--output-schema");
      return JSON.parse(readFileSync(probe.args[index + 1]!, "utf8"));
    });
    expect(schemas.some(schema => schema.properties.answers)).toBe(true);
    expect(schemas.some(schema => schema.properties.coverage)).toBe(true);
    expect(results.filter(check => /-model-/.test(check.id)).every(check => check.status === "passed")).toBe(true);
  });

  it("adds no product checks while product support is off", async () => {
    const results = await doctor(root);
    expect(results.some(check => check.id.startsWith("product-"))).toBe(false);
  });

  it("reports Kindi readiness and probes through DSH without Ollama metadata", async () => {
    config({ providers: { author: { provider: "deepseek", model: "bonsai2-9b", dsh: {
      backend: "kindi", version: "0.2.2-alpha.3", baseURL: "http://127.0.0.1:8093/v1",
      contextWindow: 24576, maxTokens: 8192,
    } }, timeoutMs: 3600000 } });
    vi.mocked(fetch).mockImplementation(async () => new Response(JSON.stringify({ ok: true, model: "bonsai2-9b", ctx: 24576 })));
    run.mockImplementation(async request => {
      if (request.args.includes("@deepseek-ai/dsh@0.2.2-alpha.3")) {
        if (request.args.includes("--version")) return { ...success, stdout: "0.2.2-alpha.3" };
        expect(request.timeoutMs).toBeGreaterThan(180000);
        return { ...success, stdout: [
          { type: "session", sessionId: "kindi-probe" },
          { type: "final", sessionId: "kindi-probe", reason: { kind: "completed" }, text: JSON.stringify(authorProbe) },
        ].map(event => JSON.stringify(event)).join("\n") };
      }
      return fakeProcess(request);
    });
    const results = await doctor(root);
    expect(results.find(check => check.id === "kindi-server")).toMatchObject({ status: "passed", required: true, reason: expect.stringContaining("Kindi reachable") });
    expect(results.find(check => check.id === "deepseek-local")).toMatchObject({ status: "passed", reason: expect.stringContaining("Kindi /health reports ctx=24576") });
    expect(results.find(check => check.id === "deepseek-model-1")).toMatchObject({ status: "passed" });
    expect(results.some(check => check.id === "ollama-server")).toBe(false);
    expect(vi.mocked(fetch).mock.calls.every(([url]) => new URL(String(url)).pathname === "/health")).toBe(true);
  });

  it("reports Claude configuration and setup when its default reviewer is disabled", async () => {
    const before = loadConfig(root);
    const results = await doctor(root);
    expect(results.find(check => check.id === "claude-configuration")).toMatchObject({
      required: false,
      status: "unverified",
      reason: expect.stringContaining("providers.review"),
    });
    for (const id of ["claude-cli", "claude-auth"])
      expect(results.find(check => check.id === id)).toMatchObject({ required: false, status: "passed" });
    expect(results.find(check => check.id === "claude-probe")).toMatchObject({
      required: false, status: "unverified", reason: expect.stringContaining("no active role"),
    });
    expect(probes()).toHaveLength(1);
    expect(probes().every(probe => probe.command === "codex")).toBe(true);
    expect(loadConfig(root)).toEqual(before);
  });

  it("reports effective Claude configs from shared, local and station overrides", async () => {
    config({ providers: { review: { provider: "claude", model: "shared-review" } } });
    writeFileSync(path.join(root, "kitchen.config.local.json"), JSON.stringify({
      providers: { review: { model: "local-review", executable: "local-claude" } },
      stations: { spec: { author: { provider: "claude", model: "spec-author", executable: "station-claude" } } },
    }));
    const results = await doctor(root);
    const configuration = results.find(check => check.id === "claude-configuration");
    expect(configuration).toMatchObject({ required: true, status: "passed" });
    for (const value of ["kitchen.config.json", "kitchen.config.local.json", "providers.review", "local-review", "local-claude", "stations.spec.author", "spec-author", "station-claude"])
      expect(configuration?.reason).toContain(value);
    expect(configuration?.reason).not.toContain("shared-review");
    const auth = run.mock.calls.map(([request]) => request).filter(request => request.args.includes("auth"));
    expect(auth.map(request => request.command)).toEqual(expect.arrayContaining(["local-claude", "station-claude"]));
    expect(probes().some(probe => probe.command === "local-claude")).toBe(false);
    expect(probes().some(probe => probe.command === "station-claude")).toBe(true);
  });

  it("keeps an unselected or unavailable Claude installation optional without model requests", async () => {
    config({ providers: { author: { provider: "codex" }, review: { provider: "codex" } } });
    run.mockImplementation(async request => request.command === "claude"
      ? { ...success, code: 1, stderr: "not installed" } : fakeProcess(request));
    const results = await doctor(root);
    for (const id of ["claude-configuration", "claude-cli", "claude-auth", "claude-probe"])
      expect(results.find(check => check.id === id)).toMatchObject({ required: false, status: "unverified" });
    expect(probes().every(probe => probe.command !== "claude")).toBe(true);
    expect(results.filter(check => check.required).every(check => check.status === "passed")).toBe(true);
  });

  it.each([false, true])("requires Claude authentication only for active roles (active=%s)", async active => {
    config({ providers: { author: { provider: active ? "claude" : "codex" }, review: { provider: "claude" } } });
    run.mockImplementation(async request => request.command === "claude" && request.args.includes("auth")
      ? { ...success, stdout: '{"loggedIn":false}' } : fakeProcess(request));
    const results = await doctor(root);
    expect(results.find(check => check.id === "claude-auth")).toMatchObject({
      required: active, status: active ? "failed" : "unverified", reason: expect.stringContaining("auth login"),
    });
    expect(probes().some(probe => probe.command === "claude")).toBe(false);
    if (active)
      expect(results.find(check => check.id === "claude-model-1")).toMatchObject({ required: true, status: "unverified" });
  });

  it("probes each active response contract once without duplicating CLI/auth checks", async () => {
    config({ providers: { author: { provider: "claude" }, review: { provider: "claude" } }, discovery: { enabled: true }, stations: { spec: { reviewEnabled: true }, verify: { reviewEnabled: true } } });
    const results = await doctor(root);
    const schemas = probes().map(p => JSON.parse(p.args[p.args.indexOf("--json-schema") + 1]!));
    expect(schemas).toHaveLength(3);
    expect(schemas.map(s => s.required)).toEqual(expect.arrayContaining([
      expect.arrayContaining(["questions", "files"]), expect.arrayContaining(["findings"]), expect.arrayContaining(["evidence", "unresolved"]),
    ]));
    expect(run.mock.calls.filter(([p]) => p.command === "claude" && p.args.includes("--version"))).toHaveLength(1);
    expect(run.mock.calls.filter(([p]) => p.command === "claude" && p.args.includes("auth"))).toHaveLength(1);
    expect(results.filter(r => r.id.includes("-model-")).every(r => r.status === "passed")).toBe(true);
    expect(results.find(r => r.reason?.includes("contract=discovery"))?.reason).toContain("providers.author");
  });

  it("probes the analysis contract for an opted-in specialist station", async () => {
    config({ providers: { author: { provider: "claude" } }, stations: { verify: { specialistsEnabled: true } } });
    const results = await doctor(root);
    expect(results.find(r => r.reason?.includes("contract=discovery"))).toMatchObject({
      status: "passed", reason: expect.stringContaining("stations.verify.specialistsEnabled"),
    });
  });

  it("probes the file proposal contract for opted-in features", async () => {
    config({ providers: { author: { provider: "claude" } }, stations: {
      "unit-tests": { proposalGroups: { first: [["a.test.ts"], ["b.test.ts"]] } },
      implementation: { proposalGroups: { first: [["a.ts"], ["b.ts"]] } },
    } });
    const results = await doctor(root);
    const checks = results.filter(r => r.reason?.includes("contract=proposal"));
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({ status: "passed", reason: expect.stringContaining("stations.unit-tests.proposalGroups") });
  });

  it("fails author readiness when the provider returns only a valid review", async () => {
    config({ providers: { author: { provider: "claude" }, review: { provider: "codex", executable: "unused-reviewer" } } });
    run.mockImplementation(async p => isProbe(p) ? { ...success, stdout: JSON.stringify({ structured_output: { summary: "Kitchen model probe OK", findings: [] } }) } : fakeProcess(p));
    const results = await doctor(root);
    expect(results.find(r => r.id === "claude-model-1")).toMatchObject({ status: "failed", reason: expect.stringContaining("contract=author") });
    expect(run.mock.calls.some(([p]) => p.command === "unused-reviewer")).toBe(false);
  });

  it("shows DSH and local DeepSeek setup checks before the provider is selected", async () => {
    const results = await doctor(root);
    for (const id of [
      "deepseek-configuration",
      "dsh-cli",
      "deepseek-node",
      "ollama-server",
      "deepseek-local",
      "deepseek-probe",
    ]) {
      expect(
        results.find((r) => r.id === id),
        id,
      ).toMatchObject({ required: false });
    }
    expect(
      results.find((r) => r.id === "deepseek-configuration"),
    ).toMatchObject({
      status: "unverified",
      reason: expect.stringContaining("kitchen.config.local.json"),
    });
    expect(results.find((r) => r.id === "ollama-server")?.reason).toContain(
      "127.0.0.1:11434",
    );
    expect(results.find((r) => r.id === "deepseek-local")?.status).toBe(
      "unverified",
    );
    expect(
      run.mock.calls.some(([request]) => request.args.includes("--profile")),
    ).toBe(false);
    expect(existsSync(path.join(root, "kitchen.config.local.json"))).toBe(
      false,
    );
  });

  it("shows installed local DeepSeek models without generating or changing providers", async () => {
    vi.mocked(fetch).mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            models: [{ name: "deepseek-r1:8b", digest: "a".repeat(64) }],
          }),
        ),
    );
    const results = await doctor(root);
    expect(results.find((r) => r.id === "ollama-server")).toMatchObject({
      required: false,
      status: "passed",
    });
    expect(results.find((r) => r.id === "deepseek-local")).toMatchObject({
      required: false,
      status: "unverified",
      reason: expect.stringContaining("deepseek-r1:8b"),
    });
    expect(results.find((r) => r.id === "deepseek-probe")?.status).toBe(
      "unverified",
    );
    expect(
      run.mock.calls.some(([request]) => request.args.includes("--profile")),
    ).toBe(false);
    expect(loadConfig(root).providers.author.provider).toBe("codex");
  });

  it("reports a missing configured local model separately and skips its generation probe", async () => {
    config({
      providers: {
        author: {
          provider: "deepseek",
          model: "missing-local",
          dsh: {
            version: "0.2.2-alpha.3",
            baseURL: "http://127.0.0.1:11434/v1",
            contextWindow: 8192,
            maxTokens: 2048,
          },
        },
      },
    });
    vi.mocked(fetch).mockImplementation(
      async () => new Response(JSON.stringify({ models: [] })),
    );
    run.mockImplementation(async (options) =>
      options.args.includes("@deepseek-ai/dsh@0.2.2-alpha.3")
        ? { ...success, stdout: "0.2.2-alpha.3\n" }
        : fakeProcess(options),
    );
    const results = await doctor(root);
    expect(
      results.find((r) => r.id === "deepseek-configuration"),
    ).toMatchObject({ required: true, status: "passed" });
    expect(results.find((r) => r.id === "ollama-server")).toMatchObject({
      required: true,
      status: "passed",
    });
    expect(results.find((r) => r.id === "deepseek-local")).toMatchObject({
      required: true,
      status: "failed",
      reason: expect.stringContaining("missing-local"),
    });
    expect(results.find((r) => r.id === "deepseek-model-1")).toMatchObject({
      required: true,
      status: "unverified",
      reason: expect.stringContaining("deepseek-local"),
    });
    expect(
      run.mock.calls.some(([request]) => request.args.includes("--profile")),
    ).toBe(false);
  });
  it("checks a pinned local DSH runtime and schema probe without requiring hosted login", async () => {
    const digest = `sha256:${"a".repeat(64)}`;
    config({
      providers: {
        author: {
          provider: "deepseek",
          model: "kitchen-deepseek-r1:8b",
          dsh: {
            version: "0.2.2-alpha.3",
            baseURL: "http://127.0.0.1:11434/v1",
            contextWindow: 8192,
            maxTokens: 2048,
            expectedModelDigest: digest,
          },
        },
      },
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            models: [{ name: "kitchen-deepseek-r1:8b", digest }],
          }),
        ),
    );
    run.mockImplementation(async (options) => {
      if (options.args.includes("@deepseek-ai/dsh@0.2.2-alpha.3")) {
        if (options.args.includes("--version"))
          return { ...success, stdout: "0.2.2-alpha.3\n" };
        expect(options.timeoutMs).toBeGreaterThan(170000);
        const stdout = [
          { type: "session", sessionId: "local-probe" },
          {
            type: "final",
            sessionId: "local-probe",
            reason: { kind: "completed" },
            text: JSON.stringify(authorProbe),
          },
        ]
          .map((e) => JSON.stringify(e))
          .join("\n");
        return { ...success, stdout };
      }
      return fakeProcess(options);
    });
    try {
      const progress: string[] = [];
      const results = await doctor(root, {
        onProgress: (message) => progress.push(message),
      });
      expect(results.find((r) => r.id === "dsh-cli")?.status).toBe("passed");
      expect(results.find((r) => r.id === "deepseek-model-1")?.status).toBe(
        "passed",
      );
      expect(results.some((r) => r.id === "deepseek-auth")).toBe(false);
      expect(results.find((r) => r.id === "ollama-server")).toMatchObject({
        required: true,
        status: "passed",
      });
      expect(results.find((r) => r.id === "deepseek-local")).toMatchObject({
        required: true,
        status: "passed",
        reason: expect.stringContaining(digest),
      });
      expect(results.find(check => check.id === "claude-auth")).toMatchObject({ required: false });
      expect(run.mock.calls.some(([request]) => request.args.includes("login"))).toBe(false);
      expect(probes().some(request => request.args.includes("--json-schema"))).toBe(false);
      expect(progress.join(" ")).toContain("local Ollama request");
    } finally {
      fetchSpy.mockRestore();
    }
  });
  it("does not require pnpm in a project using another runtime", async () => {
    writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ packageManager: "npm@10.0.0" }),
    );
    const results = await doctor(root);
    expect(results.some((result) => result.id === "pnpm")).toBe(false);
    expect(run.mock.calls.some(([options]) => options.command === "pnpm")).toBe(
      false,
    );
  });
  it("checks pnpm availability without requiring a nonexistent version pin", async () => {
    writeFileSync(path.join(root, "package.json"), "{}");
    config({
      profiles: {
        types: {
          kind: "command",
          command: "pnpm",
          args: ["check"],
          parser: "exit-code",
          timeoutMs: 1000,
        },
      },
    });
    expect(
      (await doctor(root)).find((result) => result.id === "pnpm")?.status,
    ).toBe("passed");
  });
  it("checks and probes the replacement desktop runtime without rewriting config", async () => {
    const bin = path.join(root, "OpenAI", "Codex", "bin");
    const missing = path.join(bin, "0000000000000000", "codex.exe");
    const installed = path.join(bin, "1111111111111111", "codex.exe");
    mkdirSync(path.dirname(installed), { recursive: true });
    writeFileSync(installed, "fixture");
    config({
      providers: { author: { provider: "codex", executable: missing } },
    });
    const results = await doctor(root);
    expect(results.find((result) => result.id === "codex-cli")).toMatchObject({
      status: "passed",
      reason: `${installed}: Available`,
    });
    expect(probes()[0]?.command).toBe(installed);
    expect(
      run.mock.calls.some(
        ([request]) =>
          request.command === installed &&
          request.args.join(" ") === "login status",
      ),
    ).toBe(true);
    expect(loadConfig(root).providers.author.executable).toBe(missing);
  });
  it("checks disabled Claude setup without probing models or invoking the unused publish author", async () => {
    config({
      providers: {
        review: { provider: "claude", executable: "unused-reviewer" },
      },
      stations: {
        spec: {
          review: { provider: "claude", executable: "unused-spec-reviewer" },
        },
        plan: {
          reviewEnabled: false,
          review: { provider: "claude", executable: "unused-plan-reviewer" },
        },
        publish: {
          author: { provider: "claude", executable: "unused-publish-author" },
        },
      },
    });
    const results = await doctor(root);
    expect(probes()).toHaveLength(1);
    for (const executable of ["unused-reviewer", "unused-spec-reviewer", "unused-plan-reviewer"])
      expect(results.find(check => check.reason?.startsWith(`${executable}:`))).toMatchObject({ required: false });
    expect(run.mock.calls.some(([request]) => request.command === "unused-publish-author")).toBe(false);
    expect(results.find(check => check.id === "claude-configuration")?.reason).toContain("stations.publish.author (inactive");
  });
  it.each(stationOrder)(
    "probes an opted-in %s reviewer without requiring the unused default",
    async (station) => {
      config({
        providers: {
          review: { provider: "claude", executable: "unused-reviewer" },
        },
        stations: {
          [station]: {
            reviewEnabled: true,
            review: { provider: "claude", model: "station-review" },
          },
        },
      });
      const results = await doctor(root);
      expect(probes()).toHaveLength(2);
      expect(probes()[1]?.args).toContain("station-review");
      expect(
        results.find((result) => result.id === "claude-model-2")?.reason,
      ).toContain(`stations.${station}.review`);
      expect(results.find(check => check.reason?.startsWith("unused-reviewer:"))).toMatchObject({ required: false });
      expect(probes().some(request => request.command === "unused-reviewer")).toBe(false);
    },
  );
  it("probes and identifies distinct Windows sandbox selections", async () => {
    config({
      providers: {
        author: {
          provider: "codex",
          model: "same",
          windowsSandbox: "unelevated",
        },
        review: {
          provider: "codex",
          model: "same",
          windowsSandbox: "elevated",
        },
      },
      stations: { spec: { reviewEnabled: true } },
    });
    const results = await doctor(root);
    expect(probes()).toHaveLength(2);
    expect(probes()[0]?.args).toContain('windows.sandbox="unelevated"');
    expect(probes()[1]?.args).toContain('windows.sandbox="elevated"');
    expect(
      results.find((result) => result.id === "codex-model-1")?.reason,
    ).toContain("windowsSandbox=unelevated");
  });
  it("checks explicit default models and distinct station overrides once per provider/model/executable", async () => {
    config({
      providers: {
        author: {
          provider: "codex",
          model: "author-model",
          executable: "C:/CLIs with spaces/codex.cmd",
        },
        review: { provider: "claude", model: "review-model" },
      },
      stations: {
        spec: {
          reviewEnabled: true,
          author: {
            provider: "codex",
            model: "author-model",
            executable: "C:/CLIs with spaces/codex.cmd",
          },
        },
        plan: {
          reviewEnabled: true,
          review: { provider: "claude", model: "station-model" },
        },
      },
    });
    const results = await doctor(root);
    expect(probes()).toHaveLength(3);
    expect(probes().map((p) => p.args[p.args.indexOf("--model") + 1])).toEqual([
      "author-model",
      "review-model",
      "station-model",
    ]);
    expect(probes()[0]!.command).toBe("C:/CLIs with spaces/codex.cmd");
    const checks = results.filter((r) => r.id.includes("-model-"));
    expect(checks).toHaveLength(3);
    expect(checks.every((r) => r.required && r.status === "passed")).toBe(true);
    expect(checks[0]!.reason).toContain("author-model");
    expect(checks[2]!.reason).toContain("stations.plan.review");
    expect(
      run.mock.calls.some(
        ([p]) =>
          p.command === "C:/CLIs with spaces/codex.cmd" &&
          p.args.join(" ") === "login status",
      ),
    ).toBe(true);
  });

  it("probes inherited CLI defaults without inventing a model override", async () => {
    const results = await doctor(root);
    expect(probes()).toHaveLength(1);
    expect(probes().every((p) => !p.args.includes("--model"))).toBe(true);
    expect(
      results
        .filter((r) => r.id.includes("-model-"))
        .every((r) => r.reason?.includes("CLI default")),
    ).toBe(true);
  });

  it("probes intent author overrides and ignores unused intent reviewers", async () => {
    config({
      stations: {
        intent: {
          author: { provider: "codex", model: "intent-author" },
          review: { provider: "claude", model: "unused-intent-review" },
        },
      },
    });
    const results = await doctor(root);
    expect(probes()).toHaveLength(2);
    expect(probes().some((probe) => probe.args.includes("intent-author"))).toBe(
      true,
    );
    expect(
      probes().some((probe) => probe.args.includes("unused-intent-review")),
    ).toBe(false);
    expect(
      results.some((result) =>
        result.reason?.includes("stations.intent.author"),
      ),
    ).toBe(true);
    expect(
      results.some((result) =>
        result.id.includes("-model-") && result.reason?.includes("stations.intent.review"),
      ),
    ).toBe(false);
  });

  it("isolates probes from repository instructions and retains local evidence", async () => {
    config({ stations: { spec: { reviewEnabled: true } } });
    const results = await doctor(root);
    expect(probes()).toHaveLength(2);
    for (const p of probes()) {
      expect(p.cwd).not.toBe(root);
      expect(path.relative(root, p.cwd).startsWith("..")).toBe(true);
      expect(p.input).toContain("Kitchen model probe OK");
      expect(p.timeoutMs).toBeLessThanOrEqual(60000);
      if (p.args[0] === "exec") {
        expect(p.args).toContain("read-only");
        expect(p.args).toContain("--ephemeral");
        expect(p.args).toContain("--skip-git-repo-check");
      } else expect(p.args[p.args.indexOf("--tools") + 1]).toBe("");
    }
    for (const check of results.filter((r) => r.id.includes("-model-"))) {
      expect(existsSync(check.evidence!)).toBe(true);
    }
  });

  it("fails on Codex stdout errors even when login succeeds, preferring the rejection over cache warnings", async () => {
    run.mockImplementation(async (p) =>
      p.command === "codex" && isProbe(p)
        ? {
            ...success,
            code: 1,
            stderr: "Model cache warning",
            stdout: JSON.stringify({
              type: "turn.failed",
              error: {
                message: JSON.stringify({
                  status: 400,
                  error: { message: rejection },
                }),
              },
            }),
          }
        : fakeProcess(p),
    );
    const results = await doctor(root);
    expect(results.find((r) => r.id === "codex-auth")?.status).toBe("passed");
    expect(results.find((r) => r.id === "codex-model-1")).toMatchObject({
      required: true,
      status: "failed",
      reason: expect.stringContaining(rejection),
    });
  });

  it.each(["timedOut", "cancelled"] as const)(
    "reports %s instead of model readiness",
    async (flag) => {
      const controller = new AbortController();
      run.mockImplementation(async (p) =>
        isProbe(p) ? { ...success, code: -1, [flag]: true } : fakeProcess(p),
      );
      const results = await doctor(root, { signal: controller.signal });
      expect(results.find((r) => r.id === "codex-model-1")).toMatchObject({
        status: "failed",
        reason: expect.stringMatching(
          flag === "timedOut" ? /timed out/ : /cancelled/,
        ),
      });
      expect(probes().every((p) => p.signal === controller.signal)).toBe(true);
    },
  );

  it.each(["invalid JSON", "wrong response", "provider error"])(
    "rejects %s despite exit code zero",
    async (failure) => {
      config({ stations: { spec: { reviewEnabled: true } } });
      run.mockImplementation(async (p) => {
        if (!isProbe(p)) return fakeProcess(p);
        const index = p.args.indexOf("--output-last-message");
        const raw =
          failure === "invalid JSON"
            ? "not json"
            : JSON.stringify({ summary: "Something else", findings: [] });
        if (index >= 0) {
          writeFileSync(p.args[index + 1]!, raw);
          return { ...success };
        }
        return {
          ...success,
          stdout:
            failure === "provider error"
              ? JSON.stringify({
                  is_error: true,
                  result: "Model access denied",
                })
              : raw,
        };
      });
      const results = await doctor(root);
      expect(results.find((r) => r.id === "claude-model-2")?.status).toBe(
        "failed",
      );
      if (failure !== "provider error")
        expect(results.find((r) => r.id === "codex-model-1")?.status).toBe(
          "failed",
        );
      else
        expect(
          results.find((r) => r.id === "claude-model-2")?.reason,
        ).toContain("Model access denied");
    },
  );

  it("skips requests after failed authentication and marks readiness unverified", async () => {
    run.mockImplementation(async (p) =>
      p.command === "codex" && p.args.join(" ") === "login status"
        ? { ...success, code: 1 }
        : fakeProcess(p),
    );
    const results = await doctor(root);
    expect(probes()).toHaveLength(0);
    expect(results.find((r) => r.id === "codex-model-1")).toMatchObject({
      required: true,
      status: "unverified",
      reason: expect.stringMatching(/codex-auth/),
    });
  });

  it("rejects empty model configuration before launching a CLI", async () => {
    config({ providers: { author: { provider: "codex", model: " " } } });
    expect(() => loadConfig(root)).toThrow(/provider configuration/i);
    await expect(doctor(root)).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
  });

  it("surfaces stdout-only rejections during station execution too", async () => {
    run.mockResolvedValue({
      ...success,
      code: 1,
      stdout: JSON.stringify({ type: "error", message: rejection }),
    });
    const runDir = path.join(root, "station-run");
    await expect(
      hostedProvider({
        station: "intent",
        role: "author",
        prompt: "Request",
        cwd: root,
        runDir,
        config: { provider: "codex" },
        timeoutMs: 1000,
      }),
    ).rejects.toThrow(rejection);
    expect(
      readFileSync(path.join(runDir, "author-process.json"), "utf8"),
    ).toContain("not supported");
  });
});
