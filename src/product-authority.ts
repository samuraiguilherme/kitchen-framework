import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Ajv } from "ajv";
import { hash, stationOrder } from "./domain.ts";
import { git } from "./git.ts";
import { runProcess } from "./process.ts";
import type { HumanOnlyRule, ProductAuthority, ProductPolicy } from "./product-types.ts";

// The product authority is a snapshot of docs/product/ read from git objects at
// a pinned ref, never from the mutable feature worktree. Candidates may not
// change it; a newer version applies only through an explicit adoption.

export const productDirectory = "docs/product";
export const policyPath = `${productDirectory}/policy.json`;
const stationEnum = [...stationOrder];

const policySchema = {
  type: "object",
  additionalProperties: false,
  required: ["version", "topics", "humanOnly", "assumptions", "authorityPaths", "approval"],
  properties: {
    version: { const: 1 },
    topics: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "description"],
        properties: {
          id: { type: "string", pattern: "^[a-z0-9][a-z0-9-]*$" },
          description: { type: "string", minLength: 1 },
          parent: { type: "string" },
        },
      },
    },
    humanOnly: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "kind", "match", "reason"],
        properties: {
          id: { type: "string", pattern: "^HO-[0-9]+$" },
          kind: { enum: ["topic", "path", "station", "dependency"] },
          match: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
          reason: { type: "string", minLength: 1 },
        },
      },
    },
    assumptions: {
      type: "object",
      additionalProperties: false,
      required: ["inference", "assumable"],
      properties: {
        inference: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["topic", "stations"],
            properties: { topic: { type: "string" }, stations: { type: "array", items: { enum: stationEnum } } },
          },
        },
        assumable: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["topic", "stations", "reversibleOnly"],
            properties: {
              topic: { type: "string" },
              stations: { type: "array", items: { enum: stationEnum } },
              reversibleOnly: { const: true },
            },
          },
        },
      },
    },
    authorityPaths: { type: "array", items: { type: "string", minLength: 1 } },
    approval: {
      type: "object",
      additionalProperties: false,
      properties: Object.fromEntries(stationEnum.map((station) => [station, { enum: ["human", "shadow", "product"] }])),
    },
    // Phase 2 evaluation thresholds; validated by the evaluation harness.
    evaluation: { type: "object" },
  },
} as const;
const validatePolicyShape = new Ajv({ allErrors: true, strict: false }).compile(policySchema);

export function validatePolicy(value: unknown): ProductPolicy {
  if (!validatePolicyShape(value))
    throw new Error(`Invalid ${policyPath}: ${JSON.stringify(validatePolicyShape.errors)}`);
  const policy = value as unknown as ProductPolicy;
  const topics = new Set<string>();
  for (const topic of policy.topics) {
    if (topics.has(topic.id)) throw new Error(`Duplicate product topic ${topic.id}.`);
    topics.add(topic.id);
  }
  for (const topic of policy.topics)
    if (topic.parent !== undefined && !topics.has(topic.parent))
      throw new Error(`Product topic ${topic.id} has unknown parent ${topic.parent}.`);
  for (const topic of policy.topics) {
    // Reject parent cycles.
    const seen = new Set<string>();
    for (let current: string | undefined = topic.id; current; current = policy.topics.find((t) => t.id === current)!.parent) {
      if (seen.has(current)) throw new Error(`Product topic cycle at ${topic.id}.`);
      seen.add(current);
    }
  }
  const ids = new Set<string>();
  for (const rule of policy.humanOnly) {
    if (ids.has(rule.id)) throw new Error(`Duplicate human-only rule ${rule.id}.`);
    ids.add(rule.id);
    if (rule.kind === "topic")
      for (const topic of rule.match)
        if (!topics.has(topic)) throw new Error(`${rule.id} references unknown topic ${topic}.`);
    if (rule.kind === "station")
      for (const station of rule.match)
        if (!stationEnum.includes(station as (typeof stationEnum)[number]))
          throw new Error(`${rule.id} references unknown station ${station}.`);
  }
  for (const entry of [...policy.assumptions.inference, ...policy.assumptions.assumable])
    if (!topics.has(entry.topic)) throw new Error(`Assumption policy references unknown topic ${entry.topic}.`);
  return policy;
}

