import { Ajv } from "ajv";
import {
  createReadStream,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { runProcess } from "./process.ts";
import type { ProcessResult } from "./process.ts";
import { providerProgress } from "./provider-progress.ts";
import { normalizeProviderUsage, promptSections } from "./metrics.ts";
import { generationLimit, summarizeTokenEvents } from "./token-budget.ts";
import { codexCliEnvironment, resolveProviderExecutable } from "./provider-executable.ts";
import {
  checkDeepSeekModel,
  DeepSeekContractError,
  deepseekFinalAnswer,
  parseDeepSeekOutput,
  prepareDeepSeek,
  readDeepSeekAllocation,
} from "./deepseek.ts";
import { classifyDeepSeekFailure, DeepSeekFailure } from "./deepseek-failure.ts";
import type { DeepSeekFailureInfo } from "./deepseek-failure.ts";
import type {
  AuthorOutput,
  FileProposal,
  Provider,
  ProviderName,
  ProviderMetrics,
  ProviderRequest,
  ReviewOutput,
  RoleConfig,
  Station,
} from "./types.ts";

const str = { type: "string" };
const strings = { type: "array", items: str };
const object = (properties: Record<string, unknown>) => ({
  type: "object",
  additionalProperties: false,
  required: Object.keys(properties),
  properties,
});
export const findingSchema = object({
  id: str,
  rule: str,
  blocking: { type: "boolean" },
  evidence: str,
  consequence: str,
  resolution: str,
});
export const checkSchema = object({
  id: {
    type: "string",
    description:
      "Unique lowercase kebab-case check ID, e.g. backend-purchases or manual-browser. Use the same ID in document references.",
  },
  profile: str,
  files: strings,
  acIds: strings,
  required: { type: "boolean" },
  expectation: { enum: ["red", "green"], type: "string" },
});
export const authorSchema = object({
  summary: str,
  questions: { type: "array", items: object({ id: str, text: str }) },
  document: { type: ["string", "null"] },
  files: {
    type: "array",
    items: object({
      path: str,
      action: { type: "string", enum: ["write", "delete"] },
      content: { type: ["string", "null"] },
      kind: {
        type: "string",
        enum: ["test", "scaffold", "implementation", "support"],
      },
    }),
  },
  allowedPaths: strings,
  unitTestFiles: strings,
  scaffoldFiles: strings,
  checks: { type: "array", items: checkSchema },
});
const emptyAuthorArrays = Object.fromEntries(
  ["files", "allowedPaths", "unitTestFiles", "scaffoldFiles", "checks"].map(
    (key) => [key, { type: "array", items: str, maxItems: 0 }],
  ),
);
const documentStructuredSchema = object({
  ...authorSchema.properties,
  document: { anyOf: [{ type: "string", pattern: "\\S" }, { type: "null" }] },
  files: { type: "array", items: str, maxItems: 0 },
});
const documentAlternatives = [
  {
    properties: {
      questions: { type: "array", minItems: 1 },
      document: { type: "null" },
      ...emptyAuthorArrays,
    },
  },
  {
    properties: {
      questions: { type: "array", maxItems: 0 },
      document: { type: "string", pattern: "\\S" },
    },
  },
];
const documentAuthorSchema = {
  ...documentStructuredSchema,
  anyOf: documentAlternatives,
};
const intentStructuredSchema = object({
  ...documentStructuredSchema.properties,
  ...emptyAuthorArrays,
});
export const intentAuthorSchema = {
  ...intentStructuredSchema,
  anyOf: documentAlternatives,
};
const verifyAuthorSchema = object({
  ...authorSchema.properties,
  document: {
    type: "null",
    description: "The runner generates verification.md. Put verification analysis in summary; do not return a document.",
  },
  ...emptyAuthorArrays,
});
const documentStations: readonly Station[] = ["intent", "spec", "plan", "test-plan"];
export function authorSchemaForStation(station?: Station, provider?: ProviderName) {
  // Hosted transports prohibit a root anyOf. Restrict their fields and enforce
  // the questions/document union locally with the full station validator.
  const hosted = provider === "codex" || provider === "claude";
  if (station === "intent")
    return hosted ? intentStructuredSchema : intentAuthorSchema;
  if (station && documentStations.includes(station))
    return hosted ? documentStructuredSchema : documentAuthorSchema;
  if (station === "verify") return verifyAuthorSchema;
  return authorSchema;
}
export const reviewSchema = object({
  summary: str,
  findings: { type: "array", items: findingSchema },
});
export const discoverySchema = object({
  summary: str,
  evidence: {
    type: "array",
    items: object({
      path: str,
      line: { type: "integer", minimum: 1 },
      hash: str,
    }),
  },
  unresolved: strings,
});
const fileProposalSchema = object({
  summary: str,
  questions: authorSchema.properties.questions,
  files: authorSchema.properties.files,
});
const ajv = new Ajv({ allErrors: true });
const authorValidator = ajv.compile(authorSchema);
const intentAuthorValidator = ajv.compile(intentAuthorSchema);
const documentAuthorValidator = ajv.compile(documentAuthorSchema);
const verifyAuthorValidator = ajv.compile(verifyAuthorSchema);
const reviewValidator = ajv.compile(reviewSchema);
const discoveryValidator = ajv.compile(discoverySchema);
const fileProposalValidator = ajv.compile(fileProposalSchema);
const nullable = (type: string) => ({ type: [type, "null"] });
const appliesToSchema = object({ topics: strings, stations: strings, global: { type: "boolean" } });
const quoteSchema = object({
  source: { type: "string", enum: ["policy", "brief", "request", "decision", "document", "repo"] },
  path: nullable("string"),
  decisionId: nullable("string"),
  startLine: { type: "integer", minimum: 1 },
  endLine: { type: "integer", minimum: 1 },
  text: { type: "string", minLength: 1 },
});
const claimSchema = object({
  id: str,
  kind: { type: "string", enum: ["intent", "current-behavior"] },
  text: { type: "string", minLength: 1 },
  derivation: { type: "string", enum: ["direct", "inferred", "assumption"] },
  quotes: { type: "array", items: quoteSchema },
  premises: {
    ...strings,
    description: "Claim IDs, or quote:<index> for this claim's own quotes, that this claim is derived from.",
  },
  reasoning: nullable("string"),
  reversible: nullable("boolean"),
});
const compactAssessmentClaimSchema = object({
  id: str,
  kind: { type: "string", enum: ["intent", "current-behavior"] },
  text: { type: "string", minLength: 1 },
  derivation: { type: "string", enum: ["direct", "inferred", "assumption"] },
  quoteRefs: strings,
  premises: strings,
  reasoning: nullable("string"),
  reversible: nullable("boolean"),
});
const assessmentEvidenceSchema = object({ id: str, quote: quoteSchema });
const locationSchema = object({ path: str, startLine: { type: "integer", minimum: 1 }, endLine: { type: "integer", minimum: 1 }, text: str });
const extractedSchema = object({ ref: str, topic: str, subject: str, statement: str, location: locationSchema });
export const productSchemas = {
  "product-answer": object({
    answers: {
      type: "array",
      items: object({
        questionKey: str,
        topic: str,
        subject: str,
        appliesTo: appliesToSchema,
        claims: { type: "array", items: claimSchema },
        conflicts: strings,
        escalate: { type: "boolean" },
        reason: str,
        confidence: { type: "string", enum: ["high", "medium", "low"] },
      }),
    },
  }),
  "product-extract": object({
    decisions: { type: "array", items: extractedSchema },
    omitted: { type: "array", items: extractedSchema },
  }),
  "product-assess": object({
    evidence: { type: "array", items: assessmentEvidenceSchema },
    assessments: {
      type: "array",
      items: object({
        ref: str, topic: str, subject: str, appliesTo: appliesToSchema,
        claims: { type: "array", items: compactAssessmentClaimSchema }, conflicts: strings,
      }),
    },
  }),
  "product-support": object({
    cases: {
      type: "array",
      items: object({
        caseId: str,
        claims: {
          type: ["array", "null"],
          items: object({ id: nullable("string"), verdict: nullable("string"), reason: nullable("string") }),
        },
        coverage: nullable("string"),
        reason: nullable("string"),
      }),
    },
  }),
  "product-compliance": object({
    cases: {
      type: "array",
      items: object({
        caseId: str,
        verdict: nullable("string"),
        refs: { type: ["array", "null"], items: str },
        reason: nullable("string"),
      }),
    },
  }),
  "product-acceptance": object({
    verdict: { type: "string", enum: ["approve", "revise", "escalate"] },
    feedback: str,
    rationale: str,
    claims: { type: "array", items: claimSchema },
  }),
} as const;
export type ProductKind = keyof typeof productSchemas;
const productValidators = Object.fromEntries(
  Object.entries(productSchemas).map(([kind, schema]) => [kind, ajv.compile(schema)]),
) as Record<ProductKind, ReturnType<typeof ajv.compile>>;
// Hosted structured output needs every key present; optional values arrive as
// null and are dropped here so consumers see undefined.
function dropNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(dropNulls);
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== null).map(([key, item]) => [key, dropNulls(item)]));
  return value;
}
export const isProductKind = (kind?: string): kind is ProductKind =>
  kind !== undefined && Object.hasOwn(productSchemas, kind);
