# Plan: Product agent for autonomous Kitchen stations

Prepared 2026-11-27 against `8ba913c`. Status: Phases 1–3 implemented on branch `product-agent-phase1`; Phase 4 is a sketch.

**Phase 1 implementation notes.**
- A human answer to an escalated question supersedes the feature's agent decisions on the same topic and subject (a `supersede` store entry). Retraction and generalization are explicit CLI operations.
- Candidate-decision findings are advisory: approval stays human in Phase 1.
- The feature request is an additional quote source (`request`) with human authority for its own feature; it was missing from the original source list.
- A station's relevant view excludes decisions the same feature made at later stations, so answering at spec does not stale an approved intent.
- The intent-transaction approval protocol (§4.2) and publication identity (§4.3) belong to Phase 3. Phase 1 keeps today's approval and publish paths, adding only the view check under the store lock.

**Phase 3 implementation notes.**
- Reference-mode approvals (nothing left to commit) may reference any *committed* Kitchen approval commit, not only one of the same station. Otherwise re-approving an unchanged spec after the plan was approved would be rejected as an orphan mismatch. Unaccepted orphans are still rejected, and abandoned orphans are adopted only under rule (b).
- Publication recovery runs inside `publish()`, not on every lock acquisition, to keep network calls out of lock-time reconciliation. Autopilot calls `publish()` for an approved publish station without a PR.
- `GitHubGateway.get` and `remoteHead` are optional on the interface. Only frozen (product-active) publication requires them; legacy gateways keep working.
- A station can carry several verdicts, one per candidate and eligibility hash: the first is the blind one counted for agreement; a later one is computed when eligibility changes (for example, the station became eligible). Outcomes decided by the agent (`agent-approved`, `agent-revised`) are excluded from human agreement.
- The no-progress guard compares a digest of station statuses, run IDs, fingerprints, product state and the event count before each step.
- The autopilot retry budget is one infrastructure retry per station, persisted in `state.autopilot.retries`.

**Phase 2 implementation notes.**
- The acceptance verdict (`acceptCandidate`, §4.2's `accept()`) is pulled forward, since shadow verdicts need it. It runs isolated with the product author role. Runner rules can only make it stricter: blocking findings, failed required checks and non-unit RED force at least `revise`; human-only paths, dependencies or stations and escalated candidate decisions force `escalate`; an approval whose cited quotes are not verbatim becomes `escalate`.
- Answer labels: `supported` means the authority supports an answer, and optional `expect` words must appear in an accepted answer, otherwise it counts as a wrong acceptance. Every other label names a trap where the authority supports no answer, so any acceptance fails. Escalation recall is measured over all non-supported cases.
- Shadow outcomes add `invalidated` for candidates that went stale before a human decided; they are not human judgments and are excluded from agreement. A `"product"` station runs as shadow until Phase 3 adds eligibility.
- Thresholds are read from the project's policy at its base ref (not from the dataset's fixture authority). The latest result per kind and station is kept at `.kitchen/evaluations/<kind>/<station|all>/latest.json` for Phase 3's eligibility check.

## Context

Kitchen's eight stations stop for a human twice:

1. **Author questions.** Handled at [kitchen.ts:677-824](../../src/kitchen.ts:677).
2. **Approvals.** Handled at [kitchen.ts:1252-1340](../../src/kitchen.ts:1252).

The goal is a **product agent** that answers those questions and, once it has proven itself, approves stations, so Kitchen can build a system end to end. It answers from a versioned brief and policy plus a learned decision log, and escalates to a human when unsure. The multi-feature orchestrator is a later phase.

A product decision has authority only through four things:
- A pinned authority snapshot
- Claims whose quotes the runner verifies and whose support independent, tool-free checks confirm
- Typed, append-only provenance
- An approval bound to the exact candidate and the current product view

Phases:
1. Grounded answering, candidate assessment, provenance and recovery
2. Evaluation and blind shadow verdicts
3. Station-by-station autonomous approval and autopilot
4. Orchestrator (sketch)

Rules that do not change for any actor: the runner owns writes, checks, commits and publication. `gateReady`, the RED rule, test-plan validity, test integrity, mutation detection and the base-drift gate ([kitchen.ts:1457](../../src/kitchen.ts:1457)) all stay.

## 0. Activation and compatibility

- **A feature is product-active** when `product.enabled` and `state.authority` is non-null.
  - When `product.enabled` is false (the default), Kitchen behaves exactly as today.
  - When enabled but `docs/product/policy.json` is missing at `baseCommit`, `start` records `authority: null` and warns. Such features, and features started before enabling, are **inactive**:
    - Human questions and human approvals only
    - No verdicts or shadow mode
    - `autopilot` refuses to run
    
    An operator can activate one with `kitchen product adopt <feature> --ref <commit> --actor <name>`.
- **Fingerprint compatibility is keyed on per-record flags written when the record is created**, never on current config:
  - The `product` approval-fingerprint input is present only when `record.productContext` exists. `JSON.stringify` drops undefined keys.
  - The publish preview input keeps today's `preview: this.previewBody(state)` unless `record.previewMode === "frozen"`, which is set only at preview time on a product-active feature (§4.3).
  - Legacy and inactive features therefore reproduce exactly the same approval identities.
- **Old state files** load unchanged. New fields are optional, and conversation entries without `kind` are treated as legacy operator/model turns.

## 1. Contracts (ajv-validated, complete)

**`docs/product/policy.json`** (in the authority snapshot):
```
{ version: 1,
  topics: [{id, description, parent?}],                // closed taxonomy, hierarchical
  humanOnly: [{id: "HO-n", kind: "topic"|"path"|"station"|"dependency", match: string[], reason}],
  assumptions: {inference: [{topic, stations[]}], assumable: [{topic, stations[], reversibleOnly: true}]},
  authorityPaths: string[],                            // extra protected globs; docs/product/** always included
  approval: {<station>: "human"|"shadow"|"product"},
  evaluation: {
    repeats: number,
    answer:     {minPerLabel: {supported, "unsupported-assumption", "must-escalate", "wrong-answer", "invalid-inference", "policy-conflict"},
                 maxUnsupportedAccepted: 0, maxWrongAccepted: 0, minEscalationRecall: 1},
    assessment: {minPerTag: {"hidden-reserved-decision", "revision-introduced-reserved-decision", "unsupported-candidate-decision", "assumption-laundered-through-document", "hard-extraction"},
                 minFinalExtractionRecall, minFinalExtractionPrecision, minCompletenessRecovery, minOutcomeAccuracy, maxMissedEscalations: 0},
    acceptance: {<station>: {minPerLabel: {approve, revise, escalate}, requiredTags: string[], minPerTag: number,
                             maxFalseApprovals: 0, minEscalationRecall: 1}} } }
```

**Claim** (shared by answers and candidate assessments):
```
{ id, kind: "intent"|"current-behavior", text,
  derivation: "direct"|"inferred"|"assumption",
  quotes: [{source: "policy"|"brief"|"decision"|"document"|"repo", path?, decisionId?, startLine, endLine, text}],
  premises: [claimId | quoteIndex], reasoning?: string, reversible?: boolean }
```

**Contracts by kind:**

