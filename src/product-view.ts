import { hash, stationOrder } from "./domain.ts";
import { decisionContentHash, foldDecisions, type EffectiveDecision } from "./product-decisions.ts";
import { knownTopic, topicAncestors } from "./product-authority.ts";
import type { DecisionEntry, ProductExposure, ProductPolicy } from "./product-types.ts";
import type { ConversationEntry, FeatureState, Station } from "./types.ts";

// The effective view is the set of decisions a station may rely on now:
// human decisions scoped to this feature or generalized to the product, plus
// this feature's own agent decisions under its current authority. Retracted,
// superseded and adopted-away decisions are excluded from prompts and remain
// only as labelled audit history.

export interface ViewContext {
  feature: string;
  authorityId: string;
  policy: ProductPolicy;
}

export function visibleDecisions(entries: DecisionEntry[], context: ViewContext, upTo = Infinity): EffectiveDecision[] {
  return [...foldDecisions(entries, upTo).values()].filter((decision) => {
    const { entry } = decision;
    if (decision.status !== "active") return false;
    if (entry.kind === "agent")
      // Agent decisions never apply outside their feature, and obsolete
      // authority's agent decisions are out of the view.
      return entry.feature === context.feature && entry.authorityId === context.authorityId;
    return decision.scope === "product" || entry.feature === context.feature;
  });
}

// Why a decision is out of the view, for audit labels.
export function obsoleteReason(entries: DecisionEntry[], decisionId: string, context: ViewContext): string | undefined {
  const folded = foldDecisions(entries).get(decisionId);
  if (!folded) return "unknown decision";
  if (folded.status === "retracted") return "retracted";
  if (folded.status === "superseded") return `superseded by ${folded.supersededBy ?? "a later decision"}`;
  if (folded.entry.kind === "agent" && folded.entry.authorityId !== context.authorityId) return "adopted away";
  if (folded.entry.kind === "agent" && folded.entry.feature !== context.feature) return "other feature";
  if (folded.scope !== "product" && folded.entry.feature !== context.feature) return "other feature";
  return undefined;
}

const related = (policy: ProductPolicy, a: string, b: string) =>
  topicAncestors(policy, a).includes(b) || topicAncestors(policy, b).includes(a);

// A decision is relevant to a station when it is global, its topics intersect
// the station's topics through ancestry in either direction, or it names the
// station. Decisions with unknown topics are treated as global.
export function isRelevant(decision: EffectiveDecision, station: Station, stationTopics: string[], policy: ProductPolicy): boolean {
  const { appliesTo } = decision;
  if (appliesTo.global) return true;
  if (appliesTo.stations?.includes(station)) return true;
  const topics = appliesTo.topics.length ? appliesTo.topics : [decision.entry.topic];
  if (topics.some((topic) => !knownTopic(policy, topic))) return true;
  return topics.some((topic) => stationTopics.some((stationTopic) => related(policy, topic, stationTopic)));
}

export function relevantView(
  entries: DecisionEntry[],
  context: ViewContext,
  station: Station,
  stationTopics: string[],
  upTo = Infinity,
): EffectiveDecision[] {
  const index = stationOrder.indexOf(station);
  return visibleDecisions(entries, context, upTo)
    // Decisions this feature makes at later stations are consequences, not
    // inputs, of this station.
    .filter((decision) => !(decision.entry.feature === context.feature && decision.entry.station !== undefined &&
      stationOrder.indexOf(decision.entry.station) > index))
    .filter((decision) => decision.entry.feature === context.feature && decision.entry.station === station
      ? true
      : isRelevant(decision, station, stationTopics, context.policy))
    .sort((a, b) => a.entry.id.localeCompare(b.entry.id, undefined, { numeric: true }));
}

const stateHash = (decision: EffectiveDecision) =>
  hash(JSON.stringify({ status: decision.status, scope: decision.scope, appliesTo: decision.appliesTo }));
const exposed = (decision: EffectiveDecision) => ({
  id: decision.entry.id,
  contentHash: decisionContentHash(decision.entry),
  stateHash: stateHash(decision),
});

export function viewHash(view: EffectiveDecision[]): string {
  return hash(JSON.stringify(view.map(exposed)));
}

export function exposureFor(view: EffectiveDecision[], authorityId: string, storeSeq: number): ProductExposure {
  return { authorityId, storeSeq, decisions: view.map(exposed), viewHash: viewHash(view) };
}

// Decisions added to, removed from or changed within a station's relevant
// view since it was exposed to the author.
export function viewChanges(exposure: ProductExposure, view: EffectiveDecision[]): string[] {
  const before = new Map(exposure.decisions.map((decision) => [decision.id, decision]));
  const now = new Map(view.map((decision) => [decision.entry.id, exposed(decision)]));
  const changed = new Set<string>();
  for (const [id, decision] of now) {
    const previous = before.get(id);
    if (!previous || previous.contentHash !== decision.contentHash || previous.stateHash !== decision.stateHash) changed.add(id);
  }
  for (const id of before.keys()) if (!now.has(id)) changed.add(id);
  return [...changed].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

// Relevant decisions that disagree on the same topic and subject, and human
// decisions that disagree with each other, are conflicts for a human.
export function conflictsIn(view: EffectiveDecision[]): string[][] {
  const groups = new Map<string, EffectiveDecision[]>();
  for (const decision of view) {
    const key = `${decision.entry.topic}\u0000${decision.entry.subject.trim().toLowerCase()}`;
    groups.set(key, [...(groups.get(key) ?? []), decision]);
  }
  return [...groups.values()]
    .filter((group) => new Set(group.map((decision) => decision.entry.answer.trim())).size > 1)
    .map((group) => group.map((decision) => decision.entry.id));
}

// The conversation as authors see it: turns whose decision is out of the view
// are removed; turns without a decision pass through unchanged.
export function effectiveConversation(
  conversation: ConversationEntry[],
  visible: Set<string>,
): ConversationEntry[] {
  return conversation.filter((entry) => entry.decisionId === undefined || visible.has(entry.decisionId));
}

export function productActive(state: FeatureState, enabled: boolean): boolean {
  return enabled && Boolean(state.authority);
}
