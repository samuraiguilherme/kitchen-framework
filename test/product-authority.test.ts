import { describe, expect, it } from "vitest";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  assertAuthorityUntouched,
  authorityChanges,
  authorityDirectory,
  globToRegExp,
  humanOnlyViolations,
  loadAuthority,
  protectedAuthorityGlobs,
  snapshotAuthority,
  topicWithin,
  validatePolicy,
} from "../src/product-authority.ts";
import { loadConfig } from "../src/config.ts";
import { git } from "./workflow-fixture.ts";
import { samplePolicy, writeBrief } from "./helpers/product-fixture.ts";

function repository(withBrief = true) {
  const root = mkdtempSync(path.join(tmpdir(), "kitchen-authority-"));
  writeFileSync(path.join(root, ".gitignore"), ".kitchen/\nignored/\ndocs/product/*.local\n");
  writeFileSync(path.join(root, "README.md"), "base\n");
  if (withBrief) writeBrief(root);
  git(root, "init", "--initial-branch=main");
  git(root, "config", "user.name", "Kitchen Test");
  git(root, "config", "user.email", "kitchen@example.test");
  git(root, "config", "core.autocrlf", "false");
  git(root, "add", ".");
  git(root, "commit", "-m", "base");
  return { root, base: git(root, "rev-parse", "HEAD"), featureDirectory: path.join(root, ".kitchen/features/answer") };
}

describe("product policy", () => {
  it("accepts the sample policy and rejects structural mistakes", () => {
    expect(validatePolicy(samplePolicy()).topics).toHaveLength(5);
    expect(() => validatePolicy({ ...samplePolicy(), version: 2 })).toThrow(/Invalid/);
    expect(() => validatePolicy(samplePolicy({ topics: [{ id: "a", description: "x", parent: "missing" }] })))
      .toThrow(/unknown parent/);
    expect(() => validatePolicy(samplePolicy({
      topics: [{ id: "a", description: "x", parent: "b" }, { id: "b", description: "y", parent: "a" }],
      humanOnly: [], assumptions: { inference: [], assumable: [] },
    }))).toThrow(/cycle/);
    expect(() => validatePolicy(samplePolicy({
      humanOnly: [{ id: "HO-1", kind: "topic", match: ["nope"], reason: "r" }],
    }))).toThrow(/unknown topic/);
    expect(() => validatePolicy(samplePolicy({
      humanOnly: [{ id: "HO-1", kind: "station", match: ["deploy"], reason: "r" }],
    }))).toThrow(/unknown station/);
    expect(() => validatePolicy({ ...samplePolicy(), approval: { intent: "auto" } })).toThrow(/Invalid/);
  });

  it("matches topics through ancestors and enforces runner rules", () => {
    const policy = samplePolicy();
    expect(topicWithin(policy, "account-deletion", ["accounts"])).toBe(true);
    expect(topicWithin(policy, "accounts", ["account-deletion"])).toBe(false);
    expect(humanOnlyViolations(policy, { topics: ["billing"] }).map((r) => r.id)).toEqual(["HO-1"]);
    expect(humanOnlyViolations(policy, { paths: ["migrations/001.sql"] }).map((r) => r.id)).toEqual(["HO-2"]);
    expect(humanOnlyViolations(policy, { paths: ["packages/a/package.json"] }).map((r) => r.id)).toEqual(["HO-3"]);
    expect(humanOnlyViolations(policy, { paths: ["src/answer.ts"], topics: ["answers"] })).toEqual([]);
  });

  it("translates globs", () => {
    expect(globToRegExp("docs/product/**").test("docs/product/a/b.md")).toBe(true);
    expect(globToRegExp("docs/product/**").test("docs/productx")).toBe(false);
    expect(globToRegExp("**/package.json").test("package.json")).toBe(true);
    expect(globToRegExp("src/*.ts").test("src/a/b.ts")).toBe(false);
  });
});