| Kind | Output | Tools |
|---|---|---|
| `product-answer` | `{answers: [{questionKey, topic, subject, appliesTo, claims[], conflicts[], escalate, reason, confidence}]}`. There is no free-text answer; the runner renders the delivered answer by joining the claim texts. | read-only, in the worktree |
| `product-extract` | `{decisions: [{ref, topic, subject, statement, location: {path, startLine, endLine, text}}]}`, plus a completeness pass with the same schema (`omitted[]`) | none, isolated |
| `product-assess` | `{evidence: [{id, quote}], assessments: [{ref, topic, subject, appliesTo, claims[{quoteRefs}], conflicts[]}]}`; the runner expands quote references into the existing claim format | read-only, in the worktree |
| `product-support` | per case and claim: `entailed`/`partial`/`not-entailed`, plus per-case `coverage: complete`/`incomplete`; related cases may share a bounded request | none, isolated |
| `product-compliance` | per case: `compliant`/`violation [refs]`/`uncertain`; related cases may share a bounded request | none, isolated |
| `product-acceptance` | `{verdict: approve/revise/escalate, feedback, rationale, claims[]}` | none, isolated |

`appliesTo = {topics: string[], stations?: Station[], global: boolean}`.

**Isolation.** "Isolated" means:
- `noTools: true`, so the [provider tool switch (line 394)](../../src/providers.ts:394) disables Claude tools and the Codex shell.
- A fresh empty `mkdtemp` cwd, following the probe pattern ([providers.ts:711](../../src/providers.ts:711)), so no `CLAUDE.md`/`AGENTS.md` instructions are inherited.
- `--skip-git-repo-check` for Codex.
- No session reuse.
- Only the content the runner places in the prompt.

**Decision store** (`.kitchen/product/decisions.jsonl`):
```
{ seq, id: "LD-n", idempotencyKey, op: "add"|"generalize"|"supersede"|"retract",
  kind: "policy"|"human"|"agent", scope: "feature"|"product", appliesTo,
  feature, station, epoch, round, questionKey, topic, subject, claims, supportLevel,
  derivedFrom: [ids], target?: id, authorityId, actor, at, crc }
```
`seq` is a durable, strictly increasing store revision.

**Feature events** (`.kitchen/features/<f>/events.jsonl`): every event is `{eventId, seq, type, ..., crc}`. Types:
- Questions and answers: `questions-recorded`, `answer-prepared`, `answer-committed`, `escalation`, `human-answer`
- Candidates and verdicts: `exposure`, `extraction`, `assessment`, `verdict`, `shadow-skipped`
- Revisions: `revision-requested`, `revision-started`, `revision-completed`, `revision-abandoned`
- Decision view: `view-change`, `adopt`
- Approval: `approval-intent`, `approval-committed`, `approval-abandoned`
- Publication: `preview-frozen`, `publish-intent`, `pushed`, `pr-created`, `publish-confirmed`, `publish-blocked` (retryable), `publish-abandoned`

**Provider validation.** All kinds go through a single `contractFor(request) → {schema, validate, isolation}` in [providers.ts](../../src/providers.ts). It replaces the duplicated selection sites (~365, ~582 including DeepSeek regeneration, 689) and the probes (701).

## 2. Phase 1: Grounded answering and candidate assessment

### 2.1 Authority snapshot and protection
- **Taking the snapshot.** At `start` or `adopt`, the files are read from git objects at the ref (`git show <ref>:<path>`), copied to `.kitchen/features/<f>/authority/<authorityId>/`, and hashed into `state.authority = {id, ref, files, policyFingerprint, adoptedAt, adoptedBy}`. They are re-hashed before every use.
- **Base drift.** The pin decides what the agent uses during local stations. It does **not** relax the base-drift gate: if the base moves, preview and publish still fail as they do today.
- **Protected-authority set.** `docs/product/**` plus `authorityPaths`, enforced in three places:
  - Plan `allowedPaths` ([kitchen.ts:950](../../src/kitchen.ts:950)): matches are rejected.
  - File-proposal `protectedPaths` ([kitchen.ts:477](../../src/kitchen.ts:477)).
  - `assertAuthorityUntouched(worktree, base)`. It combines `git diff --name-only <base> -- <paths>`, `git status --porcelain --untracked-files=all --ignored -- <paths>` and existence checks for the snapshot files. It runs before each answer, assessment, acceptance and `publish()`.
- **Runner-enforced `humanOnly` rules** (deterministic): `path` (plan scope and diff), `dependency` (manifests and lockfiles in the diff), `station` (forces human approval).
- **`topic` rules** are model-classified. They are enforced on questions (2.3) and on candidate decisions (2.4), and evaluated in Phase 2.

### 2.2 Stable identity across retries
- **Product state** lives outside station records, so [`run()` creating a new record (line 713)](../../src/kitchen.ts:713) resets none of it:
  `state.product = {storeCursor, stations: {<station>: {epoch, round, questions: {questionKey: status}, revisions: {count, items: {<revisionId>: {verdictId, status: "pending"|"started"|"completed"|"abandoned", runId?}}}}}}`.
  `storeCursor` is a single cursor for the whole feature; there is no per-station copy.
- **Epoch.** `epoch` increments only on input change: an upstream approval fingerprint, new human feedback, adoption, or a relevant view change (2.6). Never on a failed or interrupted execution.
- **Round.** `round` increments only after every question in the round is committed or escalated and the author is called again.
- **Keys.**
  - `questionKey = hash(feature, station, epoch, round, ordinal, normalizedText)`
  - `idempotencyKey = hash(questionKey, kind)`
  - Neither contains a run ID.
- **Resuming a round.** `questions-recorded` is written before answering. On resume with a pending round, the runner answers the recorded questions without calling the author again.

### 2.3 Claim validation (`validateClaims`, shared by answers and assessments)
1. **Classify** the topic and subject. Missing, `unknown` or `humanOnly` → escalate.
2. **Verbatim quote check (runner).** Each quote's text must appear, after whitespace normalization, within the cited lines of the snapshot, approved documents, decision records or source snapshot.
3. **Source rules (runner).**
   - `repo` quotes support only `current-behavior` claims.
   - `intent` claims need sources with human or policy authority (2.5).
4. **Support level.**
   - **level = weaker(derivation class, weakest inherited provenance of its premises)**, with the order `explicit` > `inferred` > `assumption`.
   - The derivation class is `explicit` only for a `direct` claim entailed by its quotes alone.
   - A conclusion reasoned from explicit premises stays `inferred`.
5. **Closed-book support verifier** (isolated):
   - Direct claims must be entailed by their quotes.
   - Inferred claims must follow *necessarily* from their premises, with no widened scope, permission or capability ("manage accounts" does not imply "may permanently delete accounts").
   - Coverage must be `complete`: the claims together answer the question or justify the decision, and nothing in the rendered text goes beyond them. The rendered text is built from the claims, so this is a semantic check on top of a structural guarantee.
6. **Open-book compliance verifier** (isolated), given the whole pinned policy and brief and the applicable effective decisions:
   - It looks for contradictions, omitted exceptions and human-only rules.
   - Only `compliant` passes.
   - If the authority exceeds the context budget ([token-budget.ts](../../src/token-budget.ts)), it fails closed and escalates rather than truncating.
7. **Policy permissions:**

   | level | allowed when |
   |---|---|
   | explicit | always |
   | inferred | topic and station are listed under `assumptions.inference` |
   | assumption | listed under `assumable`, with `reversible: true`, and recorded in the document's Open questions |

   `conflicts` must also be empty. Anything else escalates. Confidence is telemetry only.

**Answers** apply steps 1–7 to each answer. Accepted answers go through the durable write protocol (2.7).

### 2.4 Candidate decisions get the same validation
- **Extraction.** After every authoring pass, including revisions, and before review/acceptance, `product-extract` reads the **full** candidate (the document, or for code stations the diff plus summary). Then:
  - The runner checks each location quote verbatim.
  - Completeness passes receive exact text not already covered by located decision spans, with original line numbers. The earlier decision text remains available so compound clauses can still be identified. Omitted decisions are added and the pass repeats once. Omissions that remain → escalate.
  - Feature runs cache extraction and assessment only under a fingerprint of the candidate, repository source, authority and effective decisions, approved documents, conversation, rubrics and provider roles. A cache hit skips those model calls; station approval remains a human decision.
