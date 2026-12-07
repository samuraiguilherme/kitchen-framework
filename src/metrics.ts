import { performance } from "node:perf_hooks";
import { hash } from "./domain.ts";
import type { ProviderMetrics, RunMetrics } from "./types.ts";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { replaceFileSync } from "./atomic-file.ts";

const checkpoints = new WeakMap<RunMetrics, () => void>();
export function persistMetrics(metrics: RunMetrics, directory: string): () => void {
  const save = () => {
    const file = path.join(directory, "metrics.json");
    writeFileSync(file + ".tmp", JSON.stringify(metrics, null, 2));
    replaceFileSync(file + ".tmp", file);
  };
  checkpoints.set(metrics, save);
  save();
  return save;
}

export function runMetrics(): RunMetrics {
  return {
    startedAt: new Date().toISOString(),
    humanWaitMs: 0,
    phases: [],
    promptBytes: [],
    providers: [],
  };
}

/** Flatten provider cache counters while preserving the total-input semantics. */
export function normalizeProviderUsage(value: unknown): Record<string, number> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const usage = Object.fromEntries(Object.entries(raw).filter(
    (entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1]),
  )) as Record<string, number>;
  const inputDetails = raw.input_tokens_details;
  if (inputDetails && typeof inputDetails === "object" && !Array.isArray(inputDetails)) {
    const details = inputDetails as Record<string, unknown>;
    if (typeof details.cached_tokens === "number" && Number.isFinite(details.cached_tokens))
      usage.cache_read_input_tokens = details.cached_tokens;
    const write = typeof details.cache_write_tokens === "number" && Number.isFinite(details.cache_write_tokens)
      ? details.cache_write_tokens
      : (() => {
          const buckets = details.cache_write_tokens_details;
          if (!buckets || typeof buckets !== "object" || Array.isArray(buckets)) return undefined;
          const numbers = Object.values(buckets as Record<string, unknown>);
          return numbers.length && numbers.every((item) => typeof item === "number" && Number.isFinite(item))
            ? (numbers as number[]).reduce((sum, item) => sum + item, 0)
            : undefined;
        })();
    if (write !== undefined) usage.cache_write_input_tokens = write;
  }
  const promptDetails = raw.prompt_tokens_details;
  if (typeof usage.cache_read_input_tokens !== "number" && promptDetails &&
    typeof promptDetails === "object" && !Array.isArray(promptDetails)) {
    const cached = (promptDetails as Record<string, unknown>).cached_tokens;
    if (typeof cached === "number" && Number.isFinite(cached)) usage.cache_read_input_tokens = cached;
  }
  return Object.keys(usage).length ? usage : undefined;
}

export interface ProviderUsageSummary {
  calls: number;
  callsWithUsage: number;
  callsWithCacheUsage: number;
  callsWithCost: number;
  inputTokens: number;
  uncachedInputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  cacheWriteInputTokens: number;
  unclassifiedInputTokens: number;
  outputTokens: number;
  reportedCostUsd: number;
  complete: boolean;
  cacheUsageComplete: boolean;
}

