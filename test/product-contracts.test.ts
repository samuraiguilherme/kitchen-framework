import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  assertIsolated,
  authorSchemaForStation,
  contractFor,
  discoverySchema,
  productSchemas,
  reviewSchema,
  validateProductOutput,
} from "../src/providers.ts";
import type { RoleConfig } from "../src/types.ts";

const claude: RoleConfig = { provider: "claude" };
const claim = {
  id: "c1", kind: "intent", text: "The answer is 42.", derivation: "direct",
  quotes: [{ source: "brief", path: "docs/product/vision.md", decisionId: null, startLine: 3, endLine: 3, text: "always returns 42" }],
  premises: [], reasoning: null, reversible: null,
};

describe("provider contracts", () => {
  it("selects one contract per request kind", () => {
    expect(contractFor({ kind: "product-answer", role: "author", station: "spec", config: claude }).schema)
      .toBe(productSchemas["product-answer"]);
    expect(contractFor({ kind: "product-support", role: "review", station: "spec", config: claude }).schema)
      .toBe(productSchemas["product-support"]);
    expect(contractFor({ kind: "specialist", role: "author", station: "spec", config: claude }).schema).toBe(discoverySchema);
    expect(contractFor({ role: "review", station: "spec", config: claude }).schema).toBe(reviewSchema);
    expect(contractFor({ role: "author", station: "spec", config: claude }).schema)
      .toEqual(authorSchemaForStation("spec", "claude"));
    expect(contractFor({ role: "author", station: "spec", config: claude }, true).schema)
      .toEqual(authorSchemaForStation(undefined, "claude"));
  });

  it("validates product answers and drops hosted nulls", () => {
    const output = validateProductOutput("product-answer", {
      answers: [{
        questionKey: "q", topic: "answers", subject: "value",
        appliesTo: { topics: ["answers"], stations: [], global: false },
        claims: [claim], conflicts: [], escalate: false, reason: "brief", confidence: "high",
      }],
    }) as { answers: Array<{ claims: Array<Record<string, unknown>> }> };
    const parsed = output.answers[0]!.claims[0]!;
    expect(parsed.reasoning).toBeUndefined();
    expect((parsed.quotes as Array<Record<string, unknown>>)[0]!.decisionId).toBeUndefined();
    expect(() => validateProductOutput("product-answer", { answers: [{ questionKey: "q" }] })).toThrow(/Invalid product-answer/);
    expect(() => validateProductOutput("product-compliance", { verdict: "fine", refs: [], reason: "" })).toThrow();
  });

  it("validates compact assessment evidence and per-case verifier results", () => {
    const quote = { source: "brief", path: "docs/product/vision.md", decisionId: null, startLine: 3, endLine: 3, text: "always returns 42" };
    const assessment = validateProductOutput("product-assess", {
      evidence: [{ id: "e1", quote }],
      assessments: [{
        ref: "d1", topic: "answers", subject: "value", appliesTo: { topics: ["answers"], stations: [], global: false },
        claims: [{ id: "c1", kind: "intent", text: "The answer is 42.", derivation: "direct", quoteRefs: ["e1"], premises: [], reasoning: null, reversible: null }],
        conflicts: [],
      }],
    }) as { evidence: Array<{ quote: Record<string, unknown> }>; assessments: Array<{ claims: Array<Record<string, unknown>> }> };
    expect(assessment.evidence[0]!.quote.decisionId).toBeUndefined();
    expect(assessment.assessments[0]!.claims[0]!.quoteRefs).toEqual(["e1"]);
    expect(validateProductOutput("product-support", { cases: [{
      caseId: "case-1", claims: [{ id: "case-1::c1", verdict: "entailed", reason: "" }], coverage: "complete", reason: "",
    }] })).toBeTruthy();
    expect(validateProductOutput("product-compliance", { cases: [{
      caseId: "case-1", verdict: "compliant", refs: [], reason: "",
    }] })).toBeTruthy();
    expect(() => validateProductOutput("product-support", { claims: [], coverage: "complete", reason: "" })).toThrow();
    expect(() => validateProductOutput("product-compliance", { verdict: "compliant", refs: [], reason: "" })).toThrow();
  });

  it("validation is idempotent: the provider wrapper re-validates output whose nulls were dropped", () => {
    const hosted = {
      answers: [{
        questionKey: "q", topic: "answers", subject: "value",
        appliesTo: { topics: ["answers"], stations: [], global: false },
        claims: [claim], conflicts: [], escalate: false, reason: "brief", confidence: "high",
      }],
    };
    const once = validateProductOutput("product-answer", hosted);
    expect(validateProductOutput("product-answer", once)).toEqual(once);
    // The same contract validates both inside the attempt and in cliProvider.
    const contract = contractFor({ kind: "product-answer", role: "author", station: "spec", config: claude });
    expect(contract.validate(contract.validate(hosted))).toEqual(once);
    // Required non-nullable keys are still enforced.
    expect(() => validateProductOutput("product-answer", { answers: [{ ...hosted.answers[0], claims: [{ ...claim, text: undefined }] }] }))
      .toThrow(/text/);
  });

  it("every product schema is hosted-compatible: closed objects, all keys required, no root anyOf", () => {
    const visit = (schema: Record<string, unknown>) => {
      expect(schema.anyOf).toBeUndefined();
      if (schema.type === "object") {
        expect(schema.additionalProperties).toBe(false);
        expect(schema.required).toEqual(Object.keys(schema.properties as object));
        for (const value of Object.values(schema.properties as Record<string, Record<string, unknown>>)) visit(value);
      }
      if (schema.items) visit(schema.items as Record<string, unknown>);
    };
    for (const schema of Object.values(productSchemas)) visit(schema as unknown as Record<string, unknown>);
  });

  it("enforces isolation: tool-free, no session, empty scratch directory", () => {
    const empty = mkdtempSync(path.join(tmpdir(), "kitchen-isolated-"));
    assertIsolated({ isolated: true, noTools: true, cwd: empty });
    expect(() => assertIsolated({ isolated: true, cwd: empty })).toThrow(/tool-free/);
    expect(() => assertIsolated({ isolated: true, noTools: true, cwd: empty, session: { home: empty } }))
      .toThrow(/sessions/);
    writeFileSync(path.join(empty, "CLAUDE.md"), "instructions");
    expect(() => assertIsolated({ isolated: true, noTools: true, cwd: empty })).toThrow(/scratch/);
    assertIsolated({ cwd: empty });
  });
});