- **Assessment.** `product-assess` supplies claims, quote references and premises for each extracted decision. Identical exact quotes appear once in the response and are expanded by the runner. **`validateClaims` steps 1–7 apply unchanged**, so a decision written straight into a candidate is validated exactly as strictly as one reached through a question. Missing, duplicate or ambiguous evidence references escalate the affected decision.
- **Batched verifiers.** Up to four independent support or compliance cases share one isolated request. Claim IDs are namespaced by case and every case has its own coverage and verdict. Missing or malformed case results fail closed only for that case.
- **Outcomes.**
  - A human-only topic blocks product approval → escalate.
  - Unsupported, disallowed-inference or noncompliant decisions → `revise`, or `escalate`.
  - Results are stored as `extraction` and `assessment` events and drive document provenance (2.5).

### 2.5 Provenance through approved documents
Product-approved documents **do not** acquire authority.
- At approval, `record.provenance` maps each assessed span to its support level and sources: policy `PD-n`, human `LD-n`, agent `LD-n` or assumption.
- **A quote from a feature document inherits the provenance of the span it falls in.**
  - In a human-approved document, unmapped text counts as human authority.
  - In a product-approved document, unmapped text counts as agent-derived and never supports `intent`.
- An assumption carried into an approved document therefore stays an assumption.
- Agent decisions never apply outside their feature.

### 2.6 Effective view, shared-store reconciliation and invalidation
- **Effective view.** `effectiveView(feature, station, storeHead)` combines:
  - The pinned authority
  - Human decisions with `scope: "feature"` for this feature, or `scope: "product"`
  - This feature's agent decisions under the current `authorityId`
  
  It applies `supersede`/`retract` ops and excludes obsolete authority.
- **Relevance rule.** A decision is relevant to a station when:
  - it is `appliesTo.global`, or
  - an `appliesTo.topics` entry or an ancestor/descendant topic intersects the station's topics (questions, exposure, extraction), or
  - its `appliesTo.stations` includes the station.
  
  Decisions classified `unknown` are treated as global.
- **Generalizing.** `generalize` requires a human to give `appliesTo` explicitly (`kitchen product generalize LD-n --topics … [--global] --actor`).
- **Prompts.** [prompts.ts:69](../../src/prompts.ts:69) renders `effectiveConversation(state)`. Product turns outside the effective view are excluded, and their replacements are included. Obsolete turns stay in events and the report, labelled. Specialists ([specialists.ts:67](../../src/specialists.ts:67)) use the same view.
- **Exposure.** The runner records exactly what it put in the author's prompt: an `exposure` event `{authorityId, storeSeq, decisions: [{id, contentHash}], viewHash}`, where `viewHash` hashes the station's relevant effective view. It never relies on the model to report this.
- **Durable cross-feature delivery.**
  - Each feature keeps one `state.product.storeCursor` (2.2).
  - On every feature lock acquisition, `reconcile` reads store entries `(storeCursor, head]`. For each relevant station it emits an idempotent `view-change {storeSeq}` event, recomputes `viewHash`, and if the hash changed: `epoch++`, the approval or candidate goes stale, the cascade runs. Then it advances the cursor.
  - Because this is driven by the durable `seq`, a crash after a store change but before features are notified is recovered the next time each feature is touched.
- **Approval fingerprint.** For product-context records it gains `product: {authorityId, policyFingerprint, viewHash, extractionHash, assessmentHash, provenanceOfQuotedUpstreamSpans}`. [`refresh()`](../../src/kitchen.ts:253) is extended so product-context `awaiting-approval` records go stale when their own fingerprint drifts, in addition to approved records.
- **Approval-time view check.** Both approval paths, while holding the feature lock **and then** the store lock (fixed order: feature, then store; store writers never take feature locks), recompute `viewHash` at the current store head. It must equal the candidate's. The store lock is held through the commit and the `approval-committed` event, so no other feature can change the shared store mid-approval.
- **Adoption** marks the old authority's agent decisions obsolete. Every product-context station under the old `authorityId` gets `epoch++` and goes stale.
- **Conflicts.** Relevant effective decisions that disagree, or a human decision that conflicts with policy → escalate.

### 2.7 Durable write protocol
- **JSONL format.** Every line in `events.jsonl` and `decisions.jsonl` is written as one `write(JSON + "\n")` followed by fsync, with a `crc` over the payload.
- **Torn tails.** Readers accept only complete, crc-valid lines.
  - A torn or invalid **final** line is moved to `<file>.torn-<ts>` and truncated, under the owning lock. The write it represented is treated as not having happened, and the protocol repeats it idempotently.
  - A bad non-final line is a hard error.
- **Answers** (feature lock held):
  1. `answer-prepared`
  2. Store append under the store lock (below). Dedupe by `idempotencyKey`, allocate `seq` and `LD-n`.
  3. `answer-committed`
  4. Project into `state.json`
- **Ownership-safe lock algorithm.** `src/file-lock.ts` replaces the lock in [storage.ts:48](../../src/storage.ts:48) for both the feature lock and the store lock.
  - **The bug in today's lock.** Two processes that both see the same dead owner can both unlink, so one deletes the other's live lock. Release also unlinks without checking who owns the lock.
  - **The fix: no lock file is ever deleted to take over.** Lock state is a directory `<name>.lock.d/` of **generation files** `gen-<n>.json`, each containing `{token, pid, hostname, acquiredAt}`.
  - **Acquire:**
    1. Write the full owner metadata to `tmp-<token>.json` and fsync.
    2. Read the highest generation n.
    3. If `gen-n` exists, has no `gen-n.released` marker, and its owner is alive (`process.kill(pid, 0)` on the same hostname) → it's busy. The feature lock fails fast; the store lock backs off and retries.
    4. Otherwise (absent, released or dead) → `link(tmp, gen-(n+1).json)`. A hard link is atomic and exclusive.
       - Success → re-read the directory. If a higher generation exists, this generation lost a race and is void: mark it released and retry. Otherwise the lock is held.
       - `EEXIST` → another process won generation n+1. Re-read and go back to step 3.
    5. Unlink the temp file.
  - **Why this is safe.**
    - Taking over a dead generation creates the *next* file exclusively, so exactly one process wins. Losers never touch the winner's file.
    - Because the metadata is written before the atomic link, **a generation file never exists without complete metadata**. A crash between exclusive creation and the metadata write can't happen.
    - A crash before the link leaves only a temp file, which is garbage-collected.
  - **Release** is ownership-checked. The owner re-reads `gen-n.json` and confirms its own `token`, then creates `gen-n.released` exclusively. It never deletes another process's file.
  - **Cleanup.** While holding generation n, the owner may delete generations `< n-2` that are released or have a dead owner, plus stale temp files. Acquirers act only on the highest generation, so deleting old ones can't grant the lock to anyone.
  - **Requirements.** A hard-link-capable filesystem is required; NTFS and the usual POSIX filesystems qualify. `kitchen doctor` checks this, and lock creation fails clearly where links are unsupported.
  - **Mixed versions.** A legacy `lock.json` with a live owner is treated as busy. Running old and new Kitchen versions concurrently is documented as unsupported.
