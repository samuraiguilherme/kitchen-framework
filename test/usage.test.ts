import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { claudeEnvelope, parseProviderOutput } from "../src/providers.ts";
import { providerProgress } from "../src/provider-progress.ts";
import { readUsage, renderUsage } from "../src/usage.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const fixture = () => { const root = mkdtempSync(path.join(tmpdir(), "kitchen-usage-")); roots.push(root); return root; };

// Shape of `claude -p --output-format stream-json --verbose` with --json-schema.
const stream = [
  { type: "system", subtype: "init", session_id: "s1" },
  { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Glob", input: {} }, { type: "tool_use", id: "t2", name: "Read", input: {} }] } },
  { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1" }, { type: "tool_result", tool_use_id: "t2" }] } },
  { type: "assistant", message: { content: [{ type: "tool_use", id: "t3", name: "StructuredOutput", input: { answer: "ok" } }] } },
  { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t3" }] } },
  { type: "result", subtype: "success", is_error: false, num_turns: 3, total_cost_usd: 0.25, stop_reason: "tool_use",
    usage: { input_tokens: 2, cache_creation_input_tokens: 100, cache_read_input_tokens: 400, output_tokens: 50 },
    structured_output: { answer: "ok" } },
  { type: "system", subtype: "task_summary" },
].map((event) => JSON.stringify(event)).join("\n") + "\n";

describe("Claude stream-json evidence", () => {
  it("reads the result envelope from stream-json and from a single json envelope", () => {
    expect(claudeEnvelope(stream)).toMatchObject({ type: "result", num_turns: 3, total_cost_usd: 0.25 });
    expect(parseProviderOutput("claude", stream)).toEqual({ answer: "ok" });
    expect(parseProviderOutput("claude", JSON.stringify({ structured_output: { answer: "legacy" }, is_error: false }))).toEqual({ answer: "legacy" });
    expect(claudeEnvelope("not json\n")).toBeUndefined();
    expect(() => parseProviderOutput("claude", "partial")).toThrow(/no result envelope/);
    const capped = JSON.stringify({ type: "result", subtype: "error_max_budget_usd", is_error: true, total_cost_usd: 1.21 });
    expect(() => parseProviderOutput("claude", capped)).toThrow("maxBudgetUsd before answering (error_max_budget_usd, $1.21 spent)");
  });

  it("counts exploration tools, not the structured answer, and records the termination", () => {
    const root = fixture();
    const progress = providerProgress({ station: "plan", role: "review", config: { provider: "claude" }, runDir: root, cwd: root, prompt: "", timeoutMs: 1000 });
    progress.capture("stdout", stream);
    const metrics = progress.metrics();
    expect(metrics.toolCount).toBe(2);
    expect(metrics.spans?.filter((span) => span.kind === "tool").map((span) => [span.name, span.durationMs !== undefined])).toEqual([["Glob", true], ["Read", true]]);
    expect(metrics.terminationReason).toBe("tool_use");
  });
});

describe("usage report", () => {
  it("sums provider cost and tokens per station, call and run", () => {
    const root = fixture();
    const write = (feature: string, run: string, value: unknown) => {
      const file = path.join(root, ".kitchen/features", feature, "runs", run, "metrics.json");
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(value));
    };
    const call = (attempt: string, cost: number, extra: Record<string, unknown> = {}) => ({
      station: "plan", role: "review", provider: "claude", model: "m", attempt, durationMs: 1000, toolCount: 4, turns: 5,
      reportedCostUsd: cost, usage: { input_tokens: 1, cache_creation_input_tokens: 10, cache_read_input_tokens: 20, output_tokens: 3 }, ...extra,
    });
    write("demo", "r1", { station: "plan", runId: "r1", startedAt: "2026-12-01T10:00:00Z", phases: [], promptBytes: [], humanWaitMs: 0,
      providers: [call("author", 1), call("review", 2)] });
    write("demo", "r2", { station: "plan", runId: "r2", startedAt: "2026-12-02T10:00:00Z", phases: [], promptBytes: [], humanWaitMs: 0,
      providers: [call("review", 0.5), call("product-assess-decisions", 0.25, { reportedCostUsd: undefined })] });
    write("other", "r3", { station: "spec", runId: "r3", startedAt: "2026-12-02T11:00:00Z", phases: [], promptBytes: [], humanWaitMs: 0,
      providers: [call("author", 4, { station: "spec" })] });

    const all = readUsage(root);
    expect(all.totals).toMatchObject({ calls: 5, costUsd: 7.5, callsWithoutCost: 1, cacheWriteTokens: 50, turns: 25, toolCount: 20 });
    expect(all.byStation.map((value) => [value.station, value.costUsd])).toEqual([["spec", 4], ["plan", 3.5]]);

    const plan = readUsage(root, { feature: "demo", station: "plan" });
    expect(plan.byCall.map((value) => [value.call, value.costUsd, value.calls])).toEqual([["review", 2.5, 2], ["author", 1, 1], ["product-assess-decisions", 0, 1]]);
    expect(plan.runs.map((value) => [value.runId, value.costUsd])).toEqual([["r1", 3], ["r2", 0.5]]);
    expect(readUsage(root, { since: "2026-12-02" }).totals.calls).toBe(3);
    const text = renderUsage(plan);
    expect(text).toContain("| plan / review | $2.50 | 71% |");
    expect(text).toContain("1 without a reported cost");
    expect(() => readUsage(root, { feature: "missing" })).toThrow(/No saved runs/);
  });
});
