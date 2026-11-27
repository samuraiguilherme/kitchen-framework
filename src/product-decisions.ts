import path from "node:path";
import { withFileLock } from "./file-lock.ts";
import { appendJsonl, readJsonl, repairJsonl } from "./jsonl.ts";
import { hash } from "./domain.ts";
import type { DecisionEntry, DecisionStatus } from "./product-types.ts";

// Shared, append-only decision store. seq is a durable, strictly increasing
// store revision; LD-n identifiers are allocated under the store lock; every
// entry is idempotent by idempotencyKey.
export class DecisionStore {
  readonly file: string;
  readonly lockDirectory: string;
  constructor(readonly root: string, private readonly timeoutMs = 30000) {
    const directory = path.join(root, ".kitchen", "product");
    this.file = path.join(directory, "decisions.jsonl");
    this.lockDirectory = path.join(directory, "store.lock.d");
  }
  // Readers never need the lock: a torn tail is ignored until a writer repairs it.
  entries(): DecisionEntry[] {
    return readJsonl<DecisionEntry>(this.file).records;
  }
  head(): number {
    return this.entries().at(-1)?.seq ?? 0;
  }
  withLock<T>(action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return withFileLock(this.lockDirectory, { mode: "wait", timeoutMs: this.timeoutMs, signal }, async () => {
      repairJsonl(this.file);
      return action();
    });
  }
  // Caller must hold the store lock (withLock).
  appendLocked(entry: Omit<DecisionEntry, "seq" | "id"> & { id?: string }): DecisionEntry {
    const entries = this.entries();
    const existing = entries.find((candidate) => candidate.idempotencyKey === entry.idempotencyKey);
    if (existing) return existing;
    const seq = (entries.at(-1)?.seq ?? 0) + 1;
    const id = entry.op === "add"
      ? `LD-${entries.filter((candidate) => candidate.op === "add").length + 1}`
      : `${entry.op}-${seq}`;
    if (entry.op !== "add") {
      const target = entries.find((candidate) => candidate.op === "add" && candidate.id === entry.target);
      if (!target) throw new Error(`Unknown decision ${entry.target ?? "(none)"}.`);
    }
    const record = { ...entry, seq, id } as DecisionEntry;
    appendJsonl(this.file, record, "store");
    return record;
  }
  append(entry: Omit<DecisionEntry, "seq" | "id">, signal?: AbortSignal): Promise<DecisionEntry> {
    return this.withLock(async () => this.appendLocked(entry), signal);
  }
}

export interface EffectiveDecision {
  entry: DecisionEntry;
  status: DecisionStatus;
  scope: DecisionEntry["scope"];
  appliesTo: DecisionEntry["appliesTo"];
  supersededBy?: string;
}

// Folds generalize/supersede/retract operations into the current status of
// every added decision. Obsolescence by authority is applied by the view.
export function foldDecisions(entries: DecisionEntry[], upTo = Infinity): Map<string, EffectiveDecision> {
  const result = new Map<string, EffectiveDecision>();
  for (const entry of entries) {
    if (entry.seq > upTo) break;
    if (entry.op === "add") {
      result.set(entry.id, { entry, status: "active", scope: entry.scope, appliesTo: entry.appliesTo });
      continue;
    }
    const target = entry.target ? result.get(entry.target) : undefined;
    if (!target) continue;
    if (entry.op === "generalize") {
      target.scope = "product";
      target.appliesTo = entry.appliesTo;
    } else if (entry.op === "retract") target.status = "retracted";
    else if (entry.op === "supersede") {
      target.status = "superseded";
      target.supersededBy = entry.derivedFrom[0];
    }
  }
  return result;
}

export function decisionContentHash(entry: DecisionEntry): string {
  const { seq: _seq, at: _at, ...content } = entry;
  return hash(JSON.stringify(content));
}

export const idempotencyKey = (...parts: Array<string | number | undefined>) =>
  hash(JSON.stringify(parts));
