import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { safePath, stationOrder } from "./domain.ts";
import { readReviewOutcomes, type ReviewDecision } from "./review-value.ts";
import type { Station } from "./types.ts";

// Engineering lessons: review blockers that recur across features become
// candidates, cited to the runs they came from. A human writes the lesson and
// promotes it into docs/kitchen/lessons.md; only promoted, active lessons reach
// the prompts of the stations they name. Lessons are bounded per station
// because every one of them is read on every run there.

export const lessonsFile = "docs/kitchen/lessons.md";
/** Active lessons one station's author or reviewer may carry. */
export const maxLessonsPerStation = 8;
export const maxLessonLength = 300;

export type LessonRole = "author" | "review" | "both";

export interface Lesson {
  id: string;
  stations: Station[];
  role: LessonRole;
  text: string;
  // The candidate it was promoted from, when it came from one.
  source?: string;
  retired: boolean;
}

export interface LessonCandidate {
  id: string;
  station: Station;
  rule: string;
  // Who the evidence suggests the lesson is for: the author when review
  // blockers were acted on, the reviewer when approvers mostly disputed them.
  role: "author" | "review";
  features: string[];
  occurrences: number;
  caught: number;
  disputed: number;
  citations: Array<{ feature: string; runId: string; finding: string; decision: ReviewDecision }>;
  resolutions: string[];
  reasons: string[];
  feedback: string[];
}

export interface LessonsReport {
  file: string;
  lessons: Lesson[];
  candidates: LessonCandidate[];
  warnings: string[];
}

const linePattern = /^- (L-\d+) \[([a-z-]+(?:,\s*[a-z-]+)*)\] \((author|review|both)\)( retired[^:]*)?: (.+)$/;
const provenance = /\s*\(from (LC-[0-9a-f]{8})\b[^()]*\)\s*$/;
const caughtDecisions = new Set<ReviewDecision>(["revised", "agent-revised", "rejected"]);
const examples = 3;

export const candidateId = (station: Station, rule: string) =>
  `LC-${createHash("sha256").update(`${station}\0${rule.trim().toLowerCase()}`).digest("hex").slice(0, 8)}`;