// Restores absent nullable keys as null, so validation accepts both the
// hosted form (every key present) and the consumer form (nulls dropped). That
// makes validation idempotent: provider wrappers validate the same output twice.
function fillNullable(schema: unknown, value: unknown): unknown {
  const node = schema as { type?: unknown; properties?: Record<string, unknown>; items?: unknown };
  if (Array.isArray(value)) return node.items ? value.map((item) => fillNullable(node.items, item)) : value;
  if (!value || typeof value !== "object" || !node.properties) return value;
  const result: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  for (const [key, property] of Object.entries(node.properties)) {
    const type = (property as { type?: unknown }).type;
    if (result[key] === undefined && Array.isArray(type) && type.includes("null")) result[key] = null;
    else if (result[key] !== undefined) result[key] = fillNullable(property, result[key]);
  }
  return result;
}
export function validateProductOutput(kind: ProductKind, value: unknown): unknown {
  const validator = productValidators[kind];
  const filled = fillNullable(productSchemas[kind], value);
  if (!validator(filled))
    throw new Error(`Invalid ${kind} output: ${ajv.errorsText(validator.errors)}`);
  return dropNulls(filled);
}

// One place selects the output contract for every provider request: the schema
// handed to the CLI, attempt validation (including DeepSeek regeneration) and
// the public provider wrapper.
export function contractFor(
  request: Pick<ProviderRequest, "kind" | "role" | "station" | "config">,
  probe = false,
): { schema: unknown; validate: (value: unknown) => unknown } {
  if (isProductKind(request.kind)) {
    const kind = request.kind;
    return { schema: productSchemas[kind], validate: (value) => validateProductOutput(kind, value) };
  }
  if (request.kind === "proposal") return { schema: fileProposalSchema, validate: validateFileProposal };
  if (request.kind === "discovery" || request.kind === "specialist")
    return { schema: discoverySchema, validate: validateDiscoveryOutput };
  if (request.role === "author") {
    const station = probe ? undefined : request.station;
    return {
      schema: authorSchemaForStation(station, request.config.provider),
      validate: (value) => validateAuthorOutput(value, station),
    };
  }
  return { schema: reviewSchema, validate: validateReviewOutput };
}
export function validateFileProposal(value: unknown): FileProposal {
  if (!fileProposalValidator(value))
    throw new Error(`Invalid file proposal: ${ajv.errorsText(fileProposalValidator.errors)}`);
  return value as unknown as FileProposal;
}
export function validateDiscoveryOutput(value: unknown) {
  if (!discoveryValidator(value))
    throw new Error(
      `Invalid discovery output: ${ajv.errorsText(discoveryValidator.errors)}`,
    );
  return value as unknown as import("./types.ts").DiscoveryResult;
}
export function validateAuthorOutput(
  value: unknown,
  station?: Station,
): AuthorOutput {
  const documentStation = station !== undefined && documentStations.includes(station);
  const validator = station === "intent" ? intentAuthorValidator
    : documentStation ? documentAuthorValidator
    : station === "verify" ? verifyAuthorValidator : authorValidator;
  if (!validator(value))
    throw new Error(
      `Invalid ${documentStation || station === "verify" ? `${station} author` : "author"} output: ${ajv.errorsText(validator.errors)}`,
    );
  return value as unknown as AuthorOutput;
}
export function validateReviewOutput(value: unknown): ReviewOutput {
  if (!reviewValidator(value))
    throw new Error(
      `Invalid review output: ${ajv.errorsText(reviewValidator.errors)}`,
    );
  const output = value as unknown as ReviewOutput;
  if (
    new Set(output.findings.map((f) => f.id)).size !== output.findings.length ||
    output.findings.some(
      (f) => !f.id.trim() || !f.evidence.trim() || !f.resolution.trim(),
    )
  )
    throw new Error(
      "Review findings require unique IDs, evidence, and resolutions.",
    );
  return output;
}
/**
 * The Claude result envelope. `--output-format json` prints it alone;
 * `stream-json` prints it as the last `type: "result"` line after the
 * per-turn events that record tool use.
 */
