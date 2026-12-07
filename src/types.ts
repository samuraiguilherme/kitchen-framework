import type {
  ProductAuthority,
  ProductConfig,
  ProductFeatureState,
  ProductRecordContext,
} from "./product-types.ts";
export type Station =
  | "intent"
  | "spec"
  | "plan"
  | "test-plan"
  | "unit-tests"
  | "implementation"
  | "verify"
  | "publish";
export type SpecialistStation = Extract<Station, "spec" | "test-plan" | "verify">;
export type ProposalStation = Extract<Station, "unit-tests" | "implementation">;
export type ProposalGroups = readonly [readonly string[], readonly string[]];
export type ProviderName = "codex" | "claude" | "deepseek";
export interface Finding {
  id: string;
  rule: string;
  blocking: boolean;
  evidence: string;
  consequence: string;
  resolution: string;
}
export interface CheckDefinition {
  id: string;
  profile: string;
  files: string[];
  acIds: string[];
  required: boolean;
  expectation: "red" | "green";
}
/** A bounded excerpt of one failing test or command, for the next author pass. */
export interface CheckFailure {
  test: string;
  message: string;
  location?: string;
}
export interface CheckResult {
  id: string;
  required: boolean;
  status: string;
  total?: number;
  failed?: number;
  reason?: string;
  failures?: CheckFailure[];
  failuresOmitted?: number;
  sourceFingerprint?: string;
  evidence?: string;
  evidenceHashes?: Record<string, string>;
  acIds?: string[];
  observation?: string;
  durationMs?: number;
}
export interface ProviderMetrics {
  station?: Station;
  role?: "author" | "review";
  provider?: ProviderName;
  model?: string;
  attempt?: string;
  sessionId?: string;
  startedAt?: string;
  completedAt?: string;
  terminationReason?: string;
  spans?: Array<{ kind: "model" | "tool"; id: string; name?: string; startMs: number; durationMs?: number }>;
  durationMs: number;
  firstEventMs?: number;
  firstToolMs?: number;
  actionableOutputMs?: number;
  toolCount: number;
  /** Model turns the provider reported (Claude `num_turns`). */
  turns?: number;
  usage?: Record<string, number>;
  reportedCostUsd?: number;
  tokens?: TokenMetrics;
}
export interface TokenStep {
  step: number;
  inputBytes: number;
  estimatedInputTokens: number;
  toolResultBytes: number;
  sectionBytes?: Record<string, number>;
  usage?: Record<string, number>;
  finish?: string;
}
export interface TokenMetrics {
  source: "dsh-llm-stream";
  counting: "utf8-bytes-div-3-estimate";
  kitchenPromptBytes?: number;
  adapterInputBytes?: number;
  adapterSections?: Record<string, number>;
  modelSteps: number;
  steps: TokenStep[];
  usageComplete: boolean;
  knownInputTokens: number;
  knownOutputTokens: number;
  knownTotalTokens: number;
  cacheUsageComplete?: boolean;
  cacheReadInputTokens?: number;
  cacheWriteInputTokens?: number;
  totalTokens?: number;
  toolResultBytes: number;
  terminationReason?: string;
  failure?: string;
  failureKinds?: string[];
  warnings: string[];
}
export interface RunMetrics {
  station?: Station;
  runId?: string;
  status?: StationRecord["status"];
  error?: string;
  startedAt: string;
  completedAt?: string;
  durationMs?: number;
  humanWaitMs: number;
  firstActionableMs?: number;
  phases: Array<{ phase: string; durationMs: number }>;
  promptBytes: Array<{
    role: string;
    sections: Record<string, number>;
    total: number;
    fingerprint?: string;
  }>;
  promptFingerprint?: string;
  providers: ProviderMetrics[];
  discoveryCache?: { hits: number; misses: number };
  productAnalysisCache?: { hits: number; misses: number };
  // Promoted engineering lessons each role's prompt carried.
  lessons?: Partial<Record<"author" | "review", string[]>>;
  sourceSnapshots?: Array<{
    phase: string;
    fileCount: number;
    byteCount: number;
  }>;
}
export interface DiscoveryResult {
  summary: string;
  evidence: Array<{ path: string; line: number; hash: string }>;
  unresolved: string[];
}
export interface FileChange {
  path: string;
  action: "write" | "delete";
  content: string | null;
  kind: "test" | "scaffold" | "implementation" | "support";
}
export interface AuthorOutput {
  summary: string;
  questions: Array<{ id: string; text: string }>;
  document: string | null;
  files: FileChange[];
  allowedPaths: string[];
  unitTestFiles: string[];
  scaffoldFiles: string[];
  checks: CheckDefinition[];
}
export type FileProposal = Pick<AuthorOutput, "summary" | "questions" | "files">;
export interface ReviewOutput {
  summary: string;
  findings: Finding[];
}
export interface DeepSeekOptions {
  backend?: "ollama" | "kindi";
  version: string;
  baseURL: string;
  contextWindow: number;
  maxTokens: number;
  streamIdleTimeoutMs?: number;
  thinking?: boolean;
  expectedModelDigest?: string;
  tokenPolicy?: DeepSeekTokenPolicy;
}
export interface DeepSeekTokenPolicy {
  version: 1;
  compactContext?: boolean;
  safetyMarginTokens?: number;
  toolHistoryReserveTokens?: number;
  maxSteps?: number;
  maxToolCalls?: number;
  maxToolResultBytes?: number;
  maxInputBytes?: number;
  maxTokenRetries?: 0 | 1;
  outputTokens?: { probe?: number; review?: number; discovery?: number; author?: number };
}
export interface RoleConfig {
  provider: ProviderName;
  model?: string;
  executable?: string;
  windowsSandbox?: "elevated" | "unelevated";
  compactContext?: boolean;
  // Claude only: per-call spending cap passed as --max-budget-usd. A call that
  // reaches it fails without an answer, so set it well above a normal call.
  maxBudgetUsd?: number;
  dsh?: DeepSeekOptions;
  sessionReuse?: "never" | "after-input";
}
export interface Profile {
  version?: string;
  kind: "unit" | "integration" | "browser" | "command" | "manual";
  cwd?: string;
  command?: string;
  args?: string[];
  parser?: "vitest-json" | "playwright-json" | "exit-code";
  timeoutMs?: number;
  parallelSafe?: boolean;
  resourceGroup?: string;
  env?: Record<string, string>;
  fixture?: string;
  setup?: { command: string; args: string[]; timeoutMs: number };
  preview?: {
    command: string;
    args: string[];
    readyPath?: string;
    build: { command: string; args: string[] };
  };
}
export interface Config {
  version: number;
  base: string;
  github: { repository: string; account?: string };
  providers: { author: RoleConfig; review: RoleConfig; timeoutMs: number };
  stations: Partial<
    Record<
      Station,
      {
        author?: RoleConfig;
        review?: RoleConfig;
        reviewEnabled?: boolean;
        specialistsEnabled?: boolean;
        proposalGroups?: Record<string, ProposalGroups | false>;
        // implementation only: bounded author passes driven by failing checks.
        repair?: RepairConfig;
      }
    >
  >;
  profiles: Record<string, Profile>;
  discovery?: { enabled?: boolean; author?: RoleConfig };
  product?: ProductConfig;
}
export interface Approval {
  actor: string;
  at: string;
  fingerprint: string;
  resolutions: Record<string, string>;
  reviewMinutes?: number;
  // Present when the product agent approved (actor product-agent:...).
  agent?: { verdictId: string; authorityId: string; evaluations: Record<string, string>; rationale: string };
}
export interface StationRecord {
  authorSession?: AuthorSession;
  status:
    | "running"
    | "awaiting-input"
    | "awaiting-approval"
    | "approved"
    | "stale"
    | "failed";
  runId: string;
  rubricVersion: string;
  profileVersions: Record<string, string>;
  findings: Finding[];
  checks: CheckResult[];
  summary: string;
  artifactFiles: string[];
  output?: AuthorOutput;
  commit?: string;
  reviewFingerprint?: string;
  approval?: Approval;
  error?: string;
  metrics?: RunMetrics;
  // Present only on records created while the feature is product-active.
  productContext?: ProductRecordContext;
  // "frozen": the publish preview's title and body are fixed in
  // publish-preview.json and identified by hash (product-active only).
  previewMode?: "frozen";
  escalations?: Array<{ questionKey: string; text: string; reason: string }>;
  // Runner evidence from the candidate this run replaces, shown to its author.
  previousAttempt?: PreviousAttempt;
  repair?: RepairRecord;
}
export interface RepairConfig {
  maxAttempts: number;
}
export type RepairOutcome =
  | "initial"
  | "accepted"
  | "reverted"
  | "rejected"
  | "questions"
  | "no-changes";
