import {
  existsSync,
  mkdirSync,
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
import { baseBranch, loadConfig, productEnabled, proposalGroupsFor } from "./config.ts";
import { ProductRuntime } from "./product-runtime.ts";
import { matchesAny } from "./product-authority.ts";
import type { CandidateFile } from "./product-agent.ts";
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
import { instructions, rubric, stationPrompt } from "./prompts.ts";
import { buildContext, targetPaths } from "./context.ts";
import { discoveryPolicy, preparePlanContext } from "./discovery.ts";
import { runSpecialists, specialistPolicyVersion } from "./specialists.ts";
import { runFileProposals } from "./file-proposals.ts";
import { promptSections, runMetrics, timed, persistMetrics } from "./metrics.ts";
import { contextPolicyVersion } from "./evidence-bundle.ts";
import { compactDeepSeek } from "./token-budget.ts";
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
  AuthorOutput,
  FeatureState,
  FileChange,
  GitHubGateway,
  ManualObservation,
  Provider,
  Station,
  StationRecord,
  RunMetrics,
} from "./types.ts";

const docs = ["intent", "spec", "plan", "test-plan"];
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
  signal?: AbortSignal;
  observations?: ManualObservation[];
  onProgress?: (message: string) => void;
  metrics?: RunMetrics;
}
interface ApproveOptions {
  actor: string;
  resolutions?: Record<string, string>;
  reviewMinutes?: number;
}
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
        instructions: instructions(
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
        preview: station === "publish" ? this.previewBody(state) : null,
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
  private record(): StationRecord {
    const config = loadConfig(this.root);
    return {
      status: "running",
      runId: randomUUID(),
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
      () => buildContext(state, station, this.root, compactDeepSeek(roleConfig), {
        codeFingerprint: before.codeFingerprint, persist: true,
      }),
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
      compactDeepSeek(roleConfig),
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
      if (
        station === "unit-tests" &&
        state.testsFirstCommit &&
        !/AC-\d+/.test(options.feedback ?? "")
      )
        throw new Error(
          "Revising accepted tests requires a human explanation referencing the affected AC-n requirement.",
        );
      const pending = state.stations[station];
      const productActive = this.product.active(state);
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
          pending.status === "stale" ? "invalidated" : options.feedback?.trim() ? "revised" : "rejected");
      if (options.feedback?.trim())
        state.conversation.push({
          role: "operator",
          station,
          text: options.feedback,
          at: now(),
        });
      this.invalidateAfter(state, station);
      if (docs.includes(station)) delete state.preparation;
      const record = this.record();
      if (pending?.status === "awaiting-input") record.authorSession = pending.authorSession;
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
        if (productActive && station !== "verify") {
          const candidate = await this.productCandidate(state, station, record);
          await timed(
            metrics,
            "product decisions",
            () => this.product.assessCandidate(state, station, record, candidate, path.join(runDir, "product"), options),
            options.onProgress,
          );
          this.storage.save(state);
        }
        let checkedSource: string | undefined;
        if (station === "unit-tests") {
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
        if (productActive)
          await timed(metrics, "shadow verdict", () => this.product.shadowVerdict(state, station, record, async () => ({
            candidate: await this.productCandidate(state, station, record),
            scopePaths: station === "plan" ? record.output?.allowedPaths ?? [] : await this.changedPaths(state, station),
          }), path.join(runDir, "product"), options), options.onProgress);
        return state;
      } catch (error) {
        delete record.authorSession;
        record.status = "failed";
        record.error = error instanceof Error ? error.message : String(error);
        this.storage.save(state);
        throw error;
      } finally {
        clearInterval(checkpoint);
        metrics.status = record.status;
        metrics.error = record.error;
        metrics.completedAt = now();
        metrics.durationMs = performance.now() - started - metrics.humanWaitMs;
        saveMetrics();
        this.storage.save(state);
      }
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
        pending.status = "awaiting-input";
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
      // Feature lock, then store lock: no other feature can change the
      // shared decisions between the view check and the approval.
      return this.product.store().withLock(async () => {
        const record = state.stations[station];
        if (record?.status === "awaiting-approval") await this.product.assertViewCurrent(state, station, record);
        return this.approveLocked(state, feature, station, options);
      });
    });
  }
  private async approveLocked(
    state: FeatureState,
    feature: string,
    station: Station,
    options: ApproveOptions,
  ): Promise<FeatureState> {
    this.requirePrevious(state, station);
    if (
      ["unit-tests", "implementation", "verify", "publish"].includes(station)
    )
      readPreparation(this.root, state, loadConfig(this.root));
    const record = requireAwaitingApproval(state, station);
    await checkDeepSeekPins(loadConfig(this.root), station);
    if (!options.actor.trim())
      throw new Error("Explicit human approver required.");
    const fingerprint = await this.fingerprint(state, station);
    if (record.reviewFingerprint !== fingerprint)
      throw new Error(
        "Artifact or inputs changed since validation. Rerun the station before approval.",
      );
    const resolutions = options.resolutions ?? {};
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
        [
          ...docs.map((s) => this.document(state, s)),
          ...contract.unitTestFiles,
          ...(!state.testsFirstCommit ? contract.scaffoldFiles : []),
          ...Object.keys(
            preparationContents(this.root, state, loadConfig(this.root)),
          ),
        ],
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
    if (this.product.active(state)) this.product.recordOutcome(state, station, record, "approved");
    this.storage.save(state);
    return state;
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
      "| Station | Machine seconds | Human wait seconds | Prompt bytes |",
      "|---|---:|---:|---:|",
    );
    for (const [station, record] of Object.entries(state.stations))
      lines.push(
        `| ${station} | ${record?.metrics?.durationMs === undefined ? "unavailable" : (record.metrics.durationMs / 1000).toFixed(2)} | ${record?.metrics ? (record.metrics.humanWaitMs / 1000).toFixed(2) : "unavailable"} | ${record?.metrics?.promptBytes.reduce((sum, prompt) => sum + prompt.total, 0) ?? "unavailable"} |`,
      );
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
      if (!options.preview && state.pr)
        return { ...this.previewBody(state), url: state.pr };
      await this.checkCandidate(state, !options.preview);
      const preview = this.previewBody(state);
      const dir = this.storage.directory(feature);
      const bodyFile = path.join(dir, "pr-body.md");
      writeFileSync(bodyFile, preview.body);
      if (options.preview) {
        const previous = state.stations.publish;
        if (previous && this.product.active(state))
          this.product.recordOutcome(state, "publish", previous, previous.status === "stale" ? "invalidated" : "rejected");
        const record = this.record();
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
            const review = validateReviewOutput(
              await this.callProvider(
                state,
                "publish",
                "review",
                path.join(dir, "runs", record.runId),
                {
                  ...options,
                  feedback: `Exact publication preview:\n${readFileSync(previewFile, "utf8")}`,
                },
              ),
            );
            record.summary += "\nIndependent review: " + review.summary;
            record.findings.push(...review.findings);
          }
          record.status = "awaiting-approval";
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
          this.storage.save(state);
          throw error;
        }
      }
      if (state.stations.publish?.status !== "approved")
        throw new Error("Preview and approve publish before pushing.");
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