// ---------------------------------------------------------------------------
// Globs: "**" matches any path segments, "*" within a segment, "?" one char.

export function globToRegExp(glob: string): RegExp {
  let pattern = "";
  for (let index = 0; index < glob.length; index++) {
    const character = glob[index]!;
    if (character === "*" && glob[index + 1] === "*") {
      const slash = glob[index + 2] === "/";
      pattern += slash ? "(?:.*/)?" : ".*";
      index += slash ? 2 : 1;
    } else if (character === "*") pattern += "[^/]*";
    else if (character === "?") pattern += "[^/]";
    else pattern += character.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${pattern}$`);
}
export const matchesAny = (file: string, globs: string[]) =>
  globs.some((glob) => globToRegExp(glob).test(file.replaceAll("\\", "/")));

export function protectedAuthorityGlobs(policy?: ProductPolicy): string[] {
  return [`${productDirectory}/**`, ...(policy?.authorityPaths ?? [])];
}
const staticPrefix = (glob: string) => {
  const parts = glob.split("/");
  const fixed: string[] = [];
  for (const part of parts) {
    if (/[*?]/.test(part)) break;
    fixed.push(part);
  }
  return fixed.join("/") || ".";
};

// Every changed, staged, untracked or ignored file under the protected
// authority paths in the candidate worktree, relative to the pinned base.
export async function authorityChanges(worktree: string, base: string, globs: string[]): Promise<string[]> {
  const pathspecs = [...new Set(globs.map(staticPrefix))];
  const changed = (await git(worktree, "diff", "--name-only", "-z", base, "--", ...pathspecs))
    .split("\0").filter(Boolean);
  const status = (await git(worktree, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored", "--", ...pathspecs))
    .split("\0").filter(Boolean)
    .filter((entry) => entry.length > 3 && entry[2] === " ")
    .map((entry) => entry.slice(3));
  return [...new Set([...changed, ...status])].filter((file) => matchesAny(file, globs)).sort();
}

export async function assertAuthorityUntouched(worktree: string, base: string, globs: string[]): Promise<void> {
  const changes = await authorityChanges(worktree, base, globs);
  if (changes.length)
    throw new Error(
      `The product authority is protected; the candidate changed ${changes.join(", ")}. Revert these files; adopt a new authority with kitchen product adopt.`,
    );
}

export function protectedAuthorityPaths(files: string[], policy?: ProductPolicy): string[] {
  const globs = protectedAuthorityGlobs(policy);
  return files.filter((file) => matchesAny(file, globs));
}

// ---------------------------------------------------------------------------
// Snapshot

async function blob(root: string, ref: string, file: string): Promise<string> {
  const result = await runProcess({ command: "git", args: ["cat-file", "blob", `${ref}:${file}`], cwd: root, timeoutMs: 60000 });
  if (result.code !== 0) throw new Error(`Cannot read ${file} at ${ref}: ${result.stderr}`);
  return result.stdout;
}

export function authorityDirectory(featureDirectory: string, id: string): string {
  return path.join(featureDirectory, "authority", id);
}

// Returns null when the ref has no docs/product/policy.json.
export async function snapshotAuthority(options: {
  root: string;
  featureDirectory: string;
  ref: string;
  actor: string;
}): Promise<ProductAuthority | null> {
  const commit = await git(options.root, "rev-parse", "--verify", `${options.ref}^{commit}`);
  const listed = (await git(options.root, "ls-tree", "-r", "-z", "--name-only", commit, "--", productDirectory))
    .split("\0").filter(Boolean).sort();
  if (!listed.includes(policyPath)) return null;
  const contents = new Map<string, string>();
  for (const file of listed) contents.set(file, await blob(options.root, commit, file));
  const policy = validatePolicy(JSON.parse(contents.get(policyPath)!));
  const files = Object.fromEntries([...contents].map(([file, content]) => [file, hash(content)]));
  const id = `auth-${hash(JSON.stringify({ commit, files })).slice(0, 16)}`;
  const directory = authorityDirectory(options.featureDirectory, id);
  for (const [file, content] of contents) {
    const target = path.join(directory, ...file.split("/"));
    mkdirSync(path.dirname(target), { recursive: true });
    if (!existsSync(target)) writeFileSync(target, content);
  }
  return {
    id,
    ref: commit,
    files,
    policyFingerprint: hash(JSON.stringify(policy)),
    adoptedAt: new Date().toISOString(),
    adoptedBy: options.actor,
  };
}

export interface LoadedAuthority {
  authority: ProductAuthority;
  policy: ProductPolicy;
  files: Map<string, string>;
}

// Re-hashes every snapshot file before use; any mismatch is a hard failure.
export function loadAuthority(featureDirectory: string, authority: ProductAuthority): LoadedAuthority {
  const directory = authorityDirectory(featureDirectory, authority.id);
  const files = new Map<string, string>();
  for (const [file, expected] of Object.entries(authority.files)) {
    const target = path.join(directory, ...file.split("/"));
    if (!existsSync(target)) throw new Error(`Product authority snapshot is missing ${file}.`);
    const content = readFileSync(target, "utf8");
    if (hash(content) !== expected) throw new Error(`Product authority snapshot changed: ${file}.`);
    files.set(file, content);
  }
  const policy = validatePolicy(JSON.parse(files.get(policyPath)!));
  if (hash(JSON.stringify(policy)) !== authority.policyFingerprint)
    throw new Error("Product policy fingerprint mismatch.");
  return { authority, policy, files };
}

// ---------------------------------------------------------------------------
// Runner-enforced human-only rules

const dependencyFiles = [
  "**/package.json", "**/pnpm-lock.yaml", "**/package-lock.json", "**/yarn.lock",
  "**/requirements*.txt", "**/pyproject.toml", "**/poetry.lock", "**/Cargo.toml", "**/Cargo.lock",
  "**/go.mod", "**/go.sum", "**/Gemfile", "**/Gemfile.lock", "**/*.csproj", "**/pom.xml", "**/build.gradle*",
];

export function humanOnlyViolations(
  policy: ProductPolicy,
  facts: { station?: string; paths?: string[]; topics?: string[] },
): HumanOnlyRule[] {
  return policy.humanOnly.filter((rule) => {
    if (rule.kind === "station") return facts.station !== undefined && rule.match.includes(facts.station);
    if (rule.kind === "path") return (facts.paths ?? []).some((file) => matchesAny(file, rule.match));
    if (rule.kind === "dependency") {
      const globs = rule.match.includes("*") ? dependencyFiles : rule.match;
      return (facts.paths ?? []).some((file) => matchesAny(file, globs));
    }
    return (facts.topics ?? []).some((topic) => topicWithin(policy, topic, rule.match));
  });
}

export function topicAncestors(policy: ProductPolicy, topic: string): string[] {
  const chain: string[] = [];
  for (let current: string | undefined = topic; current; current = policy.topics.find((t) => t.id === current)?.parent)
    chain.push(current);
  return chain;
}
// A topic falls under a rule when it or any ancestor is listed.
export const topicWithin = (policy: ProductPolicy, topic: string, listed: string[]) =>
  topicAncestors(policy, topic).some((candidate) => listed.includes(candidate));
export const knownTopic = (policy: ProductPolicy, topic: string) =>
  policy.topics.some((candidate) => candidate.id === topic);
