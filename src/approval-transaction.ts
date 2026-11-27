import { existsSync } from "node:fs";
import path from "node:path";
import { safePath } from "./domain.ts";
import { commitFiles, git } from "./git.ts";
import { runProcess } from "./process.ts";

// Crash-safe approval checkpoints for product-active features. An approval
// intent records the complete checkpoint before any write; the commit carries
// a Kitchen-Approval-Intent trailer so recovery can find it; the committed
// event is the terminal record. See docs/design/product-agent.md §4.2.

export const intentTrailer = "Kitchen-Approval-Intent";
export type CheckpointKind = "docs" | "tests-first" | "test-revision" | "none";
export interface Checkpoint {
  expectedHead: string;
  kind: CheckpointKind;
  messageBase: string;
  files: Record<string, string>;
  changedPaths: string[];
  mode: "commit" | "reference";
  ref?: string;
}

async function hashObject(worktree: string, file: string): Promise<string> {
  const absolute = safePath(worktree, file);
  if (!existsSync(absolute)) return "deleted";
  return git(worktree, "hash-object", "--", file);
}

export async function blobAt(worktree: string, commit: string, file: string): Promise<string> {
  const result = await runProcess({ command: "git", args: ["rev-parse", "--verify", "--quiet", `${commit}:${file}`], cwd: worktree, timeoutMs: 60000 });
  return result.code === 0 ? result.stdout.trim() : "deleted";
}

export const head = (worktree: string) => git(worktree, "rev-parse", "HEAD");

export async function buildCheckpoint(worktree: string, kind: CheckpointKind, messageBase: string, files: string[]): Promise<Checkpoint> {
  const expectedHead = await head(worktree);
  const blobs: Record<string, string> = {};
  const changedPaths: string[] = [];
  for (const file of [...new Set(files)].sort()) {
    blobs[file] = await hashObject(worktree, file);
    if (blobs[file] !== (await blobAt(worktree, expectedHead, file))) changedPaths.push(file);
  }
  return changedPaths.length
    ? { expectedHead, kind, messageBase, files: blobs, changedPaths, mode: "commit" }
    : { expectedHead, kind, messageBase, files: blobs, changedPaths, mode: "reference", ref: expectedHead };
}

export const commitMessage = (checkpoint: Checkpoint, intentId: string) =>
  `${checkpoint.messageBase}\n\n${intentTrailer}: ${intentId}`;

// Splits a commit message into its body and trailers.
export async function parseMessage(worktree: string, message: string): Promise<{ base: string; intents: string[]; others: string[] }> {
  const result = await runProcess({
    command: "git", args: ["interpret-trailers", "--parse", "--no-divider"], cwd: worktree, input: message, timeoutMs: 60000,
  });
  const trailers = result.stdout.split(/\r?\n/).filter(Boolean);
  const intents = trailers.filter((line) => line.startsWith(`${intentTrailer}: `)).map((line) => line.slice(intentTrailer.length + 2).trim());
  const others = trailers.filter((line) => !line.startsWith(`${intentTrailer}: `));
  const marker = `\n\n${intentTrailer}: `;
  const base = message.includes(marker) ? message.slice(0, message.lastIndexOf(marker)) : message.replace(/\s+$/, "");
  return { base, intents, others };
}

export async function messageOf(worktree: string, commit: string): Promise<string> {
  const result = await runProcess({ command: "git", args: ["log", "-1", "--format=%B", commit], cwd: worktree, timeoutMs: 60000 });
  return result.stdout.replace(/\s+$/, "");
}

// The intent ID a commit was created for, if it is a Kitchen intent commit.
export async function intentOf(worktree: string, commit: string): Promise<string | undefined> {
  const { intents } = await parseMessage(worktree, await messageOf(worktree, commit));
  return intents.length === 1 ? intents[0] : undefined;
}

export async function findIntentCommit(worktree: string, intentId: string): Promise<string | undefined> {
  const found = (await git(worktree, "log", "--format=%H", "--fixed-strings", `--grep=${intentTrailer}: ${intentId}`, "HEAD"))
    .split(/\r?\n/).filter(Boolean);
  return found[0];
}

export async function changedBetween(worktree: string, from: string, to: string): Promise<string[]> {
  return (await git(worktree, "diff", "--name-only", "-z", from, to)).split("\0").filter(Boolean).sort();
}

// Why an existing commit is not exactly this intent's checkpoint commit.
export async function commitMismatch(worktree: string, commit: string, checkpoint: Checkpoint, intentId: string): Promise<string | undefined> {
  const parent = await git(worktree, "rev-parse", `${commit}^`).catch(() => "");
  if (parent !== checkpoint.expectedHead) return `its parent is ${parent || "none"}, not ${checkpoint.expectedHead}`;
  if ((await head(worktree)) !== commit) return "it is no longer the branch head";
  for (const [file, blob] of Object.entries(checkpoint.files))
    if ((await blobAt(worktree, commit, file)) !== blob) return `${file} differs from the checkpoint`;
  const changed = await changedBetween(worktree, checkpoint.expectedHead, commit);
  if (JSON.stringify(changed) !== JSON.stringify([...checkpoint.changedPaths].sort()))
    return `it changes ${changed.join(", ") || "nothing"} instead of ${checkpoint.changedPaths.join(", ")}`;
  const message = await parseMessage(worktree, await messageOf(worktree, commit));
  if (message.intents.length !== 1 || message.intents[0] !== intentId || message.others.length)
    return "its trailers are not exactly this intent's";
  if (message.base !== checkpoint.messageBase) return "its message differs from the checkpoint";
  return undefined;
}

// Creates the checkpoint commit. It must be a child of expectedHead.
export async function commitCheckpoint(worktree: string, checkpoint: Checkpoint, intentId: string): Promise<string> {
  if ((await head(worktree)) !== checkpoint.expectedHead)
    throw new Error("The branch moved since the approval intent was written.");
  const commit = await commitFiles(worktree, Object.keys(checkpoint.files), commitMessage(checkpoint, intentId));
  const mismatch = await commitMismatch(worktree, commit, checkpoint, intentId);
  if (mismatch) throw new Error(`The approval commit does not match its checkpoint: ${mismatch}.`);
  return commit;
}

export const sameFiles = (a: Record<string, string>, b: Record<string, string>) =>
  JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());
export const relativeTo = (root: string, file: string) => path.relative(root, file).split(path.sep).join("/");
