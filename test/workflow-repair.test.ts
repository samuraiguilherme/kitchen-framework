import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Kitchen } from "../src/kitchen.ts";
import type { Config, FileChange } from "../src/types.ts";
import { acceptDocs, checks, fixture, git } from "./workflow-fixture.ts";

// Two AC-1 tests whose messages name the actual value, so each candidate's
// failures are distinguishable: 42 passes both, another number fails one,
// a non-number fails both.
const runner = `import { readFileSync } from "node:fs";
const value = readFileSync("src/answer.ts", "utf8").match(/answer = (.+);/)?.[1] ?? "missing";
const numeric = /^-?\\d+$/.test(value);
const results = [
  { fullName: "AC-1 returns 42", status: value === "42" ? "passed" : "failed",
    failureMessages: value === "42" ? [] : ["AssertionError: expected " + value + " to be 42"] },
  { fullName: "AC-1 keeps the answer numeric", status: numeric ? "passed" : "failed",
    failureMessages: numeric ? [] : ["AssertionError: expected " + value + " to be a number"] },
];
const failed = results.filter((result) => result.status === "failed").length;
console.log(JSON.stringify({ numTotalTests: 2, numPassedTests: 2 - failed, numFailedTests: failed,
  testResults: [{ assertionResults: results }] }));
process.exitCode = failed ? 1 : 0;
`;

const answer = (value: string): FileChange[] => [
  { path: "src/answer.ts", content: `export const answer = ${value};\n`, action: "write", kind: "implementation" },
];

type Pass = FileChange[] | { question: string };

async function repairFixture(
  passes: Pass[],
  stations: Config["stations"] = { implementation: { repair: { maxAttempts: 2 } } },
  manual = false,
) {
  const setup = fixture(0, stations);
  const configFile = path.join(setup.root, "kitchen.config.json");
  const config: Config = JSON.parse(readFileSync(configFile, "utf8"));
  if (manual) config.profiles.manual = { kind: "manual" } as Config["profiles"][string];
  writeFileSync(configFile, JSON.stringify(config));
  writeFileSync(path.join(setup.root, "unit-runner.mjs"), runner);
  writeFileSync(path.join(setup.root, ".gitignore"), ".kitchen/\nnode_modules/\n.local/\n");
  git(setup.root, "add", ".");
  git(setup.root, "commit", "-m", "Configure repair fixture");
  git(setup.root, "update-ref", "refs/remotes/origin/develop", git(setup.root, "rev-parse", "HEAD"));
  const prompts: string[] = [];
  const order: string[] = [];
  const kitchen = new Kitchen({
    root: setup.root,
    github: setup.gateway,
    provider: async (request) => {
      const output = await setup.provider(request);
      if (request.station === "test-plan" && "checks" in output && manual)
        output.checks = [...checks, { id: "manual-visual", profile: "manual", files: [], acIds: ["AC-1"], required: true, expectation: "green" }];
      if (request.station === "implementation") order.push(request.role);
      if (request.station === "implementation" && request.role === "author" && "files" in output) {
        prompts.push(request.prompt);
        const pass = passes[Math.min(prompts.length, passes.length) - 1]!;
        if ("question" in pass) {
          output.files = [];
          output.questions = [{ id: "Q1", text: pass.question }];
        } else output.files = pass;
      }
      return output;
    },
  });
  await acceptDocs(kitchen);
  await kitchen.run("answer", "unit-tests");
  await kitchen.approve("answer", "unit-tests", { actor: "chef" });
  const worktree = (await kitchen.status("answer")).worktree;
  return { kitchen, prompts, order, worktree };
}