export function claudeEnvelope(stdout: string): Record<string, any> | undefined {
  try {
    const whole = JSON.parse(stdout);
    if (whole && typeof whole === "object" && !Array.isArray(whole)) return whole;
  } catch { /* stream-json: scan lines below. */ }
  const lines = stdout.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index--) {
    if (!lines[index]!.trim()) continue;
    try {
      const event = JSON.parse(lines[index]!);
      if (event?.type === "result") return event;
    } catch { /* A partial or plain-text line is not the envelope. */ }
  }
  return undefined;
}
export function parseProviderOutput(
  provider: ProviderName,
  raw: string,
): unknown {
  if (provider === "deepseek") return parseDeepSeekOutput(raw);
  if (provider === "codex") return JSON.parse(raw);
  const result = claudeEnvelope(raw);
  if (!result) throw new Error("Claude returned no result envelope; inspect local transcript.");
  if (typeof result.subtype === "string" && result.subtype.includes("budget"))
    throw new Error(
      `Claude stopped at the configured maxBudgetUsd before answering (${result.subtype}, $${result.total_cost_usd ?? "?"} spent). Raise or remove maxBudgetUsd for this role.`,
    );
  if (
    result.is_error ||
    result.permission_denials?.length ||
    !result.structured_output
  )
    throw new Error(
      `Claude failed or denied a required tool: ${errorMessage(result.errors ?? result.result ?? "missing structured output; inspect local transcript")}`,
    );
  return result.structured_output;
}
export function providerInvocation(
  provider: ProviderName,
  schema: string,
  answerPath: string,
  _role: "author" | "review",
  model?: string,
  executable?: string,
  windowsSandbox?: RoleConfig["windowsSandbox"],
): { command: string; args: string[] } {
  if (provider === "deepseek")
    throw new Error(
      "DeepSeek invocation requires an isolated configuration; use the CLI provider.",
    );
  const args =
    provider === "codex"
      ? [
          "exec",
          "--sandbox",
          "read-only",
          "--ephemeral",
          "--disable",
          "hooks",
          "--disable",
          "plugins",
          "--disable",
          "apps",
          "--disable",
          "multi_agent",
          "--disable",
          "browser_use",
          "--disable",
          "computer_use",
          "--disable",
          "image_generation",
          "-c",
          "mcp_servers={}",
          "-c",
          "notify=[]",
          "-c",
          'web_search="disabled"',
          "--json",
          "--output-schema",
          schema,
          "--output-last-message",
          answerPath,
          "-",
        ]
      : [
          "-p",
          "--safe-mode",
          "--settings",
          '{"disableAllHooks":true}',
          "--output-format",
          "stream-json",
          "--verbose",
          "--json-schema",
          schema,
          "--permission-mode",
          "dontAsk",
          "--tools",
          "Read,Glob,Grep",
          "--strict-mcp-config",
          "--mcp-config",
          '{"mcpServers":{}}',
          "--no-session-persistence",
          "--disable-slash-commands",
        ];
  if (model) args.push("--model", model);
  if (provider === "codex" && windowsSandbox)
    args.push("-c", `windows.sandbox="${windowsSandbox}"`);
  return { command: resolveProviderExecutable(provider, executable), args };
}
function errorMessage(value: unknown): string {
  if (typeof value === "string") {
    try {
      return errorMessage(JSON.parse(value));
    } catch {
      return value;
    }
  }
  if (Array.isArray(value)) return value.map(errorMessage).join("; ");
  if (value && typeof value === "object") {
    const error = value as Record<string, unknown>;
    const detail = error.error ?? error.message ?? error.result;
    return detail === undefined ? JSON.stringify(value) : errorMessage(detail);
  }
  return String(value);
}
function processError(provider: ProviderName, result: ProcessResult): string {
  let detail = "";
  if (provider === "codex" || provider === "deepseek") {
    for (const line of result.stdout.trim().split(/\r?\n/).reverse()) {
      try {
        const event = JSON.parse(line);
        if (event.type === "error" || event.type === "turn.failed") {
          detail = errorMessage(event.error ?? event.message);
          break;
        }
      } catch {
        // Some CLI failures emit plain text instead of JSONL.
      }
    }
  } else {
    const envelope = claudeEnvelope(result.stdout);
    if (envelope?.is_error)
      detail = errorMessage(envelope.errors ?? envelope.result);
  }
  return (
    detail ||
    result.stderr.trim() ||
    result.stdout.trim() ||
    `Exited with code ${result.code}`
  ).slice(-1500);
}
async function invokeProviderAttempt(
  request: ProviderRequest,
  probe = false,
  deadline = Date.now() + request.timeoutMs,
  outputTokens?: number,
): Promise<unknown> {
  mkdirSync(request.runDir, { recursive: true });
  const contract = contractFor(request, probe);
  const schema = contract.schema;
  const schemaFile = path.join(request.runDir, `${request.role}-schema.json`);
  const answerFile = path.join(request.runDir, `${request.role}-answer.json`);
  writeFileSync(schemaFile, JSON.stringify(schema));
  const deepseek =
    request.config.provider === "deepseek"
      ? prepareDeepSeek({ ...request, timeoutMs: Math.max(1, deadline - Date.now()) }, schema, probe, outputTokens)
      : undefined;
  const invocation =
    deepseek ??
    providerInvocation(
      request.config.provider,
      request.config.provider === "codex" ? schemaFile : JSON.stringify(schema),
      answerFile,
      request.role,
      request.config.model,
      request.config.executable,
      request.config.windowsSandbox,
    );
  if (request.config.provider === "claude" && request.config.maxBudgetUsd !== undefined)
    invocation.args.push("--max-budget-usd", String(request.config.maxBudgetUsd));
  if ((probe || request.isolated) && request.config.provider === "codex")
    invocation.args.push("--skip-git-repo-check");
  if (request.config.provider === "codex" && request.codexReasoningEffort)
    invocation.args.push("-c", `model_reasoning_effort=${JSON.stringify(request.codexReasoningEffort)}`);
  const noTools = probe || request.isolated === true || request.noTools === true || request.station === "intent";
  if (noTools) {
    if (request.config.provider === "claude")
      invocation.args[invocation.args.indexOf("--tools") + 1] = "";
    else if (request.config.provider === "codex")
      invocation.args.push("--disable", "shell_tool", "--disable", "view_image");
  }
  const input = deepseek?.input ?? request.prompt;
  writeFileSync(path.join(request.runDir, `${request.role}-prompt.txt`), input);
  // stdin avoids PowerShell interpolation and Windows command-length limits for prompts.
  const progress = providerProgress(request, probe);
  if (
    invocation.command !==
    (request.config.executable ?? request.config.provider)
  )
    progress.report(`resolved executable: ${invocation.command}`);
  progress.report(
    `starting ${request.config.provider}; model=${request.config.model ?? "CLI default"}${request.config.provider === "codex" ? `; windowsSandbox=${request.config.windowsSandbox ?? "CLI default"}` : ""}; evidence=${request.runDir}`,
  );
  const heartbeat = setInterval(
    () => { progress.checkpoint(); progress.report("provider still running"); },
    15000,
  );
  let result: ProcessResult;
  let processResult: ProcessResult | undefined;
  let allocatedContextWindow: number | undefined;
  let modelIdentity: Awaited<ReturnType<typeof checkDeepSeekModel>> | undefined;
  const startedAt = new Date().toISOString();
  const remainingTimeout = () => {
    request.signal?.throwIfAborted();
    const remaining = deadline - Date.now();
    if (remaining <= 0)
      throw new DOMException("Provider deadline exceeded.", "TimeoutError");
    return remaining;
  };
  try {
    if (deepseek) {
      modelIdentity = await checkDeepSeekModel(
        request.config,
        Math.min(remainingTimeout(), 10000),
        request.signal,
      );
      progress.report(`local model available; ${modelIdentity.digest ? `digest=${modelIdentity.digest}` : `contextWindow=${modelIdentity.contextWindow}`}`);
    }
    result = await runProcess({
      command: invocation.command,
      args: invocation.args,
      env: deepseek?.env ?? (request.config.provider === "codex" ? codexCliEnvironment() : undefined),
      cwd: request.cwd,
      input,
      timeoutMs: remainingTimeout(),
      signal: request.signal,
      onOutput: progress.capture,
    });
    processResult = result;
    const failureReason = result.failureReason ?? progress.finish();
    if (failureReason) result = { ...result, code: -1, failureReason };
  } catch (error) {
    result = {
      code: -1,
      stdout: "",
      stderr: "",
      cancelled: request.signal?.aborted === true,
      timedOut: error instanceof Error && error.name === "TimeoutError",
      failureReason: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearInterval(heartbeat);
  }
  if (deepseek && modelIdentity && !result.cancelled && !result.timedOut && !request.signal?.aborted && deadline > Date.now()) {
    allocatedContextWindow = await readDeepSeekAllocation(request.config, modelIdentity.digest,
      Math.min(2000, deadline - Date.now()), request.signal).catch(() => undefined);
  }
  const metrics = progress.metrics();
  metrics.completedAt = new Date().toISOString();
  if (request.config.provider === "claude") {
    // Partial responses may have no envelope, usage or cost.
    const envelope = claudeEnvelope(result.stdout);
    if (Number.isFinite(envelope?.total_cost_usd) && envelope!.total_cost_usd >= 0)
      metrics.reportedCostUsd = envelope!.total_cost_usd;
    if (envelope?.usage) metrics.usage = normalizeProviderUsage(envelope.usage);
    if (Number.isInteger(envelope?.num_turns) && envelope!.num_turns >= 0) metrics.turns = envelope!.num_turns;
  }
  if (result.code !== 0)
    metrics.terminationReason = result.cancelled ? "cancelled" : result.timedOut ? "timed-out" : metrics.terminationReason ?? "failed";
  if (deepseek) {
    const events: Array<Record<string, unknown>> = [];
    try {
      const lines = createInterface({
        input: createReadStream(deepseek.measurementFile), crlfDelay: Infinity,
      });
      for await (const line of lines) {
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        // Full projections remain on disk; aggregate only their measurements.
        delete event.request;
        events.push(event);
      }
    } catch {
      events.push({
        type: "failure", incompleteUsage: true,
        message: "Incomplete DSH token evidence; inspect raw token events.",
      });
    }
    metrics.tokens = {
      ...summarizeTokenEvents(events),
      kitchenPromptBytes: Buffer.byteLength(request.prompt),
      adapterInputBytes: Buffer.byteLength(input),
      adapterSections: promptSections(input),
    };
    if (!metrics.tokens.usageComplete) delete metrics.usage;
    if (metrics.tokens.failure)
      result = { ...result, code: -1, failureReason: result.failureReason ?? metrics.tokens.failure };
    for (const warning of new Set(metrics.tokens.warnings))
      progress.report(warning);
  }
  const processEvidence = {
    ...result,
    rawCode: processResult?.rawCode ?? processResult?.code ?? null,
    failure: undefined as DeepSeekFailureInfo | undefined,
    provider: request.config.provider,
    model: request.config.model ?? null,
    windowsSandbox: request.config.windowsSandbox ?? null,
    executable: invocation.command,
    cwd: request.cwd,
    startedAt,
    finishedAt: new Date().toISOString(),
    metrics,
    validationError: undefined as string | undefined,
    ...(deepseek
      ? {
          deepseek: {
            ...request.config.dsh,
            ...modelIdentity,
            overlayFile: deepseek.overlayFile,
            overlayHash: deepseek.overlayHash,
            effectiveMaxTokens: deepseek.maxTokens,
            effectiveStreamIdleTimeoutMs: deepseek.streamIdleTimeoutMs,
            allocatedContextWindow,
            measurementFile: deepseek.measurementFile,
          },
        }
      : {}),
  };
  const saveProcess = () =>
    writeFileSync(
      path.join(request.runDir, `${request.role}-process.json`),
      JSON.stringify(processEvidence, null, 2),
    );
  progress.report(
    `process exited; code=${result.code}${result.failureReason ? `; ${result.failureReason}` : ""}`,
  );
  if (result.code !== 0) {
    if (deepseek && metrics.tokens) {
      const detail = classifyDeepSeekFailure(request, processResult ?? result, metrics.tokens,
        deepseek.maxTokens, allocatedContextWindow);
      processEvidence.failure = detail;
      saveProcess();
      request.onMetrics?.(metrics);
      throw new DeepSeekFailure(detail, path.resolve(request.runDir, `${request.role}-events.jsonl`),
        result.failureReason ?? processError("deepseek", result));
    }
    saveProcess();
    request.onMetrics?.(metrics);
    throw new Error(
      `${request.config.provider} ${result.cancelled ? "cancelled" : result.timedOut ? "timed out" : "failed"}: ${result.failureReason ?? processError(request.config.provider, result)}`,
    );
  }
  try {
    const raw =
      request.config.provider === "codex"
        ? readFileSync(answerFile, "utf8")
        : result.stdout;
    // Stream/session/tool failures are terminal. Only a completed final answer
    // that fails JSON or output validation is eligible for regeneration.
    const final = deepseek
      ? deepseekFinalAnswer(raw, noTools)
      : undefined;
    if (request.session?.id && final?.sessionId !== request.session.id)
      throw new Error("DSH resumed a different session; no candidate accepted.");
    let output: unknown;
    try {
      output = final
        ? JSON.parse(final.text)
        : parseProviderOutput(request.config.provider, raw);
      output = contract.validate(output);
    } catch (error) {
      if (final)
        throw new DeepSeekContractError(
          error instanceof Error ? error.message : String(error),
          final.sessionId,
          path.resolve(request.runDir, `${request.role}-events.jsonl`),
        );
      throw error;
    }
    if (deepseek) writeFileSync(answerFile, JSON.stringify(output, null, 2));
    if (final) request.onSession?.(final.sessionId, deepseek!.home);
    metrics.actionableOutputMs = metrics.durationMs;
    writeFileSync(
      path.join(request.runDir, `${request.role}-output.json`),
      JSON.stringify(output, null, 2),
    );
    return output;
  } catch (error) {
    processEvidence.validationError =
      error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    saveProcess();
    request.onMetrics?.(metrics);
  }
}
// Isolated requests (product verifiers) must match their stated contract:
// tool-free, no session reuse, and an empty scratch directory without
// inherited repository instructions.
export function assertIsolated(request: Pick<ProviderRequest, "isolated" | "session" | "noTools" | "cwd">): void {
  if (!request.isolated) return;
  if (request.session) throw new Error("Isolated provider requests cannot reuse sessions.");
  if (request.noTools !== true) throw new Error("Isolated provider requests must be tool-free.");
  if (readdirSync(request.cwd).length)
    throw new Error("Isolated provider requests must run in an empty scratch directory.");
}
async function invokeProvider(
  request: ProviderRequest,
  probe = false,
): Promise<unknown> {
  assertIsolated(request);
  const deadline = Date.now() + request.timeoutMs;
  const metrics: ProviderMetrics[] = [];
  const tracked = { ...request, onMetrics: (value: ProviderMetrics) => {
    metrics.push(value);
    request.onMetrics?.(value);
  } };
  try {
    return await invokeProviderAttempt(tracked, probe, deadline);
  } catch (error) {
    const token = error instanceof DeepSeekFailure && error.info.nextMaxTokens !== undefined;
    if (!(error instanceof DeepSeekContractError) && !token) throw error;
    const remaining = deadline - Date.now();
    if (request.signal?.aborted || remaining <= 0) throw error;
    const outputTokens = token ? (error as DeepSeekFailure).info.nextMaxTokens : undefined;
    const runDir = path.join(request.runDir, token ? "token-retry" : "contract-retry");
    const totals = () => {
      const knownTotalTokens = metrics.reduce((total, value) => total + (value.tokens?.knownTotalTokens ?? 0), 0);
      const usageComplete = metrics.length > 0 && metrics.every(value => value.tokens?.usageComplete);
      return { knownTotalTokens, usageComplete, ...(usageComplete ? { totalTokens: knownTotalTokens } : {}),
        modelSteps: metrics.reduce((total, value) => total + (value.tokens?.modelSteps ?? 0), 0),
        toolCount: metrics.reduce((total, value) => total + value.toolCount, 0),
      };
    };
    const attempts = {
      kind: token ? "token" : "contract",
      status: "regenerating",
      timeoutMs: request.timeoutMs,
      original: { runDir: path.resolve(request.runDir), error: error.message, effectiveMaxTokens: generationLimit(request, probe) },
      retry: { runDir: path.resolve(runDir), effectiveMaxTokens: outputTokens ?? generationLimit(request, probe), error: undefined as string | undefined },
    };
    const saveAttempts = () =>
      writeFileSync(
        path.join(request.runDir, `${request.role}-attempts.json`),
        JSON.stringify({ ...attempts, totals: totals() }, null, 2),
      );
    saveAttempts();
    request.onProgress?.(token
      ? `${error.message}; starting one token recovery attempt`
      : `DSH final answer violated JSON contract; regenerating once; session=${(error as DeepSeekContractError).sessionId}; evidence=${(error as DeepSeekContractError).evidencePath}`);
    const correction = token
      ? `KITCHEN TOKEN RECOVERY (one attempt only)\nThe previous generation exhausted its output budget. Use the full supplied requirements and human answers. Keep exploration targeted and summaries concise; return a complete candidate.`
      : `KITCHEN CORRECTIVE REGENERATION (one attempt only)\nYour previous completed final answer violated the JSON/output contract: ${(error as DeepSeekContractError).detail}`;
    try {
      const output = await invokeProviderAttempt({
        ...tracked,
        session: request.session ? { home: path.join(path.dirname(request.session.home), randomUUID()) } : undefined,
        runDir,
        timeoutMs: Math.max(1, deadline - Date.now()),
        prompt: `${request.freshPrompt ?? request.prompt}\n\n${correction}\nRegenerate the answer to the original request using the supplied context and recorded human answers. Return exactly one complete JSON object matching the schema, without commentary or Markdown fences. All station boundaries still apply.`,
      }, probe, deadline, outputTokens);
      // Retain both raw attempts; expose only the validated candidate at the
      // usual output paths for existing consumers.
      for (const suffix of ["answer", "output"])
        writeFileSync(
          path.join(request.runDir, `${request.role}-${suffix}.json`),
          JSON.stringify(output, null, 2),
        );
      attempts.status = "completed";
      return output;
    } catch (retryError) {
      attempts.status = "failed";
      attempts.retry.error =
        retryError instanceof Error ? retryError.message : String(retryError);
      throw new Error(
        `${attempts.retry.error} (after one ${token ? "token recovery" : "corrective regeneration"}; original failure: ${error.message})`,
        { cause: retryError },
      );
    } finally {
      saveAttempts();
    }
  }
}
export const cliProvider: Provider = async (request) => {
  const output = await invokeProvider(request);
  return contractFor(request).validate(output);
};
// Existing integrations can retain this name while migrating to local providers.
export const hostedProvider = cliProvider;

export type ProbeContract = "author" | "review" | "discovery" | "proposal" | "product-answer" | "product-support";

export async function probeProvider(
  config: RoleConfig,
  runDir: string,
  timeoutMs: number,
  signal?: AbortSignal,
  contract: ProbeContract = "review",
): Promise<void> {
  // A child directory inside the repository still inherits its AGENTS/CLAUDE files.
  const cwd = mkdtempSync(path.join(tmpdir(), "kitchen-model-probe-"));
  const summary = "Kitchen model probe OK";
  const expected =
    contract === "author"
      ? {
          summary, questions: [], document: null, files: [], allowedPaths: [],
          unitTestFiles: [], scaffoldFiles: [], checks: [],
        }
      : contract === "discovery"
        ? { summary, evidence: [], unresolved: [] }
        : contract === "proposal" ? { summary, questions: [], files: [] }
          : contract === "product-answer" ? { answers: [] }
            : contract === "product-support" ? { claims: [], coverage: "complete", reason: summary }
              : { summary, findings: [] };
  try {
    const output = await invokeProvider(
      {
        station: contract === "discovery" ? "plan" : contract === "proposal" ? "unit-tests"
          : contract.startsWith("product-") ? "spec" : "intent",
        role: contract === "review" || contract === "product-support" ? "review" : "author",
        ...(contract !== "author" && contract !== "review" ? { kind: contract } : {}),
        config, cwd, runDir, timeoutMs, signal,
        prompt: `This is a model availability check. Do not use tools or read files. Return only the JSON object ${JSON.stringify(expected)}.`,
      },
      true,
    ) as Record<string, unknown>;
    if (
      Object.entries(expected).some(
        ([key, value]) => JSON.stringify(output[key]) !== JSON.stringify(value),
      )
    )
      throw new Error(
        "Unexpected model probe response; structured request not verified.",
      );
  } finally {
    try {
      rmdirSync(cwd);
    } catch {
      // Remove only this empty scratch directory; never recursively delete provider-created files.
    }
  }
}