export interface RepairAttempt {
  attempt: number;
  outcome: RepairOutcome;
  failing: number;
  files: string[];
  checksDir?: string;
  detail?: string;
}
export interface RepairRecord {
  attempts: RepairAttempt[];
  stopReason: string;
}
export interface PreviousAttempt {
  runId: string;
  status: StationRecord["status"];
  error?: string;
  checks: Array<Pick<CheckResult, "id" | "required" | "status" | "reason" | "total" | "failed" | "failures" | "failuresOmitted">>;
}
export interface AuthorSession {
  id: string;
  home: string;
  fingerprint: string;
  conversationLength: number;
}
export interface FeatureState {
  version: 1;
  feature: string;
  request: string;
  issue?: string;
  baseCommit: string;
  branch: string;
  worktree: string;
  stations: Partial<Record<Station, StationRecord>>;
  conversation: ConversationEntry[];
  testsFirstCommit?: string;
  testRevisionCommits?: string[];
  testHashes?: Record<string, string>;
  scaffoldContents?: Record<string, string>;
  preparation?: {
    runId: string;
    artifact: string;
    sha256: string;
    status: "passed" | "failed";
  };
  pr?: string;
  // Persisted autopilot progress (retry budget per station, last halt).
  autopilot?: {
    retries?: Partial<Record<Station, number>>;
    halt?: { reason: string; station?: Station; detail?: string; next?: string };
  };
  // undefined: started before product support; null: no brief at the base.
  authority?: ProductAuthority | null;
  product?: ProductFeatureState;
  discovery?: {
    codeFingerprint: string;
    specFingerprint?: string;
    policyFingerprint: string;
    results: DiscoveryResult[];
  };
}
export interface ConversationEntry {
  role: "operator" | "model" | "product";
  station: Station;
  text: string;
  at: string;
  // Typed provenance. Entries without kind are legacy operator/model turns.
  kind?: "question" | "answer" | "feedback";
  actor?: string;
  questionKey?: string;
  decisionId?: string;
  originRunId?: string;
  round?: number;
  revisionId?: string;
}
export interface ProviderRequest {
  station: Station;
  role: "author" | "review";
  prompt: string;
  cwd: string;
  runDir: string;
  config: RoleConfig;
  timeoutMs: number;
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
  kind?:
    | "discovery"
    | "specialist"
    | "proposal"
    | "product-answer"
    | "product-extract"
    | "product-assess"
    | "product-support"
    | "product-compliance"
    | "product-acceptance";
  // Isolated requests run tool-free in an empty scratch directory without
  // inherited repository instructions or session reuse.
  isolated?: boolean;
  noTools?: boolean;
  codexReasoningEffort?: "low" | "medium" | "high" | "xhigh";
  onMetrics?: (metrics: ProviderMetrics) => void;
  session?: { id?: string; home: string };
  onSession?: (id: string, home?: string) => void;
  freshPrompt?: string;
}
export type Provider = (request: ProviderRequest) => Promise<unknown>;
export interface PrInput {
  repository: string;
  base: string;
  head: string;
  title: string;
  bodyFile: string;
}
export interface PullRequest {
  url: string;
  number: number;
  headRef: string;
  headSha: string;
  baseRef: string;
  state: "open" | "closed" | "merged";
  draft: boolean;
  title: string;
  body: string;
}
export interface GitHubGateway {
  identity: () => Promise<string>;
  find: (repository: string, head: string) => Promise<string | null>;
  push: (cwd: string, branch: string) => Promise<void>;
  create: (input: PrInput) => Promise<string>;
  // Product-active publication. get returns null only for confirmed absence
  // (the lookup succeeded and found no PR for the head, in any state); every
  // other outcome throws, so creation is never attempted on a failed lookup.
  get?: (repository: string, head: string) => Promise<PullRequest | null>;
  // The commit the remote branch points at, or null if it does not exist.
  remoteHead?: (cwd: string, branch: string) => Promise<string | null>;
}
export interface ManualObservation {
  id: string;
  observation: string;
  evidence: string[];
  status: "passed" | "failed" | "not-applicable";
  reason?: string;
}
