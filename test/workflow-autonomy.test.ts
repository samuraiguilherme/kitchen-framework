import { afterEach, describe, expect, it } from "vitest";
import { autopilot } from "../src/autopilot.ts";
import { setFaultHook } from "../src/faults.ts";
import { stationOrder } from "../src/domain.ts";
import { autonomyFixture, commitsSince, writeEligibleEvaluations } from "./helpers/autonomy-fixture.ts";

afterEach(() => setFaultHook(undefined));

describe("autonomous approval and autopilot", () => {
  it("drives intent through publish with no human, recording every approval and commit", async () => {
    const setup = autonomyFixture();
    const state = await setup.kitchen.start("answer", { request: "Return 42 instead of 0." });
    writeEligibleEvaluations(setup.root, state);
    const result = await autopilot(setup.kitchen, "answer");
    expect(result.halt).toBeUndefined();
    expect(result.status).toBe("done");
    const final = await setup.kitchen.status("answer");
    expect(final.pr).toBe("https://github.com/example/project/pull/101");
    for (const station of stationOrder) {
      expect(final.stations[station]?.status, station).toBe("approved");
      expect(final.stations[station]?.approval).toMatchObject({ actor: "product-agent:claude/claude-author-1", resolutions: {} });
      expect(final.stations[station]?.approval?.agent?.verdictId).toBeTruthy();
    }
    const commits = commitsSince(final.worktree, final.baseCommit);
    const messages = commits.map((commit) => commit.message.split("\n")[0]).reverse();
    expect(messages).toEqual([
      "docs(answer): approve intent", "docs(answer): approve spec", "docs(answer): approve plan", "docs(answer): approve test-plan",
      "test(answer): approved unit tests before feature implementation",
      "feat(answer): implement and verify approved behavior",
    ]);
    // Every approval commit carries exactly one intent trailer; the feature commit carries none.
    for (const commit of commits)
      expect((commit.message.match(/Kitchen-Approval-Intent: /g) ?? []).length, commit.message).toBe(commit.message.startsWith("feat(") ? 0 : 1);
    expect(final.testsFirstCommit).toBe(commits.find((commit) => commit.message.startsWith("test("))!.sha);
    const events = setup.events();
    const intents = events.filter((event) => event.type === "approval-intent");
    expect(intents.map((event) => [event.station, (event.checkpoint as { mode: string }).mode])).toEqual([
      ["intent", "commit"], ["spec", "commit"], ["plan", "commit"], ["test-plan", "commit"], ["unit-tests", "commit"],
      ["implementation", "reference"], ["verify", "reference"], ["publish", "reference"],
    ]);
    expect(events.filter((event) => event.type === "approval-committed")).toHaveLength(8);
    expect(events.map((event) => event.type)).toEqual(expect.arrayContaining(["preview-frozen", "publish-intent", "pushed", "pr-created", "publish-confirmed"]));
    expect(setup.github).toMatchObject({ created: 1, pushed: 1 });
    const pr = setup.github.prs[0]!;
    expect(pr.body).toContain("Approved stations: intent (product agent)");
    expect(pr.body).not.toContain("Human-approved stations");
    const report = await setup.kitchen.report("answer");
    expect(report).toContain("intent: approved on the product path by product-agent:claude/claude-author-1");
    expect(report).toContain("publish: draft pull request https://github.com/example/project/pull/101.");
    // Agent approvals are not human judgments in the agreement report.
    const { shadowAgreement } = await import("../src/product-agreement.ts");
    expect(shadowAgreement(setup.root)).toMatchObject({ decided: [], agentDecided: 8 });
  }, 120000);
});
