import path from "node:path";
import { gateReady, stationOrder } from "./domain.ts";
import type { FeatureState, Station } from "./types.ts";

export function featureSummary(
  state: FeatureState,
  selected?: Station,
  invocation = "kitchen",
): string {
  const lines = [
    `Feature: ${state.feature}`,
    `Branch: ${state.branch}`,
    `Worktree: ${state.worktree}`,
  ];
  if (state.preparation)
    lines.push(
      `Preparation: ${state.preparation.status} (${state.preparation.runId})`,
      `Artifact: ${state.preparation.artifact}`,
    );
  for (const station of selected ? [selected] : stationOrder) {
    const record = state.stations[station];
    if (!record) continue;
    lines.push("", `${station}: ${record.status}`);
    const summary = record.summary || record.output?.summary;
    if (summary)
      lines.push(
        record.status === "stale"
          ? `Previous run (stale): ${summary}`
          : summary,
      );
    for (const file of record.artifactFiles)
      lines.push(`File: ${path.resolve(state.worktree, file)}`);
    if (record.commit) lines.push(`Commit: ${record.commit}`);
    else if (
      ["intent", "spec", "plan", "test-plan"].includes(station) &&
      record.status === "awaiting-approval"
    )
      lines.push("Commit: pending station approval");
    for (const finding of record.findings)
      lines.push(
        `[${finding.blocking ? "blocking" : "advisory"}] ${finding.id}: ${finding.evidence}`,
        `Resolution: ${finding.resolution}`,
      );
    for (const check of record.checks) {
      lines.push(
        `Check ${check.id}: ${check.status}${check.reason ? ` — ${check.reason}` : ""}`,
      );
      for (const failure of check.failures?.slice(0, 3) ?? [])
        lines.push(`  - ${failure.test}: ${failure.message.split(/\r?\n/, 1)[0]}${failure.location ? ` (${failure.location})` : ""}`);
      const more = (check.failures?.length ?? 0) - 3 + (check.failuresOmitted ?? 0);
      if (more > 0) lines.push(`  - ${more} more failure(s) in ${check.evidence ?? "the check evidence"}`);
    }
    if (record.repair && record.repair.attempts.length > 1)
      for (const attempt of record.repair.attempts)
        lines.push(`Repair ${attempt.attempt === 0 ? "initial" : `pass ${attempt.attempt}`}: ${attempt.outcome}, ${attempt.failing} failing${attempt.files.length ? `; files: ${attempt.files.join(", ")}` : ""}${attempt.detail ? ` (${attempt.detail.split(/\r?\n/, 1)[0]})` : ""}`);
    if (record.status === "awaiting-input") {
      lines.push("Human answers are required before this station can finish.");
      for (const question of record.output?.questions ?? []) {
        lines.push(`- ${question.id}: ${question.text}`);
        const escalation = record.escalations?.find((item) => item.text === question.text);
        if (escalation?.reason) lines.push(`  The product agent escalated this: ${escalation.reason}`);
      }
    }
    if (record.error) lines.push(`Error: ${record.error}`);
  }
  if (state.pr) {
    lines.push("", `Draft PR: ${state.pr}`);
  } else {
    const next = nextStepSummary(state, invocation);
    if (next) lines.push("", next);
  }
  return lines.join("\n");
}

export function nextStepSummary(
  state: FeatureState,
  invocation = "kitchen",
): string {
  if (state.pr) return "";
  const lines: string[] = [];
  if (state.preparation?.status === "failed") {
    lines.push(
      "Correct the recorded preparation failure before authoring.",
      `Next: ${invocation} prepare ${state.feature} --preparation <json>`,
    );
    return lines.join("\n");
  }
  const next = stationOrder.find(
    (station) => state.stations[station]?.status !== "approved",
  );
  if (next) {
    const record = state.stations[next];
    const run =
      next === "publish"
        ? `${invocation} publish ${state.feature} --preview`
        : `${invocation} run ${state.feature} ${next}`;
    let command = run;
    if (record?.status === "awaiting-approval") {
      if (gateReady(record.findings, record.checks, {}))
        command = `${invocation} approve ${state.feature} ${next} --actor <your-name>`;
      else
        lines.push(
          "Resolve blocking findings or check failures before approval.",
        );
    } else if (record?.status === "awaiting-input")
      lines.push(
        "Answer the saved questions interactively, or supply --feedback-file <answers.txt>.",
      );
    if (lines.length) lines.push("");
    lines.push(`Next: ${command}`);
  } else if (state.stations.publish?.status === "approved")
    lines.push(`Next: ${invocation} publish ${state.feature}`);
  return lines.join("\n");
}