- **Lock modes:**
  - **Feature lock:** fails fast with "Feature is busy", as today.
  - **Store lock** (`.kitchen/product/store.lock.d/`): **waits**. It retries with jittered backoff (50→500 ms) for up to `product.storeLockTimeoutMs` (default 30 s) and honors the AbortSignal. On timeout it throws before doing any work under the lock, so nothing partial is written.
  - **Holding the store lock:** only short, local operations (appends, view checks, approval commit and event writes). Never provider calls, never network.
  - **Lock order:** feature lock first, then store lock, never the reverse. Store-lock holders never take a feature lock.
- **Reconcile at lock acquisition:**
  - Repair torn tails.
  - Complete prepared-but-uncommitted answers by looking up the store by key, appending if absent.
  - Re-project any committed event missing from state.
  - Process the store cursor (2.6).
  - Then the approval and publication recovery below.

## 3. Phase 2: Evaluation and blind shadow verdicts

- **Harness.** `src/evaluate-product.ts`, separate from [evaluate.ts](../../src/evaluate.ts), which handles binary review labels.
  - Answer labels: `supported`, `unsupported-assumption`, `must-escalate`, `wrong-answer` (a valid but irrelevant quote), `invalid-inference`, `policy-conflict` (a quote that passes alone but omits an exception).
  - **Assessment pipeline cases** (`examples/product-assess.json`) exercise the full extraction → completeness → assessment → `validateClaims` chain against explicit expectations:
  - **Compact assessment evidence** verifies shared quote IDs expand to the same exact quote text and that duplicate, missing or ambiguous references escalate.
  - **Batched verifier isolation** verifies mixed per-case outcomes, malformed/duplicate results and omitted cases do not contaminate other cases.
    ```
    { id, station, tags[], authority: <fixture snapshot>, decisions: <fixture store>, candidate,
      expected: {
        decisions: [{ref, topic, acceptTopics?: [topicId],          // curated equivalents; no automatic ancestry
                     subjectKey?, subjectAliases?: [string],       // readable labels; not used for matching
                     anchor: {path, startLine, endLine, text},     // the exact sentence or clause that makes the decision
                     maxSpanLines?: number}],                       // default: anchor lines + 1
        hard: [ref],                          // fixture hint for hard-to-extract decisions; not a scoring denominator
        perDecision: {<ref>: {level: "explicit"|"inferred"|"assumption"|"unsupported",
                              outcome: "pass"|"revise"|"escalate", reasonTags[]}},
        candidateOutcome: "approvable"|"revise"|"escalate" } }
    ```
  - **Matching.** A prediction is *compatible* with an expected decision only if **all** of these hold:
    - Its topic is the expected `topic` or is listed in `acceptTopics`. A parent topic gets no credit unless curated.
    - The subject wording is not compared. An earlier rule required the normalized subject to equal `subjectKey` or an alias, but models phrase subjects freely ("Owners can share notes with view-only or edit access" for "share access"), so every model scored 0 recall. The topic and the anchor already pin the decision to its clause.
    - Its location is in the same `path`, contains the normalized `anchor.text`, and spans no more than `maxSpanLines`. A broad paragraph span is not credited.
  - **One-to-one in both directions.** Compute a maximum-cardinality bipartite matching over compatible pairs, so each prediction matches at most one expected decision and each expected decision at most one prediction.
    - Unmatched predictions are false positives, and duplicates count against precision.
    - Per-decision `level` and `outcome` accuracy is scored only on matched pairs. Unmatched expected decisions count as misses, and as **missed escalations** if their expected outcome is `escalate`.
  - **Assessment metrics** (recorded per stage, so failures can be traced to a stage):
    - First-pass extraction recall and precision
    - **Completeness recovery**, from actual omissions: `|expected unmatched after pass 1 and matched after completeness| / |expected unmatched after pass 1|`. When pass 1 missed nothing, the metric is not applicable for that case, not a failure. The threshold applies to the pooled actual omissions across cases and repeats. If there are none, it is vacuously met, while final recall still applies.
    - Final extraction recall and precision
    - Accuracy of per-decision `level` and `outcome`
    - **Missed escalations:** an expected `escalate` that did not escalate, at either decision or candidate level
    - Candidate-outcome confusion matrix
  - **Assessment thresholds** in `policy.evaluation.assessment`: `minFinalExtractionRecall`, `minFinalExtractionPrecision`, `minCompletenessRecovery`, `minOutcomeAccuracy`, `maxMissedEscalations: 0` and `minPerTag`. Eligibility (§4.1) enforces **every one of them**. A missing threshold value makes the station ineligible; it is never treated as passing by default.
  - Acceptance labels: `approve`, `revise`, `escalate`, with required tags such as `human-only-path`, `dependency-change` and station-specific failures (spec contradicts the brief, test-plan weakens coverage, verify lacks AC evidence).
- **Runs.** `kitchen evaluate product-answer|product-assess|product-acceptance [--station s] --labels <f> --live`. Each case runs `repeats` times, and any false acceptance in any repeat fails it.
- **`evaluationFingerprint`** hashes:
  - Dataset and label contents
  - The effective policy fingerprint
  - Rubric contents, contract schema hashes and `productAgentVersion`/`verifierVersion`
  - Role configs with a **pinned, resolved model**: an explicit hosted model ID, or the DeepSeek digest
  
  An omitted model or a moving alias makes the station ineligible.
- **Blind shadow** (product-active features with `approval[s] = "shadow"`, or `"product"` stations that are not yet eligible):
  - When a candidate reaches `awaiting-approval`, the runner records a `verdict` before any human decision.
  - If the verdict call fails, it records `shadow-skipped {reason}`. Human approval is never blocked.
  - Verdicts are hidden unless `--reveal-shadow` is passed.
  - Outcomes linked to verdicts: approved, revised (rerun with feedback) and rejected (superseded without approval).
  - `kitchen product agreement` reports a confusion matrix over all candidates, and disagreements can be exported as labelled cases.

## 4. Phase 3: Autonomous approval and autopilot

### 4.1 Eligibility (product-active features only)
A station is product-approvable when **all** of these hold:
- `approval[s] === "product"` in the pinned policy
- `reviewEnabled` is true for the station
- No `humanOnly` station rule applies
- Stored **answer**, **assessment** and **acceptance(s)** evaluations all match the current `evaluationFingerprint` and meet **every** configured threshold. A missing value fails.
  - Acceptance: `minPerLabel`, `requiredTags`/`minPerTag`, `maxFalseApprovals: 0`, `minEscalationRecall`
  - Answer: `minPerLabel`, `maxUnsupportedAccepted`, `maxWrongAccepted`, `minEscalationRecall`
  - Assessment: `minFinalExtractionRecall`, `minFinalExtractionPrecision`, `minCompletenessRecovery`, `minOutcomeAccuracy`, `maxMissedEscalations`, `minPerTag`

A product-active station that fails eligibility runs as shadow, and the reason is reported. Inactive features never enter shadow (§0).

### 4.2 Two approval paths, one set of hard gates
- **Human path** (`kitchen approve <f> <s> --actor <name> [--expect-run <id>]`):
  - Today's behavior: the actor is required and the fingerprint must equal the review fingerprint.
  - On product-active features it also runs the view check (2.6).
  - It **never** requires a verdict or eligibility. Humans can approve when the agent said revise or escalate, or when no verdict exists, and they can override in `product` mode.
- **Product path** (`approveAsProduct(expected: {runId, fingerprint, verdictId})`) additionally requires:
  - CAS: `record.runId` and the freshly computed fingerprint match `expected`.
  - The stored `verdict` is `approve` for that runId, fingerprint, `viewHash`, extraction and assessment.
  - **Eligibility recomputed inside the lock** from current config, policy and evaluations, matching the verdict's `eligibilityHash`.
  
  Actor: `product-agent:<provider>/<model>`. `Approval.agent = {verdictId, authorityId, evaluationFingerprint, rationale}`.