describe("runner repair at implementation", () => {
  it("gives the author the failing checks and accepts the repaired candidate", async () => {
    const { kitchen, prompts, order, worktree } = await repairFixture(
      [answer("41"), answer("42")],
      { implementation: { repair: { maxAttempts: 2 }, reviewEnabled: true } },
      true,
    );
    const questions: string[] = [];
    const state = await kitchen.run("answer", "implementation", {
      ask: async (question) => {
        // Manual observation happens once, on the repaired candidate, before review.
        expect(readFileSync(path.join(worktree, "src/answer.ts"), "utf8")).toContain("= 42");
        expect(order).not.toContain("review");
        questions.push(question);
        if (questions.length === 1) return "passed: Observed the answer 42.";
        mkdirSync(path.join(worktree, ".local/evidence"), { recursive: true });
        writeFileSync(path.join(worktree, ".local/evidence/answer.txt"), "Observed 42");
        return ".local/evidence/answer.txt";
      },
    });
    const record = state.stations.implementation!;
    expect(prompts).toHaveLength(2);
    expect(order).toEqual(["author", "author", "review"]);
    expect(questions).toHaveLength(2);
    expect(prompts[0]).not.toContain("PREVIOUS CANDIDATE FAILURES");
    const section = prompts[1]!.split("PREVIOUS CANDIDATE FAILURES")[1]!.split("\n\n")[0]!;
    expect(section).toContain(`${record.runId}/attempt-0`);
    expect(section).toContain("AssertionError: expected 41 to be 42");
    expect(record.status).toBe("awaiting-approval");
    expect(record.checks.map((check) => [check.id, check.status])).toEqual([
      ["answer-unit", "passed"], ["manual-visual", "passed"],
    ]);
    expect(record.repair?.attempts.map((attempt) => [attempt.outcome, attempt.failing])).toEqual([
      ["initial", 1], ["accepted", 0],
    ]);
    expect(record.repair?.stopReason).toBe("required checks passed");
    expect(existsSync(record.repair!.attempts[1]!.checksDir!)).toBe(true);
    expect(record.summary).toContain("Runner repair: 1 pass; required checks passed.");
    expect(record.output?.files.map((change) => change.content)).toEqual(["export const answer = 42;\n"]);
    const approved = await kitchen.approve("answer", "implementation", { actor: "chef" });
    expect(approved.stations.implementation?.status).toBe("approved");
  });

  it("makes no repair pass when the first candidate passes", async () => {
    const { kitchen, prompts } = await repairFixture([answer("42")]);
    const record = (await kitchen.run("answer", "implementation")).stations.implementation!;
    expect(prompts).toHaveLength(1);
    expect(record.repair?.stopReason).toBe("required checks passed; no repair needed");
    expect(record.summary).not.toContain("Runner repair");
  });

  it("stops when a repair leaves the same failures", async () => {
    const { kitchen, prompts } = await repairFixture(
      [answer("41"), answer("41")], { implementation: { repair: { maxAttempts: 3 } } });
    const record = (await kitchen.run("answer", "implementation")).stations.implementation!;
    expect(prompts).toHaveLength(2);
    expect(record.repair?.stopReason).toBe("repair 1 left the same failures");
    await expect(kitchen.approve("answer", "implementation", { actor: "chef" })).rejects.toThrow(/failures/i);
  });

  it("stops at the configured limit while failures keep changing", async () => {
    const { kitchen, prompts } = await repairFixture([answer("41"), answer("43"), answer("44"), answer("42")]);
    const record = (await kitchen.run("answer", "implementation")).stations.implementation!;
    expect(prompts).toHaveLength(3);
    expect(record.repair?.attempts.map((attempt) => attempt.outcome)).toEqual(["initial", "accepted", "accepted"]);
    expect(record.repair?.stopReason).toBe("repair limit of 2 reached");
    expect(record.checks[0]?.failures?.[0]?.message).toBe("AssertionError: expected 44 to be 42");
  });

  it("restores the earlier candidate when a repair makes results worse", async () => {
    const { kitchen, prompts, worktree } = await repairFixture([answer("41"), answer("'x'")]);
    const state = await kitchen.run("answer", "implementation");
    const record = state.stations.implementation!;
    expect(prompts).toHaveLength(2);
    expect(readFileSync(path.join(worktree, "src/answer.ts"), "utf8")).toBe("export const answer = 41;\n");
    expect(record.repair?.attempts.map((attempt) => [attempt.outcome, attempt.failing])).toEqual([
      ["initial", 1], ["reverted", 2],
    ]);
    expect(record.repair?.stopReason).toBe("repair 1 made results worse (1 → 2 failing); its files were restored");
    expect(record.checks[0]?.failures?.[0]?.message).toBe("AssertionError: expected 41 to be 42");
    expect(record.output?.files.map((change) => change.content)).toEqual(["export const answer = 41;\n"]);
    // The kept evidence still matches the restored source, so the record is not stale.
    expect((await kitchen.status("answer")).stations.implementation?.status).toBe("awaiting-approval");
  });

  it("never lets a repair rewrite approved tests", async () => {
    const { kitchen, prompts, worktree } = await repairFixture([
      answer("41"),
      [{ path: "src/answer.test.ts", content: "// AC-1\n", action: "write", kind: "test" }],
    ]);
    const before = readFileSync(path.join(worktree, "src/answer.test.ts"), "utf8");
    const record = (await kitchen.run("answer", "implementation")).stations.implementation!;
    expect(prompts).toHaveLength(2);
    expect(readFileSync(path.join(worktree, "src/answer.test.ts"), "utf8")).toBe(before);
    expect(record.repair?.attempts[1]?.outcome).toBe("rejected");
    expect(record.repair?.stopReason).toMatch(/^repair 1 was rejected: Approved tests cannot be rewritten/);
    expect(record.status).toBe("awaiting-approval");
  });

  it("keeps the candidate when the repair author asks a question", async () => {
    const { kitchen, prompts, worktree } = await repairFixture([answer("41"), { question: "Should 41 be accepted?" }]);
    const record = (await kitchen.run("answer", "implementation")).stations.implementation!;
    expect(prompts).toHaveLength(2);
    expect(record.status).toBe("awaiting-approval");
    expect(readFileSync(path.join(worktree, "src/answer.ts"), "utf8")).toBe("export const answer = 41;\n");
    expect(record.repair?.attempts[1]).toMatchObject({ outcome: "questions", detail: "Should 41 be accepted?" });
    expect(record.repair?.stopReason).toBe("repair 1 asked questions; rerun the station to answer them");
  });
});
