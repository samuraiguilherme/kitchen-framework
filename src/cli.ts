import { parseArgs } from "node:util";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { Kitchen } from "./kitchen.ts";
import { autopilot } from "./autopilot.ts";
import { doctor } from "./doctor.ts";
import { evaluate } from "./evaluate.ts";
import { evaluateProduct, isProductEvaluationKind } from "./evaluate-product.ts";
import { exportDisagreements, shadowAgreement } from "./product-agreement.ts";
import { initializeProject, projectRoot } from "./project.ts";
import { requireAwaitingApproval, stationOrder } from "./domain.ts";
import { featureSummary, nextStepSummary } from "./console.ts";
import { Storage } from "./storage.ts";
import {
  generalizeDecision,
  initializeProductBrief,
  listDecisions,
  promoteDecision,
  retractDecision,
} from "./product-commands.ts";
import { readTimings, renderTimings } from "./timings.ts";
import { readUsage, renderUsage } from "./usage.ts";
import { readReviewValue, renderReviewValue } from "./review-value.ts";
import { promoteLesson, readLessonsReport, renderLessons, retireLesson } from "./lessons.ts";
import type { FeatureState, Station } from "./types.ts";

const usage = `Local Development Kitchen
  kitchen init [--base <branch>] [--author <codex|claude>] [--review <codex|claude>] [--product]
  kitchen doctor
  kitchen start <feature> --request-file <path> [--issue <url>]
  kitchen run <feature> <station> [--feedback-file <path>] [--observations <json>] [--force]
  kitchen prepare <feature> --preparation <json>
  kitchen approve <feature> <station> --actor <name> [--resolutions <json>] [--minutes <n>] [--expect-run <id>]
  kitchen autopilot <feature> [--until <station>] [--max-cost-usd <n>] [--max-tokens <n>] [--json]
  kitchen status <feature>
  kitchen report <feature> [--output <path>]
  kitchen timings <feature> [--json]
  kitchen usage [<feature>] [--station <s>] [--since <iso-date>] [--json]
  kitchen review-value [<feature>] [--station <s>] [--json]
  kitchen lessons [--station <s>] [--min-features <n>] [--json]
  kitchen lessons promote <LC-id> --text <lesson> --actor <name> [--stations <a,b>] [--role <author|review|both>]
  kitchen lessons retire <L-n> --actor <name> [--reason <text>]
  kitchen evaluate <station> [--labels <json>] [--live]
  kitchen evaluate <product-answer|product-assess|product-acceptance> [--station <s>] [--dataset <json>] [--labels <json>] [--repeats <n>] [--live]
  kitchen publish <feature> --preview
  kitchen publish <feature>
  kitchen product init
  kitchen product adopt <feature> --ref <commit> --actor <name>
  kitchen product ask <feature> <station>
  kitchen product decisions [--feature <feature>] [--json]
  kitchen product generalize <LD-n> --actor <name> [--topics <a,b>] [--global] [--stations <a,b>]
  kitchen product retract <LD-n> --actor <name> [--reason <text>]
  kitchen product promote <LD-n> --actor <name>
  kitchen product agreement [<feature>] [--reveal-shadow] [--export <json>] [--json]
  kitchen product eligibility <feature> [<station>] [--json]
Stations: ${stationOrder.join(", ")}
Every run pauses for human approval. Model review is opt-in per station.
Interactive runs ask for manual check observations and evidence file paths.
Publication requires its own preview and approval.
The product agent is opt-in (product.enabled) and answers station questions from the
committed docs/product brief; anything it cannot support goes to a human.
Add --cwd <path> to select a project (defaults to the current directory).
File arguments are resolved relative to that directory.
Add --json to init, start, run, approve or status for machine-readable output.`;
async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      json: { type: "boolean" },
      preview: { type: "boolean" },
      live: { type: "boolean" },
      cwd: { type: "string" },
      base: { type: "string" },
      author: { type: "string" },
      review: { type: "string" },
      "request-file": { type: "string" },
      request: { type: "string" },
      issue: { type: "string" },
      actor: { type: "string" },
      "feedback-file": { type: "string" },
      feedback: { type: "string" },
      resolutions: { type: "string" },
      observations: { type: "string" },
      preparation: { type: "string" },
      output: { type: "string" },
      labels: { type: "string" },
      minutes: { type: "string" },
      product: { type: "boolean" },
      ref: { type: "string" },
      feature: { type: "string" },
      topics: { type: "string" },
      stations: { type: "string" },
      global: { type: "boolean" },
      reason: { type: "string" },
      dataset: { type: "string" },
      station: { type: "string" },
      repeats: { type: "string" },
      "reveal-shadow": { type: "boolean" },
      export: { type: "string" },
      until: { type: "string" },
      "max-cost-usd": { type: "string" },
      "max-tokens": { type: "string" },
      "expect-run": { type: "string" },
      since: { type: "string" },
      force: { type: "boolean" },
      text: { type: "string" },
      role: { type: "string" },
      "min-features": { type: "string" },
    },
  });
  if (values.help || !positionals.length) {
    console.log(usage);
    return;
  }
  const [command, feature, selected] = positionals;
  if (![
    "init", "doctor", "evaluate", "start", "prepare", "run", "approve",
    "status", "report", "timings", "usage", "review-value", "lessons", "publish", "product", "autopilot",
  ].includes(command!))
    throw new Error("Unknown command.\n" + usage);
  if (values.base !== undefined && command !== "init")
    throw new Error(
      "--base is only supported by kitchen init. Edit kitchen.config.json to change an existing project's base.",
    );
  for (const role of ["author", "review"] as const)
    if (values[role] !== undefined && command !== "init")
      throw new Error(
        `--${role} is only supported by kitchen init. Edit providers.${role} in kitchen.config.json or kitchen.config.local.json for an existing project.`,
      );
  const cwd = path.resolve(values.cwd ?? process.cwd());
  const quotedCwd = cwd.replaceAll("'", process.platform === "win32" ? "''" : "'\\''");
  const invocation = values.cwd ? `kitchen --cwd '${quotedCwd}'` : "kitchen";
  const root = await projectRoot(cwd);
  if (command === "init") {
    const result = await initializeProject(root, {
      base: values.base, author: values.author, review: values.review,
    });
    if (values.product) {
      const brief = initializeProductBrief(root);
      result.created.push(...brief.created);
      result.preserved.push(...brief.preserved);
    }
    console.log(
      values.json ? JSON.stringify(result, null, 2) : [
        `Kitchen initialized at ${root}`,
        `Base: ${result.base}`,
        `Author: ${result.author}; reviewer: ${result.review} (model review is opt-in per station)`,
        ...result.created.map((file) => `Created/updated: ${file}`),
        ...result.preserved.map((file) => `Preserved: ${file}`),
        "Configure finite check profiles in kitchen.config.json before the test-plan station.",
        `Next: ${invocation} doctor`,
      ].join("\n"),
    );
    return;
  }
  const kitchen = new Kitchen({ root });
  const list = (value?: string) => (value ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  async function productCommand([sub, first, second]: string[]): Promise<void> {
    const print = (value: unknown, text: string) => console.log(values.json ? JSON.stringify(value, null, 2) : text);
    if (sub === "init") {
      const result = initializeProductBrief(root);
      print(result, [
        ...result.created.map((file) => `Created: ${file}`),
        ...result.preserved.map((file) => `Preserved: ${file}`),
        "Fill in docs/product, commit it to your base branch, then set product.enabled to true in kitchen.config.json.",
      ].join("\n"));
    } else if (sub === "adopt") {
      if (!first || !values.ref) throw new Error("Usage: kitchen product adopt <feature> --ref <commit> --actor <name>");
      const { state, staled } = await kitchen.adopt(first, values.ref, values.actor ?? "");
      print(state, `Adopted product authority ${state.authority?.id} at ${state.authority?.ref}.` +
        (staled.length ? `\nStale (rerun these): ${staled.join(", ")}` : ""));
    } else if (sub === "ask") {
      const state = await kitchen.productAsk(first ?? "", station(second), {
        signal: controller.signal, onProgress: (message) => console.error(message),
      });
      printFeature(state, station(second));
    } else if (sub === "eligibility") {
      const state = await kitchen.status(first ?? "");
      if (!kitchen.product.active(state)) throw new Error(`Feature ${first} is not product-active.`);
      const stations = second ? [station(second)] : stationOrder;
      const results = stations.map((name) => kitchen.product.eligibility(state, name));
      print(results, results.map((result) => result.eligible
        ? `${result.station}: eligible for product approval.`
        : `${result.station} (${result.mode}): not eligible. ${result.reasons.join(" ")}`).join("\n"));
    } else if (sub === "agreement") {
      const report = shadowAgreement(root, first);
      const reveal = values["reveal-shadow"] === true;
      const shown = reveal ? report : { ...report, pending: report.pending.map(({ verdict: _hidden, rationale: _why, ...pair }) => pair) };
      const exported = values.export ? exportDisagreements(root, report, path.resolve(cwd, values.export)) : undefined;
      const percent = report.agreement === null ? "n/a" : `${Math.round(report.agreement * 100)}%`;
      print({ ...shown, ...(exported !== undefined ? { exported } : {}) }, [
        `Shadow verdicts across ${report.features.length} feature(s): ${report.decided.length} decided, ${report.pending.length} awaiting a human, ${report.invalidated} invalidated, ${report.skipped} skipped.`,
        `Agreement: ${percent}.`,
        "Agent verdict \u2192 human outcome (approved / revised / rejected):",
        ...(["approve", "revise", "escalate"] as const).map((verdict) =>
          `  ${verdict.padEnd(8)} ${report.matrix[verdict].approved} / ${report.matrix[verdict].revised} / ${report.matrix[verdict].rejected}`),
        ...report.falseApprovals.map((pair) => `False approval: ${pair.feature}/${pair.station} (${pair.runId}) was ${pair.outcome} by a human.`),
        ...report.missedApprovals.map((pair) => `Missed approval: ${pair.feature}/${pair.station} (${pair.runId}): agent said ${pair.verdict}.`),
        ...(reveal
          ? report.pending.map((pair) => `Pending: ${pair.feature}/${pair.station} (${pair.runId}): agent says ${pair.verdict}. ${pair.rationale ?? ""}`)
          : report.pending.length ? ["Pending verdicts are hidden so they cannot anchor your review; add --reveal-shadow to show them."] : []),
        ...(exported !== undefined ? [`Exported ${exported} disagreement case(s) to ${values.export}.`] : []),
      ].join("\n"));
    } else if (sub === "decisions") {
      const decisions = listDecisions(root, values.feature);
      print(decisions, decisions.length ? decisions.map(({ entry, status, scope, appliesTo }) =>
        `${entry.id} [${entry.kind}, ${scope}, ${status}] ${entry.feature}/${entry.station ?? "-"} ${entry.topic}/${entry.subject}${appliesTo.global ? " (global)" : ""}: ${entry.answer}`,
      ).join("\n") : "No product decisions recorded.");
    } else if (sub === "generalize") {
      const entry = await generalizeDecision(root, first ?? "", {
        actor: values.actor, topics: list(values.topics), global: values.global === true, stations: list(values.stations),
      });
      print(entry, `${first} now applies product-wide (store revision ${entry.seq}). Affected features become stale the next time they are used.`);
    } else if (sub === "retract") {
      const entry = await retractDecision(root, first ?? "", { actor: values.actor, reason: values.reason });
      print(entry, `${first} retracted (store revision ${entry.seq}). Stations that relied on it become stale.`);
    } else if (sub === "promote") {
      const result = promoteDecision(root, first ?? "", { actor: values.actor });
      print(result, `${result.line}\nAppended to ${result.file}. Review and commit it, then adopt the new authority in each feature.`);
    } else throw new Error("Unknown product command.\n" + usage);
  }
  const controller = new AbortController();
  const cancel = () => {
    controller.abort();
    console.error(
      "Cancelling owned subprocesses; state will remain recoverable.",
    );
  };
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  let terminal: ReturnType<typeof createInterface> | undefined;
  const ask = process.stdin.isTTY
    ? (question: string) => {
        terminal ??= createInterface({
          input: process.stdin,
          output: values.json ? process.stderr : process.stdout,
        });
        return terminal.question(question + "\n> ", {
          signal: controller.signal,
        });
      }
    : undefined;
  const readJson = (file?: string) =>
    file
      ? JSON.parse(readFileSync(path.resolve(cwd, file), "utf8"))
      : undefined;
  const station = (value?: string): Station => {
    if (!stationOrder.includes(value as Station))
      throw new Error("Select a valid station: " + stationOrder.join(", "));
    return value as Station;
  };
  const printFeature = (state: FeatureState, selected?: Station) => {
    console.log(
      values.json
        ? JSON.stringify(state, null, 2)
        : featureSummary(state, selected, invocation),
    );
    if (values.json && (command === "run" || command === "approve")) {
      const next = nextStepSummary(state, invocation);
      if (next) console.error(next);
    }
  };
  try {
    if (command === "doctor") {
      const results = await doctor(root, {
        signal: controller.signal,
        onProgress: (message) => console.error(message),
      });
      console.log(JSON.stringify(results, null, 2));
      if (results.some((r) => r.required && r.status !== "passed"))
        process.exitCode = 1;
      return;
    }
    if (command === "evaluate" && isProductEvaluationKind(feature)) {
      const repeats = values.repeats === undefined ? undefined : Number(values.repeats);
      const result = await evaluateProduct(root, feature, {
        station: values.station === undefined ? undefined : station(values.station),
        dataset: values.dataset ? path.resolve(cwd, values.dataset) : undefined,
        labels: values.labels ? path.resolve(cwd, values.labels) : undefined,
        live: values.live,
        repeats,
        signal: controller.signal,
        onProgress: (message) => console.error(message),
      });
      console.log(JSON.stringify(result, null, 2));
      if (result.measured && !result.eligible) process.exitCode = 1;
      return;
    }
    if (command === "evaluate") {
      console.log(
        JSON.stringify(
          await evaluate(root, station(feature), {
            labels: values.labels
              ? path.resolve(cwd, values.labels)
              : undefined,
            live: values.live,
            signal: controller.signal,
          }),
          null,
          2,
        ),
      );
      return;
    }
    if (command === "product") {
      await productCommand(positionals.slice(1));
      return;
    }
    if (command === "review-value") {
      const report = readReviewValue(root, { feature, station: values.station === undefined ? undefined : station(values.station) });
      console.log(values.json ? JSON.stringify(report, null, 2) : renderReviewValue(report));
      return;
    }
    if (command === "lessons") {
      // positionals: lessons [promote|retire] [<id>]
      const print = (value: unknown, text: string) => console.log(values.json ? JSON.stringify(value, null, 2) : text);
      if (feature === "promote") {
        const result = promoteLesson(root, selected ?? "", {
          actor: values.actor, text: values.text, stations: list(values.stations), role: values.role,
        });
        print(result, `${result.line}\nAppended to ${result.file}. Review and commit it; it reaches ${result.lesson.stations.join(", ")} prompts from the next run.`);
      } else if (feature === "retire") {
        const result = retireLesson(root, selected ?? "", { actor: values.actor, reason: values.reason });
        print(result, `${result.line}\nUpdated ${result.file}. Review and commit it.`);
      } else if (feature === undefined) {
        const minFeatures = values["min-features"] === undefined ? undefined : Number(values["min-features"]);
        if (minFeatures !== undefined && (!Number.isInteger(minFeatures) || minFeatures < 1))
          throw new Error("--min-features must be a positive integer.");
        const report = readLessonsReport(root, {
          station: values.station === undefined ? undefined : station(values.station), minFeatures,
        });
        print(report, renderLessons(report, invocation));
      } else throw new Error("Unknown lessons command.\n" + usage);
      return;
    }
    if (!feature) throw new Error("Feature name required.");
    if (command === "autopilot") {
      const limit = (flag: "max-cost-usd" | "max-tokens", integer: boolean) => {
        const text = values[flag];
        if (text === undefined) return undefined;
        const value = Number(text);
        if (!text.trim() || !(value > 0) || !Number.isFinite(value) || (integer && !Number.isInteger(value)))
          throw new Error(`--${flag} must be a positive ${integer ? "integer" : "number"}.`);
        return value;
      };
      const costUsd = limit("max-cost-usd", false);
      const tokens = limit("max-tokens", true);
      const result = await autopilot(kitchen, feature, {
        until: values.until === undefined ? undefined : station(values.until),
        limits: { ...(costUsd !== undefined ? { costUsd } : {}), ...(tokens !== undefined ? { tokens } : {}) },
        signal: controller.signal,
        onProgress: (message) => console.error(message),
        invocation,
      });
      console.log(values.json ? JSON.stringify({ status: result.status, halt: result.halt, steps: result.steps }, null, 2) : [
        `Autopilot ${result.status}${result.halt ? `: ${result.halt.reason}${result.halt.station ? ` at ${result.halt.station}` : ""}` : ""}.`,
        ...(result.steps.length ? [`Steps: ${result.steps.join(", ")}.`] : []),
        ...(result.halt?.detail ? [result.halt.detail] : []),
        ...(result.state.pr ? [`Draft PR: ${result.state.pr}`] : []),
        ...(result.halt?.next ? [`Next: ${result.halt.next}`, `Then: ${invocation} autopilot ${feature}`] : []),
      ].join("\n"));
      if (result.status === "halted") process.exitCode = 3;
      return;
    }
    if (command === "usage") {
      const report = readUsage(root, { feature, station: values.station, since: values.since });
      console.log(values.json ? JSON.stringify(report, null, 2) : renderUsage(report));
      return;
    }
    if (command === "timings") {
      const report = readTimings(root, feature);
      console.log(values.json ? JSON.stringify(report, null, 2) : renderTimings(report));
      return;
    }
    if (command === "start") {
      const request = values["request-file"]
        ? readFileSync(path.resolve(cwd, values["request-file"]), "utf8")
        : (values.request ??
          (ask
            ? await ask("What problem and outcome should this feature address?")
            : ""));
      const started = await kitchen.start(feature, { request, issue: values.issue });
      if (started.authority === null)
        console.error(
          "Product support is enabled, but the base has no docs/product/policy.json. This feature's questions go to a human. Commit a brief, then run kitchen product adopt.",
        );
      printFeature(started);
    } else if (command === "prepare") {
      if (!values.preparation)
        throw new Error(
          "Supply --preparation <json> with approved runtime files, setupProfiles and check IDs.",
        );
      const state = await kitchen.prepare(
        feature,
        readJson(values.preparation),
        {
          signal: controller.signal,
          onProgress: (message) => console.error(message),
        },
      );
      printFeature(state);
      if (state.preparation?.status !== "passed") process.exitCode = 1;
    } else if (command === "run") {
      const feedback = values["feedback-file"]
        ? readFileSync(path.resolve(cwd, values["feedback-file"]), "utf8")
        : values.feedback;
      const observations = readJson(values.observations);
      if (
        observations &&
        (!Array.isArray(observations) ||
          observations.some(
            (o) =>
              !o.id ||
              typeof o.observation !== "string" ||
              !Array.isArray(o.evidence) ||
              !["passed", "failed", "not-applicable"].includes(o.status),
          ))
      )
        throw new Error("Invalid human observations JSON.");
      const chosen = station(selected);
      printFeature(
        await kitchen.run(feature, chosen, {
          ask,
          feedback,
          force: values.force,
          signal: controller.signal,
          observations,
          onProgress: (message) => console.error(message),
        }),
        chosen,
      );
    } else if (command === "approve") {
      const chosen = station(selected);
      const state = await kitchen.status(feature);
      if (state.stations[chosen]?.status === "awaiting-input") {
        printFeature(state, chosen);
        if (!values.json)
          console.log("\nApproval paused; no approval recorded.");
        return;
      }
      if (state.stations[chosen]?.status !== "awaiting-approval")
        printFeature(state, chosen);
      requireAwaitingApproval(state, chosen, invocation);
      const actor =
        values.actor ??
        (ask ? await ask("Your name for this acceptance record?") : "");
      const resolutions = readJson(values.resolutions);
      if (
        resolutions &&
        (typeof resolutions !== "object" ||
          Array.isArray(resolutions) ||
          Object.values(resolutions).some(
            (r) => typeof r !== "string" || !r.trim(),
          ))
      )
        throw new Error(
          "Resolutions must map finding IDs to your reason for disputing them.",
        );
      const reviewMinutes =
        values.minutes === undefined ? undefined : Number(values.minutes);
      if (
        reviewMinutes !== undefined &&
        (!Number.isFinite(reviewMinutes) || reviewMinutes < 0)
      )
        throw new Error("Review minutes must be a nonnegative number.");
      printFeature(
        await kitchen.approve(feature, chosen, {
          actor,
          resolutions,
          reviewMinutes,
          ...(values["expect-run"] ? { expected: { runId: values["expect-run"] } } : {}),
          signal: controller.signal,
          onProgress: (message) => console.error(message),
        }),
        chosen,
      );
    } else if (command === "status")
      printFeature(await kitchen.status(feature));
    else if (command === "report") {
      const report = await kitchen.report(feature);
      if (values.output) {
        const target = path.resolve(cwd, values.output);
        writeFileSync(target, report);
        console.log(target);
      } else console.log(report);
    } else if (command === "publish")
      console.log(
        JSON.stringify(
          await kitchen.publish(feature, {
            preview: values.preview,
            signal: controller.signal,
            onProgress: (message) => console.error(message),
          }),
          null,
          2,
        ),
      );
    else throw new Error("Unknown command.\n" + usage);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (
      feature && (command === "run" || command === "approve") &&
      !/^Next:/m.test(message)
    ) {
      try {
        // Only suggest status when this feature has readable saved state.
        new Storage(root).read(feature);
      } catch {
        throw error;
      }
      throw new Error(`${message}\nNext: ${invocation} status ${feature}`, { cause: error });
    }
    throw error;
  } finally {
    terminal?.close();
    process.removeListener("SIGINT", cancel);
    process.removeListener("SIGTERM", cancel);
  }
}
main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