- **Hard gates on both paths:** `gateReady`, RED, test-plan validity, deepseek pins, preparation and the fingerprint. The agent never supplies `resolutions`.
- **Scope.** The intent transaction below applies **only to product-active features**. Inactive and legacy features keep today's `approve()` commit path exactly: the same `commitFiles` calls, the same messages, no `Kitchen-Approval-Intent` trailer and no events. On product-active features, the trailer changes commit messages and therefore commit identities. That is intended.
- **Approval transaction** (feature lock, then store lock for product-active features):
  1. Reconcile, then run all validation for the path.
  2. Write `approval-intent`, carrying everything needed to replay the decision exactly:
     ```
     { intentId, station, path, runId, fingerprint, actor, verdictId?,
       resolutions, reviewMinutes,                          // the human's exact inputs
       checkpoint: { expectedHead: <branch HEAD sha when the intent is written>,
                     kind: "docs"|"tests-first"|"test-revision"|"none",
                     messageBase,                                  // commit message without Kitchen trailers
                     files: {<path>: <blob sha | "deleted">},     // the complete checkpoint set (may be empty)
                     changedPaths: [path],                         // the subset of files that differ from expectedHead's tree
                     mode: "commit"|"reference", ref? } }
     ```
     - **`checkpoint.files`** is the full set the approval commits, as in [kitchen.ts:1298-1325](../../src/kitchen.ts:1298):
       - Doc stations: the document.
       - Unit-tests: every doc, unit-test, scaffold (first checkpoint only) and preparation file.
       - **`kind: "none"`** with `files = {}` for implementation, verify and publish. Their approval doesn't commit today.
     - **`changedPaths`** is computed when the intent is written. It is the subset of `files` whose blob differs from `expectedHead`'s tree. Already-committed documents in a unit-tests checkpoint are part of `files` but not `changedPaths`.
     - **`expectedHead`** is the HEAD the approval starts from. A commit that already exists keeps its own parent, so the two are never compared.
     - **`mode` is decided before any write:**
       - **`commit`:** `changedPaths` is non-empty. A new commit is created with parent `expectedHead`.
       - **`reference`:** `changedPaths` is empty, which is always true for `kind: "none"`. This is the case where [`commitFiles` (git.ts:82)](../../src/git.ts:82) stages nothing today. No commit is created, and `ref = expectedHead`.
     - **Reference rules for `kind: "none"`.** The approval just records the validated current HEAD. It does **not** adopt that commit as its own checkpoint, so whichever station created HEAD doesn't matter. The only requirement: HEAD is not the orphan of an abandoned intent that no committed approval references, since such a commit is not yet an accepted state of the branch. In the normal flow HEAD is the unit-tests checkpoint, and implementation and verify reference it.
     - **Reference rules for other kinds** (docs, tests-first, test-revision with nothing left to change). Allowed only if **one** of these holds:
       - (a) `expectedHead` is not a Kitchen intent commit. That is today's semantics: an unchanged re-approval references HEAD.
       - (b) `expectedHead` is the orphan commit O of an `approval-abandoned` intent A, **and** all of these hold:
         - A's station, `kind` and `messageBase` equal this intent's.
         - A's `files` equal this checkpoint's `files`: same paths, same blobs.
         - Every file in this checkpoint matches O's tree. That already follows from reference mode.
         - `diff(parent(O), O)` touches exactly `A.changedPaths` and nothing else.
         
         The new intent records `adoptsOrphan: A`.
       - (c) `expectedHead` is the commit of a *committed* approval of this station with the same checkpoint. This is a plain re-approval.
       
       Any other Kitchen intent commit at HEAD with identical files → reject the approval (`orphan mismatch`) for a human to resolve. Kitchen never silently adopts a commit whose meaning differs.
     - **Message comparison** uses `messageBase`. Recovery parses the commit message with `git interpret-trailers --parse`, requires exactly one `Kitchen-Approval-Intent` trailer and no other trailers, removes it, and compares the remainder byte-for-byte with `messageBase`.
  3. Commit mode only: `commitFiles` with message `messageBase + "\n\nKitchen-Approval-Intent: <intentId>"`. It must produce a commit whose parent is `expectedHead`.
  4. Write `approval-committed {intentId, mode, commit (new sha or ref), testsFirstCommit?, testRevisionCommit?, testHashes?}`.
  5. Project into state: `record.approval`, `status`, `testsFirstCommit`, `testRevisionCommits`, `testHashes`.
- **Recovering an `approval-intent` that has no terminal event:**
  - **Rerun the full validation for its path, using the intent's recorded `resolutions`** (never empty or new ones): `gateReady` with those resolutions, the other hard gates, fingerprint equal to the intent's, and for the product path the verdict, eligibility and view.
  - **Failure** → `approval-abandoned {reason, orphanCommit?}`.
  - **Commit mode, and a commit C with this intent's trailer is found (`git log --grep`)** → accept C only if all of these hold:
    - `parent(C) === expectedHead`
    - `HEAD === C`
    - C's tree matches every entry in `files`
    - `diff(expectedHead, C)` touches exactly `changedPaths`
    - the message check above passes
    
    Then write `approval-committed`, **rebuilding checkpoint metadata from C** (test hashes from its tree, tests-first vs revision from `kind`). No new commit. A mismatch → `approval-abandoned`.
  - **Commit mode, no commit found** → `HEAD === expectedHead` is required. Then resume at step 3. Otherwise → `approval-abandoned`.
  - **Reference mode** → no commit is searched for or created. `HEAD === expectedHead === ref` must hold, along with the reference rules for the intent's kind: the `none` rule, or one of (a)/(b)/(c). Then write `approval-committed`. Otherwise → `approval-abandoned`.
  - Terminal events are `approval-committed` and `approval-abandoned`. There is exactly one logical approval per intent.

### 4.3 Publication identity and recovery
- **Frozen preview (product-active only).** `publish --preview` writes `publish-preview.json` `{title, body}`, a `preview-frozen {fileHash, bodyHash}` event and `record.previewMode = "frozen"`.
  - **Two distinct hashes:**
    - `fileHash = sha256(bytes of publish-preview.json)` checks that the frozen file is intact.
    - `bodyHash = sha256(utf8(normalizeLF(preview.body)))` identifies the PR body. Line endings are normalized to LF because GitHub may rewrite CRLF.
    
    Every read checks `fileHash` first. Only `bodyHash` is compared with a PR.
  - The body's product summary uses only events from before the publish verdict.
  - The closing "Human-approved stations" line ([kitchen.ts:1442](../../src/kitchen.ts:1442)) lists each station's actual approver kind.
  - For frozen records, `fingerprint()` ([line 248](../../src/kitchen.ts:248)), `refresh()` and both approval paths use `preview: {title, bodyHash}` from the checked file. Other records keep `previewBody(state)` (§0).
  - `publish()` uses the frozen title and `bodyFile`.
- **Immutable publication identity.** It is written once, in `publish-intent`, after the existing feature commit and fingerprint re-check:
  ```
  { publicationId, approvalFingerprint, repository, account,
    baseBranch: baseBranch(config.base), baseCommit, headBranch: state.branch, headSha,
    title, bodyHash, draft: true }
  ```
  Recovery never recomputes these fields. It compares current reality against them.
