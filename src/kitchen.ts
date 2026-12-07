import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import ts from "typescript";
import {
  acceptanceIds,
  digest,
  gateReady,
  hash,
  isProposalStation,
  isSpecialistStation,
  lintDocument,
  requireAwaitingApproval,
  rubricVersion,
  safePath,
  stationOrder,
  validateFeature,
} from "./domain.ts";
import { baseBranch, loadConfig, productEnabled, proposalGroupsFor, repairAttemptsFor } from "./config.ts";
import { failureScore, failureSignature, restoreFiles, snapshotFiles, unrepairable, type FileSnapshot } from "./repair.ts";
import { revisionStall } from "./progress.ts";
import { recordReviewOutcome, replacedDecision } from "./review-value.ts";
import { ProductRuntime } from "./product-runtime.ts";
import { matchesAny } from "./product-authority.ts";
import type { CandidateFile } from "./product-agent.ts";
import type { RevisionItem } from "./product-types.ts";
import { productActor } from "./product-eligibility.ts";
import { fault } from "./faults.ts";
import {
  buildCheckpoint,
  changedBetween,
  commitCheckpoint,
  commitMismatch,
  findIntentCommit,
  head,
  intentOf,
  sameFiles,
  type Checkpoint,
  type CheckpointKind,
} from "./approval-transaction.ts";
import { approvalFingerprint } from "./approval-fingerprint.ts";
import { checkDeepSeekPins, checkDeepSeekModel } from "./deepseek.ts";
import { executeChecks, validateCheckPlan } from "./checks.ts";
import {
  baselineWorktree,
  commitFiles,
  createWorktree,
  git,
  sourceFiles,
  sourceFingerprint,
  sourceSnapshot,
} from "./git.ts";
import { GitHub } from "./github.ts";
import {
  cliProvider,
  validateAuthorOutput,
  validateReviewOutput,
  authorSchemaForStation,
} from "./providers.ts";
import { instructions, instructionsForFingerprint, rubric, stationPrompt } from "./prompts.ts";
import { buildContext, carriedAttempt, planPathCheck, publishReviewContext, targetPaths } from "./context.ts";
import { activeLessons, lessonsSection } from "./lessons.ts";
import { discoveryPolicy, preparePlanContext } from "./discovery.ts";
import { runSpecialists, specialistPolicyVersion } from "./specialists.ts";
import { runFileProposals } from "./file-proposals.ts";
import { promptSections, promptSetFingerprint, runMetrics, timed, persistMetrics, summarizeProviderUsage } from "./metrics.ts";
import { contextPolicyVersion } from "./evidence-bundle.ts";
import { compactContext } from "./token-budget.ts";
import { executeSetup } from "./setup-runner.ts";
import { Storage } from "./storage.ts";
import { normalizeTestPlan } from "./test-plan.ts";
import { requireTestPlanReadiness } from "./readiness.ts";
import {
  prepareRuntime,
  readPreparation,
  preparationContents,
} from "./preparation.ts";
import type { PreparationInput } from "./preparation.ts";
import { execute } from "./process.ts";
import type {
  Approval,
  CheckDefinition,
  CheckResult,
  AuthorOutput,
  PullRequest,
  FeatureState,
  FileChange,
  GitHubGateway,
  ManualObservation,
  Provider,
  ProviderMetrics,
  RepairAttempt,
  Station,
  StationRecord,
  RunMetrics,
} from "./types.ts";

