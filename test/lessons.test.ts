import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  activeLessons,
  candidateId,
  lessonCandidates,
  lessonsFile,
  lessonsSection,
  maxLessonsPerStation,
  promoteLesson,
  readLessons,
  readLessonsReport,
  renderLessons,
  retireLesson,
} from "../src/lessons.ts";
import type { ReviewOutcome } from "../src/review-value.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function project() {
  const root = mkdtempSync(path.join(tmpdir(), "kitchen-lessons-"));
  roots.push(root);
  let clock = 0;
  const outcome = (feature: string, patch: Partial<ReviewOutcome> & Pick<ReviewOutcome, "runId" | "decision">) => {
    const directory = path.join(root, ".kitchen/features", feature);
    mkdirSync(directory, { recursive: true });
    const entry: ReviewOutcome = {
      at: `2026-12-01T00:00:${String(clock++).padStart(2, "0")}.000Z`, station: "implementation",
      findings: [], disputed: [], otherBlockers: 0, ...patch,
    };
    appendFileSync(path.join(directory, "review-outcomes.jsonl"), `${JSON.stringify(entry)}\n`);
  };
  const blocker = (id: string, rule: string, resolution?: string) =>
    ({ id, rule, blocking: true, ...(resolution ? { resolution } : {}) });
  return { root, outcome, blocker };
}

/** The same rule blocking implementation in two features, acted on both times. */
function recurring() {
  const setup = project();
  const { outcome, blocker } = setup;
  outcome("alpha", { runId: "a1", decision: "revised", feedback: "Handle the empty list.",
    findings: [blocker("R-1", "edge-cases", "Return [] for an empty input."), { id: "R-2", rule: "style", blocking: false }] });
  outcome("beta", { runId: "b1", decision: "agent-revised",
    findings: [blocker("R-1", " Edge-Cases ", "Guard the empty input.")] });
  // One feature only: not yet recurring.
  outcome("beta", { runId: "b2", decision: "rejected", findings: [blocker("R-9", "naming")] });
  // Invalidated candidates and advisory findings never count.
  outcome("gamma", { runId: "g1", decision: "invalidated", findings: [blocker("R-1", "naming")] });
  outcome("gamma", { runId: "g2", decision: "approved", findings: [{ id: "R-1", rule: "naming", blocking: false }] });
  return setup;
}

describe("lesson candidates", () => {
  it("groups blocking review findings by station and rule across features, with cited evidence", () => {
    const { root } = recurring();
    const { candidates } = lessonCandidates(root);
    expect(candidates).toEqual([{
      id: candidateId("implementation", "edge-cases"), station: "implementation", rule: "edge-cases", role: "author",
      features: ["alpha", "beta"], occurrences: 2, caught: 2, disputed: 0,
      citations: [
        { feature: "alpha", runId: "a1", finding: "R-1", decision: "revised" },
        { feature: "beta", runId: "b1", finding: "R-1", decision: "agent-revised" },
      ],
      resolutions: ["Return [] for an empty input.", "Guard the empty input."],
      reasons: [], feedback: ["Handle the empty list."],
    }]);
    expect(candidateId("implementation", " Edge-Cases ")).toBe(candidates[0]!.id);
    expect(lessonCandidates(root, { minFeatures: 1 }).candidates.map((entry) => entry.rule)).toEqual(["edge-cases", "naming"]);
    expect(lessonCandidates(root, { station: "spec" }).candidates).toEqual([]);
  });

  it("suggests a reviewer lesson when approvers mostly disputed the blocker", () => {
    const { root, outcome, blocker } = project();
    for (const feature of ["alpha", "beta", "gamma"])
      outcome(feature, { runId: `${feature}-1`, decision: "approved", disputed: ["R-1"],
        reasons: { "R-1": "Logging format is owned by the platform team." }, findings: [blocker("R-1", "logging")] });
    outcome("alpha", { runId: "alpha-2", decision: "revised", findings: [blocker("R-1", "logging")] });
    const [candidate] = lessonCandidates(root).candidates;
    expect(candidate).toMatchObject({ role: "review", caught: 1, disputed: 3, reasons: ["Logging format is owned by the platform team."] });
    expect(renderLessons(readLessonsReport(root))).toContain("3 disputed. Suggested for the reviewer.");
  });
});

