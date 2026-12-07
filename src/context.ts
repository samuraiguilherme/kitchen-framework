import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { documentedStations, instructions, stationDocuments } from "./prompts.ts";
import { git } from "./git.ts";
import { loadConfig } from "./config.ts";
import { readPreparation } from "./preparation.ts";
import { safePath } from "./domain.ts";
import type { FeatureState, PreviousAttempt, Station, StationRecord } from "./types.ts";
import { contextDocuments, contextPaths, evidenceBundle } from "./evidence-bundle.ts";

export function targetPaths(
  state: FeatureState,
  includePlanScope = true,
  station?: Station,
): string[] {
  if (includePlanScope && state.stations.plan?.output?.allowedPaths.length)
    return state.stations.plan.output.allowedPaths;
  const exact = contextPaths(state, contextDocuments(state, station));
  const explicit = [
    ...state.request.matchAll(/\b(?:apps|packages)\/[a-z0-9-]+\b/g),
  ].map((match) => match[0]);
  for (const name of state.request.match(
    /\b[a-z][a-z0-9]*(?:-[a-z0-9]+)+\b/g,
  ) ?? [])
    for (const kind of ["apps", "packages"])
      if (existsSync(path.join(state.worktree, kind, name, "package.json")))
        explicit.push(`${kind}/${name}`);
  return [...new Set([...explicit.map((directory) => `${directory}/AGENTS.md`), ...exact])];
}

/**
 * Runner evidence of why the candidate a rerun replaces failed: its failing
 * checks (with their bounded failure digests) and any runner error. Only
 * objective evidence is carried; review findings stay with the human.
 */
export function carriedAttempt(pending?: StationRecord): PreviousAttempt | undefined {
  if (!pending) return undefined;
  // Answering questions, or a run that produced no candidate, continues the
  // same attempt: keep the evidence it was given.
  if (["awaiting-input", "running"].includes(pending.status) || (pending.status === "failed" && !pending.output))
    return pending.previousAttempt;
  if (!["awaiting-approval", "failed"].includes(pending.status)) return undefined;
  const checks = pending.checks
    .filter((check) => check.status === "failed" || check.failures?.length)
    .map(({ id, required, status, reason, total, failed, failures, failuresOmitted }) =>
      ({ id, required, status, reason, total, failed, failures, failuresOmitted }));
  const error = pending.status === "failed" && pending.error
    ? pending.error.length > 2000 ? `${pending.error.slice(0, 2000)}…` : pending.error
    : undefined;
  if (!checks.length && !error) return undefined;
  return { runId: pending.runId, status: pending.status, ...(error ? { error } : {}), checks };
}

export async function buildContext(
  state: FeatureState,
  station: Station,
  configRoot: string,
  compact = false,
  evidenceOptions: { codeFingerprint?: string; persist?: boolean; enabled?: boolean } = {},
): Promise<string> {
  const config = loadConfig(configRoot);
  const selected = Object.fromEntries(
    Object.entries(stationDocuments).map(([name, documents]) => [name, [...documents]]),
  ) as Record<Station, string[]>;
  // A rerun needs the operator-edited candidate, without repeating it in state/diff.
  if (["intent", "spec", "plan", "test-plan"].includes(station))
    selected[station].push(station);
  const sections = [
    instructions(
      state.worktree,
      targetPaths(state, !["intent", "spec"].includes(station), station),
    ),
  ];
  for (const name of selected[station]) {
    const file = `docs/features/${state.feature}/${name}.md`;
    const absolute = safePath(state.worktree, file);
    if (existsSync(absolute))
      sections.push(`DOCUMENT ${file}\n${readFileSync(absolute, "utf8")}`);
  }
  if (station === "intent") return sections.join("\n\n");
  if (evidenceOptions.enabled !== false)
    sections.push((await evidenceBundle(state, station, configRoot, evidenceOptions)).text);
  const execution = ["unit-tests", "implementation", "verify", "publish"].includes(station);
  const relevant = new Set([
    ...selected[station], station,
    ...(execution ? ["unit-tests", "implementation"] : []),
  ]);
  // Approved stations whose document is above: the document is what was
  // accepted, so their review findings and summary would only repeat it.
  const documented = compact ? documentedStations(state, station) : new Set<string>();
  const records = Object.entries(state.stations).filter(([name, record]) =>
    !compact || relevant.has(name) ||
    record?.findings.some((finding) => finding.blocking) ||
    record?.output?.questions.length || record?.checks.length,
  );
  sections.push(
    `LOCAL RUN STATE (full outputs/evidence remain in runner artifacts):\n${JSON.stringify(
      Object.fromEntries(
        records.map(([name, record]) => [
          name,
          documented.has(name) ? { status: record?.status } : {
            status: record?.status,
            ...(!compact ? { runId: record?.runId, commit: record?.commit } : {}),
            summary: !compact || relevant.has(name) ? record?.summary : undefined,
            findings: record?.findings,
            artifactFiles: record?.artifactFiles,
            questions: record?.output?.questions,
            checks: record?.checks.map(
              ({ evidenceHashes: _hashes, ...check }) => check,
            ),
          },
        ]),
      ),
    )}`,
  );
  const previous = state.stations[station]?.previousAttempt;
  if (previous)
    sections.push(
      `PREVIOUS CANDIDATE FAILURES (runner-verified evidence from run ${previous.runId}, the ${station} candidate this run replaces; excerpts are bounded and full output remains in its evidence; resolve the causes without weakening approved tests, checks or scope):\n${JSON.stringify(previous)}`,
    );
  const profileSources: Record<Station, Station[]> = {
    intent: [],
    spec: [],
    plan: [],
    "test-plan": [],
    "unit-tests": ["test-plan", "unit-tests"],
    implementation: ["test-plan", "unit-tests", "implementation"],
    verify: ["test-plan", "unit-tests", "implementation", "verify"],
    publish: ["test-plan", "unit-tests", "implementation", "verify"],
  };
  const profileRecords = compact && execution
    ? profileSources[station].map((name) => state.stations[name])
    : Object.values(state.stations);
  const profileIds = new Set(profileRecords.flatMap(
    (record) => record?.output?.checks.map((check) => check.profile) ?? [],
  ));
  const profiles = compact && execution
    ? Object.fromEntries(Object.entries(config.profiles).filter(
        ([id]) => profileIds.has(id),
      ))
    : config.profiles;
  if (station !== "spec")
    sections.push(
      `CHECK PROFILES (human-controlled):\n${JSON.stringify(profiles)}`,
    );
  if (["unit-tests", "implementation", "verify", "publish"].includes(station))
    sections.push(
      `RUNNER PREPARATION (operator-owned runtime support, not minimal scaffolds):\n${JSON.stringify(readPreparation(configRoot, state, config) ?? null)}\nArtifact: ${state.preparation?.artifact ?? "not prepared"}`,
    );
  sections.push(
    `BASELINE: ${state.baseCommit}; TESTS-FIRST COMMIT: ${state.testsFirstCommit ?? "not yet recorded"}`,
  );
  if (station !== "spec") {
    sections.push(
      `DIFF (source only; documents appear above):\n${await git(state.worktree, "diff", state.baseCommit, "--", ".", ":!.kitchen", `:!docs/features/${state.feature}`)}`,
    );
    sections.push(
      `UNTRACKED FILES:\n${await git(state.worktree, "ls-files", "--others", "--exclude-standard")}`,
    );
  }
  return sections.join("\n\n");
}