describe("authority snapshot", () => {
  it("snapshots docs/product from git objects, not the worktree", async () => {
    const { root, base, featureDirectory } = repository();
    writeFileSync(path.join(root, "docs/product/vision.md"), "worktree edit\n");
    const authority = await snapshotAuthority({ root, featureDirectory, ref: base, actor: "chef" });
    expect(authority).not.toBeNull();
    expect(authority!.ref).toBe(base);
    const loaded = loadAuthority(featureDirectory, authority!);
    expect(loaded.files.get("docs/product/vision.md")).toContain("always returns 42");
    expect(loaded.files.get("docs/product/vision.md")!.endsWith("\n")).toBe(true);
    expect(loaded.policy.humanOnly).toHaveLength(3);
    const again = await snapshotAuthority({ root, featureDirectory, ref: base, actor: "chef" });
    expect(again!.id).toBe(authority!.id);
  });

  it("returns null without a policy and detects snapshot tampering", async () => {
    const empty = repository(false);
    expect(await snapshotAuthority({ ...empty, ref: empty.base, actor: "chef" })).toBeNull();
    const { root, base, featureDirectory } = repository();
    const authority = (await snapshotAuthority({ root, featureDirectory, ref: base, actor: "chef" }))!;
    appendFileSync(path.join(authorityDirectory(featureDirectory, authority.id), "docs/product/rules.md"), "x");
    expect(() => loadAuthority(featureDirectory, authority)).toThrow(/snapshot changed/);
  });

  it("rejects an invalid policy at the ref", async () => {
    const { root, featureDirectory } = repository();
    writeFileSync(path.join(root, "docs/product/policy.json"), JSON.stringify({ version: 1 }));
    git(root, "commit", "-am", "break policy");
    await expect(snapshotAuthority({ root, featureDirectory, ref: "HEAD", actor: "chef" })).rejects.toThrow(/Invalid/);
  });
});

describe("authority protection", () => {
  const globs = protectedAuthorityGlobs(samplePolicy());
  it.each([
    ["committed edit", (root: string) => {
      appendFileSync(path.join(root, "docs/product/rules.md"), "new rule\n");
      git(root, "commit", "-am", "edit brief");
    }, "docs/product/rules.md"],
    ["staged edit", (root: string) => {
      appendFileSync(path.join(root, "docs/product/rules.md"), "new rule\n");
      git(root, "add", "docs/product/rules.md");
    }, "docs/product/rules.md"],
    ["unstaged deletion", (root: string) => {
      git(root, "rm", "-q", "--cached", "docs/product/scope.md");
    }, "docs/product/scope.md"],
    ["new untracked file", (root: string) => {
      writeFileSync(path.join(root, "docs/product/extra.md"), "sneaky\n");
    }, "docs/product/extra.md"],
    ["ignored file", (root: string) => {
      writeFileSync(path.join(root, "docs/product/notes.local"), "ignored\n");
    }, "docs/product/notes.local"],
    ["extra authority path", (root: string) => {
      mkdirSync(path.join(root, "config"), { recursive: true });
      writeFileSync(path.join(root, "config/product-flags.json"), "{}\n");
    }, "config/product-flags.json"],
  ])("detects a %s", async (_name, change, expected) => {
    const { root, base } = repository();
    expect(await authorityChanges(root, base, globs)).toEqual([]);
    change(root);
    expect(await authorityChanges(root, base, globs)).toContain(expected);
    await expect(assertAuthorityUntouched(root, base, globs)).rejects.toThrow(/protected/);
  });

  it("ignores changes outside the authority", async () => {
    const { root, base } = repository();
    mkdirSync(path.join(root, "ignored"), { recursive: true });
    writeFileSync(path.join(root, "ignored/big.txt"), "x");
    writeFileSync(path.join(root, "README.md"), "changed\n");
    await assertAuthorityUntouched(root, base, globs);
  });
});

describe("product configuration", () => {
  it("is off by default and validates settings", () => {
    const root = mkdtempSync(path.join(tmpdir(), "kitchen-product-config-"));
    expect(loadConfig(root).product).toBeUndefined();
    writeFileSync(path.join(root, "kitchen.config.json"), JSON.stringify({
      product: { enabled: true, maxQuestionRounds: 2, verifier: { provider: "codex", model: "gpt-x" } },
    }));
    writeFileSync(path.join(root, "kitchen.config.local.json"), JSON.stringify({
      product: { verifier: { model: "gpt-y" } },
    }));
    const config = loadConfig(root);
    expect(config.product).toMatchObject({ enabled: true, maxQuestionRounds: 2, verifier: { provider: "codex", model: "gpt-y" } });
    writeFileSync(path.join(root, "kitchen.config.local.json"), JSON.stringify({ product: { maxQuestionRounds: 0 } }));
    expect(() => loadConfig(root)).toThrow(/maxQuestionRounds/);
    writeFileSync(path.join(root, "kitchen.config.local.json"), JSON.stringify({ product: { autopilot: true } }));
    expect(() => loadConfig(root)).toThrow(/Unknown product settings/);
  });
});
