import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { validateFeature } from "./domain.ts";
import type { ProviderMetrics, RunMetrics } from "./types.ts";

/** One provider call, as recorded in a run's metrics.json. */
export interface UsageCall {
  feature: string;
  runId: string;
  startedAt?: string;
  station?: string;
  call: string;
  role?: string;
  model?: string;
  costUsd?: number;
  uncachedInputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  turns?: number;
  toolCount: number;
  durationMs: number;
}

export interface UsageTotals {
  calls: number;
  costUsd: number;
  callsWithoutCost: number;
  uncachedInputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  turns: number;
  toolCount: number;
}

export interface UsageReport {
  features: string[];
  station?: string;
  calls: UsageCall[];
  runs: Array<{ feature: string; runId: string; station?: string; startedAt?: string } & UsageTotals>;
  byCall: Array<{ station?: string; call: string } & UsageTotals>;
  byStation: Array<{ station?: string } & UsageTotals>;
  totals: UsageTotals;
  warnings: string[];
}

const number = (value: unknown): number => typeof value === "number" && Number.isFinite(value) ? value : 0;

function callOf(feature: string, run: RunMetrics, provider: ProviderMetrics): UsageCall {
  const usage = provider.usage ?? {};
  return {
    feature,
    runId: run.runId ?? "",
    startedAt: run.startedAt,
    station: provider.station ?? run.station,
    // `attempt` names the evidence directory: author, review, product-assess-decisions, ...
    call: provider.attempt ?? provider.role ?? "unknown",
    role: provider.role,
    model: provider.model,
    costUsd: Number.isFinite(provider.reportedCostUsd) ? provider.reportedCostUsd : undefined,
    uncachedInputTokens: number(usage.input_tokens),
    cacheWriteTokens: number(usage.cache_creation_input_tokens) + number(usage.cache_write_input_tokens),
    cacheReadTokens: number(usage.cache_read_input_tokens),
    outputTokens: number(usage.output_tokens),
    turns: provider.turns,
    toolCount: provider.toolCount ?? 0,
    durationMs: number(provider.durationMs),
  };
}

function total(calls: UsageCall[]): UsageTotals {
  return {
    calls: calls.length,
    costUsd: calls.reduce((sum, call) => sum + (call.costUsd ?? 0), 0),
    callsWithoutCost: calls.filter((call) => call.costUsd === undefined).length,
    uncachedInputTokens: calls.reduce((sum, call) => sum + call.uncachedInputTokens, 0),
    cacheWriteTokens: calls.reduce((sum, call) => sum + call.cacheWriteTokens, 0),
    cacheReadTokens: calls.reduce((sum, call) => sum + call.cacheReadTokens, 0),
    outputTokens: calls.reduce((sum, call) => sum + call.outputTokens, 0),
    turns: calls.reduce((sum, call) => sum + (call.turns ?? 0), 0),
    toolCount: calls.reduce((sum, call) => sum + call.toolCount, 0),
  };
}

function group<L extends object>(calls: UsageCall[], key: (call: UsageCall) => string, label: (call: UsageCall) => L): Array<L & UsageTotals> {
  const groups = new Map<string, UsageCall[]>();
  for (const call of calls) groups.set(key(call), [...(groups.get(key(call)) ?? []), call]);
  return [...groups.values()]
    .map((members) => ({ ...label(members[0]!), ...total(members) }))
    .sort((a, b) => b.costUsd - a.costUsd);
}

/**
 * Provider usage per run, station and call, read from saved run metrics.
 * Cost is the provider-reported API-equivalent figure (Claude `total_cost_usd`).
 */
export function readUsage(root: string, options: { feature?: string; station?: string; since?: string } = {}): UsageReport {
  const base = path.join(root, ".kitchen/features");
  if (options.feature) validateFeature(options.feature);
  const features = options.feature
    ? [options.feature]
    : existsSync(base) ? readdirSync(base, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name) : [];
  const warnings: string[] = [];
  const calls: UsageCall[] = [];
  for (const feature of features) {
    const runs = path.join(base, feature, "runs");
    if (!existsSync(runs)) {
      if (options.feature) throw new Error(`No saved runs for ${feature}.`);
      continue;
    }
    for (const entry of readdirSync(runs, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = path.join(runs, entry.name, "metrics.json");
      if (!existsSync(file)) continue;
      let run: RunMetrics;
      try { run = JSON.parse(readFileSync(file, "utf8")); }
      catch { warnings.push(`Unreadable metrics: ${path.relative(root, file)}`); continue; }
      if (options.since && (run.startedAt ?? "") < options.since) continue;
      for (const provider of run.providers ?? []) {
        const call = callOf(feature, { ...run, runId: run.runId ?? entry.name }, provider);
        if (!options.station || call.station === options.station) calls.push(call);
      }
    }
  }
  calls.sort((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? ""));
  return {
    features,
    station: options.station,
    calls,
    runs: group(calls, (call) => `${call.feature}/${call.runId}`, (call) => ({
      feature: call.feature, runId: call.runId, station: call.station, startedAt: call.startedAt,
    })).sort((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? "")),
    byCall: group(calls, (call) => `${call.station}/${call.call}`, (call) => ({ station: call.station, call: call.call })),
    byStation: group(calls, (call) => String(call.station), (call) => ({ station: call.station })),
    totals: total(calls),
    warnings,
  };
}

export function renderUsage(report: UsageReport): string {
  const usd = (value: number) => `$${value.toFixed(2)}`;
  const share = (value: number) => report.totals.costUsd > 0 ? `${((100 * value) / report.totals.costUsd).toFixed(0)}%` : "-";
  const k = (value: number) => value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value);
  const row = (label: string, value: UsageTotals) =>
    `| ${label} | ${usd(value.costUsd)} | ${share(value.costUsd)} | ${k(value.cacheWriteTokens)} | ${k(value.cacheReadTokens)} | ${k(value.uncachedInputTokens)} | ${k(value.outputTokens)} | ${value.turns || "-"} | ${value.toolCount || "-"} | ${value.calls} |`;
  const header = (label: string) => [
    `| ${label} | Cost | Share | Cache write | Cache read | Uncached input | Output | Turns | Tools | Calls |`,
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  return [
    `# Provider usage: ${report.features.join(", ") || "no features"}${report.station ? ` (station ${report.station})` : ""}`,
    "Cost is the API-equivalent figure the provider reported. Turns and tools are recorded for Claude calls made with stream-json output; older runs show -.",
    ["## By station", ...header("Station"), ...report.byStation.map((value) => row(value.station ?? "unknown", value))].join("\n"),
    ["## By call", ...header("Station / call"), ...report.byCall.map((value) => row(`${value.station ?? "unknown"} / ${value.call}`, value))].join("\n"),
    ["## By run", ...header("Run"), ...report.runs.map((value) => row(`${value.startedAt?.slice(0, 16) ?? "?"} ${value.feature} ${value.runId.slice(0, 8)} ${value.station ?? ""}`, value))].join("\n"),
    `Total: ${usd(report.totals.costUsd)} across ${report.totals.calls} calls${report.totals.callsWithoutCost ? ` (${report.totals.callsWithoutCost} without a reported cost)` : ""}.`,
    ...report.warnings,
  ].join("\n\n");
}