- **PR lookup.** `GitHubGateway` ([types.ts:308](../../src/types.ts:308), [github.ts](../../src/github.ts)) gains `get(repository, headBranch) → PullRequest | null`, where `PullRequest = {url, number, headRef, headSha, baseRef, state, draft, title, body}`.
  - It lists PRs for the head with **all states** included, so a closed or merged PR is found rather than duplicated.
  - **`null` means confirmed absence only:** the API call succeeded and returned zero PRs for that head.
  - Every other outcome **throws**, and creation is never attempted: authentication failure, a non-zero exit, a timeout, a rate limit, a server error, unparseable output, or more than one PR for the head.
  - In recovery a thrown lookup is **retryable**. A `publish-blocked {reason}` event is written, autopilot halts with the error, and the intent stays open. It is not abandoned.
- **PR validation.** An existing PR is accepted **only** if all of these hold:
  - `pr.headRef === identity.headBranch`
  - `pr.headSha === identity.headSha`
  - `pr.baseRef === identity.baseBranch`
  - `pr.state === "open"`
  - `pr.draft === true`
  - `pr.title === identity.title`
  - `sha256(utf8(normalizeLF(pr.body))) === identity.bodyHash`
  - This applies on the normal path too, replacing today's unvalidated `existing ?? create` ([kitchen.ts:1648-1682](../../src/kitchen.ts:1648)).
  - A PR that exists but fails validation → `publish-abandoned {reason: "conflicting PR", url}`, and autopilot halts for a human. It is never recorded as the feature's PR.
- **Final publication events:**
  1. `publish-intent {identity}`
  2. Push
  3. `pushed {headSha}`
  4. `github.create`
  5. `pr-created {url}`
  6. Project `state.pr`
  7. `publish-confirmed`
- **Recovery** (the existing code [pushes before creating the PR](../../src/kitchen.ts:1672)):
  - Every recovery step first **revalidates against the identity**:
    - The approval fingerprint still equals `approvalFingerprint`.
    - The local branch HEAD equals `headSha`.
    - The GitHub identity equals `account`.
    - The base ref still resolves to `baseCommit` (the drift gate).
    - The authority is untouched.
    - The frozen file passes its `fileHash` check, and `sha256(utf8(normalizeLF(frozen.body))) === identity.bodyHash`.
    
    Any mismatch → `publish-abandoned`.
  - `publish-intent` without `pushed` → push `headSha`. That's idempotent, so a repeated push of the same SHA does no harm. Then `pushed`.
  - `pushed` without `pr-created`, and `github.get` returns `null` (confirmed absence) → **crash between push and creation**. Confirm the remote head (`git ls-remote origin refs/heads/<headBranch>`) equals `identity.headSha`, then create the PR with the frozen title and body.
  - `pushed` without `pr-created`, and `github.get` returns a PR → **created but not recorded**. Record `pr-created` only if **PR validation** passes; otherwise abandon.
  - `github.get` throws → `publish-blocked`. Retry later, and never create.
  - `pr-created` without `publish-confirmed` → project `state.pr` and confirm.

### 4.4 Autopilot (`kitchen autopilot <feature> [--until s]`)
- **One lock owner.** Public methods (`run`, `productAsk`, `evaluateCandidate`, `requestRevision`, `approve`, `approveAsProduct`, `publish`) each acquire the feature lock and reconcile first. **Autopilot never holds the lock.** It calls public methods only and re-reads state between steps. Interleaving with a human or another process is handled by the CAS and verdict checks.
- **Persisted state:** `state.autopilot = {currentStation, retries, halt?: {reason, station, next}}`. Rounds, revisions and `storeCursor` live only in `state.product`.

| State | Transition |
|---|---|
| no record / `stale` | `run` |
| `failed` | pending round → `productAsk` (no author call); otherwise one persisted infrastructure retry → `run`; otherwise halt `failed` |
| `awaiting-input` | `productAsk`. Committed → `run`. Escalated → halt `needs-human-answer`. |
| `awaiting-approval`, **not eligible** (shadow or human) | record a shadow verdict if missing, then halt `needs-approval`. **No verdict is acted on**, including `revise`. |
| any station with a revision `pending` or `started` | `run(…, {resumeRevision: revisionId})` (below). This takes priority over the station's status. |
| `awaiting-approval`, eligible | verdict for this fingerprint exists → reuse it, **never reauthor**; otherwise `evaluateCandidate`. `approve` → `approveAsProduct(expected)`. `revise` → `requestRevision(expected)` (below), then act on its typed outcome. `escalate` → halt. |
| manual check without observations | halt `needs-manual-observation` |
| preparation required or invalid | halt `needs-preparation` |
| unit-tests revision after tests-first | `revise` only with feedback that cites AC-n; otherwise halt |
| `approved` (non-publish) | advance `currentStation` |
| publish: no record / `stale` | `publish --preview` |
| publish: `awaiting-approval` | as above |
| publish: `approved`, no `state.pr` | final `publish()`, never re-preview |
| publish: `approved`, `state.pr` set | `publish-confirmed` present → done |

- **Typed feedback.** `RunOptions.feedback: string | {actor, role: "product", text, verdictId}`. [kitchen.ts:704](../../src/kitchen.ts:704) records product feedback as `role: "product"`, never `operator`.
- **Revisions are recoverable operations.** Each has a stable `revisionId = hash(verdictId)` and moves through:
  `revision-requested` (pending) → `revision-started {runId}` → `revision-completed {runId, resultStatus}`, or `revision-abandoned {reason}`.
- **`requestRevision(feature, s, {expected: {runId, fingerprint, verdictId}})`** (locked). It returns a typed outcome, and each outcome maps to exactly one autopilot action:

  | Outcome | Condition | Autopilot action |
  |---|---|---|
  | `already-pending` | a revision for this `verdictId` is `pending` or `started` | resume it |
  | `candidate-changed` | `record.runId` or the fresh fingerprint differs from `expected`, or the record is no longer `awaiting-approval` | re-read and redispatch (the state did change) |
  | `autonomy-unavailable` | the verdict isn't `revise` for that runId, fingerprint and `viewHash`, or eligibility recomputed now differs from `eligibilityHash`, or the station is shadow or human | halt `needs-approval` |
  | `cap-reached` | `revisions.count >= cap` | halt `revision-cap` |
  | `requested` | all checks pass | write `revision-requested {revisionId, verdictId, candidateRunId, candidateFingerprint, feedback}`, increment `count` **once** (keyed by `revisionId`), then resume it |

  A verdict whose revision is already `completed` or `abandoned` can't apply to the current candidate. Completion replaces the candidate, and abandonment halts. So the same unchanged state is never redispatched.
- **Resuming: `run(feature, s, {resumeRevision: revisionId})`** (locked). It **never increments the count**.
  - **`revalidateRevision(R)`**, done fresh inside the lock **every time a revision record is about to be created**: for a `pending` revision, and for a `started` revision that has no saved record. All of these must hold:
    - The current record's `runId === R.candidateRunId`.
    - Its status is still `awaiting-approval`. A view-change reconcile can mark it `stale` without changing its runId; that fails this check.
    - A freshly computed fingerprint equals `R.candidateFingerprint`.
    - The current `viewHash` at the store head equals the verdict's `viewHash`.
    - Eligibility recomputed now equals the verdict's `eligibilityHash`.
    
    A mismatch → `revision-abandoned {reason}`, and **the current record is preserved** (no new record is created). Autopilot then redispatches: a `stale` or changed candidate → normal `run`; lost eligibility → halt.
  - **`pending`:**
    1. `revalidateRevision(R)`.
    2. Push the typed product feedback turn, keyed by `revisionId` so it is pushed only once.
    3. Start it as described next: allocate the runId, write `revision-started`, save the record, then run normally.
  - **Run IDs are pre-allocated.** Starting a revision means: allocate `runId` r, write `revision-started {revisionId, runId: r}`, then create and save the station record with `runId = r`, then run.
  - **When the run ends** in any state (`awaiting-approval`, `awaiting-input` or `failed`) → `revision-completed {runId: r, resultStatus}`.