const docs = ["intent", "spec", "plan", "test-plan"];
// GitHub may rewrite CRLF; PR bodies are identified by their LF form.
const normalizeLF = (text: string) => text.replace(/\r\n?/g, "\n");
const now = () => new Date().toISOString();
const blank: AuthorOutput = {
  summary: "",
  questions: [],
  document: null,
  files: [],
  allowedPaths: [],
  unitTestFiles: [],
  scaffoldFiles: [],
  checks: [],
};
const manifestHeading = "\n## Kitchen execution manifest\n";
const sessionPolicyVersion = 1;
interface RunOptions {
  ask?: (question: string) => Promise<string>;
  feedback?: string;
  // Regenerate a document candidate even though nothing it depends on changed.
  force?: boolean;
  // Resume a requested autonomous revision (product agent feedback).
  resumeRevision?: string;
  // Set internally while running a revision: feedback came from the agent.
  feedbackSource?: "human" | "product";
  signal?: AbortSignal;
  observations?: ManualObservation[];
  onProgress?: (message: string) => void;
  metrics?: RunMetrics;
  // One-off runner-built context for packets that already include their exact
  // candidate evidence (currently the publication preview reviewer).
  contextOverride?: string;
}
interface ApproveOptions {
  actor: string;
  resolutions?: Record<string, string>;
  reviewMinutes?: number;
  // Compare-and-swap: the candidate the approver judged.
  expected?: { runId: string; fingerprint?: string; verdictId?: string };
  // For product analysis deferred to approval (product.analysisTiming).
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
}
interface ValidatedApproval {
  record: StationRecord;
  fingerprint: string;
  resolutions: Record<string, string>;
}
type ApprovalPath = "human" | "product";
export class Kitchen {
  readonly root: string;
  private readonly storage: Storage;
  private readonly provider: Provider;
  private readonly github: GitHubGateway;
  private readonly allowFixtureRemote: boolean;
  readonly product: ProductRuntime;
  constructor(options: {
    root: string;
    provider?: Provider;
    github?: GitHubGateway;
  }) {
    this.root = path.resolve(options.root);
    this.storage = new Storage(this.root);
    this.provider = options.provider ?? cliProvider;
    this.github = options.github ?? new GitHub();
    this.allowFixtureRemote = Boolean(options.github);
    this.product = new ProductRuntime(this.root, this.storage, this.provider);
  }
  // Every locked operation first reconciles product events for
  // product-active features, so interrupted writes are completed before work.
  private locked<T>(feature: string, action: () => Promise<T>): Promise<T> {
    return this.storage.lock(feature, async () => {
      if (existsSync(this.storage.file(feature))) {
        const state = this.storage.read(feature);
        if (this.product.active(state)) {
          await this.product.reconcile(state);
          await this.recoverApprovals(state);
          this.storage.save(state);
        }
      }
      return action();
    });
  }
  private document(state: FeatureState, name: string): string {
    return `docs/features/${state.feature}/${name}.md`;
  }
  private readDocument(state: FeatureState, name: string): string {
    const file = safePath(state.worktree, this.document(state, name));
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  }
  private manifest(
    state: FeatureState,
    station: "plan" | "test-plan",
  ): AuthorOutput {
    const document = this.readDocument(state, station);
    const section = document.split(manifestHeading)[1];
    if (!section)
      throw new Error(
        `${station} has no execution manifest. Rerun and review the station.`,
      );
    const raw = section.match(/^```json\r?\n([^]*?)\r?\n```/);
    if (!raw) throw new Error(`Invalid ${station} execution manifest.`);
    const value = JSON.parse(raw[1]!);
    return validateAuthorOutput({ ...blank, ...value });
  }
  private contracts(state: FeatureState) {
    const plan = this.manifest(state, "plan");
    const testPlan = this.manifest(state, "test-plan");
    const runtime = preparationContents(
      this.root,
      state,
      loadConfig(this.root),
    );
    return {
      allowedPaths: plan.allowedPaths,
      unitTestFiles: testPlan.unitTestFiles,
      // Legacy test-plan manifests put runtime support in scaffoldFiles.
      // Operator-prepared snapshots have a separate, verified baseline role.
      scaffoldFiles: testPlan.scaffoldFiles.filter(
        (file) => !Object.hasOwn(runtime, file),
      ),
      runtimePaths: Object.keys(runtime),
      checks: testPlan.checks,
    };
  }
  private async fingerprint(
    state: FeatureState,
    station: Station,
    sourceSnapshot?: string,
  ): Promise<string> {
    const index = stationOrder.indexOf(station);
    const upstream = stationOrder.slice(0, index).map((s) => ({
      station: s,
      fingerprint: state.stations[s]?.approval?.fingerprint,
      status: state.stations[s]?.status,
    }));
    const record = state.stations[station];
    const artifact = digest(state.worktree, record?.artifactFiles ?? []);
    const source = ["implementation", "verify", "publish"].includes(station)
      ? (sourceSnapshot ??
        (await sourceFingerprint(state.worktree, state.feature)))
      : null;
    const config = loadConfig(this.root);
    const stationConfig = config.stations[station];
    const policy = {
      base: config.base,
      provider: {
        author:
          station === "publish"
            ? undefined
            : (stationConfig?.author ?? config.providers.author),
        reviewEnabled: stationConfig?.reviewEnabled === true,
        review: stationConfig?.reviewEnabled
          ? (stationConfig.review ?? config.providers.review)
          : undefined,
        timeoutMs: config.providers.timeoutMs,
        discovery:
          index >= 2 && config.discovery?.enabled
            ? config.discovery
            : undefined,
        specialistsEnabled: stationConfig?.specialistsEnabled === true ? true : undefined,
        proposalGroups: proposalGroupsFor(config, station, state.feature),
        repairAttempts: repairAttemptsFor(config, station) || undefined,
      },
      profiles: [
        "test-plan",
        "unit-tests",
        "implementation",
        "verify",
        "publish",
      ].includes(station)
        ? config.profiles
        : undefined,
      github: station === "publish" ? config.github : undefined,
    };
    const evidence = record?.checks.flatMap((check) =>
      Object.keys(check.evidenceHashes ?? {})
        .sort()
        .map((file) => [
          file,
          existsSync(file) ? hash(readFileSync(file)) : null,
        ]),
    );
    return approvalFingerprint(
      {
        station,
        upstream,
        artifact,
        source,
        base: state.baseCommit,
        policy,
        rubric: rubric(station),
        instructions: instructionsForFingerprint(
          state.worktree,
          targetPaths(state, index >= 2, station),
        ),
        output: record?.output,
        findings: record?.findings,
        summary: record?.summary,
        checks: record?.checks,
        versions: [record?.rubricVersion, record?.profileVersions],
        evidence,
        scaffolds: station === "unit-tests" ? state.scaffoldContents : null,
        preparation: [
          "unit-tests",
          "implementation",
          "verify",
          "publish",
        ].includes(station)
          ? state.preparation
          : undefined,
        preview: station === "publish"
          ? record?.previewMode === "frozen" ? this.frozenIdentity(state, record) : this.previewBody(state)
          : null,
        product: this.product.fingerprintInput(record),
      },
      record?.approval?.fingerprint ?? record?.reviewFingerprint,
    );
  }
  private async refresh(state: FeatureState): Promise<FeatureState> {
    let stale = false;
    let source: string | undefined;
    for (const station of stationOrder) {
      const record = state.stations[station];
      if (!record) continue;
      if (
        !stale &&
        record.status === "approved" &&
        ["implementation", "verify", "publish"].includes(station)
      )
        source ??= await sourceFingerprint(state.worktree, state.feature);
      if (
        record.status === "approved" &&
        (stale ||
          record.approval?.fingerprint !==
            (await this.fingerprint(state, station, source)))
      ) {
        record.status = "stale";
        stale = true;
      } else if (record.status === "stale") stale = true;
      else if (stale && record.status === "awaiting-approval")
        record.status = "stale";
      else if (
        record.status === "awaiting-approval" &&
        record.productContext &&
        record.reviewFingerprint !== (await this.fingerprint(state, station))
      )
        record.status = "stale";
    }
    return state;
  }
  async status(feature: string): Promise<FeatureState> {
    return this.refresh(this.storage.read(validateFeature(feature)));
  }
  async start(
    feature: string,
    options: { request: string; issue?: string },
  ): Promise<FeatureState> {
    validateFeature(feature);
    if (!options.request.trim())
      throw new Error("A human feature request is required.");
    if (
      options.issue &&
      !/^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/\d+$/.test(options.issue)
    )
      throw new Error("Issue must be a GitHub issue URL.");
    return this.locked(feature, async () => {
      if (existsSync(this.storage.file(feature))) return this.status(feature);
      const config = loadConfig(this.root);
      const baseCommit = await git(
        this.root,
        "rev-parse",
        "--verify",
        `${config.base}^{commit}`,
      );
      if (
        (await git(this.root, "check-ignore", ".kitchen/probe")).trim() !==
        ".kitchen/probe"
      )
        throw new Error(".kitchen/ must be Git-ignored before starting.");
      // An invalid product policy fails before any worktree is created.
      const authority = productEnabled(config)
        ? await this.product.snapshot(feature, baseCommit, "kitchen start")
        : undefined;
      const worktree = await createWorktree(this.root, feature, baseCommit);
      const state: FeatureState = {
        version: 1,
        feature,
        request: options.request,
        issue: options.issue,
        baseCommit,
        ...worktree,
        stations: {},
        conversation: [
          {
            role: "operator",
            station: "intent",
            text: options.request,
            at: now(),
          },
        ],
      };
      if (authority !== undefined) this.product.start(state, authority, "kitchen start");
      this.storage.save(state);
      return state;
    });
  }
  private requirePrevious(state: FeatureState, station: Station): void {
    for (const previous of stationOrder.slice(0, stationOrder.indexOf(station)))
      if (state.stations[previous]?.status !== "approved")
        throw new Error(
          `Approve ${previous} before ${station} (it may be stale).`,
        );
    if (
      ["implementation", "verify", "publish"].includes(station) &&
      !state.testsFirstCommit
    )
      throw new Error(
        "Accepted unit-tests and a tests-first commit are required.",
      );
  }
  private record(runId: string = randomUUID()): StationRecord {
    const config = loadConfig(this.root);
    return {
      status: "running",
      runId,
      rubricVersion,
      profileVersions: Object.fromEntries(
        Object.entries(config.profiles).map(([id, p]) => [
          id,
          `${p.version ?? "unversioned"}:${hash(JSON.stringify(p))}`,
        ]),
      ),
      findings: [],
      checks: [],
      summary: "",
      artifactFiles: [],
    };
  }
  private async callProvider(
    state: FeatureState,
    station: Station,
    role: "author" | "review",
    runDir: string,
    options: RunOptions,
    suffix = "",
  ): Promise<unknown> {
    if (options.signal?.aborted) throw new Error("Station cancelled.");
    const config = loadConfig(this.root);
    const roleConfig = config.stations[station]?.[role] ?? config.providers[role];
    const before = await timed(
      options.metrics,
      "source snapshot before provider",
      () => sourceSnapshot(state.worktree, state.feature),
      options.onProgress,
    );
    if (options.metrics)
      (options.metrics.sourceSnapshots ??= []).push({
        phase: "before provider",
        fileCount: before.fileCount,
        byteCount: before.byteCount,
      });
    const contextWork = () => timed(
      options.metrics,
      "station context",
      () => options.contextOverride === undefined
        ? buildContext(state, station, this.root, compactContext(roleConfig), {
            codeFingerprint: before.codeFingerprint, persist: true,
          })
        : Promise.resolve(options.contextOverride),
      options.onProgress,
    );
    let context: string;
    if (station === "plan" && role === "author" && config.discovery?.enabled) {
      const prepared = await preparePlanContext(
        {
          root: this.root,
          state,
          config,
          before,
          provider: this.provider,
          runDir,
          signal: options.signal,
          metrics: options.metrics,
          onProgress: options.onProgress,
          onMetrics: (metrics) => options.metrics?.providers.push(metrics),
          onCache: (hit) => {
            if (options.metrics) {
              const cache = (options.metrics.discoveryCache ??= {
                hits: 0, misses: 0,
              });
              if (hit) cache.hits++;
              else cache.misses++;
            }
          },
        },
        contextWork,
      );
      context = prepared.context;
      state.discovery = {
        codeFingerprint: before.codeFingerprint,
        specFingerprint: state.stations.spec?.approval?.fingerprint,
        policyFingerprint: discoveryPolicy(config),
        results: prepared.results,
      };
    } else {
      context = await contextWork();
    }
    if (
      !["intent", "spec"].includes(station) &&
      config.discovery?.enabled &&
      state.discovery?.codeFingerprint === before.codeFingerprint &&
      state.discovery.specFingerprint ===
        state.stations.spec?.approval?.fingerprint &&
      state.discovery.policyFingerprint === discoveryPolicy(config)
    )
      context += `\n\nDISCOVERY (read-only findings; acceptance still belongs to this station):\n${JSON.stringify(state.discovery.results)}`;
    const candidatePaths = state.stations.plan?.output?.allowedPaths ?? [];
    if (station === "plan" && role === "review" && options.contextOverride === undefined && candidatePaths.length)
      context += `\n\n${planPathCheck(state.worktree, candidatePaths)}`;
    // Human-promoted lessons from earlier features, read from the project
    // root so a newly promoted lesson applies to features already in flight.
    const lessons = activeLessons(this.root, station, role);
    if (lessons.length) {
      context += `\n\n${lessonsSection(lessons)}`;
      if (options.metrics) (options.metrics.lessons ??= {})[role] = lessons.map((lesson) => lesson.id);
    }
    const specialistsEnabled = role === "author" && isSpecialistStation(station) &&
      config.stations[station]?.specialistsEnabled === true;
    let specialistContext = "";
    if (specialistsEnabled) {
      const results = await timed(
        options.metrics,
        "specialist analysis",
        () => runSpecialists({
          station, state, config, before,
          provider: this.provider,
          runDir: path.join(runDir, `specialists${suffix}`),
          signal: options.signal,
          metrics: options.metrics,
          onProgress: options.onProgress,
        }),
        options.onProgress,
      );
      specialistContext = `\n\nSPECIALIST ANALYSIS (advisory source material)\nCheck findings against the accepted documents and source. Put material unresolved operator decisions in questions. Only the runner supplies fresh check results.\n${JSON.stringify(results)}`;
      context += specialistContext;
    }
    const artifacts = digest(
      state.worktree,
      state.stations[station]?.artifactFiles ?? [],
    );
    const productPrompt = this.product.active(state, config)
      ? this.product.promptFor(state, station, state.stations[station]!, role, suffix)
      : undefined;
    const fullPrompt = stationPrompt(
      productPrompt?.state ?? state,
      station,
      role,
      context + (productPrompt?.context ?? ""),
      options.feedback,
      config.stations[station]?.reviewEnabled,
      compactContext(roleConfig),
      options.feedbackSource,
    );
    const record = state.stations[station]!;
    const prior = record.authorSession;
    delete record.authorSession;
    if (role === "author" && isProposalStation(station)) {
      const groups = proposalGroupsFor(config, station, state.feature);
      if (groups) {
        const contract = this.contracts(state);
        const protectedPaths = [
          ...[...docs, "verification"].map(name => this.document(state, name)),
          ...contract.runtimePaths,
        ];
        if (station === "implementation") {
          for (const file of contract.unitTestFiles)
            if (digest(state.worktree, [file]) !== state.testHashes?.[file])
              throw new Error(`Approved test integrity changed: ${file}`);
          protectedPaths.push(...contract.unitTestFiles);
        }
        const eligible = station === "unit-tests"
          ? [...contract.unitTestFiles, ...contract.scaffoldFiles]
          : contract.allowedPaths.filter(file => !protectedPaths.includes(file));
        const output = await timed(options.metrics, "file proposals", () => runFileProposals({
          station, worktree: state.worktree, feature: state.feature, groups, eligible, protectedPaths,
          source: before.fingerprint, prompt: fullPrompt, provider: this.provider, config: roleConfig,
          timeoutMs: config.providers.timeoutMs, runDir: path.join(runDir, role + suffix),
          signal: options.signal, metrics: options.metrics, onProgress: options.onProgress,
        }), options.onProgress);
        if (JSON.stringify(proposalGroupsFor(loadConfig(this.root), station, state.feature)) !== JSON.stringify(groups))
          throw new Error("Proposal group configuration changed during authoring. Rerun the station.");
        return output;
      }
    }
    const reusable = role === "author" && roleConfig.provider === "deepseek" && roleConfig.sessionReuse === "after-input";
    const modelIdentity = reusable ? await checkDeepSeekModel(roleConfig, 10000, options.signal) : undefined;
    const sessionFingerprint = (conversationLength: number) => hash(JSON.stringify({
      contextPolicyVersion, sessionPolicyVersion, station, source: before.fingerprint,
      model: modelIdentity?.digest, roleConfig, rubric: rubric(station),
      instructions: instructions(state.worktree, targetPaths(state, !["intent", "spec"].includes(station), station)),
      schema: authorSchemaForStation(station),
      request: state.request, issue: state.issue, base: state.baseCommit,
      upstream: stationOrder.slice(0, stationOrder.indexOf(station)).map(name => state.stations[name]?.approval?.fingerprint),
      conversation: state.conversation.slice(0, conversationLength), profiles: config.profiles,
      preparation: state.preparation, discovery: discoveryPolicy(config),
      specialists: specialistsEnabled ? specialistPolicyVersion : undefined,
    }));
    const sessionRoot = path.join(this.storage.directory(state.feature), "sessions", station, "author");
    const resume = reusable && prior !== undefined && prior.fingerprint === sessionFingerprint(prior.conversationLength) &&
      prior.conversationLength < state.conversation.length &&
      path.dirname(path.resolve(prior.home)) === sessionRoot && existsSync(prior.home);
    const session = reusable ? {
      id: resume ? prior!.id : undefined,
      home: resume ? prior!.home : path.join(sessionRoot, randomUUID()),
    } : undefined;
    if (session) mkdirSync(session.home, { recursive: true });
    const conversationLength = resume ? prior!.conversationLength : state.conversation.length;
    const prompt = resume
      ? `Continue as the author at the ${station} station for ${state.feature}. The runner verified unchanged source, upstream approvals, model, instructions and output contract.\nUse the already supplied repository evidence; do not reread unchanged content.\nDo not write files, execute checks, use git writes, send messages or publish. The runner owns proposals, checks and human approval.\nHuman/model continuation (roles are significant):\n${JSON.stringify(state.conversation.slice(conversationLength))}${specialistContext}\nResolve the saved questions using these answers. Return either questions only (document=null and all proposal/manifest arrays empty), or a complete candidate with questions=[]. Return exactly the required JSON object.`
      : fullPrompt;
    let sessionId: string | undefined;
    let sessionHome = session?.home;
    options.metrics?.promptBytes.push({
      role: role + suffix,
      sections: promptSections(prompt),
      total: Buffer.byteLength(prompt),
      fingerprint: hash(prompt),
    });
    if (options.signal?.aborted) throw new Error("Station cancelled.");
    const output = await timed(
      options.metrics,
      `${role}${suffix} provider`,
      () =>
        this.provider({
          station,
          role,
          prompt,
          cwd: state.worktree,
          runDir: path.join(runDir, role + suffix),
          config: roleConfig,
          timeoutMs: config.providers.timeoutMs,
          signal: options.signal,
          onProgress: options.onProgress,
          onMetrics: (metrics) => options.metrics?.providers.push(metrics),
          session,
          freshPrompt: fullPrompt,
          onSession: reusable ? (id, home) => { sessionId = id; sessionHome = home ?? session?.home; } : undefined,
        }),
    );
    if (options.signal?.aborted) throw new Error("Station cancelled.");
    if (
      (await timed(
        options.metrics,
        "source snapshot after provider",
        () => sourceFingerprint(state.worktree, state.feature),
        options.onProgress,
      )) !== before.fingerprint ||
      digest(state.worktree, state.stations[station]?.artifactFiles ?? []) !==
        artifacts
    )
      throw new Error(
        "Provider changed repository contents outside the runner.",
      );
    if (reusable && sessionId && sessionHome && path.dirname(path.resolve(sessionHome)) === sessionRoot) {
      const validated = validateAuthorOutput(output, station);
      if (validated.questions.length && validated.document === null &&
        [validated.files, validated.allowedPaths, validated.unitTestFiles, validated.scaffoldFiles, validated.checks].every(values => !values.length)) {
        record.authorSession = {
          id: sessionId, home: sessionHome, fingerprint: sessionFingerprint(state.conversation.length),
          conversationLength: state.conversation.length,
        };
      }
    }
    mkdirSync(path.join(runDir, role + suffix), { recursive: true });
    writeFileSync(
      path.join(runDir, role + suffix, "validated-output.json"),
      JSON.stringify(output, null, 2),
    );
    return output;
  }
  private invalidateAfter(state: FeatureState, station: Station): void {
    for (const next of stationOrder.slice(stationOrder.indexOf(station) + 1))
      if (state.stations[next]) state.stations[next]!.status = "stale";
  }
  async prepare(
    feature: string,
    request: PreparationInput,
    options: Pick<RunOptions, "signal" | "onProgress"> = {},
  ): Promise<FeatureState> {
    return this.locked(feature, async () => {
      const state = await this.status(feature);
      this.requirePrevious(state, "unit-tests");
      if (state.pr)
        throw new Error("Published features cannot be prepared again.");
      const plan = this.manifest(state, "plan");
      const testPlan = this.manifest(state, "test-plan");
      state.preparation = await prepareRuntime({
        root: this.root,
        state,
        config: loadConfig(this.root),
        allowedPaths: plan.allowedPaths,
        unitTestFiles: testPlan.unitTestFiles,
        checks: testPlan.checks,
        request,
        ...options,
      });
      // A completed operator handoff supersedes old preparation questions.
      // Retain the prior output/run evidence, but start a fresh authoring pass.
      this.invalidateAfter(state, "test-plan");
      state.conversation.push({
        role: "operator",
        station: "unit-tests",
        at: now(),
        text: `Runner preparation ${state.preparation.status}. Run ${state.preparation.runId}; artifact ${state.preparation.artifact}. ${request.reason} Read the runner's preparation record in context; prepared runtime files are separate from minimal interface scaffolds.`,
      });
      this.storage.save(state);
      return state;
    });
  }
  async run(
    feature: string,
    station: Station,
    options: RunOptions = {},
  ): Promise<FeatureState> {
    if (!stationOrder.includes(station) || station === "publish")
      throw new Error("Use publish --preview for the publish station.");
    return this.locked(feature, async () => {
      const started = performance.now();
      const metrics = runMetrics();
      const ask = options.ask;
      options = {
        ...options,
        metrics,
        ask: ask
          ? async (question) => {
              const waiting = performance.now();
              try {
                return await ask(question);
              } finally {
                metrics.humanWaitMs += performance.now() - waiting;
              }
            }
          : undefined,
      };
      const state = await timed(
        metrics,
        "approval refresh",
        () => this.status(feature),
        options.onProgress,
      );
      this.requirePrevious(state, station);
      if (station === "test-plan") {
        // This station establishes/replaces the executable check contract.
        // Earlier document outputs may contain unused or retired profile names.
        requireTestPlanReadiness(this.root, loadConfig(this.root), []);
      }
      if (["unit-tests", "implementation", "verify"].includes(station))
        readPreparation(this.root, state, loadConfig(this.root));
      if (state.pr)
        throw new Error(
          "Feature already published. Use a new feature for subsequent work.",
        );
      let revision: { id: string; runId: string } | undefined;
      if (options.resumeRevision) {
        const started = await this.startRevision(state, station, options.resumeRevision);
        if (!started) return state;
        revision = started.revision;
        options = { ...options, feedback: started.feedback, feedbackSource: "product" };
      }
      if (
        station === "unit-tests" &&
        state.testsFirstCommit &&
        !/AC-\d+/.test(options.feedback ?? "")
      )
        throw new Error(
          "Revising accepted tests requires a human explanation referencing the affected AC-n requirement.",
        );
      const pending = state.stations[station];
      // A document candidate depends only on its inputs (accepted upstream
      // documents, product context, its own edited draft, station config).
      // With none of them changed and no feedback, a rerun repeats the same
      // model work for a statistically similar draft. Decisions the author
      // never saw are a changed input even when the fingerprint, which holds
      // only the recorded exposure, is the same: approval refuses them.
      if (
        docs.includes(station) && pending?.status === "awaiting-approval" && !revision &&
        !options.force && !options.feedback?.trim() && pending.reviewFingerprint &&
        pending.reviewFingerprint === await this.fingerprint(state, station) &&
        !(this.product.active(state) && this.product.unseenChanges(state, station, pending).length)
      ) {
        const usage = summarizeProviderUsage(pending.metrics?.providers ?? []);
        const cost = usage.callsWithCost ? ` (last run: $${usage.reportedCostUsd.toFixed(2)} reported provider cost)` : "";
        throw new Error(
          `The ${station} candidate from run ${pending.runId} is awaiting approval, and nothing it depends on has changed since it was produced. A rerun repeats the same model work${cost}. Approve it, give revision feedback with --feedback-file, edit the draft, or pass --force to reject it and generate a new candidate.`,
        );
      }
      if (pending?.status === "awaiting-approval") {
        const previousMetrics = pending.metrics;
        const promptBytes = previousMetrics?.promptBytes.reduce((sum, prompt) => sum + prompt.total, 0);
        const usage = summarizeProviderUsage(previousMetrics?.providers ?? []);
        const previousUsage = usage.callsWithUsage
          ? `${usage.inputTokens.toLocaleString()} input + ${usage.outputTokens.toLocaleString()} output tokens${usage.complete ? "" : " (partial usage)"}`
          : "token usage unavailable";
        const previousCost = usage.callsWithCost
          ? `, $${usage.reportedCostUsd.toFixed(2)} reported provider cost`
          : "";
        options.onProgress?.(
          `A ${station} candidate is already awaiting approval. Rerunning replaces that candidate and repeats model work. Previous run: ${usage.calls} provider calls, ${promptBytes?.toLocaleString() ?? "unknown"} prompt bytes, ${previousUsage}${previousCost}. Approve the existing draft or give specific revision feedback before rerunning.`,
        );
      }
      const productActive = this.product.active(state);
      // Rerunning is the human's decision (revise or reject) on the waiting
      // candidate: with analysisTiming "decision" its deferred verdict is
      // recorded now, while the candidate is still in the worktree.
      if (productActive && !revision)
        await this.deferredProductAnalysis(state, station, pending, "decision", options);
      // A new epoch (changed inputs or new feedback) comes first, so a resume
      // never re-asks questions from inputs that no longer apply.
      if (productActive) this.product.beginRun(state, station, options.feedback);
      if (productActive) {
        if (await this.productResume(state, station, pending, options)) return state;
      } else if (
        pending?.status === "awaiting-input" &&
        pending.output &&
        pending.output.questions.length &&
        !options.feedback?.trim()
      ) {
        if (!options.ask) return state;
        const pendingOutput = pending.output;
        for (const [index, question] of pendingOutput.questions.entries()) {
          if (options.signal?.aborted) throw new Error("Station cancelled.");
          const answer = await options.ask(question.text);
          if (!answer.trim())
            throw new Error("A guided question was left unanswered.");
          state.conversation.push({
            role: "operator",
            station,
            text: answer,
            at: now(),
          });
          pending.output = {
            ...pendingOutput,
            questions: pendingOutput.questions.slice(index + 1),
          };
          this.storage.save(state);
        }
      }
      if (productActive && pending)
        this.product.recordOutcome(state, station, pending,
          pending.status === "stale" ? "invalidated"
            : revision ? "agent-revised"
              : options.feedback?.trim() ? "revised" : "rejected");
      const replaced = replacedDecision(pending, { agentRevision: Boolean(revision), feedback: options.feedback });
      if (replaced) recordReviewOutcome(this.storage.directory(feature), station, pending!, replaced,
        replaced === "revised" ? options.feedback : undefined);
      if (options.feedback?.trim() && !revision)
        state.conversation.push({
          role: "operator",
          station,
          text: options.feedback,
          at: now(),
        });
      this.invalidateAfter(state, station);
      if (docs.includes(station)) delete state.preparation;
      const record = this.record(revision?.runId);
      if (pending?.status === "awaiting-input") record.authorSession = pending.authorSession;
      const previousAttempt = carriedAttempt(pending);
      if (previousAttempt) record.previousAttempt = previousAttempt;
      record.metrics = metrics;
      metrics.station = station;
      metrics.runId = record.runId;
      metrics.status = "running";
      state.stations[station] = record;
      this.storage.save(state);
      const runDir = path.join(
        this.storage.directory(feature),
        "runs",
        record.runId,
      );
      mkdirSync(runDir, { recursive: true });
      const saveMetrics = persistMetrics(metrics, runDir);
      const checkpoint = setInterval(saveMetrics, 15000);
      const config = loadConfig(this.root);
      const call = (role: "author" | "review", suffix = "") =>
        this.callProvider(state, station, role, runDir, options, suffix);
      try {
        if (station === "unit-tests") {
          await timed(
            metrics,
            "unit runtime preflight",
            async () => {
              const before = await sourceFingerprint(state.worktree, feature);
              const profiles = [
                ...new Set(
                  this.contracts(state)
                    .checks.filter(
                      (check) =>
                        config.profiles[check.profile]?.kind === "unit",
                    )
                    .map((check) => check.profile),
                ),
              ];
              for (const id of profiles) {
                const profile = config.profiles[id]!;
                if (!profile.setup) continue;
                const result = await executeSetup({
                  root: state.worktree,
                  cwd:
                    profile.cwd && profile.cwd !== "."
                      ? safePath(state.worktree, profile.cwd)
                      : state.worktree,
                  profile,
                  signal: options.signal,
                });
                writeFileSync(
                  path.join(runDir, `preflight-${id}.json`),
                  JSON.stringify(result, null, 2),
                );
                if (result.code !== 0)
                  throw new Error(
                    `Unit runtime preflight failed for ${id}; no author was called. Resolve dependency preparation with kitchen prepare. This is infrastructure, never behavioral RED.`,
                  );
              }
              if ((await sourceFingerprint(state.worktree, feature)) !== before)
                throw new Error(
                  "Runtime preflight changed candidate source; review preparation and rerun.",
                );
            },
            options.onProgress,
          );
        }
        if (productActive) this.product.advanceRound(state, station);
        let output = validateAuthorOutput(await call("author"), station);
        if (output.questions.length && productActive) {
          metrics.firstActionableMs ??=
            performance.now() - started - metrics.humanWaitMs;
          const resolved = await this.productQuestions(state, station, record, output, call, runDir, options);
          if (!resolved) return state;
          output = resolved;
        } else if (output.questions.length) {
          metrics.firstActionableMs ??=
            performance.now() - started - metrics.humanWaitMs;
          // Questions take precedence over bundled proposals. Only a fresh
          // response without questions may reach applyOutput and review.
          for (const question of output.questions) {
            state.conversation.push({
              role: "model",
              station,
              text: question.text,
              at: now(),
            });
            if (options.ask) {
              const answer = await options.ask(question.text);
              if (!answer.trim())
                throw new Error("A guided question was left unanswered.");
              state.conversation.push({
                role: "operator",
                station,
                text: answer,
                at: now(),
              });
            }
          }
          this.storage.save(state);
          if (!options.ask) {
            record.status = "awaiting-input";
            record.output = output;
            this.storage.save(state);
            return state;
          }
          output = validateAuthorOutput(await call("author", "-after-answers"), station);
          if (output.questions.length) {
            for (const q of output.questions)
              state.conversation.push({
                role: "model",
                station,
                text: q.text,
                at: now(),
              });
            record.status = "awaiting-input";
            record.output = output;
            this.storage.save(state);
            return state;
          }
        }
        if (station === "test-plan") output = normalizeTestPlan(output);
        record.output = output;
        record.summary = output.summary;
        await timed(
          metrics,
          "apply candidate",
          () => this.applyOutput(state, station, output, record),
          options.onProgress,
        );
        // Human- and shadow-mode analysis may wait for a human decision
        // (product.analysisTiming); see deferredProductAnalysis.
        const analyzeNow = productActive && this.product.analysisPlan(state, station, record.runId).timing === "run";
        const assessCandidate = async () => {
          const candidate = await this.productCandidate(state, station, record);
          await timed(
            metrics,
            "product decisions",
            () => this.product.assessCandidate(state, station, record, candidate, path.join(runDir, "product"), options),
            options.onProgress,
          );
          this.storage.save(state);
        };
        // With runner repair, the product reads the candidate repair settles on.
        const repairAttempts = repairAttemptsFor(config, station);
        if (analyzeNow && station !== "verify" && !repairAttempts) await assessCandidate();
        let checkedSource: string | undefined;
        if (repairAttempts) {
          checkedSource = await this.repairImplementation(state, record, runDir, options, call, repairAttempts);
          this.storage.save(state);
          if (analyzeNow) await assessCandidate();
        } else if (station === "unit-tests") {
          await timed(
            metrics,
            "baseline unit checks",
            () => this.unitChecks(state, record, runDir, options),
            options.onProgress,
          );
        } else if (station === "implementation" || station === "verify") {
          const before = await timed(
            metrics,
            "source snapshot before checks",
            () => sourceFingerprint(state.worktree, feature),
            options.onProgress,
          );
          record.checks.push(
            ...(await timed(
              metrics,
              "required checks",
              () =>
                executeChecks({
                  definitions: this.contracts(state).checks,
                  profiles: config.profiles,
                  root: state.worktree,
                  runDir,
                  fingerprint: before,
                  green: true,
                  signal: options.signal,
                  observations: options.observations,
                  ask: options.ask,
                }),
              options.onProgress,
            )),
          );
          checkedSource = await timed(
            metrics,
            "source snapshot after checks",
            () => sourceFingerprint(state.worktree, feature),
            options.onProgress,
          );
          if (checkedSource !== before)
            throw new Error(
              "Checks changed candidate source; review the diff and rerun.",
            );
        }
        if (station === "verify") {
          record.artifactFiles = [this.document(state, "verification")];
          writeFileSync(
            safePath(state.worktree, record.artifactFiles[0]!),
            await timed(
              metrics,
              "verification report",
              () => this.renderReport(state, checkedSource),
              options.onProgress,
            ),
          );
        }
        if (config.stations[station]?.reviewEnabled) {
          const review = validateReviewOutput(await call("review"));
          record.summary += "\nIndependent review: " + review.summary;
          record.findings.push(...review.findings);
        }
        if (station === "verify" && config.stations[station]?.reviewEnabled)
          writeFileSync(
            safePath(state.worktree, this.document(state, "verification")),
            await timed(
              metrics,
              "reviewed verification report",
              () => this.renderReport(state),
              options.onProgress,
            ),
          );
        record.status = "awaiting-approval";
        metrics.firstActionableMs ??=
          performance.now() - started - metrics.humanWaitMs;
        record.reviewFingerprint = await timed(
          metrics,
          "approval fingerprint",
          () =>
            this.fingerprint(
              state,
              station,
              config.stations[station]?.reviewEnabled
                ? undefined
                : checkedSource,
            ),
          options.onProgress,
        );
        this.storage.save(state);
        if (analyzeNow)
          await timed(metrics, "shadow verdict", () => this.product.shadowVerdict(state, station, record, this.verdictInput(state, station, record),
            path.join(runDir, "product"), options), options.onProgress);
        return state;
      } catch (error) {
        delete record.authorSession;
        record.status = "failed";
        record.error = error instanceof Error ? error.message : String(error);
        this.storage.save(state);
        throw error;
      } finally {
        clearInterval(checkpoint);
        if (revision) this.product.completeRevision(state, station, revision.id, record);
        metrics.status = record.status;
        metrics.error = record.error;
        metrics.completedAt = now();
        metrics.durationMs = performance.now() - started - metrics.humanWaitMs;
        metrics.promptFingerprint = promptSetFingerprint(metrics);
        saveMetrics();
        this.storage.save(state);
      }
    });
  }
  // Why a requested revision no longer applies to the current candidate.
  private async revalidateRevision(state: FeatureState, station: Station, item: RevisionItem): Promise<string | undefined> {
    const record = state.stations[station];
    if (!record || record.runId !== item.candidateRunId) return "the candidate was replaced";
    if (record.status !== "awaiting-approval") return `the candidate is ${record.status}`;
    if ((await this.fingerprint(state, station)) !== item.candidateFingerprint) return "the candidate changed";
    const verdict = this.product.verdictFor(state, station, record.runId);
    if (!verdict || verdict.verdictId !== item.verdictId) return "its verdict is missing";
    try {
      await this.product.assertViewCurrent(state, station, record);
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    if (verdict.viewHash !== record.productContext?.exposure.viewHash) return "product decisions changed";
    const eligibility = this.product.eligibility(state, station);
    if (!eligibility.eligible || eligibility.eligibilityHash !== verdict.eligibilityHash)
      return `eligibility changed: ${eligibility.reasons.join(" ") || "different eligibility"}`;
    return undefined;
  }
  // Starts (or resumes) a requested revision inside run(). Returns undefined
  // when the revision no longer applies: it is abandoned and the current
  // record is preserved.
  private async startRevision(state: FeatureState, station: Station, revisionId: string) {
    if (!this.product.active(state)) throw new Error("Revisions need a product-active feature.");
    const item = this.product.stationState(state, station).revisions.items[revisionId];
    if (!item || (item.status !== "pending" && item.status !== "started"))
      throw new Error(`Revision ${revisionId} is not pending (${item?.status ?? "unknown"}).`);
    if (item.status === "started" && state.stations[station]?.runId !== item.candidateRunId)
      throw new Error(`Revision ${revisionId} already ran as ${item.runId}.`);
    const problem = await this.revalidateRevision(state, station, item);
    if (problem) {
      this.product.abandonRevision(state, station, revisionId, problem);
      this.storage.save(state);
      return undefined;
    }
    const runId = item.runId ?? randomUUID();
    if (item.status === "pending") {
      this.product.events(state).append({ type: "revision-started", key: `revision-started:${revisionId}`, station, revisionId, runId });
      fault("revision:after-started");
      this.product.project(state);
    }
    if (!state.conversation.some((entry) => entry.revisionId === revisionId))
      state.conversation.push({
        role: "product", kind: "feedback", actor: "product-agent", station, text: item.feedback,
        originRunId: item.candidateRunId, revisionId, at: now(),
      });
    this.storage.save(state);
    return { revision: { id: revisionId, runId }, feedback: item.feedback };
  }
  // Requests an autonomous revision of an eligible station from a revise
  // verdict. Each outcome maps to exactly one autopilot action.
  async requestRevision(
    feature: string,
    station: Station,
    expected: { runId: string; fingerprint: string; verdictId: string },
  ): Promise<{ outcome: "requested" | "already-pending" | "candidate-changed" | "autonomy-unavailable" | "cap-reached" | "stalled"; revisionId?: string; reason?: string }> {
    return this.locked(feature, async () => {
      const state = await this.status(feature);
      if (!this.product.active(state)) return { outcome: "autonomy-unavailable", reason: "The feature is not product-active." };
      const product = this.product.stationState(state, station);
      const revisionId = hash(`revision:${expected.verdictId}`).slice(0, 16);
      const existing = product.revisions.items[revisionId];
      if (existing && (existing.status === "pending" || existing.status === "started"))
        return { outcome: "already-pending", revisionId };
      const record = state.stations[station];
      if (!record || record.runId !== expected.runId || record.status !== "awaiting-approval" ||
        (await this.fingerprint(state, station)) !== expected.fingerprint)
        return { outcome: "candidate-changed" };
      const verdict = this.product.verdictFor(state, station, record.runId);
      if (!verdict || verdict.verdictId !== expected.verdictId || verdict.verdict !== "revise" || verdict.mode !== "product" ||
        verdict.candidateFingerprint !== expected.fingerprint || verdict.viewHash !== record.productContext?.exposure.viewHash)
        return { outcome: "autonomy-unavailable", reason: "There is no product revise verdict for this candidate." };
      const eligibility = this.product.eligibility(state, station);
      if (!eligibility.eligible || eligibility.eligibilityHash !== verdict.eligibilityHash)
        return { outcome: "autonomy-unavailable", reason: `Not eligible: ${eligibility.reasons.join(" ") || "eligibility changed"}` };
      if (existing) return { outcome: "autonomy-unavailable", reason: `This verdict's revision was already ${existing.status}.` };
      const feedback = String(verdict.feedback ?? "").trim();
      if (!feedback) return { outcome: "autonomy-unavailable", reason: "The revise verdict gave no feedback." };
      if (station === "unit-tests" && state.testsFirstCommit && !/AC-\d+/.test(feedback))
        return { outcome: "autonomy-unavailable", reason: "Revising accepted tests needs feedback that cites an AC-n requirement." };
      // A revision that changed nothing the runner can observe will not be
      // fixed by asking again: hand the station to a human instead.
      const progress = {
        content: hash(JSON.stringify(await this.productCandidate(state, station, record))),
        problems: failureSignature(record.checks),
      };
      const produced = Object.values(product.revisions.items)
        .find((item) => item.status === "completed" && item.runId === record.runId);
      const stall = revisionStall(produced, progress, feedback);
      if (stall) return { outcome: "stalled", reason: stall };
      const cap = loadConfig(this.root).product?.maxRevisions ?? 2;
      if (product.revisions.count >= cap) return { outcome: "cap-reached", reason: `${product.revisions.count} of ${cap} revisions used.` };
      this.product.events(state).append({
        type: "revision-requested", key: `revision-requested:${revisionId}`, station, revisionId, verdictId: verdict.verdictId,
        candidateRunId: record.runId, candidateFingerprint: expected.fingerprint, feedback, progress,
      });
      fault("revision:after-requested");
      this.product.project(state);
      this.storage.save(state);
      return { outcome: "requested", revisionId };
    });
  }
  private verdictInput(state: FeatureState, station: Station, record: StationRecord) {
    return async () => ({
      candidate: await this.productCandidate(state, station, record),
      scopePaths: station === "plan" ? record.output?.allowedPaths ?? [] : await this.changedPaths(state, station),
    });
  }
  // Runs the product analysis (and, when sampled, the blind verdict) that
  // product.analysisTiming deferred from the station run. `trigger` is the
  // human decision now being made: "approval", "decision" (a rerun that
  // revises or rejects), or "evaluate" (autopilot wants the verdict now).
  // The verdict is still recorded before the decision. Its cost is added to
  // the candidate's own run metrics.
  private async deferredProductAnalysis(
    state: FeatureState,
    station: Station,
    record: StationRecord | undefined,
    trigger: "approval" | "decision" | "evaluate",
    options: Pick<RunOptions, "signal" | "onProgress"> = {},
  ): Promise<void> {
    if (!record || record.status !== "awaiting-approval" || station === "publish" || !this.product.active(state)) return;
    const plan = this.product.analysisPlan(state, station, record.runId);
    if (plan.timing === "run" || (trigger === "decision" && plan.timing !== "decision")) return;
    if (trigger === "decision" && !plan.verdict) return;
    const needsAnalysis = station !== "verify" && !this.product.analyzed(state, station, record.runId);
    if (!needsAnalysis && (!plan.verdict || this.product.verdictFor(state, station, record.runId))) return;
    // A changed candidate cannot be approved as judged; approval rejects it
    // and a rerun replaces it, so analyzing it would only waste tokens.
    if (record.reviewFingerprint !== (await this.fingerprint(state, station))) return;
    const runDir = path.join(this.storage.directory(state.feature), "runs", record.runId);
    const metricsFile = path.join(runDir, "metrics.json");
    const metrics: RunMetrics = record.metrics ?? (existsSync(metricsFile)
      ? JSON.parse(readFileSync(metricsFile, "utf8")) as RunMetrics : { ...runMetrics(), station, runId: record.runId });
    const save = persistMetrics(metrics, runDir);
    const productOptions = { signal: options.signal, onProgress: options.onProgress, metrics };
    try {
      if (needsAnalysis) {
        options.onProgress?.(`Running the deferred product analysis for the ${station} candidate (${trigger}).`);
        const candidate = await this.productCandidate(state, station, record);
        await timed(metrics, `deferred product decisions (${trigger})`,
          () => this.product.assessCandidate(state, station, record, candidate, path.join(runDir, "product"), productOptions),
          options.onProgress);
        // The analysis is part of the fingerprinted product context.
        record.reviewFingerprint = await this.fingerprint(state, station);
        record.metrics = metrics;
        this.storage.save(state);
      }
      if (plan.verdict && trigger !== "evaluate")
        await timed(metrics, `deferred shadow verdict (${trigger})`,
          () => this.product.shadowVerdict(state, station, record, this.verdictInput(state, station, record),
            path.join(runDir, "product"), productOptions),
          options.onProgress);
    } finally {
      save();
      record.metrics = metrics;
      this.storage.save(state);
    }
  }
  // Records a verdict for the current awaiting-approval candidate if none
  // exists (retrying a skipped one). Used by autopilot.
  async evaluateCandidate(feature: string, station: Station, options: Pick<RunOptions, "signal" | "onProgress"> = {}): Promise<FeatureState> {
    return this.locked(feature, async () => {
      const state = await this.status(feature);
      const record = state.stations[station];
      if (!this.product.active(state) || record?.status !== "awaiting-approval") return state;
      // The verdict snapshot includes the candidate's assessment.
      await this.deferredProductAnalysis(state, station, record, "evaluate", options);
      const runDir = path.join(this.storage.directory(feature), "runs", record.runId, "product");
      await this.product.shadowVerdict(state, station, record, async () => ({
        candidate: station === "publish"
          ? [{ path: "publication-preview.md", content: readFileSync(path.join(this.storage.directory(feature), "publication-preview.md"), "utf8") }]
          : await this.productCandidate(state, station, record),
        scopePaths: station === "plan" ? record.output?.allowedPaths ?? [] : await this.changedPaths(state, station),
      }), runDir, options, true);
      return state;
    });
  }
  // Product-active resume: answer recorded questions without calling the
  // author, then ask a human about escalations (or pause for them).
  private async productResume(
    state: FeatureState,
    station: Station,
    pending: StationRecord | undefined,
    options: RunOptions,
  ): Promise<boolean> {
    if (options.feedback?.trim()) return false;
    const save = () => this.storage.save(state);
    const runDir = path.join(this.storage.directory(state.feature), "runs", pending?.runId ?? "resume", `product-resume-${Date.now()}`);
    await this.product.answerPending(state, station, runDir, options, save);
    const escalated = this.product.escalated(state, station);
    if (!escalated.length) return false;
    if (!options.ask) {
      if (pending) {
        // A failed run that resumed into waiting for answers no longer has an error.
        pending.status = "awaiting-input";
        delete pending.error;
        pending.output = { ...(pending.output ?? blank), questions: escalated.map(({ id, text }) => ({ id, text })) };
        pending.escalations = escalated.map((q) => ({ questionKey: q.key, text: q.text, reason: q.escalation ?? "" }));
      }
      save();
      return true;
    }
    for (const question of escalated) {
      const answer = await options.ask(`${question.text}\n(The product agent escalated this: ${question.escalation ?? "needs a human"})`);
      if (!answer.trim()) throw new Error("A guided question was left unanswered.");
      await this.product.recordHumanAnswer(state, station, question, answer, "operator", save);
    }
    return false;
  }
  // Product-active question rounds: record, answer, escalate, re-author,
  // bounded by product.maxQuestionRounds. Returns undefined when paused.
  private async productQuestions(
    state: FeatureState,
    station: Station,
    record: StationRecord,
    first: AuthorOutput,
    call: (role: "author" | "review", suffix?: string) => Promise<unknown>,
    runDir: string,
    options: RunOptions,
  ): Promise<AuthorOutput | undefined> {
    const save = () => this.storage.save(state);
    const limit = loadConfig(this.root).product?.maxQuestionRounds ?? 3;
    let output = first;
    for (;;) {
      const round = this.product.stationState(state, station).round;
      this.product.recordQuestions(state, station, output.questions, record.runId);
      save();
      await this.product.answerPending(state, station, path.join(runDir, `round-${round}`), options, save);
      const escalated = this.product.escalated(state, station);
      if (escalated.length && options.ask) {
        for (const question of escalated) {
          const answer = await options.ask(`${question.text}\n(The product agent escalated this: ${question.escalation ?? "needs a human"})`);
          if (!answer.trim()) throw new Error("A guided question was left unanswered.");
          await this.product.recordHumanAnswer(state, station, question, answer, "operator", save);
        }
      } else if (escalated.length) {
        record.status = "awaiting-input";
        record.output = { ...output, questions: escalated.map(({ id, text }) => ({ id, text })) };
        record.escalations = escalated.map((q) => ({ questionKey: q.key, text: q.text, reason: q.escalation ?? "" }));
        save();
        return undefined;
      }
      const used = this.product.roundsUsed(state, station);
      this.product.advanceRound(state, station);
      output = validateAuthorOutput(await call("author", `-round-${round + 1}`), station);
      if (!output.questions.length) return output;
      if (used >= limit) {
        const next = this.product.recordQuestions(state, station, output.questions, record.runId);
        this.product.escalateAll(state, station, next, `The author still has questions after ${limit} rounds.`);
        record.status = "awaiting-input";
        record.output = { ...output, questions: next.map(({ id, text }) => ({ id, text })) };
        record.escalations = next.map((q) => ({ questionKey: q.key, text: q.text, reason: "round limit" }));
        save();
        return undefined;
      }
    }
  }
  // The candidate the product agent reads for decisions: the document for
  // document stations, otherwise the diff of accepted scope against the base.
  private async productCandidate(state: FeatureState, station: Station, record: StationRecord): Promise<CandidateFile[]> {
    if (docs.includes(station))
      return record.artifactFiles.map((file) => ({
        path: file,
        content: existsSync(safePath(state.worktree, file)) ? readFileSync(safePath(state.worktree, file), "utf8") : "",
      }));
    const paths = this.contracts(state).allowedPaths;
    if (!paths.length) return [];
    const report = station === "verify" && existsSync(safePath(state.worktree, this.document(state, "verification")))
      ? [{ path: this.document(state, "verification"), content: readFileSync(safePath(state.worktree, this.document(state, "verification")), "utf8") }]
      : [];
    const diff = await git(state.worktree, "diff", state.baseCommit, "--", ...paths);
    const untracked = (await git(state.worktree, "ls-files", "--others", "--exclude-standard", "-z", "--", ...paths))
      .split("\0").filter(Boolean)
      .map((file) => `NEW FILE ${file}\n${readFileSync(safePath(state.worktree, file), "utf8")}`);
    return [{ path: "CANDIDATE.diff", content: [diff, ...untracked].filter(Boolean).join("\n") }, ...report];
  }
  // Files the candidate changes relative to the pinned base, for the
  // runner-enforced human-only path and dependency rules.
  private async changedPaths(state: FeatureState, station: Station): Promise<string[]> {
    if (docs.includes(station) && station !== "plan") return [];
    const changed = (await git(state.worktree, "diff", "--name-only", "-z", state.baseCommit)).split("\0").filter(Boolean);
    const untracked = (await git(state.worktree, "ls-files", "--others", "--exclude-standard", "-z")).split("\0").filter(Boolean);
    return [...new Set([...changed, ...untracked])].filter((file) => !file.startsWith(`docs/features/${state.feature}/`)).sort();
  }
  async adopt(feature: string, ref: string, actor: string): Promise<{ state: FeatureState; staled: string[] }> {
    if (!actor.trim()) throw new Error("Adopting a product authority requires --actor.");
    // Check before locking so a mistyped feature leaves no directories behind.
    this.storage.requireStarted(validateFeature(feature));
    return this.locked(feature, async () => {
      const state = await this.status(feature);
      if (!productEnabled(loadConfig(this.root)))
        throw new Error("Enable product support (product.enabled) before adopting an authority.");
      const staled = await this.product.adopt(state, ref, actor);
      this.storage.save(state);
      return { state: await this.refresh(state), staled };
    });
  }
  // Persists autopilot progress under the feature lock.
  async setAutopilot(feature: string, patch: Partial<NonNullable<FeatureState["autopilot"]>>): Promise<FeatureState> {
    return this.locked(feature, async () => {
      const state = await this.status(feature);
      state.autopilot = { ...state.autopilot, ...patch };
      if ("halt" in patch && patch.halt === undefined) delete state.autopilot.halt;
      this.storage.save(state);
      return state;
    });
  }
  // Answers pending questions with the product agent without calling the author.
  async productAsk(feature: string, station: Station, options: Pick<RunOptions, "signal" | "onProgress"> = {}): Promise<FeatureState> {
    this.storage.requireStarted(validateFeature(feature));
    return this.locked(feature, async () => {
      const state = await this.status(feature);
      if (!this.product.active(state)) throw new Error("This feature is not product-active (enable product support and pin an authority).");
      const record = state.stations[station];
      const save = () => this.storage.save(state);
      const runDir = path.join(this.storage.directory(feature), "runs", record?.runId ?? "ask", `product-ask-${Date.now()}`);
      await this.product.answerPending(state, station, runDir, options, save);
      const escalated = this.product.escalated(state, station);
      if (record?.status === "awaiting-input") {
        record.output = { ...(record.output ?? blank), questions: escalated.map(({ id, text }) => ({ id, text })) };
        record.escalations = escalated.map((q) => ({ questionKey: q.key, text: q.text, reason: q.escalation ?? "" }));
      }
      save();
      return state;
    });
  }
  private async applyOutput(
    state: FeatureState,
    station: Station,
    output: AuthorOutput,
    record: StationRecord,
  ): Promise<void> {
    if (docs.includes(station)) {
      if (!output.document?.trim() || output.files.length)
        throw new Error(
          "Document stations require one document and no source changes.",
        );
      let document = output.document.split(manifestHeading)[0]!;
      if (station === "plan") {
        if (!output.allowedPaths.length)
          throw new Error("Plan requires explicit file scope.");
        for (const file of output.allowedPaths) safePath(state.worktree, file);
        if (this.product.active(state)) {
          const globs = this.product.globs(state);
          const blocked = output.allowedPaths.filter((file) => matchesAny(file, globs));
          if (blocked.length)
            throw new Error(
              `The plan cannot include the protected product authority in its scope: ${blocked.join(", ")}.`,
            );
        }
        document +=
          manifestHeading +
          "```json\n" +
          JSON.stringify({ allowedPaths: output.allowedPaths }, null, 2) +
          "\n```\n";
      }
      if (station === "test-plan") {
        const paths = this.manifest(state, "plan").allowedPaths;
        for (const file of [
          ...output.unitTestFiles,
          ...output.scaffoldFiles,
          ...output.checks.flatMap((c) => c.files),
        ]) {
          safePath(state.worktree, file);
          if (!paths.includes(file))
            throw new Error(`Test plan file outside accepted plan: ${file}`);
        }
        if (
          !output.unitTestFiles.length ||
          output.unitTestFiles.some((f) => output.scaffoldFiles.includes(f))
        )
          throw new Error(
            "Distinct unit test and scaffold files are required.",
          );
        if (
          output.unitTestFiles.some(
            (file) => !/(?:[.-](?:test|spec)|_test)\.[cm]?[jt]sx?$/.test(file),
          )
        )
          throw new Error(
            "Unit test manifest must name test/spec files, not production modules.",
          );
        record.findings.push(
          ...validateCheckPlan(
            acceptanceIds(this.readDocument(state, "spec")),
            output.checks,
            loadConfig(this.root).profiles,
            output.unitTestFiles,
          ),
        );
        document +=
          manifestHeading +
          "```json\n" +
          JSON.stringify(
            {
              unitTestFiles: output.unitTestFiles,
              scaffoldFiles: output.scaffoldFiles,
              checks: output.checks,
            },
            null,
            2,
          ) +
          "\n```\n";
      }
      record.findings.push(...lintDocument(station, document));
      const file = this.document(state, station);
      const target = safePath(state.worktree, file);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, document);
      record.artifactFiles = [file];
      return;
    }
    if (output.document)
      throw new Error(
        "Code/review stations cannot replace accepted documents.",
      );
    if (station === "verify" && output.files.length)
      throw new Error("Verification cannot modify candidate code.");
    const contract = this.contracts(state);
    const changes = output.files;
    if (new Set(changes.map((f) => f.path)).size !== changes.length)
      throw new Error("Duplicate output file proposals.");
    // Validate the complete proposal before applying any file.
    for (const change of changes) {
      safePath(state.worktree, change.path);
      if (!contract.allowedPaths.includes(change.path))
        throw new Error(`Change outside accepted plan: ${change.path}`);
      if (
        [...docs, "verification"].some(
          (name) => change.path === this.document(state, name),
        )
      )
        throw new Error(
          "Code stations cannot rewrite accepted feature documents. Return to their document station.",
        );
      if (change.action === "write" && change.content === null)
        throw new Error("Write requires content.");
      if (station === "unit-tests") {
        const test =
          contract.unitTestFiles.includes(change.path) &&
          change.kind === "test";
        const scaffold =
          contract.scaffoldFiles.includes(change.path) &&
          change.kind === "scaffold";
        if (!test && !scaffold)
          throw new Error(
            "Unit-tests station may only change approved tests or minimal scaffolds.",
          );
        if (change.action === "delete")
          throw new Error(
            "Tests-first checkpoint cannot delete its test or interface files.",
          );
        if (scaffold) {
          this.validateScaffold(change);
          const baseFiles = (
            await git(
              state.worktree,
              "ls-tree",
              "--name-only",
              state.baseCommit,
              "--",
              change.path,
            )
          ).trim();
          if (baseFiles)
            throw new Error(
              "Minimal scaffolds are only permitted for new interfaces, not existing production modules.",
            );
        }
      }
      if (
        station === "implementation" &&
        (contract.unitTestFiles.includes(change.path) ||
          (change.kind === "test" &&
            !contract.checks.some(
              (c) =>
                loadConfig(this.root).profiles[c.profile]?.kind !== "unit" &&
                c.files.includes(change.path),
            )))
      )
        throw new Error(
          "Approved tests cannot be rewritten by implementation. Return to unit-tests with a requirement-based explanation.",
        );
    }
    if (station === "unit-tests") {
      const proposed = new Set(changes.map(change => change.path));
      const missing = contract.unitTestFiles.filter(file => !proposed.has(file) && !existsSync(safePath(state.worktree, file)));
      if (missing.length)
        throw new Error(
          `Missing approved unit test files (${missing.length}): ${missing.join(", ")}. A summary-only handoff is not a completed test submission. Return unresolved prerequisites in questions, or run kitchen prepare for approved runtime preparation.`,
        );
      if (contract.scaffoldFiles.some(file => !proposed.has(file) &&
          (!state.scaffoldContents?.[file] || !existsSync(safePath(state.worktree, file)))))
        throw new Error("Every approved scaffold needs an independently reviewed minimal proposal.");
    }
    for (const change of changes) {
      const file = safePath(state.worktree, change.path);
      if (change.action === "delete") {
        if (existsSync(file)) unlinkSync(file);
      } else {
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, change.content!);
      }
      if (station === "unit-tests" && change.kind === "scaffold")
        state.scaffoldContents = {
          ...state.scaffoldContents,
          [change.path]: change.content!,
        };
    }
    if (station === "unit-tests") {
      // Scaffold proposals remain in the reviewed output/baseline snapshot; their bodies are implemented later.
      record.artifactFiles = contract.unitTestFiles;
    }
    if (station === "implementation")
      record.artifactFiles = contract.allowedPaths;
  }
  /**
   * Runs the implementation's automated checks, then gives the author up to
   * `limit` more passes while required checks fail with evidence a code
   * change can address. Each pass sees the failure digest of the candidate
   * before it and keeps its check evidence in `repair-<n>/`. Repair stops
   * when checks pass, a pass leaves the same failures, a pass makes results
   * worse (its files are restored), the author asks questions or proposes
   * nothing acceptable, or the limit is reached. Manual observations run
   * once, on the final candidate. Returns the checked source fingerprint.
   */
  private async repairImplementation(
    state: FeatureState,
    record: StationRecord,
    runDir: string,
    options: RunOptions,
    call: (role: "author" | "review", suffix?: string) => Promise<unknown>,
    limit: number,
  ): Promise<string> {
    const config = loadConfig(this.root);
    const metrics = options.metrics;
    const definitions = this.contracts(state).checks;
    const manual = (definition: CheckDefinition) => config.profiles[definition.profile]?.kind === "manual";
    const source = () => sourceFingerprint(state.worktree, state.feature);
    const runChecks = async (
      selected: CheckDefinition[],
      dir: string,
      phase: string,
      interactive: boolean,
    ): Promise<CheckResult[]> => {
      if (!selected.length) return [];
      const before = await source();
      const checks = await timed(metrics, phase, () => executeChecks({
        definitions: selected,
        profiles: config.profiles,
        root: state.worktree,
        runDir: dir,
        fingerprint: before,
        green: true,
        signal: options.signal,
        ...(interactive ? { observations: options.observations, ask: options.ask } : {}),
      }), options.onProgress);
      if ((await source()) !== before)
        throw new Error("Checks changed candidate source; review the diff and rerun.");
      return checks;
    };
    const automated = definitions.filter((definition) => !manual(definition));
    let checks = await runChecks(automated, runDir, "required checks", false);
    const files = new Map((record.output?.files ?? []).map((change) => [change.path, change]));
    const attempts: RepairAttempt[] = [
      { attempt: 0, outcome: "initial", failing: failureScore(checks), files: [...files.keys()] },
    ];
    const carried = record.previousAttempt;
    let stopReason = "";
    try {
      for (let attempt = 1; ; attempt++) {
        const failing = failureScore(checks);
        const blocked = unrepairable(checks);
        if (!failing) {
          stopReason = attempt === 1 ? "required checks passed; no repair needed" : "required checks passed";
          break;
        }
        if (blocked.length) {
          stopReason = `${blocked.map((check) => check.id).join(", ")} failed for a reason a code change cannot address`;
          break;
        }
        if (attempt > limit) {
          stopReason = `repair limit of ${limit} reached`;
          break;
        }
        if (options.signal?.aborted) throw new Error("Station cancelled.");
        options.onProgress?.(`Implementation repair ${attempt}/${limit}: ${failing} failing.`);
        record.previousAttempt = carriedAttempt({
          ...record, status: "awaiting-approval", runId: `${record.runId}/attempt-${attempt - 1}`, checks,
        });
        const stop = (outcome: RepairAttempt["outcome"], reason: string, detail?: string, proposed: string[] = []) => {
          attempts.push({ attempt, outcome, failing, files: proposed, ...(detail ? { detail } : {}) });
          stopReason = reason;
        };
        let output: AuthorOutput;
        try {
          output = validateAuthorOutput(await call("author", `-repair-${attempt}`), "implementation");
        } catch (error) {
          if (options.signal?.aborted) throw error;
          stop("rejected", `repair ${attempt} returned no usable response`, (error instanceof Error ? error.message : String(error)));
          break;
        }
        const proposed = output.files.map((change) => change.path);
        if (output.questions.length) {
          stop("questions", `repair ${attempt} asked questions; rerun the station to answer them`,
            output.questions.map((question) => question.text).join(" | "));
          break;
        }
        if (!proposed.length) {
          stop("no-changes", `repair ${attempt} proposed no changes`, output.summary);
          break;
        }
        let snapshot: FileSnapshot = [];
        try {
          snapshot = snapshotFiles(state.worktree, proposed);
          await this.applyOutput(state, "implementation", output, record);
        } catch (error) {
          restoreFiles(state.worktree, snapshot);
          stop("rejected", `repair ${attempt} was rejected: ${(error instanceof Error ? error.message : String(error))}`, undefined, proposed);
          break;
        }
        const checksDir = path.join(runDir, `repair-${attempt}`);
        let next: CheckResult[];
        try {
          next = await runChecks(automated, checksDir, `repair ${attempt} checks`, false);
        } catch (error) {
          restoreFiles(state.worktree, snapshot);
          throw error;
        }
        const score = failureScore(next);
        if (score > failing || unrepairable(next).length) {
          restoreFiles(state.worktree, snapshot);
          if ((await source()) !== checks.find((check) => check.sourceFingerprint)?.sourceFingerprint)
            throw new Error("The candidate checked before repair could not be restored. Review the worktree and rerun.");
          attempts.push({ attempt, outcome: "reverted", failing: score, files: proposed, checksDir });
          stopReason = `repair ${attempt} made results worse (${failing} → ${score} failing); its files were restored`;
          break;
        }
        for (const change of output.files) files.set(change.path, change);
        record.output = { ...output, files: [...files.values()] };
        record.summary = output.summary;
        attempts.push({ attempt, outcome: "accepted", failing: score, files: proposed, checksDir });
        const stalled = score > 0 && failureSignature(next) === failureSignature(checks);
        checks = next;
        if (stalled) {
          stopReason = `repair ${attempt} left the same failures`;
          break;
        }
      }
    } finally {
      record.previousAttempt = carried;
    }
    const manualChecks = await runChecks(definitions.filter(manual), runDir, "manual checks", true);
    const results = [...checks, ...manualChecks];
    record.checks.push(...definitions.flatMap((definition) => results.filter((check) => check.id === definition.id)));
    record.repair = { attempts, stopReason };
    const passes = attempts.length - 1;
    if (passes) record.summary += `\nRunner repair: ${passes} pass${passes === 1 ? "" : "es"}; ${stopReason}.`;
    writeFileSync(path.join(runDir, "repair.json"), JSON.stringify(record.repair, null, 2));
    return await source();
  }
  private validateScaffold(change: FileChange): void {
    const source = ts.createSourceFile(
      change.path,
      change.content!,
      ts.ScriptTarget.Latest,
      true,
    );
    let invalid = !change.content?.trim();
    const visit = (node: ts.Node) => {
      const isUndefined = (expression: ts.Expression): boolean =>
        (ts.isIdentifier(expression) && expression.text === "undefined") ||
        ((ts.isAsExpression(expression) ||
          ts.isTypeAssertionExpression(expression)) &&
          isUndefined(expression.expression));
      if (
        ts.isBlock(node) &&
        (node.statements.length !== 1 ||
          !(
            ts.isThrowStatement(node.statements[0]!) ||
            (ts.isReturnStatement(node.statements[0]!) &&
              node.statements[0]!.expression &&
              isUndefined(node.statements[0]!.expression!))
          ))
      )
        invalid = true;
      if (ts.isVariableDeclaration(node) && node.initializer) invalid = true;
      if (ts.isCallExpression(node) || ts.isExportAssignment(node))
        invalid = true;
      if (
        ts.isNewExpression(node) &&
        !(
          ts.isIdentifier(node.expression) &&
          node.expression.text === "Error" &&
          (node.arguments ?? []).every((a) => ts.isStringLiteral(a))
        )
      )
        invalid = true;
      if (ts.isArrowFunction(node) && !ts.isBlock(node.body)) invalid = true;
      if (
        ts.isExpressionStatement(node) ||
        ts.isIfStatement(node) ||
        (ts.isPropertyDeclaration(node) && node.initializer)
      )
        invalid = true;
      ts.forEachChild(node, visit);
    };
    visit(source);
    if (invalid)
      throw new Error(
        "Minimal interface scaffolds may contain only signatures/types, throw-only bodies or return undefined.",
      );
  }
  private async unitChecks(
    state: FeatureState,
    record: StationRecord,
    runDir: string,
    options: RunOptions,
  ): Promise<void> {
    const contract = this.contracts(state);
    const config = loadConfig(this.root);
    const runtime = preparationContents(this.root, state, config);
    const target = path.join(
      this.root,
      ".kitchen",
      "baselines",
      state.feature + "-" + record.runId,
    );
    mkdirSync(path.dirname(target), { recursive: true });
    if (contract.scaffoldFiles.some((file) => !state.scaffoldContents?.[file]))
      throw new Error(
        "Every approved scaffold needs an independently reviewed minimal proposal.",
      );
    await baselineWorktree(
      this.root,
      state.baseCommit,
      target,
      state.worktree,
      [
        ...contract.unitTestFiles,
        ...contract.scaffoldFiles,
        ...Object.keys(runtime),
      ],
      { ...state.scaffoldContents, ...runtime },
    );
    const candidate = await sourceFingerprint(state.worktree, state.feature);
    const baseline = await sourceFingerprint(target, state.feature);
    try {
      const unitChecks = contract.checks.filter(
        (c) => config.profiles[c.profile]?.kind === "unit",
      );
      for (const check of unitChecks) {
        if (check.files.some((f) => !contract.unitTestFiles.includes(f)))
          throw new Error("Unit checks must execute accepted unit test files.");
      }
      record.checks.push(
        ...(await executeChecks({
          definitions: unitChecks,
          profiles: config.profiles,
          root: target,
          runDir,
          fingerprint: candidate,
          green: false,
          signal: options.signal,
        })),
      );
      if (!record.checks.length) throw new Error("No unit test evidence.");
      if (
        (await sourceFingerprint(target, state.feature)) !== baseline ||
        (await sourceFingerprint(state.worktree, state.feature)) !== candidate
      )
        throw new Error("Unit check mutated candidate or baseline source.");
    } finally {
      // Keep detached baseline and raw evidence for diagnosis/recovery. No force cleanup.
      writeFileSync(
        path.join(runDir, "baseline.json"),
        JSON.stringify(
          {
            path: target,
            commit: state.baseCommit,
            fingerprint: baseline,
            candidate,
            preparation: state.preparation,
          },
          null,
          2,
        ),
      );
    }
  }
  async approve(
    feature: string,
    station: Station,
    options: ApproveOptions,
  ): Promise<FeatureState> {
    return this.locked(feature, async () => {
      const state = await this.status(feature);
      if (!this.product.active(state)) return this.approveLocked(state, feature, station, options);
      // Model calls happen before the store lock so other features are not
      // blocked while the deferred analysis runs.
      await this.deferredProductAnalysis(state, station, state.stations[station], "approval", options);
      // Feature lock, then store lock: no other feature can change the
      // shared decisions between the view check and the approval.
      return this.product.store().withLock(() => this.approveLocked(state, feature, station, options));
    });
  }
  // The product path: the agent approves an eligible station whose stored
  // verdict is approve for exactly this candidate. Hard gates are the same as
  // the human path; the agent never supplies resolutions.
  async approveAsProduct(
    feature: string,
    station: Station,
    expected: { runId: string; fingerprint: string; verdictId: string },
  ): Promise<FeatureState> {
    return this.locked(feature, async () => {
      const state = await this.status(feature);
      if (!this.product.active(state)) throw new Error("Product approval needs a product-active feature.");
      return this.product.store().withLock(() =>
        this.approveLocked(state, feature, station, { actor: productActor(loadConfig(this.root), station), expected }, "product"));
    });
  }
  // Every check an approval must pass, shared by both paths and by recovery.
  private async validateApproval(
    state: FeatureState,
    station: Station,
    options: ApproveOptions,
    path: ApprovalPath,
  ): Promise<ValidatedApproval> {
    this.requirePrevious(state, station);
    if (
      ["unit-tests", "implementation", "verify", "publish"].includes(station)
    )
      readPreparation(this.root, state, loadConfig(this.root));
    const record = requireAwaitingApproval(state, station);
    await checkDeepSeekPins(loadConfig(this.root), station);
    if (!options.actor.trim())
      throw new Error("Explicit human approver required.");
    if (options.expected && options.expected.runId !== record.runId)
      throw new Error(`The candidate changed (run ${record.runId}, expected ${options.expected.runId}). Review the current candidate.`);
    const fingerprint = await this.fingerprint(state, station);
    if (record.reviewFingerprint !== fingerprint)
      throw new Error(
        "Artifact or inputs changed since validation. Rerun the station before approval.",
      );
    if (options.expected?.fingerprint !== undefined && options.expected.fingerprint !== fingerprint)
      throw new Error("The candidate changed since it was judged. Review the current candidate.");
    const resolutions = options.resolutions ?? {};
    if (path === "product" && Object.keys(resolutions).length)
      throw new Error("The product agent never disputes findings.");
    for (const id of Object.keys(resolutions))
      if (!record.findings.some((f) => f.id === id))
        throw new Error(`Unknown finding resolution ${id}`);
    if (!gateReady(record.findings, record.checks, resolutions))
      throw new Error(
        "Unresolved blocking findings, required failures, or missing evidence prevent approval.",
      );
    if (
      station !== "unit-tests" &&
      record.checks.some((c) => c.status === "expected-red")
    )
      throw new Error("RED never counts as passing final verification.");
    if (station === "test-plan") {
      const contract = this.contracts(state);
      if (
        validateCheckPlan(
          acceptanceIds(this.readDocument(state, "spec")),
          contract.checks,
          loadConfig(this.root).profiles,
          contract.unitTestFiles,
        ).length
      )
        throw new Error("Invalid executable test plan cannot be waived.");
    }
    if (this.product.active(state)) await this.product.assertViewCurrent(state, station, record);
    if (path === "product") {
      const verdict = this.product.verdictFor(state, station, record.runId);
      const context = record.productContext;
      if (!verdict || verdict.verdictId !== options.expected?.verdictId)
        throw new Error("No stored product verdict for this candidate.");
      if (verdict.verdict !== "approve") throw new Error(`The product verdict is ${String(verdict.verdict)}, not approve.`);
      if (verdict.mode !== "product") throw new Error("The verdict was a shadow verdict; the station was not eligible when it was judged.");
      if (verdict.candidateFingerprint !== fingerprint || verdict.viewHash !== context?.exposure.viewHash ||
        verdict.extractionHash !== context?.extractionHash)
        throw new Error("The verdict was for a different candidate or product view.");
      const eligibility = this.product.eligibility(state, station);
      if (!eligibility.eligible) throw new Error(`The station is no longer eligible: ${eligibility.reasons.join(" ")}`);
      if (eligibility.eligibilityHash !== verdict.eligibilityHash)
        throw new Error("Eligibility changed since the verdict (config, policy or evaluations).");
    }
    return { record, fingerprint, resolutions };
  }
  private async approveLocked(
    state: FeatureState,
    feature: string,
    station: Station,
    options: ApproveOptions,
    path: ApprovalPath = "human",
  ): Promise<FeatureState> {
    const { record, fingerprint, resolutions } = await this.validateApproval(state, station, options, path);
    if (this.product.active(state)) {
      await this.approveWithIntent(state, station, record, { ...options, resolutions }, fingerprint, path);
      return state;
    }
    // Inactive and legacy features: exactly today's commit path.
    if (docs.includes(station))
      record.commit = await commitFiles(
        state.worktree,
        record.artifactFiles,
        `docs(${feature}): approve ${station}`,
      );
    if (station === "unit-tests") {
      const contract = this.contracts(state);
      const checkpoint = await commitFiles(
        state.worktree,
        this.unitTestCheckpointFiles(state),
        state.testsFirstCommit
          ? `test(${feature}): approved requirement-based test revision`
          : `test(${feature}): approved unit tests before feature implementation`,
      );
      if (state.testsFirstCommit)
        state.testRevisionCommits = [
          ...(state.testRevisionCommits ?? []),
          checkpoint,
        ];
      else state.testsFirstCommit = checkpoint;
      state.testHashes = Object.fromEntries(
        contract.unitTestFiles.map((f) => [f, digest(state.worktree, [f])]),
      );
    }
    record.approval = {
      actor: options.actor,
      at: now(),
      fingerprint,
      resolutions,
      reviewMinutes: options.reviewMinutes,
    };
    record.status = "approved";
    this.storage.save(state);
    recordReviewOutcome(this.storage.directory(feature), station, record, "approved");
    return state;
  }
  private unitTestCheckpointFiles(state: FeatureState): string[] {
    const contract = this.contracts(state);
    return [
      ...docs.map((s) => this.document(state, s)),
      ...contract.unitTestFiles,
      ...(!state.testsFirstCommit ? contract.scaffoldFiles : []),
      ...Object.keys(preparationContents(this.root, state, loadConfig(this.root))),
    ];
  }
  // What the approval of a station commits: the same files and messages as
  // the legacy path. Implementation, verify and publish commit nothing.
  private checkpointSpec(state: FeatureState, station: Station, record: StationRecord): { kind: CheckpointKind; messageBase: string; files: string[] } {
    if (docs.includes(station))
      return { kind: "docs", messageBase: `docs(${state.feature}): approve ${station}`, files: record.artifactFiles };
    if (station === "unit-tests")
      return state.testsFirstCommit
        ? { kind: "test-revision", messageBase: `test(${state.feature}): approved requirement-based test revision`, files: this.unitTestCheckpointFiles(state) }
        : { kind: "tests-first", messageBase: `test(${state.feature}): approved unit tests before feature implementation`, files: this.unitTestCheckpointFiles(state) };
    return { kind: "none", messageBase: "", files: [] };
  }
  // Whether a reference-mode approval may reference the current HEAD. A
  // committed approval's commit or a non-Kitchen commit is an accepted state
  // of the branch; an abandoned intent's orphan is adopted only when it is
  // exactly this checkpoint; anything else needs a human.
  private async referenceProblem(state: FeatureState, station: Station, checkpoint: Checkpoint): Promise<{ problem?: string; adoptsOrphan?: string }> {
    const owner = await intentOf(state.worktree, checkpoint.expectedHead);
    if (!owner) return {};
    const events = this.product.events(state).all();
    const committed = events.filter((event) => event.type === "approval-committed");
    if (committed.some((event) => event.intentId === owner)) return {};
    if (committed.some((event) => event.commit === checkpoint.expectedHead)) return {};
    const abandoned = events.find((event) => event.type === "approval-abandoned" && event.intentId === owner);
    if (!abandoned) return { problem: "An unfinished approval intent owns the branch head; reopen the feature to recover it." };
    if (checkpoint.kind === "none")
      return { problem: `The branch head ${checkpoint.expectedHead} is the orphan of abandoned approval ${owner}. A human must resolve it before later stations are approved.` };
    const intent = events.find((event) => event.type === "approval-intent" && event.intentId === owner);
    const previous = intent?.checkpoint as Checkpoint | undefined;
    const parent = await git(state.worktree, "rev-parse", `${checkpoint.expectedHead}^`).catch(() => "");
    if (intent && previous && intent.station === station && previous.kind === checkpoint.kind &&
      previous.messageBase === checkpoint.messageBase && sameFiles(previous.files, checkpoint.files) && parent &&
      JSON.stringify(await changedBetween(state.worktree, parent, checkpoint.expectedHead)) === JSON.stringify([...previous.changedPaths].sort()))
      return { adoptsOrphan: owner };
    return { problem: `Orphan mismatch: the branch head is abandoned approval ${owner}'s commit, which is not this checkpoint. A human must resolve it.` };
  }
  // The product-active approval transaction: intent, commit, committed, projection.
  private async approveWithIntent(
    state: FeatureState,
    station: Station,
    record: StationRecord,
    options: ApproveOptions,
    fingerprint: string,
    path: ApprovalPath,
  ): Promise<void> {
    const spec = this.checkpointSpec(state, station, record);
    const checkpoint = await buildCheckpoint(state.worktree, spec.kind, spec.messageBase, spec.files);
    let adoptsOrphan: string | undefined;
    if (checkpoint.mode === "reference") {
      const reference = await this.referenceProblem(state, station, checkpoint);
      if (reference.problem) throw new Error(reference.problem);
      adoptsOrphan = reference.adoptsOrphan;
    }
    const verdict = path === "product" ? this.product.verdictFor(state, station, record.runId) : undefined;
    const intentId = randomUUID().slice(0, 18);
    const intent = this.product.events(state).append({
      type: "approval-intent", key: `approval-intent:${intentId}`, intentId, station, path, runId: record.runId,
      fingerprint, actor: options.actor, verdictId: verdict?.verdictId, resolutions: options.resolutions ?? {},
      reviewMinutes: options.reviewMinutes, checkpoint, adoptsOrphan,
      agent: verdict ? {
        verdictId: verdict.verdictId, authorityId: verdict.authorityId, evaluations: verdict.evaluations, rationale: verdict.rationale,
      } : undefined,
    });
    fault("approval:after-intent");
    const commit = checkpoint.mode === "commit" ? await commitCheckpoint(state.worktree, checkpoint, intentId) : checkpoint.ref!;
    fault("approval:after-commit");
    this.completeApproval(state, intent, commit);
  }
  // Terminal event plus projection; checkpoint metadata comes from the commit.
  private completeApproval(state: FeatureState, intent: Record<string, unknown>, commit: string): void {
    const checkpoint = intent.checkpoint as Checkpoint;
    const station = intent.station as Station;
    const testHashes = checkpoint.kind === "tests-first" || checkpoint.kind === "test-revision"
      ? Object.fromEntries(this.contracts(state).unitTestFiles.map((file) => [file, digest(state.worktree, [file])]))
      : undefined;
    this.product.events(state).append({
      type: "approval-committed", key: `approval-committed:${intent.intentId}`, intentId: intent.intentId, station,
      mode: checkpoint.mode, commit, testHashes,
    });
    fault("approval:after-committed");
    this.projectApprovals(state);
    this.storage.save(state);
  }
  // Applies committed approvals to state. Idempotent.
  private projectApprovals(state: FeatureState): void {
    const events = this.product.events(state).all();
    for (const committed of events.filter((event) => event.type === "approval-committed")) {
      const intent = events.find((event) => event.type === "approval-intent" && event.intentId === committed.intentId);
      if (!intent) continue;
      const station = intent.station as Station;
      const record = state.stations[station];
      if (!record || record.runId !== intent.runId || record.status === "approved") continue;
      const checkpoint = intent.checkpoint as Checkpoint;
      const commit = committed.commit as string;
      if (checkpoint.kind === "docs") record.commit = commit;
      if (checkpoint.kind === "tests-first") state.testsFirstCommit = commit;
      if (checkpoint.kind === "test-revision" && !(state.testRevisionCommits ?? []).includes(commit))
        state.testRevisionCommits = [...(state.testRevisionCommits ?? []), commit];
      if (committed.testHashes) state.testHashes = committed.testHashes as Record<string, string>;
      record.approval = {
        actor: intent.actor as string,
        at: committed.at,
        fingerprint: intent.fingerprint as string,
        resolutions: intent.resolutions as Record<string, string>,
        reviewMinutes: intent.reviewMinutes as number | undefined,
        ...(intent.agent ? { agent: intent.agent as NonNullable<Approval["agent"]> } : {}),
      };
      record.status = "approved";
      this.product.recordOutcome(state, station, record, intent.path === "product" ? "agent-approved" : "approved");
      recordReviewOutcome(this.storage.directory(state.feature), station, record, intent.path === "product" ? "agent-approved" : "approved");
    }
  }
  // Completes or abandons approval intents that have no terminal event,
  // rerunning the full validation with the intent's recorded inputs.
  private async recoverApprovals(state: FeatureState): Promise<void> {
    const events = this.product.events(state).all();
    const terminal = new Set(events.filter((event) => event.type === "approval-committed" || event.type === "approval-abandoned")
      .map((event) => event.intentId as string));
    const open = events.filter((event) => event.type === "approval-intent" && !terminal.has(event.intentId as string));
    if (!open.length) {
      this.projectApprovals(state);
      return;
    }
    await this.product.store().withLock(async () => {
      for (const intent of open) {
        const checkpoint = intent.checkpoint as Checkpoint;
        const station = intent.station as Station;
        const abandon = async (reason: string) => {
          this.product.events(state).append({
            type: "approval-abandoned", key: `approval-abandoned:${intent.intentId}`, intentId: intent.intentId, station,
            reason, orphanCommit: await findIntentCommit(state.worktree, intent.intentId as string),
          });
        };
        try {
          await this.validateApproval(await this.refresh(state), station, {
            actor: intent.actor as string,
            resolutions: intent.resolutions as Record<string, string>,
            reviewMinutes: intent.reviewMinutes as number | undefined,
            expected: { runId: intent.runId as string, fingerprint: intent.fingerprint as string, verdictId: intent.verdictId as string | undefined },
          }, intent.path as ApprovalPath);
        } catch (error) {
          await abandon(`Recovery validation failed: ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }
        const current = await head(state.worktree);
        if (checkpoint.mode === "commit") {
          const found = await findIntentCommit(state.worktree, intent.intentId as string);
          if (found) {
            const mismatch = await commitMismatch(state.worktree, found, checkpoint, intent.intentId as string);
            if (mismatch) await abandon(`The intent's commit does not match its checkpoint: ${mismatch}.`);
            else this.completeApproval(state, intent, found);
          } else if (current === checkpoint.expectedHead)
            this.completeApproval(state, intent, await commitCheckpoint(state.worktree, checkpoint, intent.intentId as string));
          else await abandon(`The branch moved from ${checkpoint.expectedHead} to ${current} before the approval commit.`);
        } else {
          const reference = current === checkpoint.expectedHead && current === checkpoint.ref
            ? await this.referenceProblem(state, station, checkpoint)
            : { problem: `The branch moved from ${checkpoint.expectedHead} to ${current}.` };
          if (reference.problem) await abandon(reference.problem);
          else this.completeApproval(state, intent, current);
        }
      }
    });
    this.projectApprovals(state);
  }
  private matchingPromptBaseline(
    feature: string,
    station: string,
    current: RunMetrics | undefined,
  ): RunMetrics | undefined {
    if (!current?.runId) return undefined;
    const fingerprint = current.promptFingerprint ?? promptSetFingerprint(current);
    const runs = path.join(this.storage.directory(feature), "runs");
    if (!existsSync(runs)) return undefined;
    const matches: RunMetrics[] = [];
    for (const entry of readdirSync(runs, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === current.runId) continue;
      try {
        const metrics = JSON.parse(readFileSync(path.join(runs, entry.name, "metrics.json"), "utf8")) as RunMetrics;
        if (
          metrics.station === station &&
          metrics.promptFingerprint === fingerprint &&
          metrics.completedAt && metrics.completedAt <= current.startedAt &&
          metrics.status !== "running"
        ) matches.push(metrics);
      } catch { /* Older or incomplete run folders are not comparison baselines. */ }
    }
    return matches.sort((a, b) => (b.completedAt ?? "").localeCompare(a.completedAt ?? ""))[0];
  }

  private async renderReport(
    state: FeatureState,
    sourceSnapshot?: string,
  ): Promise<string> {
    const fingerprint =
      sourceSnapshot ??
      (await sourceFingerprint(state.worktree, state.feature));
    const ids = acceptanceIds(this.readDocument(state, "spec"));
    const lines = [
      `# Verification: ${state.feature}`,
      "",
      `Checked source fingerprint: \`${fingerprint}\``,
      `Pinned base: \`${state.baseCommit}\``,
      `Tests-first commit: \`${state.testsFirstCommit ?? "pending"}\``,
      `Rubric version: ${rubricVersion}`,
      "",
      `Acceptance criteria: ${ids.join(", ")}`,
      "",
      "## Executable evidence",
      "",
      "| Station | Check | Result | Executed | Failed | Criteria |",
      "|---|---|---|---:|---:|---|",
    ];
    for (const [station, record] of Object.entries(state.stations))
      for (const c of record!.checks)
        lines.push(
          `| ${station} | ${c.id} | ${c.status} | ${c.total ?? "N/A"} | ${c.failed ?? "N/A"} | ${c.acIds?.join(", ") ?? ""} |`,
        );
    lines.push(
      "",
      "Expected RED establishes the tests-first checkpoint; it is never passing final evidence.",
      "",
    );
    lines.push(
      "## Station timing",
      "",
      "| Station | Machine seconds | Human wait seconds | Prompt bytes | Input tokens | Output tokens | Provider cost | Usage | Cache usage | Product cache | Exact-prompt baseline |",
      "|---|---:|---:|---:|---:|---:|---:|---|---|---|---|",
    );
    for (const [station, record] of Object.entries(state.stations)) {
      const metrics = record?.metrics;
      const usage = summarizeProviderUsage(metrics?.providers ?? []);
      const baseline = this.matchingPromptBaseline(state.feature, station, metrics);
      const baselineUsage = summarizeProviderUsage(baseline?.providers ?? []);
      const tokenStatus = usage.callsWithUsage
        ? usage.complete ? "complete" : `partial (${usage.callsWithUsage}/${usage.calls} calls)`
        : "unavailable";
      const cacheStatus = usage.callsWithCacheUsage
        ? usage.cacheUsageComplete ? "complete" : `partial (${usage.callsWithCacheUsage}/${usage.calls} calls)`
        : "unavailable";
      const productCache = metrics?.productAnalysisCache
        ? `${metrics.productAnalysisCache.hits} hits / ${metrics.productAnalysisCache.misses} misses`
        : "unavailable";
      const sign = (value: number) => `${value > 0 ? "+" : ""}${value.toLocaleString()}`;
      const exactPromptDelta = !baseline
        ? "no exact prompt match"
        : !usage.complete || !baselineUsage.complete
          ? `${baseline.runId?.slice(0, 8) ?? "prior"} (partial usage)`
          : `${baseline.runId?.slice(0, 8) ?? "prior"}: ${sign(usage.inputTokens - baselineUsage.inputTokens)} in / ${sign(usage.outputTokens - baselineUsage.outputTokens)} out${usage.callsWithCost === usage.calls && baselineUsage.callsWithCost === baselineUsage.calls ? ` / ${sign(Number((usage.reportedCostUsd - baselineUsage.reportedCostUsd).toFixed(2)))} USD` : ""}`;
      lines.push(
        `| ${station} | ${metrics?.durationMs === undefined ? "unavailable" : (metrics.durationMs / 1000).toFixed(2)} | ${metrics ? (metrics.humanWaitMs / 1000).toFixed(2) : "unavailable"} | ${metrics?.promptBytes.reduce((sum, prompt) => sum + prompt.total, 0) ?? "unavailable"} | ${usage.callsWithUsage ? usage.inputTokens : "unavailable"} | ${usage.callsWithUsage ? usage.outputTokens : "unavailable"} | ${usage.callsWithCost ? `$${usage.reportedCostUsd.toFixed(2)}` : "unavailable"} | ${tokenStatus} | ${cacheStatus} | ${productCache} | ${exactPromptDelta} |`,
      );
    }
    lines.push("");
    lines.push(
      "### Provider usage by call type",
      "",
      "| Station | Call type | Calls | Input tokens | Uncached input | Cache creation | Cache read | Cache write | Unclassified input | Output tokens | Provider cost | Usage | Cache usage |",
      "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|",
    );
    for (const [station, record] of Object.entries(state.stations)) {
      const groups = new Map<string, ProviderMetrics[]>();
      for (const provider of record?.metrics?.providers ?? []) {
        const key = `${provider.role ?? "provider"}/${provider.attempt ?? "call"}`;
        const calls = groups.get(key) ?? [];
        calls.push(provider);
        groups.set(key, calls);
      }
      for (const [callType, providers] of groups) {
        const usage = summarizeProviderUsage(providers);
        const value = (tokens: number) => usage.callsWithUsage ? tokens.toLocaleString() : "unavailable";
        const cost = usage.callsWithCost ? `$${usage.reportedCostUsd.toFixed(2)}` : "unavailable";
        const status = usage.callsWithUsage
          ? usage.complete ? "complete" : `partial (${usage.callsWithUsage}/${usage.calls} calls)`
          : "unavailable";
        const cacheStatus = usage.callsWithCacheUsage
          ? usage.cacheUsageComplete ? "complete" : `partial (${usage.callsWithCacheUsage}/${usage.calls} calls)`
          : "unavailable";
        lines.push(
          `| ${station} | ${callType} | ${usage.calls} | ${value(usage.inputTokens)} | ${value(usage.uncachedInputTokens)} | ${value(usage.cacheCreationInputTokens)} | ${value(usage.cacheReadInputTokens)} | ${value(usage.cacheWriteInputTokens)} | ${value(usage.unclassifiedInputTokens)} | ${value(usage.outputTokens)} | ${cost} | ${status} | ${cacheStatus} |`,
        );
      }
    }
    lines.push("");
    lines.push("## LLM judgments", "");
    for (const [station, record] of Object.entries(state.stations)) {
      lines.push(`### ${station}`, "", record!.summary);
      for (const f of record!.findings)
        lines.push(
          `- [${f.blocking ? "blocking" : "advisory"}] ${f.id} / ${f.rule}: ${f.evidence}. Consequence: ${f.consequence}. Resolution: ${f.resolution}.`,
        );
    }
    lines.push("", ...this.product.reportLines(state));
    lines.push("## Human observations and decisions", "");
    for (const [station, record] of Object.entries(state.stations)) {
      if (record!.approval)
        lines.push(
          `- ${station}: accepted by ${record!.approval.actor} at ${record!.approval.at}. Disputed findings: ${JSON.stringify(record!.approval.resolutions)}.`,
        );
      for (const c of record!.checks)
        if (c.observation) lines.push(`- ${c.id}: ${c.observation}`);
    }
    lines.push(
      "",
      `Recorded human review effort: ${Object.values(state.stations).reduce((sum, r) => sum + (r?.approval?.reviewMinutes ?? 0), 0)} minutes.`,
      `Requirement-based test revision commits: ${state.testRevisionCommits?.join(", ") || "none"}.`,
      "",
      "## Limitations",
      "",
      "Author judgments and any opted-in independent reviews are not executable proof. Optional/unverified checks and missing manual observations remain visible. Local raw transcripts and evidence are retained under .kitchen; they are not included in this commit.",
      "",
    );
    return lines.join("\n");
  }
  async report(feature: string): Promise<string> {
    return this.renderReport(await this.status(feature));
  }
  private previewBody(state: FeatureState): { title: string; body: string } {
    const title = `feat: ${state.feature.replaceAll("-", " ")}`;
    const prefix = `docs/features/${state.feature}`;
    return {
      title,
      body: [
        state.request,
        "",
        state.issue ? `Related issue: ${state.issue}` : "",
        "## Feature documents",
        ...[...docs, "verification"].map(
          (s) => `- [${s}.md](${prefix}/${s}.md)`,
        ),
        "",
        `Tests-first checkpoint: ${state.testsFirstCommit}`,
        "",
        "## Verification",
        state.stations.verify?.summary ?? "",
        ...Object.values(state.stations).flatMap((r) =>
          r!.checks.map(
            (c) => `- ${c.id}: ${c.status}; ${c.total ?? "N/A"} executed.`,
          ),
        ),
        "",
        "Human-approved stations; draft for final code review. No merge or deployment performed.",
      ]
        .filter((s) => s !== undefined)
        .join("\n"),
    };
  }
  private async checkCandidate(
    state: FeatureState,
    remote: boolean,
  ): Promise<void> {
    const config = loadConfig(this.root);
    if (
      (await git(state.worktree, "branch", "--show-current")) !== state.branch
    )
      throw new Error("Candidate branch drift detected.");
    if ((await git(this.root, "rev-parse", config.base)) !== state.baseCommit)
      throw new Error(
        "Base drift detected. Reconcile the feature, then renew approvals and verification.",
      );
    await git(
      state.worktree,
      "merge-base",
      "--is-ancestor",
      state.testsFirstCommit!,
      "HEAD",
    );
    const changed = (
      await git(state.worktree, "diff", "--name-only", state.baseCommit, "-z")
    )
      .split("\0")
      .filter(Boolean);
    const untracked = (
      await git(
        state.worktree,
        "ls-files",
        "--others",
        "--exclude-standard",
        "-z",
      )
    )
      .split("\0")
      .filter(Boolean);
    const allowed = [
      ...this.contracts(state).allowedPaths,
      ...[...docs, "verification"].map((s) => this.document(state, s)),
    ];
    if ([...changed, ...untracked].some((f) => !allowed.includes(f)))
      throw new Error("Candidate contains changes outside accepted scope.");
    for (const [file, expected] of Object.entries(state.testHashes ?? {}))
      if (digest(state.worktree, [file]) !== expected)
        throw new Error("Approved test integrity changed.");
    if (remote) {
      const remoteUrls = [
        ...new Set([
          ...(
            await git(this.root, "remote", "get-url", "--all", "origin")
          ).split(/\r?\n/),
          ...(
            await git(
              this.root,
              "remote",
              "get-url",
              "--push",
              "--all",
              "origin",
            )
          ).split(/\r?\n/),
        ]),
      ];
      for (const remoteUrl of remoteUrls) {
        const normalized = remoteUrl
          .replaceAll("\\", "/")
          .replace(/\.git$/, "");
        const repository = normalized.match(/(?:[:/])([^/]+\/[^/]+)$/)?.[1];
        if (
          !config.github.repository ||
          repository !== config.github.repository
        )
          throw new Error(
            "Configured GitHub repository does not match origin.",
          );
        if (!(this.allowFixtureRemote && existsSync(remoteUrl))) {
          let host: string | undefined;
          if (
            remoteUrl.startsWith("https://") ||
            remoteUrl.startsWith("ssh://")
          )
            host = new URL(remoteUrl).hostname;
          else host = remoteUrl.match(/^(?:[^@]+@)?([^:/]+):/)?.[1];
          if (!host) throw new Error("Origin must target GitHub.");
          if (host !== "github.com") {
            if (remoteUrl.startsWith("https://"))
              throw new Error(
                "Origin push/fetch destination must be github.com.",
              );
            const sshConfig = await execute("ssh", ["-G", host], this.root);
            if (!/^hostname github\.com\s*$/m.test(sshConfig))
              throw new Error(
                "Origin SSH alias does not resolve to github.com.",
              );
          }
        }
      }
      const remoteBase = (
        await git(
          this.root, "ls-remote", "origin", `refs/heads/${baseBranch(config.base)}`,
        )
      ).split(/\s/)[0];
      if (remoteBase !== state.baseCommit)
        throw new Error(
          `Remote ${baseBranch(config.base)} changed. Fetch/reconcile and renew verification before publication.`,
        );
    }
  }
  // ---------------------------------------------------------------------
  // Frozen publication (product-active features)

  private frozenFile(state: FeatureState): string {
    return path.join(this.storage.directory(state.feature), "publish-preview.json");
  }
  // Fixes the PR title and body before the publish verdict and approval, so
  // recording them cannot change the approved identity.
  private freezePreview(state: FeatureState, record: StationRecord): { title: string; body: string } {
    const base = this.previewBody(state);
    const approvers = stationOrder.filter((station) => station !== "publish").map((station) => {
      const actor = state.stations[station]?.approval?.actor ?? "";
      return `${station} (${actor.startsWith("product-agent:") ? "product agent" : "human"})`;
    });
    const events = this.product.events(state).all();
    const answers = events.filter((event) => event.type === "answer-committed").length;
    const escalations = events.filter((event) => event.type === "escalation").length;
    const body = base.body.replace(
      /Human-approved stations; draft for final code review\. No merge or deployment performed\.$/,
      [
        `Approved stations: ${approvers.join(", ")}.`,
        `Product decisions: ${answers} recorded answer(s), ${escalations} escalation(s); details in verification.md.`,
        "Draft for final code review. No merge or deployment performed.",
      ].join("\n"),
    );
    const file = this.frozenFile(state);
    writeFileSync(file, JSON.stringify({ title: base.title, body }, null, 2));
    this.product.events(state).append({
      type: "preview-frozen", key: `preview-frozen:${record.runId}`, runId: record.runId,
      fileHash: hash(readFileSync(file)), bodyHash: hash(normalizeLF(body)), title: base.title,
    });
    record.previewMode = "frozen";
    return { title: base.title, body };
  }
  // The frozen preview, only if its file still matches the recorded hashes.
  private readFrozen(state: FeatureState, record: StationRecord): { title: string; body: string; bodyHash: string } | undefined {
    const event = this.product.events(state).byKey(`preview-frozen:${record.runId}`);
    const file = this.frozenFile(state);
    if (!event || !existsSync(file) || hash(readFileSync(file)) !== event.fileHash) return undefined;
    const frozen = JSON.parse(readFileSync(file, "utf8")) as { title: string; body: string };
    const bodyHash = hash(normalizeLF(frozen.body));
    return bodyHash === event.bodyHash ? { ...frozen, bodyHash } : undefined;
  }
  private frozenIdentity(state: FeatureState, record: StationRecord): unknown {
    const frozen = this.readFrozen(state, record);
    return frozen ? { title: frozen.title, bodyHash: frozen.bodyHash } : { frozen: "missing or changed" };
  }
  // Publication as recoverable events: publish-intent (immutable identity) →
  // pushed → pr-created → publish-confirmed. Every step revalidates against
  // the identity; a failed PR lookup blocks (retryable) and never creates.
  private async publishFrozen(
    state: FeatureState,
    record: StationRecord,
    options: Pick<RunOptions, "signal" | "onProgress">,
  ): Promise<{ title: string; body: string; url: string }> {
    const config = loadConfig(this.root);
    const { get, remoteHead } = this.github;
    if (!get || !remoteHead) throw new Error("This GitHub gateway cannot validate pull requests; frozen publication needs get and remoteHead.");
    const events = this.product.events(state);
    const all = events.all();
    const closed = new Set(all.filter((event) => event.type === "publish-confirmed" || event.type === "publish-abandoned")
      .map((event) => event.publicationId as string));
    let intent = all.filter((event) => event.type === "publish-intent" && !closed.has(event.publicationId as string)).at(-1);
    const frozen = this.readFrozen(state, record);
    if (!frozen) throw new Error("The frozen publication preview is missing or changed. Rerun kitchen publish --preview.");
    if (!intent) {
      if (!config.github.account)
        throw new Error("Set the intended exact GitHub username in kitchen.config.json before publication.");
      if ((await this.github.identity()) !== config.github.account)
        throw new Error("Active GitHub identity differs from the intended account.");
      await commitFiles(
        state.worktree,
        await sourceFiles(state.worktree, state.feature).then((files) => [
          ...files.filter((f) => this.contracts(state).allowedPaths.includes(f)),
          this.document(state, "verification"),
        ]),
        `feat(${state.feature}): implement and verify approved behavior`,
      );
      const approvalFingerprint = await this.fingerprint(state, "publish");
      if (approvalFingerprint !== record.approval?.fingerprint)
        throw new Error("Candidate changed during publication. Renew verification.");
      const publicationId = randomUUID().slice(0, 18);
      intent = events.append({
        type: "publish-intent", key: `publish-intent:${publicationId}`, publicationId,
        identity: {
          publicationId, approvalFingerprint, repository: config.github.repository, account: config.github.account,
          baseBranch: baseBranch(config.base), baseCommit: state.baseCommit, headBranch: state.branch,
          headSha: await head(state.worktree), title: frozen.title, bodyHash: frozen.bodyHash, draft: true,
        },
      });
      fault("publish:after-intent");
    }
    const identity = intent.identity as {
      publicationId: string; approvalFingerprint: string; repository: string; account: string; baseBranch: string;
      baseCommit: string; headBranch: string; headSha: string; title: string; bodyHash: string;
    };
    const has = (type: string) => events.all().some((event) => event.type === type && event.publicationId === identity.publicationId);
    const abandon = (reason: string, url?: string): never => {
      events.append({ type: "publish-abandoned", key: `publish-abandoned:${identity.publicationId}`, publicationId: identity.publicationId, reason, url });
      throw new Error(`Publication abandoned: ${reason}`);
    };
    // Revalidate against the immutable identity before every step.
    const problems: string[] = [];
    if ((await this.fingerprint(state, "publish")) !== identity.approvalFingerprint) problems.push("the approved candidate changed");
    if ((await head(state.worktree)) !== identity.headSha) problems.push("the branch head moved");
    if ((await this.github.identity()) !== identity.account) problems.push("the GitHub identity changed");
    if ((await git(this.root, "rev-parse", config.base)) !== identity.baseCommit) problems.push("the base branch moved");
    if (frozen.bodyHash !== identity.bodyHash || frozen.title !== identity.title) problems.push("the frozen preview changed");
    try {
      await this.product.assertUntouched(state);
    } catch {
      problems.push("the product authority changed");
    }
    if (problems.length) abandon(problems.join("; "));
    if (!has("pushed")) {
      await this.github.push(state.worktree, identity.headBranch);
      events.append({ type: "pushed", key: `pushed:${identity.publicationId}`, publicationId: identity.publicationId, headSha: identity.headSha });
      fault("publish:after-push");
    }
    let created = events.all().find((event) => event.type === "pr-created" && event.publicationId === identity.publicationId);
    if (!created) {
      let existing: PullRequest | null;
      try {
        existing = await get(identity.repository, identity.headBranch);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        events.append({ type: "publish-blocked", key: `publish-blocked:${identity.publicationId}:${Date.now()}`, publicationId: identity.publicationId, reason });
        throw new Error(`Pull request lookup failed; nothing was created. Retry kitchen publish. (${reason})`);
      }
      let url: string;
      if (existing) {
        const mismatch = [
          existing.headRef !== identity.headBranch && "head branch",
          existing.headSha !== identity.headSha && "head commit",
          existing.baseRef !== identity.baseBranch && "base branch",
          existing.state !== "open" && `state ${existing.state}`,
          !existing.draft && "not a draft",
          existing.title !== identity.title && "title",
          hash(normalizeLF(existing.body)) !== identity.bodyHash && "body",
        ].filter(Boolean);
        if (mismatch.length) abandon(`a conflicting pull request exists (${mismatch.join(", ")})`, existing.url);
        url = existing.url;
      } else {
        if ((await remoteHead(state.worktree, identity.headBranch)) !== identity.headSha)
          abandon("the remote branch does not point at the published commit");
        const bodyFile = path.join(this.storage.directory(state.feature), "pr-body.md");
        writeFileSync(bodyFile, frozen.body);
        url = await this.github.create({
          repository: identity.repository, base: identity.baseBranch, head: identity.headBranch, title: frozen.title, bodyFile,
        });
        fault("publish:after-create");
      }
      created = events.append({ type: "pr-created", key: `pr-created:${identity.publicationId}`, publicationId: identity.publicationId, url });
    }
    state.pr = created.url as string;
    this.storage.save(state);
    events.append({ type: "publish-confirmed", key: `publish-confirmed:${identity.publicationId}`, publicationId: identity.publicationId, url: state.pr });
    options.onProgress?.(`Draft pull request: ${state.pr}`);
    return { title: frozen.title, body: frozen.body, url: state.pr };
  }
  async publish(
    feature: string,
    options: { preview?: boolean } & Pick<
      RunOptions,
      "signal" | "onProgress"
    > = {},
  ): Promise<{
    title: string;
    body: string;
    diff?: string;
    url?: string;
    previewFile?: string;
  }> {
    return this.locked(feature, async () => {
      const state = await this.status(feature);
      this.requirePrevious(state, "publish");
      if (!options.preview && state.pr) {
        const frozen = state.stations.publish?.previewMode === "frozen" ? this.readFrozen(state, state.stations.publish) : undefined;
        return { ...(frozen ?? this.previewBody(state)), url: state.pr };
      }
      await this.checkCandidate(state, !options.preview);
      const preview = this.previewBody(state);
      const dir = this.storage.directory(feature);
      const bodyFile = path.join(dir, "pr-body.md");
      writeFileSync(bodyFile, preview.body);
      if (options.preview) {
        const previous = state.stations.publish;
        if (previous && this.product.active(state))
          this.product.recordOutcome(state, "publish", previous, previous.status === "stale" ? "invalidated" : "rejected");
        const replaced = replacedDecision(previous, {});
        if (replaced) recordReviewOutcome(dir, "publish", previous!, replaced);
        const record = this.record();
        const metrics = runMetrics();
        const started = performance.now();
        const runDir = path.join(dir, "runs", record.runId);
        mkdirSync(runDir, { recursive: true });
        metrics.station = "publish";
        metrics.runId = record.runId;
        metrics.status = "running";
        record.metrics = metrics;
        const saveMetrics = persistMetrics(metrics, runDir);
        if (this.product.active(state)) {
          Object.assign(preview, this.freezePreview(state, record));
          writeFileSync(bodyFile, preview.body);
        }
        record.summary = "Exact PR preview prepared; no remote writes.";
        record.artifactFiles = [...docs, "verification"].map((s) =>
          this.document(state, s),
        );
        state.stations.publish = record;
        this.storage.save(state);
        const diff = await git(state.worktree, "diff", state.baseCommit);
        const newFiles = (
          await git(
            state.worktree,
            "ls-files",
            "--others",
            "--exclude-standard",
            "-z",
          )
        )
          .split("\0")
          .filter(Boolean);
        const untrackedDiff = newFiles
          .map(
            (file) =>
              `NEW FILE ${file}\n${readFileSync(safePath(state.worktree, file), "utf8")}`,
          )
          .join("\n");
        const previewFile = path.join(dir, "publication-preview.md");
        writeFileSync(
          previewFile,
          `# ${preview.title}\n\n${preview.body}\n\n## Exact candidate changes\n\n${diff}\n${untrackedDiff}\n`,
        );
        try {
          const config = loadConfig(this.root);
          if (config.stations.publish?.reviewEnabled) {
            const exactPreview = readFileSync(previewFile, "utf8");
            const review = validateReviewOutput(
              await this.callProvider(
                state,
                "publish",
                "review",
                runDir,
                {
                  ...options,
                  metrics,
                  contextOverride: publishReviewContext(state, this.root, exactPreview),
                },
              ),
            );
            record.summary += "\nIndependent review: " + review.summary;
            record.findings.push(...review.findings);
          }
          record.status = "awaiting-approval";
          metrics.durationMs = performance.now() - started;
          metrics.completedAt = now();
          metrics.status = record.status;
          saveMetrics();
          record.reviewFingerprint = await this.fingerprint(state, "publish");
          this.storage.save(state);
          if (this.product.active(state))
            await this.product.shadowVerdict(state, "publish", record, async () => ({
              candidate: [{ path: "publication-preview.md", content: readFileSync(previewFile, "utf8") }],
              scopePaths: await this.changedPaths(state, "publish"),
            }), path.join(dir, "runs", record.runId, "product"), options);
          return { ...preview, diff: diff + "\n" + untrackedDiff, previewFile };
        } catch (error) {
          record.status = "failed";
          record.error = error instanceof Error ? error.message : String(error);
          metrics.durationMs = performance.now() - started;
          metrics.completedAt = now();
          metrics.status = record.status;
          metrics.error = record.error;
          saveMetrics();
          this.storage.save(state);
          throw error;
        }
      }
      if (state.stations.publish?.status !== "approved")
        throw new Error("Preview and approve publish before pushing.");
      if (state.stations.publish.previewMode === "frozen" && this.product.active(state))
        return this.publishFrozen(state, state.stations.publish, options);
      const config = loadConfig(this.root);
      if (!config.github.account)
        throw new Error(
          "Set the intended exact GitHub username in kitchen.config.json before publication.",
        );
      if ((await this.github.identity()) !== config.github.account)
        throw new Error(
          "Active GitHub identity differs from the intended account.",
        );
      // Persist approval before side effects; retries look up an already-created PR.
      const existing = await this.github.find(
        config.github.repository,
        state.branch,
      );
      await commitFiles(
        state.worktree,
        await sourceFiles(state.worktree, feature).then((files) => [
          ...files.filter((f) =>
            this.contracts(state).allowedPaths.includes(f),
          ),
          this.document(state, "verification"),
        ]),
        `feat(${feature}): implement and verify approved behavior`,
      );
      if (
        (await this.fingerprint(state, "publish")) !==
        state.stations.publish.approval?.fingerprint
      )
        throw new Error(
          "Candidate changed during publication. Renew verification.",
        );
      await this.github.push(state.worktree, state.branch);
      state.pr =
        existing ??
        (await this.github.create({
          repository: config.github.repository,
          base: baseBranch(config.base),
          head: state.branch,
          ...preview,
          bodyFile,
        }));
      this.storage.save(state);
      return { ...preview, url: state.pr };
    });
  }
}