/**
 * Runner-verified facts about a plan candidate's allowedPaths, for the plan
 * review: which files exist (with their line counts) and, for new files,
 * whether the parent directory exists or which ancestor is the nearest one
 * that does. Most review exploration otherwise goes to checking exactly this.
 */
export function planPathCheck(worktree: string, paths: string[]): string {
  const limit = 200;
  const rows = paths.slice(0, limit).map((file) => {
    let absolute: string;
    try {
      absolute = safePath(worktree, file);
    } catch {
      return { path: file, status: "invalid" };
    }
    if (existsSync(absolute)) {
      if (statSync(absolute).isDirectory()) return { path: file, status: "directory" };
      const content = readFileSync(absolute);
      return content.includes(0)
        ? { path: file, status: "exists", binary: true }
        : { path: file, status: "exists", lines: content.toString("utf8").split(/\r?\n/).length };
    }
    let parent = path.posix.dirname(file);
    while (parent !== "." && !existsSync(path.join(worktree, parent))) parent = path.posix.dirname(parent);
    return parent === path.posix.dirname(file)
      ? { path: file, status: "new", parent: "exists" }
      : { path: file, status: "new", parent: "missing", nearestExistingAncestor: parent };
  });
  const more = paths.length > limit ? `; first ${limit} of ${paths.length}` : "";
  return `PLAN PATH CHECK (runner-verified against the worktree for this candidate's allowedPaths${more}; "new" means the file does not exist yet):\n${JSON.stringify(rows)}`;
}

/**
 * Build the publication review packet once. The preview already contains the
 * exact candidate diff, so it must not be appended again as revision feedback
 * or rebuilt from the general station context.
 */
export function publishReviewContext(
  state: FeatureState,
  root: string,
  preview: string,
): string {
  const names = ["intent", "spec", "plan", "test-plan", "verification"];
  const sections = [instructions(root, targetPaths(state, true, "publish"))];
  for (const name of names) {
    const file = `docs/features/${state.feature}/${name}.md`;
    const absolute = safePath(state.worktree, file);
    if (existsSync(absolute))
      sections.push(`DOCUMENT ${file}\n${readFileSync(absolute, "utf8")}`);
  }
  const history = Object.fromEntries(
    ["intent", "spec", "plan", "test-plan", "unit-tests", "implementation", "verify"].map((name) => {
      const record = state.stations[name as Station];
      return [name, {
        status: record?.status,
        approval: record?.approval ? { actor: record.approval.actor, at: record.approval.at } : undefined,
        summary: record?.summary,
        findings: record?.findings,
        checks: record?.checks.map(({ evidenceHashes: _hashes, ...check }) => check),
      }];
    }),
  );
  sections.push(`APPROVAL AND CHECK HISTORY (runner-recorded):\n${JSON.stringify(history)}`);
  sections.push(`TESTS-FIRST COMMIT: ${state.testsFirstCommit ?? "not recorded"}`);
  sections.push(`EXACT PUBLICATION PREVIEW (title, body and candidate diff):\n${preview}`);
  return sections.join("\n\n");
}