function lessonsText(root: string): string {
  const file = safePath(root, lessonsFile);
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

/** Every lesson line in the lessons file; lines in another format are ignored. */
export function readLessons(root: string): Lesson[] {
  const lessons: Lesson[] = [];
  for (const line of lessonsText(root).split(/\r?\n/)) {
    const match = linePattern.exec(line.trim());
    if (!match) continue;
    const stations = match[2]!.split(",").map((name) => name.trim()).filter((name) => stationOrder.includes(name as Station));
    if (!stations.length) continue;
    const source = provenance.exec(match[5]!)?.[1];
    lessons.push({
      id: match[1]!,
      stations: stations as Station[],
      role: match[3] as LessonRole,
      text: match[5]!.replace(provenance, "").trim(),
      ...(source ? { source } : {}),
      retired: Boolean(match[4]),
    });
  }
  return lessons;
}

/** Active lessons for one station and role. Never throws: a broken file only drops lessons. */
export function activeLessons(root: string, station: Station, role: "author" | "review"): Lesson[] {
  try {
    return readLessons(root)
      .filter((lesson) => !lesson.retired && lesson.stations.includes(station) && (lesson.role === "both" || lesson.role === role))
      .slice(0, maxLessonsPerStation);
  } catch {
    return [];
  }
}

export function lessonsSection(lessons: Lesson[]): string {
  return `ENGINEERING LESSONS (human-promoted from review outcomes recurring across earlier features; apply them as project conventions; accepted documents, the rubric and runner evidence take precedence):\n${lessons.map((lesson) => `- ${lesson.id}: ${lesson.text}`).join("\n")}`;
}

function pushExample(list: string[], text?: string) {
  if (text && !list.includes(text) && list.length < examples) list.push(text);
}

/** Recurring blocking review findings, grouped by station and rubric rule, newest evidence first. */
export function lessonCandidates(root: string, options: { station?: Station; minFeatures?: number } = {}): { candidates: LessonCandidate[]; warnings: string[] } {
  const base = path.join(root, ".kitchen/features");
  const warnings: string[] = [];
  const groups = new Map<string, LessonCandidate & { seen: Set<string>; latest: string }>();
  const features = existsSync(base) ? readdirSync(base, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name) : [];
  for (const feature of features) {
    const outcomes = [...readReviewOutcomes(path.join(base, feature), warnings).values()]
      .sort((a, b) => b.at.localeCompare(a.at));
    for (const outcome of outcomes) {
      if (outcome.decision === "invalidated" || (options.station && outcome.station !== options.station)) continue;
      for (const finding of outcome.findings) {
        if (!finding.blocking || !finding.rule?.trim()) continue;
        const id = candidateId(outcome.station, finding.rule);
        let group = groups.get(id);
        if (!group) {
          group = {
            id, station: outcome.station, rule: finding.rule.trim(), role: "author", features: [], occurrences: 0,
            caught: 0, disputed: 0, citations: [], resolutions: [], reasons: [], feedback: [], seen: new Set(), latest: outcome.at,
          };
          groups.set(id, group);
        }
        group.occurrences++;
        group.seen.add(feature);
        if (outcome.at > group.latest) group.latest = outcome.at;
        const disputed = outcome.disputed.includes(finding.id);
        if (caughtDecisions.has(outcome.decision)) group.caught++;
        else if (disputed) group.disputed++;
        group.citations.push({ feature, runId: outcome.runId, finding: finding.id, decision: outcome.decision });
        pushExample(group.resolutions, finding.resolution);
        if (disputed) pushExample(group.reasons, outcome.reasons?.[finding.id]);
        if (caughtDecisions.has(outcome.decision)) pushExample(group.feedback, outcome.feedback);
      }
    }
  }
  const decided = new Set(readLessons(root).flatMap((lesson) => lesson.source ? [lesson.source] : []));
  const candidates = [...groups.values()]
    .filter((group) => group.seen.size >= (options.minFeatures ?? 2) && !decided.has(group.id))
    .sort((a, b) => b.seen.size - a.seen.size || b.occurrences - a.occurrences || b.latest.localeCompare(a.latest))
    .map(({ seen, latest: _latest, ...group }) => ({
      ...group,
      features: [...seen].sort(),
      role: group.disputed > group.caught ? "review" as const : "author" as const,
    }));
  return { candidates, warnings };
}

export function readLessonsReport(root: string, options: { station?: Station; minFeatures?: number } = {}): LessonsReport {
  const { candidates, warnings } = lessonCandidates(root, options);
  const lessons = readLessons(root).filter((lesson) => !options.station || lesson.stations.includes(options.station));
  return { file: lessonsFile, lessons, candidates, warnings };
}

const requireActor = (actor?: string) => {
  if (!actor?.trim()) throw new Error("This lessons operation requires --actor <name>.");
  return actor.trim();
};

function write(root: string, text: string) {
  const file = safePath(root, lessonsFile);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

const header = `# Engineering lessons

Promoted by a human with \`kitchen lessons promote\`; active lessons are added to the prompts of the stations they name.
Format: \`- L-n [station,station] (author|review|both): lesson\`. Retire one with \`kitchen lessons retire L-n\`.
`;

/** Appends a human-written lesson for a candidate; the human reviews and commits the file. */
export function promoteLesson(
  root: string,
  id: string,
  options: { actor?: string; text?: string; stations?: string[]; role?: string },
): { file: string; line: string; lesson: Lesson } {
  const actor = requireActor(options.actor);
  const text = (options.text ?? "").replace(/\s+/g, " ").trim();
  if (!text) throw new Error("Write the lesson yourself: --text \"<what the author or reviewer should do>\".");
  if (text.length > maxLessonLength) throw new Error(`A lesson is at most ${maxLessonLength} characters (this one is ${text.length}). Keep it to one rule.`);
  const candidate = lessonCandidates(root, { minFeatures: 1 }).candidates.find((entry) => entry.id === id);
  const lessons = readLessons(root);
  if (lessons.some((lesson) => lesson.source === id)) throw new Error(`${id} is already promoted or retired in ${lessonsFile}.`);
  if (!candidate) throw new Error(`Unknown lesson candidate ${id}. Use kitchen lessons to list them.`);
  const stations = options.stations?.length ? options.stations : [candidate.station];
  for (const name of stations)
    if (!stationOrder.includes(name as Station)) throw new Error(`Unknown station ${name}. Stations: ${stationOrder.join(", ")}`);
  const role = (options.role ?? candidate.role) as LessonRole;
  if (!["author", "review", "both"].includes(role)) throw new Error("--role must be author, review or both.");
  for (const station of stations) {
    const roles = role === "both" ? ["author", "review"] as const : [role];
    for (const target of roles)
      if (activeLessons(root, station as Station, target).length >= maxLessonsPerStation)
        throw new Error(`The ${station} ${target} already carries ${maxLessonsPerStation} active lessons. Retire one first with kitchen lessons retire <L-n> --actor <name>.`);
  }
  const number = Math.max(0, ...lessons.map((lesson) => Number(lesson.id.slice(2)))) + 1;
  const features = candidate.features.length;
  const line = `- L-${number} [${stations.join(",")}] (${role}): ${text} (from ${id}, rule ${candidate.rule.replace(/[()]/g, "")}, ${features} feature${features === 1 ? "" : "s"}; promoted by ${actor} on ${new Date().toISOString().slice(0, 10)})`;
  const existing = lessonsText(root) || header;
  const file = write(root, `${existing}${existing.endsWith("\n") ? "" : "\n"}${line}\n`);
  return { file, line, lesson: readLessons(root).find((lesson) => lesson.id === `L-${number}`)! };
}

/** Marks a lesson retired: it leaves every prompt, and its candidate is not proposed again. */
export function retireLesson(root: string, id: string, options: { actor?: string; reason?: string }): { file: string; line: string } {
  const actor = requireActor(options.actor);
  const text = lessonsText(root);
  const lines = text.split("\n");
  const index = lines.findIndex((line) => linePattern.exec(line.replace(/\r$/, "").trim())?.[1] === id);
  if (index < 0) throw new Error(`Unknown lesson ${id} in ${lessonsFile}.`);
  const match = linePattern.exec(lines[index]!.replace(/\r$/, "").trim())!;
  if (match[4]) throw new Error(`${id} is already retired.`);
  const reason = (options.reason ?? "").replace(/[:\s]+/g, " ").trim();
  const line = `- ${match[1]} [${match[2]}] (${match[3]}) retired by ${actor} on ${new Date().toISOString().slice(0, 10)}${reason ? `, ${reason}` : ""}: ${match[5]}`;
  lines[index] = line;
  return { file: write(root, lines.join("\n")), line };
}

export function renderLessons(report: LessonsReport, invocation = "kitchen"): string {
  const active = report.lessons.filter((lesson) => !lesson.retired);
  const sections = [
    `# Engineering lessons (${report.file})`,
    active.length
      ? active.map((lesson) => `- ${lesson.id} [${lesson.stations.join(",")}] (${lesson.role}): ${lesson.text}`).join("\n")
      : "No active lessons.",
    "## Candidates",
  ];
  if (!report.candidates.length)
    sections.push("No recurring review blockers yet. A candidate needs the same station and rule blocking in at least two features (lower it with --min-features).");
  for (const candidate of report.candidates) {
    const cited = candidate.citations.slice(0, 6).map((cite) => `${cite.feature}/${cite.runId} ${cite.finding} (${cite.decision})`);
    sections.push([
      `### ${candidate.id}: ${candidate.station}, rule ${candidate.rule}`,
      `${candidate.occurrences} blocking finding(s) in ${candidate.features.length} feature(s): ${candidate.caught} acted on, ${candidate.disputed} disputed. Suggested for the ${candidate.role === "review" ? "reviewer" : "author"}.`,
      ...candidate.resolutions.map((text) => `- Reviewer proposed: ${text}`),
      ...candidate.reasons.map((text) => `- Approver disputed: ${text}`),
      ...candidate.feedback.map((text) => `- Rerun feedback: ${text}`),
      `Cited: ${cited.join("; ")}${candidate.citations.length > cited.length ? `; +${candidate.citations.length - cited.length} more` : ""}`,
      `Promote: ${invocation} lessons promote ${candidate.id} --text "<the lesson, in your words>" --actor <name>`,
    ].join("\n"));
  }
  return [...sections, ...report.warnings].join("\n\n");
}