describe("promoted lessons", () => {
  it("needs a human-written lesson and an actor, then reaches only the named stations and role", () => {
    const { root } = recurring();
    const id = lessonCandidates(root).candidates[0]!.id;
    expect(() => promoteLesson(root, id, { text: "x" })).toThrow(/--actor/);
    expect(() => promoteLesson(root, id, { actor: "chef" })).toThrow(/--text/);
    expect(() => promoteLesson(root, id, { actor: "chef", text: "x".repeat(301) })).toThrow(/at most 300/);
    expect(() => promoteLesson(root, "LC-00000000", { actor: "chef", text: "x" })).toThrow(/Unknown lesson candidate/);
    expect(() => promoteLesson(root, id, { actor: "chef", text: "x", stations: ["deploy"] })).toThrow(/Unknown station/);
    expect(() => promoteLesson(root, id, { actor: "chef", text: "x", role: "everyone" })).toThrow(/--role/);

    const result = promoteLesson(root, id, { actor: "chef", text: "Handle empty\n inputs explicitly; return [] rather than throwing." });
    expect(result.line).toMatch(new RegExp(`^- L-1 \\[implementation\\] \\(author\\): Handle empty inputs explicitly; return \\[\\] rather than throwing\\. \\(from ${id}, rule edge-cases, 2 features; promoted by chef on \\d{4}-\\d{2}-\\d{2}\\)$`));
    expect(readFileSync(path.join(root, lessonsFile), "utf8")).toMatch(/^# Engineering lessons\n/);
    expect(result.lesson).toEqual({
      id: "L-1", stations: ["implementation"], role: "author", source: id, retired: false,
      text: "Handle empty inputs explicitly; return [] rather than throwing.",
    });
    expect(activeLessons(root, "implementation", "author").map((lesson) => lesson.id)).toEqual(["L-1"]);
    expect(activeLessons(root, "implementation", "review")).toEqual([]);
    expect(activeLessons(root, "verify", "author")).toEqual([]);
    expect(lessonsSection(activeLessons(root, "implementation", "author")))
      .toBe("ENGINEERING LESSONS (human-promoted from review outcomes recurring across earlier features; apply them as project conventions; accepted documents, the rubric and runner evidence take precedence):\n- L-1: Handle empty inputs explicitly; return [] rather than throwing.");
    // A promoted candidate is no longer proposed, and cannot be promoted twice.
    expect(lessonCandidates(root).candidates).toEqual([]);
    expect(() => promoteLesson(root, id, { actor: "chef", text: "again" })).toThrow(/already promoted/);

    const naming = lessonCandidates(root, { minFeatures: 1 }).candidates[0]!.id;
    const both = promoteLesson(root, naming, { actor: "chef", text: "Use domain names.", stations: ["implementation", "verify"], role: "both" });
    expect(both.lesson).toMatchObject({ id: "L-2", stations: ["implementation", "verify"], role: "both" });
    expect(both.line).toContain("1 feature;");
    expect(activeLessons(root, "verify", "review").map((lesson) => lesson.id)).toEqual(["L-2"]);
    expect(activeLessons(root, "implementation", "author").map((lesson) => lesson.id)).toEqual(["L-1", "L-2"]);
  });

  it("retires a lesson out of every prompt without proposing its candidate again", () => {
    const { root } = recurring();
    const id = lessonCandidates(root).candidates[0]!.id;
    promoteLesson(root, id, { actor: "chef", text: "Handle empty inputs." });
    expect(() => retireLesson(root, "L-1", {})).toThrow(/--actor/);
    expect(() => retireLesson(root, "L-7", { actor: "chef" })).toThrow(/Unknown lesson L-7/);
    const result = retireLesson(root, "L-1", { actor: "chef", reason: "covered by: the rubric" });
    expect(result.line).toMatch(/^- L-1 \[implementation\] \(author\) retired by chef on \d{4}-\d{2}-\d{2}, covered by the rubric: Handle empty inputs\./);
    expect(readLessons(root)).toMatchObject([{ id: "L-1", retired: true, source: id }]);
    expect(activeLessons(root, "implementation", "author")).toEqual([]);
    expect(lessonCandidates(root).candidates).toEqual([]);
    expect(() => retireLesson(root, "L-1", { actor: "chef" })).toThrow(/already retired/);
    expect(renderLessons(readLessonsReport(root))).toContain("No active lessons.");
  });

  it("caps the lessons a station role carries", () => {
    const { root, outcome, blocker } = project();
    for (let index = 0; index <= maxLessonsPerStation; index++)
      outcome("alpha", { runId: `r${index}`, decision: "revised", findings: [blocker("R-1", `rule-${index}`)] });
    const ids = lessonCandidates(root, { minFeatures: 1 }).candidates.map((candidate) => candidate.id);
    for (const id of ids.slice(0, maxLessonsPerStation)) promoteLesson(root, id, { actor: "chef", text: "Lesson.", role: "both" });
    expect(() => promoteLesson(root, ids.at(-1)!, { actor: "chef", text: "One more." }))
      .toThrow(`The implementation author already carries ${maxLessonsPerStation} active lessons.`);
    retireLesson(root, "L-3", { actor: "chef" });
    expect(promoteLesson(root, ids.at(-1)!, { actor: "chef", text: "One more." }).lesson.id).toBe("L-9");
  });

  it("reads hand-written lessons and ignores other lines", () => {
    const { root } = project();
    mkdirSync(path.join(root, "docs/kitchen"), { recursive: true });
    writeFileSync(path.join(root, lessonsFile), [
      "# Engineering lessons", "",
      "- L-4 [plan,test-plan] (both): Name the migration file in allowedPaths (e.g. db/migrations).",
      "- L-5 [deploy] (author): unknown station only",
      "- L-6 [plan] (owner): unknown role",
      "* L-7 [plan] (author): wrong bullet",
    ].join("\r\n"));
    expect(readLessons(root)).toEqual([{
      id: "L-4", stations: ["plan", "test-plan"], role: "both", retired: false,
      text: "Name the migration file in allowedPaths (e.g. db/migrations).",
    }]);
    expect(activeLessons(path.join(root, "missing"), "plan", "author")).toEqual([]);
  });

  it("explains how candidates appear when there are none", () => {
    const { root } = project();
    const text = renderLessons(readLessonsReport(root));
    expect(text).toContain("No active lessons.");
    expect(text).toContain("at least two features");
  });
});
