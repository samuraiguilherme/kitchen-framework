import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runProcess } from "../src/process.ts";
import { DecisionStore, foldDecisions } from "../src/product-decisions.ts";
import { generalizeDecision, promoteDecision, retractDecision } from "../src/product-commands.ts";
import { validatePolicy } from "../src/product-authority.ts";
import type { DecisionEntry } from "../src/product-types.ts";

const bin = fileURLToPath(new URL("../bin/kitchen.mjs", import.meta.url));
const cli = (cwd: string, args: string[]) => runProcess({
  command: process.execPath, args: [bin, ...args], cwd, timeoutMs: 30000,
  env: { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --disable-warning=DEP0205`.trim() },
});
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();

function repository() {
  const root = mkdtempSync(path.join(tmpdir(), "kitchen-product-cli-"));
  git(root, "init", "--initial-branch=main");
  git(root, "config", "user.name", "Test");
  git(root, "config", "user.email", "test@example.test");
  git(root, "commit", "--allow-empty", "-m", "baseline");
  return root;
}
const human = (overrides: Partial<DecisionEntry> = {}): Omit<DecisionEntry, "seq" | "id"> => ({
  idempotencyKey: "h1", op: "add", kind: "human", scope: "feature", appliesTo: { topics: ["copy"], global: false },
  feature: "answer", station: "spec", topic: "copy", subject: "tone", answer: "Use a friendly tone.",
  claims: [], derivedFrom: [], actor: "chef", at: "t", ...overrides,
});

describe("product CLI", () => {
  it("scaffolds a valid brief with init --product and product init, preserving edits", async () => {
    const root = repository();
    const init = await cli(root, ["init", "--product"]);
    expect(init.code, init.stderr).toBe(0);
    expect(init.stdout).toContain("Created/updated: docs/product/policy.json");
    validatePolicy(JSON.parse(readFileSync(path.join(root, "docs/product/policy.json"), "utf8")));
    for (const name of ["vision.md", "personas.md", "rules.md", "quality.md", "scope.md", "decisions.md"])
      expect(existsSync(path.join(root, "docs/product", name))).toBe(true);
    const again = await cli(root, ["product", "init"]);
    expect(again.code, again.stderr).toBe(0);
    expect(again.stdout).toContain("Preserved: docs/product/vision.md");
  });

  it("lists, generalizes, retracts and promotes decisions", async () => {
    const root = repository();
    const store = new DecisionStore(root);
    await store.append(human());
    await store.append(human({ idempotencyKey: "a1", kind: "agent", answer: "Agent idea." }));
    const listed = await cli(root, ["product", "decisions", "--json"]);
    expect(listed.code, listed.stderr).toBe(0);
    expect(JSON.parse(listed.stdout).map((d: { entry: DecisionEntry }) => d.entry.id)).toEqual(["LD-1", "LD-2"]);
    await expect(generalizeDecision(root, "LD-2", { actor: "chef", topics: ["copy"], global: false })).rejects.toThrow(/agent decision/);
    await expect(generalizeDecision(root, "LD-1", { actor: "chef", topics: [], global: false })).rejects.toThrow(/explicit scope/);
    await expect(generalizeDecision(root, "LD-1", { topics: ["copy"], global: false })).rejects.toThrow(/--actor/);
    const generalized = await cli(root, ["product", "generalize", "LD-1", "--actor", "chef", "--topics", "copy"]);
    expect(generalized.code, generalized.stderr).toBe(0);
    expect(foldDecisions(store.entries()).get("LD-1")).toMatchObject({ scope: "product", appliesTo: { topics: ["copy"], global: false } });
    // Retrying the same command adds no second store entry.
    await cli(root, ["product", "generalize", "LD-1", "--actor", "chef", "--topics", "copy"]);
    expect(store.entries()).toHaveLength(3);
    const promoted = promoteDecision(root, "LD-1", { actor: "chef" });
    expect(promoted.line).toMatch(/^- PD-1: Use a friendly tone\. \(from LD-1, topic copy/);
    expect(() => promoteDecision(root, "LD-1", { actor: "chef" })).toThrow(/already promoted/);
    expect(() => promoteDecision(root, "LD-2", { actor: "chef" })).toThrow(/agent decision/);
    await retractDecision(root, "LD-2", { actor: "chef", reason: "wrong" });
    expect(foldDecisions(store.entries()).get("LD-2")?.status).toBe("retracted");
    const unknown = await cli(root, ["product", "retract", "LD-9", "--actor", "chef"]);
    expect(unknown.code).not.toBe(0);
    expect(unknown.stderr).toMatch(/Unknown decision LD-9/);
  });

  it("explains an unstarted feature instead of a raw ENOENT, leaving no directories", async () => {
    const root = repository();
    expect((await cli(root, ["init"])).code).toBe(0);
    for (const args of [
      ["product", "adopt", "ui-enhancement", "--ref", "HEAD", "--actor", "Gui"],
      ["product", "ask", "ui-enhancement", "intent"],
      ["status", "ui-enhancement"],
    ]) {
      const result = await cli(root, args);
      expect(result.code, args.join(" ")).not.toBe(0);
      expect(result.stderr).toContain("Feature ui-enhancement has not been started in this project. Run kitchen start ui-enhancement");
      expect(result.stderr).not.toMatch(/ENOENT/);
    }
    expect(existsSync(path.join(root, ".kitchen/features/ui-enhancement"))).toBe(false);
  });

  it("evaluates without --live and reports agreement with no shadow data", async () => {
    const root = repository();
    expect((await cli(root, ["init", "--product"])).code).toBe(0);
    git(root, "add", ".");
    git(root, "commit", "-m", "brief");
    const evaluated = await cli(root, ["evaluate", "product-answer"]);
    expect(evaluated.code, evaluated.stderr).toBe(0);
    expect(JSON.parse(evaluated.stdout)).toMatchObject({ kind: "product-answer", measured: false, eligible: false, coverage: { labeled: 12 } });
    const station = await cli(root, ["evaluate", "product-acceptance", "--station", "spec"]);
    expect(JSON.parse(station.stdout)).toMatchObject({ station: "spec", measured: false });
    const bad = await cli(root, ["evaluate", "product-acceptance", "--station", "deploy"]);
    expect(bad.code).not.toBe(0);
    expect(bad.stderr).toMatch(/valid station/);
    const agreement = await cli(root, ["product", "agreement"]);
    expect(agreement.code, agreement.stderr).toBe(0);
    expect(agreement.stdout).toContain("Shadow verdicts across 0 feature(s)");
    expect(agreement.stdout).toContain("Agreement: n/a.");
  });

  it("autopilot and eligibility refuse features that are not product-active", async () => {
    const root = repository();
    expect((await cli(root, ["init"])).code).toBe(0);
    const started = await cli(root, ["start", "plain", "--request", "Return 42."]);
    expect(started.code, started.stderr).toBe(0);
    const pilot = await cli(root, ["autopilot", "plain"]);
    expect(pilot.code).not.toBe(0);
    expect(pilot.stderr).toMatch(/Autopilot needs a product-active feature/);
    const eligibility = await cli(root, ["product", "eligibility", "plain"]);
    expect(eligibility.code).not.toBe(0);
    expect(eligibility.stderr).toMatch(/not product-active/);
    const missing = await cli(root, ["autopilot", "nope"]);
    expect(missing.stderr).toMatch(/has not been started/);
  });

  it("explains an unknown product subcommand", async () => {
    const root = repository();
    const result = await cli(root, ["product", "frobnicate"]);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/Unknown product command/);
  });
});
