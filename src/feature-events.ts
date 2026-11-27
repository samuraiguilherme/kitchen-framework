import path from "node:path";
import { randomUUID } from "node:crypto";
import { appendJsonl, readJsonl, repairJsonl } from "./jsonl.ts";
import type { FeatureEvent } from "./product-types.ts";

// Append-only per-feature event log: the source of truth for product activity.
// Every method requires the caller to hold the feature lock.
export class FeatureEvents {
  readonly file: string;
  constructor(featureDirectory: string) {
    this.file = path.join(featureDirectory, "events.jsonl");
  }
  repair(): boolean {
    return repairJsonl(this.file);
  }
  all(): FeatureEvent[] {
    return readJsonl<FeatureEvent>(this.file).records;
  }
  byKey(key: string): FeatureEvent | undefined {
    return this.all().find((event) => event.key === key);
  }
  // Appends once per key; a retried append with the same key returns the
  // already-committed event.
  append<T extends Omit<FeatureEvent, "eventId" | "seq" | "at">>(event: T): FeatureEvent & T {
    const events = this.all();
    if (event.key !== undefined) {
      const existing = events.find((candidate) => candidate.key === event.key);
      if (existing) return existing as FeatureEvent & T;
    }
    const record = {
      ...event,
      eventId: randomUUID(),
      seq: (events.at(-1)?.seq ?? 0) + 1,
      at: new Date().toISOString(),
    } as FeatureEvent & T;
    appendJsonl(this.file, record, `events:${event.type}`);
    return record;
  }
}
