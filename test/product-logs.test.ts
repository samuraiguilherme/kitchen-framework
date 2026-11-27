import { describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { appendJsonl, encodeLine, readJsonl, repairJsonl } from "../src/jsonl.ts";
import { FeatureEvents } from "../src/feature-events.ts";
import { DecisionStore, foldDecisions } from "../src/product-decisions.ts";
import type { DecisionEntry } from "../src/product-types.ts";

const storeChild = fileURLToPath(new URL("./helpers/store-child.ts", import.meta.url));
const directory = () => mkdtempSync(path.join(tmpdir(), "kitchen-logs-"));

function run(args: string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", storeChild, ...args], {
      stdio: "ignore", windowsHide: true,
    });
    child.once("error", reject);
    child.once("exit", (code) => resolve(code ?? 1));
  });
}

const decision = (overrides: Partial<DecisionEntry> = {}): Omit<DecisionEntry, "seq" | "id"> => ({
  idempotencyKey: "k",
  op: "add",
  kind: "human",
  scope: "feature",
  appliesTo: { topics: ["billing"], global: false },
  feature: "answer",
  topic: "billing",
  subject: "refunds",
  answer: "Refunds within 30 days.",
  claims: [],
  derivedFrom: [],
  actor: "chef",
  at: "2026-11-27T00:00:00.000Z",
  ...overrides,
});

describe("checksummed JSON lines", () => {
  it("reads complete records and rejects a corrupt non-final line", () => {
    const file = path.join(directory(), "log.jsonl");
    appendJsonl(file, { a: 1 });
    appendJsonl(file, { a: 2 });
    expect(readJsonl(file).records).toEqual([{ a: 1 }, { a: 2 }]);
    const lines = readFileSync(file, "utf8").split("\n");
    writeFileSync(file, [lines[0]!.replace("1", "9"), lines[1], ""].join("\n"));
    expect(() => readJsonl(file)).toThrow(/Corrupt record at line 1/);
  });

  it("repairs a torn final line cut at every byte offset", () => {
    const first = encodeLine({ type: "first", value: "ok" });
    const second = encodeLine({ type: "second", value: "é and more" });
    const bytes = Buffer.from(second);
    for (let cut = 1; cut < bytes.length; cut++) {
      const dir = directory();
      const file = path.join(dir, "log.jsonl");
      writeFileSync(file, Buffer.concat([Buffer.from(first), bytes.subarray(0, cut)]));
      const before = readJsonl(file);
      expect(before.records).toEqual([{ type: "first", value: "ok" }]);
      expect(before.torn).toBeDefined();
      expect(repairJsonl(file)).toBe(true);
      expect(readFileSync(file, "utf8")).toBe(first);
      expect(readdirSync(dir).some((name) => name.startsWith("log.jsonl.torn-"))).toBe(true);
      appendJsonl(file, { type: "second", value: "é and more" });
      expect(readJsonl(file).records).toHaveLength(2);
    }
  });
});

describe("feature events", () => {
  it("assigns increasing seq and appends each key once", () => {
    const events = new FeatureEvents(directory());
    const a = events.append({ type: "answer-prepared", key: "q1" });
    const again = events.append({ type: "answer-prepared", key: "q1" });
    const b = events.append({ type: "answer-committed", key: "q1-committed" });
    expect(again.eventId).toBe(a.eventId);
    expect([a.seq, b.seq]).toEqual([1, 2]);
    expect(events.all()).toHaveLength(2);
  });
});

describe("shared decision store", () => {
  it("allocates LD-n, dedupes by idempotency key and folds operations", async () => {
    const store = new DecisionStore(directory());
    const first = await store.append(decision({ idempotencyKey: "a" }));
    const duplicate = await store.append(decision({ idempotencyKey: "a", answer: "different" }));
    const second = await store.append(decision({ idempotencyKey: "b", subject: "credits" }));
    expect([first.id, duplicate.id, second.id]).toEqual(["LD-1", "LD-1", "LD-2"]);
    await store.append(decision({
      idempotencyKey: "g", op: "generalize", target: "LD-1",
      appliesTo: { topics: ["billing"], global: true },
    }));
    await store.append(decision({ idempotencyKey: "r", op: "retract", target: "LD-2" }));
    await expect(store.append(decision({ idempotencyKey: "x", op: "retract", target: "LD-9" })))
      .rejects.toThrow(/Unknown decision/);
    const folded = foldDecisions(store.entries());
    expect(folded.get("LD-1")).toMatchObject({ status: "active", scope: "product", appliesTo: { global: true } });
    expect(folded.get("LD-2")?.status).toBe("retracted");
    expect(foldDecisions(store.entries(), 2).get("LD-2")?.status).toBe("active");
    expect(store.head()).toBe(4);
  });

  it("two processes appending concurrently get unique seq and LD-n", async () => {
    const root = directory();
    expect(await Promise.all([run([root, "1", "15"]), run([root, "2", "15"])])).toEqual([0, 0]);
    const entries = new DecisionStore(root).entries();
    expect(entries).toHaveLength(30);
    expect(new Set(entries.map((entry) => entry.seq)).size).toBe(30);
    expect(new Set(entries.map((entry) => entry.id)).size).toBe(30);
    expect(entries.map((entry) => entry.seq)).toEqual([...Array(30).keys()].map((n) => n + 1));
  }, 60000);

  it.each(["store:partial", "store:after-append"])(
    "a crash at %s is repaired and a retry adds no duplicate",
    async (point) => {
      const root = directory();
      expect(await run([root, "1", "3", point, "1"])).toBe(91);
      const store = new DecisionStore(root);
      expect(await run([root, "1", "3"])).toBe(0);
      const entries = store.entries();
      expect(entries.map((entry) => entry.idempotencyKey)).toEqual(["1-0", "1-1", "1-2"]);
      expect(entries.map((entry) => entry.id)).toEqual(["LD-1", "LD-2", "LD-3"]);
    },
    60000,
  );
});
