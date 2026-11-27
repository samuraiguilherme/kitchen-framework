import {
  closeSync,
  existsSync,
  fsyncSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fault } from "./faults.ts";

// Append-only JSON Lines with a checksum per line. Each append is a single
// write of one complete line followed by fsync. A torn or invalid final line
// is the remnant of an interrupted append: the owning lock holder moves it to
// <file>.torn-<timestamp> and truncates it, and the protocol repeats the write
// idempotently. A bad line anywhere else is corruption and a hard error.

export type JsonRecord = Record<string, unknown>;

const checksum = (payload: string) => createHash("sha256").update(payload).digest("hex").slice(0, 16);

export function encodeLine(record: JsonRecord): string {
  const { crc: _ignored, ...payload } = record;
  return JSON.stringify({ ...payload, crc: checksum(JSON.stringify(payload)) }) + "\n";
}

function decodeLine(line: string): JsonRecord | undefined {
  try {
    const value = JSON.parse(line) as JsonRecord;
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const { crc, ...payload } = value;
    return crc === checksum(JSON.stringify(payload)) ? payload : undefined;
  } catch {
    return undefined;
  }
}

export interface ReadResult<T> {
  records: T[];
  // Byte offset and content of a torn final line, if any.
  torn?: { offset: number; text: string };
}

export function readJsonl<T extends JsonRecord>(file: string): ReadResult<T> {
  if (!existsSync(file)) return { records: [] };
  const text = readFileSync(file, "utf8");
  const records: T[] = [];
  let offset = 0;
  const lines = text.split("\n");
  for (const [index, line] of lines.entries()) {
    const last = index === lines.length - 1;
    if (last && line === "") break;
    const record = last ? undefined : decodeLine(line);
    if (!record) {
      // Only the final line may be incomplete (no newline) or fail its checksum.
      const final = last || lines.slice(index + 1).every((rest) => rest === "");
      if (!final) throw new Error(`Corrupt record at line ${index + 1} of ${file}.`);
      return { records, torn: { offset: Buffer.byteLength(text.slice(0, offset)), text: text.slice(offset) } };
    }
    records.push(record as T);
    offset += line.length + 1;
  }
  return { records };
}

// Caller must hold the lock that owns this file.
export function repairJsonl(file: string): boolean {
  const { torn } = readJsonl(file);
  if (!torn) return false;
  writeFileSync(`${file}.torn-${Date.now()}`, torn.text);
  const handle = openSync(file, "r+");
  try {
    ftruncateSync(handle, torn.offset);
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
  return true;
}

// Caller must hold the lock that owns this file and have repaired it.
export function appendJsonl(file: string, record: JsonRecord, faultPrefix = "jsonl"): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const line = encodeLine(record);
  const handle = openSync(file, "a");
  try {
    const middle = Math.max(1, Math.floor(line.length / 2));
    writeSync(handle, line.slice(0, middle));
    fault(`${faultPrefix}:partial`);
    writeSync(handle, line.slice(middle));
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
  fault(`${faultPrefix}:after-append`);
}
