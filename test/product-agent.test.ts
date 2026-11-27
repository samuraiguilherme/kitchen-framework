import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { extractDecisions, sourceResolver, type ProductContext } from "../src/product-agent.ts";
import { loadConfig } from "../src/config.ts";
import type { ExtractedDecision } from "../src/product-types.ts";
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
