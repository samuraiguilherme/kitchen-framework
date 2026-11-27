import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { safePath } from "./domain.ts";
import { assetsRoot } from "./prompts.ts";
import { productDirectory } from "./product-authority.ts";
import { DecisionStore, foldDecisions, idempotencyKey, type EffectiveDecision } from "./product-decisions.ts";
import type { AppliesTo, DecisionEntry } from "./product-types.ts";

export const briefFiles = ["policy.json", "vision.md", "personas.md", "rules.md", "quality.md", "scope.md", "decisions.md"];

// Scaffolds docs/product/ from the templates; existing files are preserved.
export function initializeProductBrief(root: string): { created: string[]; preserved: string[] } {
  const created: string[] = [];
  const preserved: string[] = [];
  for (const name of briefFiles) {
    const file = `${productDirectory}/${name}`;
    const target = safePath(root, file);
    if (existsSync(target)) {
      preserved.push(file);
      continue;
    }
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, readFileSync(path.join(assetsRoot, "templates", "product", name)), { flag: "wx" });
    created.push(file);
  }
  return { created, preserved };
}

export function listDecisions(root: string, feature?: string): EffectiveDecision[] {
  return [...foldDecisions(new DecisionStore(root).entries()).values()]
    .filter((decision) => !feature || decision.entry.feature === feature);
}

function target(store: DecisionStore, id: string): DecisionEntry {
  const entry = store.entries().find((candidate) => candidate.op === "add" && candidate.id === id);
  if (!entry) throw new Error(`Unknown decision ${id}. Use kitchen product decisions to list them.`);
  return entry;
}

function operation(entry: DecisionEntry, op: DecisionEntry["op"], actor: string, appliesTo: AppliesTo, note = ""): Omit<DecisionEntry, "seq" | "id"> {
  return {
    idempotencyKey: idempotencyKey(op, entry.id, actor, JSON.stringify(appliesTo), note),
    op, target: entry.id, kind: "human", scope: op === "generalize" ? "product" : entry.scope, appliesTo,
    feature: entry.feature, station: entry.station, topic: entry.topic, subject: entry.subject,
    answer: note, claims: [], derivedFrom: [entry.id], actor, at: new Date().toISOString(),
  };
}

const requireActor = (actor?: string) => {
  if (!actor?.trim()) throw new Error("This product decision operation requires --actor <name>.");
  return actor.trim();
};

// Only human decisions may become product-wide, and only with an explicit scope.
export async function generalizeDecision(root: string, id: string, options: { actor?: string; topics: string[]; global: boolean; stations?: string[] }): Promise<DecisionEntry> {
  const actor = requireActor(options.actor);
  const store = new DecisionStore(root);
  const entry = target(store, id);
  if (entry.kind !== "human") throw new Error(`${id} is an agent decision; only human decisions can be generalized.`);
  if (!options.global && !options.topics.length)
    throw new Error("Generalizing needs an explicit scope: --topics <a,b> and/or --global.");
  const folded = foldDecisions(store.entries()).get(id)!;
  if (folded.status !== "active") throw new Error(`${id} is ${folded.status}.`);
  return store.append(operation(entry, "generalize", actor, {
    topics: options.topics, global: options.global, ...(options.stations?.length ? { stations: options.stations as AppliesTo["stations"] } : {}),
  }));
}

export async function retractDecision(root: string, id: string, options: { actor?: string; reason?: string }): Promise<DecisionEntry> {
  const actor = requireActor(options.actor);
  const store = new DecisionStore(root);
  const entry = target(store, id);
  return store.append(operation(entry, "retract", actor, entry.appliesTo, options.reason ?? ""));
}

// Appends a human decision to docs/product/decisions.md as PD-n for a human
// to review and commit; it becomes policy only once a later authority adopts it.
export function promoteDecision(root: string, id: string, options: { actor?: string }): { file: string; line: string } {
  const actor = requireActor(options.actor);
  const store = new DecisionStore(root);
  const entry = target(store, id);
  if (entry.kind !== "human") throw new Error(`${id} is an agent decision; only human decisions can be promoted.`);
  const file = safePath(root, `${productDirectory}/decisions.md`);
  const existing = existsSync(file) ? readFileSync(file, "utf8") : "# Product decisions\n";
  if (existing.includes(`(from ${id},`)) throw new Error(`${id} is already promoted in ${productDirectory}/decisions.md.`);
  const next = Math.max(0, ...[...existing.matchAll(/\bPD-(\d+)\b/g)].map((match) => Number(match[1]))) + 1;
  const line = `- PD-${next}: ${entry.answer.replace(/\s+/g, " ").trim()} (from ${id}, topic ${entry.topic}, subject ${entry.subject}; promoted by ${actor} on ${new Date().toISOString().slice(0, 10)})`;
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${existing}${existing.endsWith("\n") ? "" : "\n"}${line}\n`);
  return { file, line };
}
