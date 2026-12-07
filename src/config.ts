import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Config, Profile, ProposalGroups, RoleConfig, Station } from "./types.ts";
import { isProposalStation, isSpecialistStation, stationOrder, validateFeature } from "./domain.ts";
import { validateDeepSeekConfig } from "./deepseek.ts";
import { productCallKinds, type ProductCallKind } from "./product-types.ts";

function mergeRole(
  base: RoleConfig,
  override?: Partial<RoleConfig>,
): RoleConfig {
  if (override === undefined) return base;
  if (!override || typeof override !== "object" || Array.isArray(override))
    throw new Error("Invalid provider configuration.");
  if (override.provider !== undefined && override.provider !== base.provider)
    return override as RoleConfig;
  return {
    ...base,
    ...override,
    ...(base.dsh && override.dsh
      ? { dsh: { ...base.dsh, ...override.dsh } }
      : {}),
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Most runner repair passes one implementation run may make. */
export const maxRepairAttempts = 3;
/** The configured repair limit, or 0 when the station does not repair. */
export function repairAttemptsFor(config: Config, station: Station): number {
  return station === "implementation" ? config.stations.implementation?.repair?.maxAttempts ?? 0 : 0;
}
export function proposalGroupsFor(config: Config, station: Station, feature: string): ProposalGroups | undefined {
  const groups = config.stations[station]?.proposalGroups;
  return groups && Object.hasOwn(groups, feature) ? groups[feature] || undefined : undefined;
}

export function baseBranch(base: string): string {
  const branch =
    typeof base === "string"
      ? base.replace(/^(?:refs\/remotes\/origin\/|refs\/heads\/|origin\/)/, "")
      : "";
  if (
    !branch ||
    branch === "@" ||
    branch === "HEAD" ||
    branch.startsWith("-") ||
    branch.startsWith("refs/") ||
    /[\s~^:?*[\\]/.test(branch) ||
    [...branch].some(
      (character) =>
        character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
    ) ||
    branch.includes("..") ||
    branch.includes("@{") ||
    branch
      .split("/")
      .some(
        (part) =>
          !part ||
          part.startsWith(".") ||
          part.endsWith(".") ||
          part.endsWith(".lock"),
      )
  )
    throw new Error(
      "Base must name a local branch or an origin/<branch> ref (for example origin/main).",
    );
  return branch;
}

// Initialization can validate a prospective shared config against local overrides
// before creating any files. An existing shared file always takes precedence.
export function loadConfig(
  root: string,
  initialShared: Partial<Config> = {},
): Config {
  const read = (name: string): Partial<Config> => {
    const file = path.join(root, name);
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  };
  const shared = existsSync(path.join(root, "kitchen.config.json"))
    ? read("kitchen.config.json")
    : initialShared;
  const local = read("kitchen.config.local.json");
  const config: Config = {
    version: 1,
    base: "origin/develop",
    ...shared,
    ...local,
    github: { repository: "", ...shared.github, ...local.github },
    providers: {
      timeoutMs: 600000,
      ...shared.providers,
      ...local.providers,
      author: mergeRole(
        mergeRole({ provider: "codex" }, shared.providers?.author),
        local.providers?.author,
      ),
      review: mergeRole(
        mergeRole({ provider: "claude" }, shared.providers?.review),
        local.providers?.review,
      ),
    },
    stations: { ...shared.stations, ...local.stations },
    profiles: { ...shared.profiles, ...local.profiles },
    discovery: shared.discovery || local.discovery ? {
      ...shared.discovery, ...local.discovery,
      ...(local.discovery?.author ? { author: mergeRole(
        shared.discovery?.author ?? configDiscoveryFallback(shared, local), local.discovery.author,
      ) } : {}),
    } : undefined,
    product: shared.product || local.product ? {
      ...shared.product, ...local.product,
      ...(local.product?.author ? { author: mergeRole(
        shared.product?.author ?? mergeRole(mergeRole({ provider: "codex" }, shared.providers?.author), local.providers?.author),
        local.product.author,
      ) } : {}),
      ...(local.product?.verifier ? { verifier: mergeRole(
        shared.product?.verifier ?? mergeRole(mergeRole({ provider: "claude" }, shared.providers?.review), local.providers?.review),
        local.product.verifier,
      ) } : {}),
    } : undefined,
  };
  for (const station of stationOrder) {
    const overrides = local.stations?.[station];
    if (!overrides) continue;
    const original = shared.stations?.[station];
    const pair = { ...original, ...overrides };
    if (isRecord(original?.proposalGroups) && isRecord(overrides.proposalGroups))
      pair.proposalGroups = { ...original.proposalGroups, ...overrides.proposalGroups };
    for (const role of ["author", "review"] as const) {
      if (overrides[role])
        pair[role] = mergeRole(
          original?.[role] ?? config.providers[role],
          overrides[role],
        );
    }
    config.stations[station] = pair;
  }
  if (config.version !== 1) throw new Error("Supported config version is 1.");
  baseBranch(config.base);
  const role = (value: RoleConfig) => {
    if (
      !value ||
      !["codex", "claude", "deepseek"].includes(value.provider) ||
      (value.model !== undefined &&
        (typeof value.model !== "string" || !value.model.trim())) ||
      (value.executable !== undefined &&
        (typeof value.executable !== "string" || !value.executable.trim())) ||
      (value.compactContext !== undefined && typeof value.compactContext !== "boolean") ||
      (value.dsh !== undefined && value.provider !== "deepseek") ||
      (value.maxBudgetUsd !== undefined &&
        (value.provider !== "claude" || typeof value.maxBudgetUsd !== "number" ||
          !Number.isFinite(value.maxBudgetUsd) || value.maxBudgetUsd <= 0)) ||
      (value.sessionReuse !== undefined &&
        (!["never", "after-input"].includes(value.sessionReuse) ||
          (value.sessionReuse === "after-input" && value.provider !== "deepseek"))) ||
      (value.windowsSandbox !== undefined &&
        (value.provider !== "codex" ||
          !["elevated", "unelevated"].includes(value.windowsSandbox)))
    )
      throw new Error("Invalid provider configuration.");
    if (value.provider === "deepseek") validateDeepSeekConfig(value);
  };
  role(config.providers.author);
  role(config.providers.review);
  if (
    !Number.isFinite(config.providers.timeoutMs) ||
    config.providers.timeoutMs < 100 ||
    config.providers.timeoutMs > 3600000
  )
    throw new Error("Provider timeout must be finite, between 100ms and 1h.");
  for (const [station, pair] of Object.entries(config.stations)) {
    if (!stationOrder.includes(station as (typeof stationOrder)[number]))
      throw new Error(`Unknown station ${station}`);
    if (
      pair?.reviewEnabled !== undefined &&
      typeof pair.reviewEnabled !== "boolean"
    )
      throw new Error(`Station ${station} reviewEnabled must be a boolean.`);
    if (pair?.specialistsEnabled !== undefined) {
      if (!isSpecialistStation(station))
        throw new Error("Specialist analysis is supported only for spec, test-plan, and verify.");
      if (typeof pair.specialistsEnabled !== "boolean")
        throw new Error(`Station ${station} specialistsEnabled must be a boolean.`);
    }
    if (pair?.repair !== undefined) {
      if (station !== "implementation")
        throw new Error("Runner repair is supported only for implementation.");
      if (!isRecord(pair.repair) || !Number.isInteger(pair.repair.maxAttempts) ||
        pair.repair.maxAttempts < 1 || pair.repair.maxAttempts > maxRepairAttempts)
        throw new Error(`Station implementation repair.maxAttempts must be an integer from 1 to ${maxRepairAttempts}.`);
    }
    if (pair?.proposalGroups !== undefined) {
      if (!isProposalStation(station))
        throw new Error("Proposal groups are supported only for unit-tests and implementation.");
      if (!isRecord(pair.proposalGroups))
        throw new Error(`Station ${station} proposalGroups must map feature names to two file groups or false.`);
      for (const [feature, groups] of Object.entries(pair.proposalGroups)) {
        validateFeature(feature);
        if (groups === false) continue;
        if (!Array.isArray(groups) || groups.length !== 2 || groups.some(group =>
          !Array.isArray(group) || !group.length || group.some(file => typeof file !== "string" || !file.trim()),
        )) throw new Error(`Station ${station} requires two nonempty proposal groups for ${feature}.`);
        const files = groups.flat();
        if (new Set(files).size !== files.length)
          throw new Error(`Station ${station} proposal groups for ${feature} must own disjoint files.`);
      }
    }
    if (pair?.author) role(pair.author);
    if (pair?.review) role(pair.review);
  }
  for (const [name, value] of Object.entries(config.profiles))
    validateProfile(name, value);
  if (
    config.discovery !== undefined &&
    (!config.discovery ||
      typeof config.discovery !== "object" ||
      (config.discovery.enabled !== undefined &&
        typeof config.discovery.enabled !== "boolean"))
  )
    throw new Error("Discovery enabled must be a boolean.");
  if (config.discovery?.author) role(config.discovery.author);
  if (config.product !== undefined) {
    const product = config.product;
    if (!isRecord(product as unknown)) throw new Error("product must be an object.");
    const unknown = Object.keys(product).filter(
      (key) => !["enabled", "author", "verifier", "maxQuestionRounds", "maxRevisions", "autopilotLimits", "storeLockTimeoutMs", "analysisTiming", "shadowSampleRate", "models"].includes(key),
    );
    if (unknown.length) throw new Error(`Unknown product settings: ${unknown.join(", ")}.`);
    if (product.analysisTiming !== undefined && !["run", "decision", "approval"].includes(product.analysisTiming))
      throw new Error("product.analysisTiming must be run, decision or approval.");
    if (product.shadowSampleRate !== undefined &&
      (typeof product.shadowSampleRate !== "number" || !(product.shadowSampleRate >= 0 && product.shadowSampleRate <= 1)))
      throw new Error("product.shadowSampleRate must be a number from 0 to 1.");
    if (product.models !== undefined && (
      !product.models || typeof product.models !== "object" || Array.isArray(product.models) ||
      Object.entries(product.models).some(([kind, model]) =>
        !(productCallKinds as readonly string[]).includes(kind) || typeof model !== "string" || !model.trim())))
      throw new Error(`product.models maps product call kinds (${productCallKinds.join(", ")}) to model names.`);
    if (product.enabled !== undefined && typeof product.enabled !== "boolean")
      throw new Error("product.enabled must be a boolean.");
    if (product.maxQuestionRounds !== undefined &&
      (!Number.isInteger(product.maxQuestionRounds) || product.maxQuestionRounds < 1 || product.maxQuestionRounds > 10))
      throw new Error("product.maxQuestionRounds must be an integer from 1 to 10.");
    if (product.maxRevisions !== undefined &&
      (!Number.isInteger(product.maxRevisions) || product.maxRevisions < 0 || product.maxRevisions > 10))
      throw new Error("product.maxRevisions must be an integer from 0 to 10.");
    if (product.autopilotLimits !== undefined) {
      const limits = product.autopilotLimits as unknown;
      if (!isRecord(limits) || Object.keys(limits).some((key) => !["costUsd", "tokens"].includes(key)))
        throw new Error("product.autopilotLimits accepts costUsd and tokens.");
      if (limits.costUsd !== undefined && (typeof limits.costUsd !== "number" || !(limits.costUsd > 0) || !Number.isFinite(limits.costUsd)))
        throw new Error("product.autopilotLimits.costUsd must be a positive number.");
      if (limits.tokens !== undefined && (!Number.isInteger(limits.tokens) || (limits.tokens as number) < 1))
        throw new Error("product.autopilotLimits.tokens must be a positive integer.");
    }
    if (product.storeLockTimeoutMs !== undefined &&
      (!Number.isFinite(product.storeLockTimeoutMs) || product.storeLockTimeoutMs < 100 || product.storeLockTimeoutMs > 600000))
      throw new Error("product.storeLockTimeoutMs must be between 100ms and 10 minutes.");
    if (product.author) role(product.author);
    if (product.verifier) role(product.verifier);
  }
  return config;
}

export const productEnabled = (config: Config) => config.product?.enabled === true;
export const productAuthorRole = (config: Config, station: Station): RoleConfig =>
  config.product?.author ?? config.stations[station]?.author ?? config.providers.author;
export const productVerifierRole = (config: Config, station: Station): RoleConfig =>
  config.product?.verifier ?? config.stations[station]?.review ?? config.providers.review;
// The role that makes one product call, with any product.models override.
export function productCallRole(config: Config, station: Station, use: "author" | "verifier", kind: string): RoleConfig {
  const role = use === "verifier" ? productVerifierRole(config, station) : productAuthorRole(config, station);
  const model = config.product?.models?.[kind as ProductCallKind];
  return model ? { ...role, model } : role;
}
function configDiscoveryFallback(shared: Partial<Config>, local: Partial<Config>): RoleConfig {
  return local.stations?.plan?.author ?? shared.stations?.plan?.author ??
    mergeRole(mergeRole({ provider: "codex" }, shared.providers?.author), local.providers?.author);
}
function validateProfile(name: string, value: Profile): void {
  if (
    (value.parallelSafe !== undefined &&
      typeof value.parallelSafe !== "boolean") ||
    (value.resourceGroup !== undefined &&
      (typeof value.resourceGroup !== "string" || !value.resourceGroup.trim()))
  )
    throw new Error(`Profile ${name} has invalid concurrency settings.`);
  if (
    !/^[a-z0-9-]+$/.test(name) ||
    !["unit", "integration", "browser", "command", "manual"].includes(
      value.kind,
    )
  )
    throw new Error(`Invalid check profile ${name}`);
  if (value.kind === "manual") return;
  if (
    value.setup &&
    (value.setup.command !== "pnpm" ||
      !value.setup.args.includes("install") ||
      !value.setup.args.includes("--offline") ||
      !value.setup.args.includes("--frozen-lockfile") ||
      !value.setup.args.includes("--ignore-scripts") ||
      !Number.isFinite(value.setup.timeoutMs) ||
      value.setup.timeoutMs < 100 ||
      value.setup.timeoutMs > 3600000)
  )
    throw new Error(
      `Profile ${name} setup must use a finite offline frozen pnpm install with scripts disabled.`,
    );
  if (
    !value.command ||
    !Array.isArray(value.args) ||
    !value.args.every((a) => typeof a === "string") ||
    !Number.isFinite(value.timeoutMs) ||
    value.timeoutMs! < 100 ||
    value.timeoutMs! > 3600000
  )
    throw new Error(`Profile ${name} requires a finite command and timeout.`);
  if (
    value.args.some((a) =>
      ["dev", "watch", "--watch", "--watchAll", "--passWithNoTests"].includes(
        a,
      ),
    )
  )
    throw new Error(
      `Profile ${name} must be finite and cannot accept zero tests.`,
    );
  if (
    !["vitest-json", "playwright-json", "exit-code"].includes(
      value.parser ?? "",
    )
  )
    throw new Error(`Profile ${name} requires an explicit parser.`);
  if (
    ["unit", "integration", "browser"].includes(value.kind) &&
    value.parser === "exit-code"
  )
    throw new Error(`Behavioral profile ${name} requires test counts.`);
  if (value.parser === "exit-code" && value.args.some((arg) => arg.includes("{reportFile}")))
    throw new Error(`Profile ${name} reportFile requires a counted test parser.`);
  if (
    value.kind === "browser" &&
    (!value.preview?.build || !value.args.some((a) => a.includes("{baseUrl}")))
  )
    throw new Error(
      `Browser profile ${name} requires a candidate build, preview, and explicit {baseUrl} targeting.`,
    );
}
