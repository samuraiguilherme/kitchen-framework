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

export interface ProviderUsageSummary {
  calls: number;
  callsWithUsage: number;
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
}

export function summarizeProviderUsage(providers: ProviderMetrics[]): ProviderUsageSummary {
  const summary: ProviderUsageSummary = {
    calls: providers.length,
    callsWithUsage: 0,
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
  };
  for (const provider of providers) {
    if (provider.reportedCostUsd !== undefined && Number.isFinite(provider.reportedCostUsd)) {
      summary.reportedCostUsd += provider.reportedCostUsd;
      summary.callsWithCost++;
    }
    if (provider.tokens) {
      summary.inputTokens += provider.tokens.knownInputTokens;
      summary.unclassifiedInputTokens += provider.tokens.knownInputTokens;
      summary.outputTokens += provider.tokens.knownOutputTokens;
      summary.callsWithUsage++;
      summary.complete &&= provider.tokens.usageComplete;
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
      /^(Human\/model conversation|Rubric|Station boundaries|Existing template|Context|Human revision request|KITCHEN OUTPUT CONTRACT|DOCUMENT [^\n]+|CHECK PROFILES|LOCAL RUN STATE|RUNNER PREPARATION|DISCOVERY|SPECIALIST ANALYSIS|FILE PROPOSAL GROUP|DIFF|UNTRACKED FILES)/.exec(
        line,
      );
    if (heading) name = heading[1]!;
    sections[name] = (sections[name] ?? 0) + Buffer.byteLength(line);
  }
  return sections;
}