export function summarizeProviderUsage(providers: ProviderMetrics[]): ProviderUsageSummary {
  const summary: ProviderUsageSummary = {
    calls: providers.length,
    callsWithUsage: 0,
    callsWithCacheUsage: 0,
    callsWithCost: 0,
    inputTokens: 0,
    uncachedInputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    cacheWriteInputTokens: 0,
    unclassifiedInputTokens: 0,
    outputTokens: 0,
    reportedCostUsd: 0,
    complete: providers.length > 0,
    cacheUsageComplete: providers.length > 0,
  };
  for (const provider of providers) {
    if (provider.reportedCostUsd !== undefined && Number.isFinite(provider.reportedCostUsd)) {
      summary.reportedCostUsd += provider.reportedCostUsd;
      summary.callsWithCost++;
    }
    if (provider.tokens) {
      summary.inputTokens += provider.tokens.knownInputTokens;
      summary.outputTokens += provider.tokens.knownOutputTokens;
      summary.callsWithUsage++;
      summary.complete &&= provider.tokens.usageComplete;
      const cacheFieldsPresent = provider.tokens.steps.some((step) =>
        Number.isFinite(step.usage?.cacheReadTokens) || Number.isFinite(step.usage?.cacheWriteTokens),
      );
      if (provider.tokens.cacheUsageComplete || cacheFieldsPresent) summary.callsWithCacheUsage++;
      if (provider.tokens.cacheUsageComplete) {
        const read = provider.tokens.cacheReadInputTokens ?? 0;
        const write = provider.tokens.cacheWriteInputTokens ?? 0;
        summary.cacheReadInputTokens += read;
        summary.cacheWriteInputTokens += write;
        summary.cacheCreationInputTokens += write;
        summary.uncachedInputTokens += Math.max(0, provider.tokens.knownInputTokens - read - write);
      } else {
        summary.unclassifiedInputTokens += provider.tokens.knownInputTokens;
        summary.cacheUsageComplete = false;
      }
      continue;
    }
    const usage = provider.usage;
    if (!usage) {
      summary.complete = false;
      continue;
    }
    const splitInputKeys = [
      ["input_tokens", "uncachedInputTokens"],
      ["cache_creation_input_tokens", "cacheCreationInputTokens"],
      ["cache_read_input_tokens", "cacheReadInputTokens"],
      ["cache_write_input_tokens", "cacheWriteInputTokens"],
    ] as const;
    const hasSplitInput = splitInputKeys.some(([key]) => Number.isFinite(usage[key]));
    const hasPromptInput = Number.isFinite(usage.prompt_tokens);
    const hasOutput = Number.isFinite(usage.output_tokens) || Number.isFinite(usage.completion_tokens);
    const hasCacheFields = [
      "cache_creation_input_tokens", "cache_read_input_tokens", "cache_write_input_tokens", "cached_input_tokens",
    ].some((key) => Number.isFinite(usage[key]));
    if (hasCacheFields) summary.callsWithCacheUsage++;
    if (provider.provider === "codex" && Number.isFinite(usage.input_tokens)) {
      const cached = Number.isFinite(usage.cache_read_input_tokens)
        ? usage.cache_read_input_tokens!
        : Number.isFinite(usage.cached_input_tokens) ? usage.cached_input_tokens! : undefined;
      const hasWriteCounter = Number.isFinite(usage.cache_write_input_tokens);
      const written = hasWriteCounter ? usage.cache_write_input_tokens! : 0;
      summary.inputTokens += usage.input_tokens!;
      if (cached !== undefined) summary.cacheReadInputTokens += cached;
      if (hasWriteCounter) {
        summary.cacheWriteInputTokens += written;
        summary.cacheCreationInputTokens += written;
      }
      if (cached !== undefined && hasWriteCounter) {
        summary.uncachedInputTokens += Math.max(0, usage.input_tokens! - cached - written);
      } else {
        summary.unclassifiedInputTokens += Math.max(0, usage.input_tokens! - (cached ?? 0) - written);
        summary.cacheUsageComplete = false;
      }
      if (Number.isFinite(usage.output_tokens)) summary.outputTokens += usage.output_tokens!;
      else if (Number.isFinite(usage.completion_tokens)) summary.outputTokens += usage.completion_tokens!;
      if (Number.isFinite(usage.input_tokens) && hasOutput) summary.callsWithUsage++;
      summary.complete &&= Number.isFinite(usage.input_tokens) && hasOutput;
      continue;
    }
    if (hasSplitInput) {
      for (const [key, field] of splitInputKeys) {
        const value = Number.isFinite(usage[key]) ? usage[key]! : 0;
        summary[field] += value;
        summary.inputTokens += value;
      }
    } else if (hasPromptInput) {
      summary.inputTokens += usage.prompt_tokens!;
      summary.unclassifiedInputTokens += usage.prompt_tokens!;
    }
    if (Number.isFinite(usage.output_tokens)) summary.outputTokens += usage.output_tokens!;
    else if (Number.isFinite(usage.completion_tokens)) summary.outputTokens += usage.completion_tokens!;
    if (hasSplitInput || hasPromptInput || hasOutput) summary.callsWithUsage++;
    summary.complete &&= (hasSplitInput || hasPromptInput) && hasOutput;
    if (provider.provider === "claude") {
      const cacheComplete = Number.isFinite(usage.cache_creation_input_tokens) &&
        Number.isFinite(usage.cache_read_input_tokens);
      summary.cacheUsageComplete &&= cacheComplete;
    } else if (hasSplitInput) {
      summary.cacheUsageComplete &&= hasCacheFields;
    } else {
      summary.cacheUsageComplete = false;
    }
  }
  return summary;
}

export function promptSetFingerprint(metrics: Pick<RunMetrics, "promptBytes" | "providers">): string {
  return hash(JSON.stringify({
    prompts: metrics.promptBytes.map(({ role, fingerprint, total }) => [role, fingerprint ?? null, total]),
    models: metrics.providers.map(({ role, provider, model, attempt }) => [role, provider, model, attempt]),
  }));
}

export async function timed<T>(
  metrics: RunMetrics | undefined,
  phase: string,
  action: () => Promise<T>,
  onProgress?: (message: string) => void,
): Promise<T> {
  onProgress?.(`Preparing ${phase}…`);
  const started = performance.now();
  try {
    return await action();
  } finally {
    metrics?.phases.push({ phase, durationMs: performance.now() - started });
    if (metrics) checkpoints.get(metrics)?.();
  }
}

export function promptSections(prompt: string): Record<string, number> {
  const sections: Record<string, number> = {};
  let name = "instructions";
  for (const line of prompt.split(/(?<=\n)/)) {
    const heading =
      /^(Human\/model conversation|Rubric|Station boundaries|Existing template|Context|Human revision request|KITCHEN OUTPUT CONTRACT|DOCUMENT [^\n]+|CHECK PROFILES|LOCAL RUN STATE|RUNNER PREPARATION|DISCOVERY|SPECIALIST ANALYSIS|FILE PROPOSAL GROUP|ENGINEERING LESSONS|DIFF|UNTRACKED FILES)/.exec(
        line,
      );
    if (heading) name = heading[1]!;
    sections[name] = (sections[name] ?? 0) + Buffer.byteLength(line);
  }
  return sections;
}