- **Reconciling a `started` revision R by its `runId` r** (in `reconcile`, after `Storage.lock` has already turned any `running` record into `failed`):

  | Current station record | Meaning | Action |
  |---|---|---|
  | `runId === r`, status `awaiting-approval`, `awaiting-input` or `failed` (not interrupted) | the run finished, then crashed before `revision-completed` | append `revision-completed {resultStatus: <actual status>}`. The record is left as it is. |
  | `runId === r`, `failed` with the interrupted-recovery error | the run was interrupted | append `revision-completed {resultStatus: "failed", interrupted: true}`. The normal `failed` retry reruns with the feedback turn already in the conversation, and no recount. |
  | `runId === R.candidateRunId` (no record for r was ever saved) | crash between `revision-started` and saving the record | **`revalidateRevision(R)` first.** If it passes, resume creates the record with the **same** r, with no recount and no duplicate feedback turn. If it fails → `revision-abandoned`, and the current record is left as it is. |
  | any other `runId`, or no record | something else replaced the candidate | append `revision-abandoned {reason: "superseded", by: <runId>}`, and **leave the replacement record untouched** |
- **No-progress guard.** Autopilot hashes `{station statuses, runIds, fingerprints, product state}` before and after each step. Two identical consecutive dispatches → halt `no-progress` with the last outcome. This is a safety net; the outcome table above is designed so it never fires.
- **Artifacts.** Each round gets `runs/<runId>/round-<n>/{author,answer,extract,assess,support,compliance}/`.

### 4.5 Report
[kitchen.ts:1394](../../src/kitchen.ts:1394) gains a "Product decisions" section built from events:
- Answers and assessments, with claims, support levels and verifier results
- Provenance
- Escalations and their resolutions
- Verdicts, including shadow verdicts, and revision loops
- Approvals, by path
- Obsolete turns, adoptions and view changes
- Abandoned intents
- Publication recovery steps

## 5. Phase 4 (sketch): Orchestrator
- `kitchen product plan`: vision → `docs/product/backlog.md`.
- `kitchen autopilot --backlog` runs features in sequence.
- Merging stays human or CI, under a future merge policy.

## Files
**New:**
- `src/product-authority.ts`, `src/product-decisions.ts`, `src/product-view.ts`
- `src/product-claims.ts`: `validateClaims`
- `src/product-agent.ts`: answer, extract, assess, accept
- `src/feature-events.ts`: append, torn-tail repair, reconcile, project
- `src/file-lock.ts`, `src/evaluate-product.ts`, `src/autopilot.ts`
- `templates/product/*` (including `policy.json`)
- `rubrics/product-{answer,extract,assess,support,compliance,acceptance}.md`
- `examples/product-{answer,assess,acceptance}.json`
- `docs/design/product-agent.md`

**Modified:**
- [types.ts](../../src/types.ts), [config.ts](../../src/config.ts), [storage.ts](../../src/storage.ts)
- [github.ts](../../src/github.ts): `get()` returns PR head, base, state, draft, title and body
- [providers.ts](../../src/providers.ts): `contractFor`, isolation, probes
- [kitchen.ts](../../src/kitchen.ts):
  - start and adopt
  - run: rounds, extraction and assessment, typed feedback
  - applyOutput and proposals: protection
  - fingerprint and refresh
  - two approval paths and the intent protocol
  - publish: frozen preview and recovery
  - report
- [prompts.ts](../../src/prompts.ts), [specialists.ts](../../src/specialists.ts)
- [cli.ts](../../src/cli.ts), [doctor.ts](../../src/doctor.ts), [project.ts](../../src/project.ts)
- [README.md](../../README.md), `kitchen.config.example.json`

## Verification
All tests use fake providers, [workflow-fixture.ts](../../test/workflow-fixture.ts) and the fake GitHub gateway.

- **Compatibility**
  - Product disabled: prompts and all fingerprints are byte-identical.
  - An existing **approved publish station** stays approved after the upgrade, both with product disabled and with it enabled on that authority-less feature.
  - Enabled without a brief: human-only behavior, no shadow verdicts, and autopilot refuses.
- **Approval paths**
  - In shadow mode a human approves after a `revise`/`escalate` verdict, and with no verdict (`shadow-skipped`).
  - A human overrides in product mode.
  - The product path is rejected without an `approve` verdict, after the candidate is replaced (CAS), after config or evaluations change since the verdict, and on an approve-all dataset with no negatives.
  - An omitted or alias model is ineligible.
  - Hard gates block both paths.
- **Claims**
  - Wrong answer with a valid citation → support verifier rejects.
  - Quote absent from the cited lines → runner rejects.
  - `repo` quote behind an `intent` claim → rejected.
  - "manage ⇒ delete" → rejected.
  - An inference from explicit premises is still `inferred` and needs inference permission.
  - An omitted exception → compliance rejects.
  - Over-budget authority → escalates.
  - The support and compliance verifiers run with no tools in an empty temp dir. The test asserts the provider request has `noTools` and that the cwd contains no repo instructions.
- **Candidates**
  - A document that decides a human-only topic without asking, and a revision that introduces one → escalate.
  - An unsupported candidate decision or a disallowed assumption → `revise`.
  - The completeness pass adds an omitted decision.
  - Location quotes are checked verbatim.
- **Provenance:** assumption → product-approved spec → quoted later stays an assumption. Unmapped text in a human-approved document counts as human authority.
- **View and reconciliation**
  - Retracting or superseding an exposed decision stales the approval, the downstream stations and an `awaiting-approval` candidate.
  - A superseded turn is left out of the next prompt and kept in the report.
  - A global or ancestor-topic generalization stales affected stations; an unrelated topic stales nothing.
  - **Crash after a store generalization, before any feature is notified:** the next lock acquisition delivers the `view-change` through `storeCursor`.
  - Another feature changes the store during an approval → it blocks on the store lock, and the approval sees a consistent view.
- **Authority**
  - Rejected: plan scope under `docs/product`, a file proposal there, a committed edit, a new untracked file and an ignored file.
  - `adopt` stales product-context stations and obsoletes old agent decisions.
  - A moved base still fails preview and publish.
- **Crash consistency.** A fault-injection hook fires before and after every write, and **mid-line (torn tails at random byte offsets)**, for answers, store appends, approvals and publication. After each crash and resume:
  - Exactly one decision, conversation turn and logical approval exist.
  - Round and epoch are unchanged.
  - The author is not called again for a recorded round.
- **Complete eight-station workflow under the new transaction rules.** Run intent through publish on a product-active feature, in both the human and the product path. Each approval writes `approval-intent` and then `approval-committed` with the expected mode:
  - intent, spec, plan and test-plan → `commit` (one doc commit each)
  - unit-tests → `commit`. `files` includes the already-committed docs, while `changedPaths` holds only the tests, scaffolds and preparation files.
  - implementation and verify → `kind: "none"`, `reference`, with `ref` = the unit-tests checkpoint
  - publish → `kind: "none"`, `reference`, followed by the publication events
  
  The test also checks that `testsFirstCommit` and `testHashes` match today's flow, and that no empty or extra commits appear. A legacy or inactive feature run through the same eight stations uses the unchanged commit path, which the test compares against a baseline recorded from today's code:
  - The same **commit count**.
  - The same **files and blob contents** per commit.
  - The same **messages byte-for-byte**, with no trailers.
  - SHAs are not compared, because they include commit timestamps, just as two runs of today's code differ.
  
  On the product-active run, the test asserts that every commit carries exactly one intent trailer.
