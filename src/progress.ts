import type { AutopilotLimits, RevisionItem, RevisionProgress } from "./product-types.ts";
import type { UsageTotals } from "./usage.ts";

// Autopilot progress guards: stop autonomous revision when it no longer
// changes anything, and stop autopilot when the feature's usage reaches
// its limit. Both hand the station to a human; neither decides for them.

/** Word overlap at or above which revision feedback counts as repeated. */
export const repeatedFeedbackOverlap = 0.8;

function words(text: string): Set<string> {
  return new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => word.length > 2));
}

/** Share of distinct words (3+ characters) two texts have in common, 0 to 1. */
export function feedbackOverlap(a: string, b: string): number {
  const left = words(a);
  const right = words(b);
  if (!left.size && !right.size) return 1;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared++;
  return shared / (left.size + right.size - shared);
}

/**
 * Why another revision would repeat the last one, or undefined. `produced`
 * is the revision that produced the current candidate; its progress records
 * the candidate it was asked to change.
 */
export function revisionStall(
  produced: RevisionItem | undefined,
  current: RevisionProgress,
  feedback: string,
): string | undefined {
  const before = produced?.progress;
  if (!produced || !before) return undefined;
  if (before.content === current.content)
    return "The last revision produced the same candidate it was asked to change.";
  const overlap = feedbackOverlap(produced.feedback, feedback);
  if (overlap >= repeatedFeedbackOverlap)
    return `The product agent asked for the same changes again (${Math.round(overlap * 100)}% of the words repeat the last revision request).`;
  if (current.problems !== "[]" && before.problems === current.problems)
    return "The last revision left the same required checks failing.";
  return undefined;
}

/** Tokens that count against the limit; cache reads are excluded. */
export function billableTokens(totals: UsageTotals): number {
  return totals.uncachedInputTokens + totals.cacheWriteTokens + totals.outputTokens;
}

/** Why the feature's usage has reached a limit, or undefined. */
export function budgetReached(totals: UsageTotals, limits: AutopilotLimits): string | undefined {
  if (limits.costUsd !== undefined && totals.costUsd >= limits.costUsd)
    return `The feature has used $${totals.costUsd.toFixed(2)} of reported provider cost; the autopilot limit is $${limits.costUsd.toFixed(2)}.`;
  const tokens = billableTokens(totals);
  if (limits.tokens !== undefined && tokens >= limits.tokens)
    return `The feature has used ${tokens.toLocaleString("en-US")} billable tokens; the autopilot limit is ${limits.tokens.toLocaleString("en-US")}.`;
  return undefined;
}

/** Warns when a cost limit cannot be enforced because calls report no cost. */
export function unenforcedCostLimit(totals: UsageTotals, limits: AutopilotLimits): string | undefined {
  if (limits.costUsd === undefined || !totals.callsWithoutCost) return undefined;
  return `${totals.callsWithoutCost} of ${totals.calls} provider calls reported no cost, so the $${limits.costUsd.toFixed(2)} limit counts only the rest. Set a token limit to bound them.`;
}