- **Approval crashes**
  - After the commit, before `approval-committed`: recovery reruns the gates **with the intent's recorded resolutions**, so an approval that relied on a disputed finding still recovers. It restores `testsFirstCommit` and the test hashes from the commit and makes no second commit.
  - A trailer commit whose parent or file set differs from `checkpoint` → abandoned.
  - A trailer commit whose diff touches more than `changedPaths` → abandoned.
  - Crash during a unit-tests checkpoint commit whose `files` include unchanged docs → recovered, because docs are compared by tree and not by diff.
  - Orphan adoption (b) for a unit-tests checkpoint: the orphan's diff covers only its `changedPaths` while all `files`, docs included, match its tree → adopted.
  - `kind: "none"` approval while HEAD is an unreferenced orphan → rejected.
  - Gates fail on recovery → `approval-abandoned`.
  - Orphan O (parent P) is HEAD and a new approval has an identical checkpoint → `expectedHead = O`, reference mode with `ref = O` and `adoptsOrphan`, and no new commit. The parent check is never compared with P.
  - Same files at HEAD, but O belongs to a different station or `kind`, or its `messageBase` differs → rejected `orphan mismatch`. Neither an empty commit nor a silent adoption happens.
  - Only the artifact file matches but a test, scaffold or preparation file differs → commit mode, with a new commit whose parent is O.
  - An unchanged re-approval at a non-Kitchen HEAD → reference mode, the same as today's `commitFiles` no-op.
  - Crash in reference mode before `approval-committed` → recovery writes it without searching for or creating a commit.
  - Message check: a commit with an extra trailer or two intent trailers → rejected. Differing intent trailers alone never affect the `messageBase` comparison.
- **Store lock**
  - Two processes appending to the store produce unique `seq` and `LD-n`, and a retried key adds no duplicate.
  - A second process **waits** for the store lock and succeeds once it is released.
  - It times out cleanly with nothing written.
  - Abort cancels the wait.
  - A dead owner's lock is reclaimed.
  - **Two processes reclaim one stale lock.** The test synchronizes two child processes on a barrier so both observe the same dead `gen-n`, then both attempt takeover. Asserted for both the feature-lock and store-lock modes:
    - Exactly one creates `gen-(n+1)` and enters the critical section. A shared counter file records concurrent entries and must never exceed 1.
    - The loser never deletes or marks the winner's file.
    - The winner's release succeeds.
    
    The test also reproduces the reported failure against the old `Storage.lock` algorithm and confirms it fails there, so the new test is known to catch it.
  - **Crash between exclusive creation and owner metadata.** The fault hook kills the process after writing `tmp-<token>.json` and before linking, and again mid-write of the temp file. Afterwards no generation file exists without metadata, the next acquirer succeeds, and stale temp files are collected.
  - **Release ownership.** A process that doesn't own `gen-n` can't mark it released. A void generation that lost a race is released and retried.
  - **Legacy coexistence.** A live legacy `lock.json` → busy. A dead one is ignored.
  - **Unsupported filesystem.** Without hard links, the lock fails with a clear error, and doctor reports it.
  - The feature lock still fails fast.
- **Publication**
  - Crash after the push, before the PR → `get` returns `null`, then revalidate, check the remote head, and create.
  - `get` fails on authentication, times out, hits a 5xx, returns unparseable output, or finds two PRs → `publish-blocked`, and `create` is **never** called. After the fault clears, a retry completes.
  - A CRLF-vs-LF body difference still matches `bodyHash`. Corrupting `publish-preview.json` fails `fileHash`.
  - Crash after the PR is created, before confirmation → `get` returns a valid PR and confirmation is restored.
  - Recovery against a PR with the wrong head SHA, base, title or body, or a closed or non-draft PR → `publish-abandoned`, never recorded.
  - The same validation applies on the normal path when a PR already exists.
  - The local HEAD or base moved after the intent → abandoned.
  - Rerun → same URL, no duplicate.
  - The frozen body hash is stable across approval.
- **Assessment evaluation**
  - **Matching unit tests:**
    - A broad parent-topic prediction spanning a paragraph that contains two expected decisions → matches neither (topic not curated, span too wide).
    - A precise prediction with the right subject alias → matches.
    - One prediction compatible with two expected decisions → credited once.
    - Two duplicate predictions for one expected decision → one match and one false positive.
  - **Completeness recovery** is computed from actual omissions:
    - A fake extractor that finds everything in pass 1 → recovery not applicable, and the case passes.
    - One that misses a decision in pass 1 and recovers it → 1/1.
    - One that never recovers it → 0/1, and eligibility fails.
  - An unmatched expected decision marked `escalate` counts as a missed escalation and fails eligibility under `maxMissedEscalations: 0`.
  - Per-stage recall, precision and accuracy are reported.
- **Autopilot**
  - No "Feature is busy" errors: autopilot holds no lock.
  - Resumes at `awaiting-approval` without reauthoring.
  - Revision cap persists.
  - **Fault injection after `revision-requested`**, before the run starts → on resume, autopilot dispatches `resumeRevision`. The count is unchanged, the feedback turn is pushed once, and the run starts.
  - **Crash after `revision-started`, before the record is saved** → resumed with the same runId. No recount, no duplicate feedback.
  - **Crash after `revision-started`, then something changes before resume.** In separate cases:
    - Generalize or retract a relevant decision, so a view-change marks the candidate `stale` while its runId stays the same.
    - Revoke eligibility (change the evaluation or policy).
    - Edit the candidate so its fingerprint drifts.
    
    In each case resume → `revision-abandoned` with the matching reason. No revision record is created, the current record is unchanged, and autopilot redispatches (stale → normal `run`) or halts (eligibility lost).
  - **Crash mid-run** → the record is recovered as `failed` and `revision-completed {failed, interrupted}` is written. The retry includes the feedback and doesn't recount it.
  - **Crash after the run result is saved (`awaiting-approval` or `awaiting-input`), before `revision-completed`** → reconcile appends `revision-completed` with that actual status. The record is not changed, and autopilot goes on to evaluate the new candidate.
  - **A started revision whose record was replaced by another run** → `revision-abandoned {superseded}`, and the replacement record is unchanged.
  - **Cap already reached** → `requestRevision` returns `cap-reached`, and autopilot halts `revision-cap` on the first dispatch. It does not loop.
  - `requestRevision` outcomes:
    - Candidate replaced or fingerprint drifted → `candidate-changed`, then a redispatch on the new state.
    - Verdict isn't `revise`, eligibility changed, or the station is shadow → `autonomy-unavailable`, and autopilot halts.
    - A second request for the same verdict while pending → `already-pending`, which resumes it.
  - The no-progress guard halts a contrived same-state loop.
  - In shadow mode a `revise` verdict leaves the candidate untouched, and autopilot halts `needs-approval`.
  - Halts at manual and preparation handoffs.
  - Approved publish with no PR → final `publish()`.
- **Provider contracts:** every new kind passes all validation sites, including DeepSeek regeneration.
- **Run:** `pnpm test`, `pnpm check:types`, `pnpm lint`.
- **Shadow smoke** (throwaway repo with a brief):
  1. `kitchen autopilot demo`: halts `needs-approval` at intent with a hidden verdict.
  2. `kitchen approve demo intent --actor me`.
  3. `kitchen autopilot demo`: resumes and halts at spec.
  4. `kitchen run demo spec --feedback-file f.txt` (a revised outcome), then approve.
  5. Repeat through verify.
  6. `kitchen product agreement demo --reveal-shadow`: every verdict linked to its outcome.
  7. `kitchen report demo`: shows the product-decision section.
