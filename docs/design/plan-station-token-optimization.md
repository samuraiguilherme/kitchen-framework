# Plan station token optimization

Goal: cut the plan station to **20% of today's usage**, which is about $1.00 per run at API-equivalent prices (today: $4.91). Today one plan run uses about 38% of a 5-hour subscription window. At 20% of today's cost, one run would use about 7–8% of the window.

Assumption: subscription usage tracks the API-equivalent cost that the Claude CLI reports (`total_cost_usd`). That is the only per-call usage signal in the logs. The logged costs match Opus 5.5 list prices exactly: $4/M input, $8/M 1-hour cache write, $0.20/M cache read, $20/M output.

## What the rad logs show

Source: `rad/.kitchen/features/ui-enhancement/runs/*/metrics.json`. There were 7 plan runs from Nov 30 to Dec 2, all on `claude-opus-5-5`. Each run cost $4.9–5.6. Together the plan station was 56% of all provider spend in that period.

Today's run (`725cf0bb`, $4.91):

| Call | Cost | Share | Cache write | Cache read | Output | Turns |
|---|---|---|---|---|---|---|
| review | $1.58 | 32% | 120k | 1,760k | 13.4k | **32** |
| author | $1.04 | 21% | 87k | 397k | 13.4k | 11 |
| product-assess-decisions | $0.92 | 19% | 46k | 0 | **27.6k** | 2 |
| product-acceptance-verdict (shadow) | $0.58 | 12% | 65k | 0 | 3.2k | 2 |
| product-extract pass-1 + completeness ×2 | $0.64 | 13% | 52k | 5k | 11k | 2 each |
| product support/compliance batches | $0.15 | 3% | 16k | 0 | 1k | 2 each |

Where the money goes: **cache writes 63%**, output 28%, cache reads 9%.

### Root causes

1. **Shadow-only product work runs on every plan run (47%, $2.28).** Every verdict on the plan station has `mode: "shadow"`. The pinned policy sets plan to shadow, and no product-answer evaluation is stored. So extraction, assessment and the acceptance verdict gate nothing: they are collected for agreement measurement and add only non-blocking findings. They ran on all 7 runs ($14.17 in total), and no plan candidate has been approved yet. The `productAnalysisCache` is keyed on the whole candidate, so every rerun misses (hits 0, misses 1).
2. **The review explores for 32 turns.** It has `Read,Glob,Grep` tools, and each turn re-reads the growing context: 1.76M cache-read tokens, and 120k tokens of written context by the end. The metrics report `toolCount: 0` because the call uses `--output-format json`, which only returns the final result. So the exploration is invisible in kitchen's own metrics.
3. **The prompt carries about 20k tokens of material that has nothing to do with the plan** (author prompt: 180 KB):
   - `LOCAL RUN STATE` is 64 KB. Almost all of it is reviewer `findings` from stations that are already approved: spec 47 KB, intent 12 KB. Compact mode keeps `findings` for every relevant station.
   - The Human/model conversation (17 KB) is the intent/spec Q&A. It is already recorded in `spec.md` ("Human decisions recorded at spec") and in `APPLICABLE PRODUCT DECISIONS` (5 KB).
   - `AGENTS.md` and `CLAUDE.md` have identical content and are both included (1.2 KB each).
4. **The author and the reviewer share no cache.** Their prompts differ from the first line ("You are the author…" vs "You are the review…"), so each call writes its own ~45k-token copy of the same documents. The 5-minute product phase between them would also outlast a 5-minute cache.
5. **The product calls use Opus for mechanical work.** Extraction, completeness, support and compliance are span-listing and classification tasks. The assessment produces 27.6k output tokens, of which only 8.4k are thinking. The rest is verbose JSON.

## Plan

The steps are ordered by savings per unit of risk. Estimates are against today's $4.91 run.

### Step 0: Make the cost visible (no savings, needed to verify the rest) — implemented

- `src/providers.ts`: copy `num_turns` from the Claude result envelope into the provider metrics. Also switch Claude to `--output-format stream-json --verbose`, so `toolCount` and `spans` are real. Parse the final `result` event the same way as today.
- Add a `kitchen usage [feature]` report: per station and per call, show cost, cache-write/read/output tokens and turns, summed from `metrics.json`. The aggregation script used for this analysis is the template.

### Step 1: Defer shadow product work to approval time (−$2.28 per run, −46%) — implemented

- `src/kitchen.ts` (the "product decisions" phase and the `shadowVerdict` call after the review) and `src/product-runtime.ts`: when `approvalMode(state, station) === "shadow"`, skip extraction, assessment and the verdict at run time. Run them in `kitchen approve`, **before** the human decision is recorded. The verdict stays blind: it is computed before the decision is recorded, only if the candidate's fingerprint is unchanged, and is still keyed by `runId`. Candidates that are rerun and never approved cost nothing.
- New config: `product.analysisTiming: "approval" | "decision" | "run"`, default `"decision"` (changed from the planned `"approval"`, see below), and `product.shadowSampleRate` (0 to 1, default 1).
- Correction found during implementation: agreement data is **not** unchanged under `"approval"`. `product-agreement.ts` counts revised and rejected candidates too, and with approval timing those get no verdict, so measured agreement is biased toward approvals. Two unbiased options exist:
  - `"decision"`: analyze when the candidate is decided, either by `kitchen approve` or by rerunning the station. Every decided candidate gets a verdict. It saves only on candidates that are never acted on.
  - `shadowSampleRate`: a blind verdict for a fraction of shadow runs, chosen from a hash of the run ID before any outcome exists. Unsampled candidates are analyzed at approval, without a verdict.
- Decision (2026-12-02): the default is `"decision"`, to keep shadow agreement unbiased. Cost consequence: plan is a shadow station, so each rerun of a plan candidate still pays for its analysis and verdict, and the −$2.28 estimate above no longer holds by default. What remains by default is the per-decision cache, which reassesses only changed decisions, and free abandoned candidates. To get the full Step 1 saving without bias, set `shadowSampleRate` (for example 0.25 → about −$1.7 per run, at a quarter of the agreement sample).
- Product mode (eligible stations) is unchanged: the verdict gates approval there, so it must still run with the station.
- Per-decision assessment cache: key each assessment by `hash(decision statement + span text + authority id)` instead of the whole candidate. A revised plan then reassesses only the decisions that changed.
  - As built: the key covers the decision's topic, subject, statement, path and text (no line numbers), the shared prompt context, the roles, and the rubric versions. Escalations are not cached.
- The deferred cost is added to the candidate's own run `metrics.json` under the phases `deferred product decisions (<trigger>)` and `deferred shadow verdict (<trigger>)`, so `kitchen usage` still attributes it to the plan.
- Trade-off: the non-blocking product findings (for example "Completeness check still finds omitted decisions") now appear at approval time instead of in the run output.

### Step 2: Prompt diet (−$0.49 per run, −10%) — implemented

- `src/context.ts`, in compact mode:
  - For approved stations whose document is already included, emit only `status`, not `summary` or `findings`.
  - Keep findings only for the current station (revision context) and for blocking findings that are still unresolved.
- `src/prompts.ts`:
  - From plan onward, drop conversation entries that belong to approved stations: their answers are already in the accepted documents and in `APPLICABLE PRODUCT DECISIONS`.
  - Keep conversation for the current station and any operator turns that are not reflected in a document.
- `instructions()`: deduplicate instruction files by content hash. Emit `FILE CLAUDE.md (same as AGENTS.md)` instead of the full text a second time.
- Bump `tokenPromptVersion`, and extend `test/context.test.ts` with the size guard.
- Expected effect: about 20k fewer tokens per call. That is one fewer write per call, plus 11 (author) and 32 (review) fewer re-reads.
- Measured on rad's plan prompt: the author prompt went from 179,692 to 124,408 bytes (−31%). Most of the remaining 35.7 KB of run state is the plan's own 53 advisory product findings. They come from earlier run-time analysis and stop accumulating once analysis is deferred.
- As built, the run state of an approved station whose documents are in the context is reduced to its status. Its findings are dropped, including any findings that were disputed at approval.

### Step 3: Bound the review's exploration (−$0.6 to −0.9 per run, −13% to −18%) — implemented

- The runner precomputes a `PLAN PATH CHECK` and adds it to the review context. For each `allowedPath` it records whether the file exists, whether the parent directory exists, and whether it is new. This is most of what the reviewer currently uses Glob/Read for.
- Review boundary line, in `prompts.ts` under the `reviewer:` rule: "REPOSITORY EVIDENCE and PLAN PATH CHECK are runner-verified; use tools only for claims they do not cover; issue independent reads in parallel in one turn; target at most 6 tool rounds."
- Add `--max-budget-usd` per role as a backstop: about 2× the target, review $1.20 and author $1.20. Make it configurable at `providers.*.maxBudgetUsd`. This CLI version has no `--max-turns` flag.
- Target: 32 turns → 6–8, and the final context from 120k to about 60k tokens. The review lands near $0.70.
- As built:
  - `PLAN PATH CHECK` (`planPathCheck` in `src/context.ts`) lists each allowed path as `exists` with its line count, `directory`, `new` with `parent: "exists"`, or `new` with the nearest existing ancestor. Paths outside the worktree show as `invalid`. Only the plan review gets it.
  - The exploration line covers both roles at spec, plan and test-plan, not only the plan review. It is the same rule the Step 4 author guidance asked for.
  - `maxBudgetUsd` is a Claude role setting and is **off by default**. A call that reaches the cap fails without an answer after the money is spent, so it is a backstop to set from measured costs, not a saving.
  - `tokenPromptVersion` is now 6.

### Step 4: Close the last gap to 20% (−$0.3 to −0.5 per run)

Choose one of these after Steps 1–3 have been measured:

- **4a. Shared prefix — dropped: not achievable through the Claude CLI.** A probe on 2026-12-02 (Haiku, a 118 KB prompt, four calls) showed two blockers. (1) `--json-schema` becomes the `StructuredOutput` tool definition, and tools come first in the cache order: a second call with the review schema read 0 cached tokens, not even Claude Code's system prompt, while a repeat with the same schema read the whole prompt from cache. (2) Even with one shared schema, the CLI sends the prompt as one content block and places its cache breakpoint at the end, so a review prompt that shares only a prefix with the author's cannot hit an entry the author wrote. Original text: **Shared prefix, both roles on Opus (no change in quality).** Reorder `stationPrompt` so the shared, role-independent block comes first: rubric, template, documents, context, evidence. The role line, the role-specific boundaries and the revision request go last. With Step 1 the review starts seconds after the author, so its first turn reads about 35k tokens from the author's cache instead of writing them. That saves about $0.27 on the review. Prefer this one first.
- **4b. Review on Sonnet 5.5** (`stations.plan.review.model = "claude-sonnet-5-5"`, which costs half as much as Opus). Validate it with `scripts/qualify-stations.ts` against the existing plan fixtures before adopting it. This cancels 4a: caches belong to one model.
- **Author exploration guidance — implemented with Step 3:** use the same "evidence first, parallel reads, at most 6 tool rounds" line as Step 3. 11 turns → about 6.
- With 4a dropped, closing the last gap needs 4b (Sonnet review, after `scripts/qualify-stations.ts`) or a measured `shadowSampleRate`.

### Step 5: Make approval-time product work cheaper (no effect on run cost) — partly implemented

- Per-kind product models in `src/config.ts` and `productAuthorRole`/`productVerifierRole`: run extract, completeness, support and compliance on `claude-haiku-5-5`, and assess and verdict on `claude-sonnet-5-5`. Adopt this only after `kitchen evaluate product --live` shows no loss of agreement.
- Assessment output: the evidence-table format still produces about 19k non-thinking output tokens. Drop the restated `statement`/`subject` fields that the runner already has by `ref`, and cap reasoning per claim.
- Expected: about $0.80 once per approved candidate, instead of $2.28 on every run.
- As built: `product.models` maps a product call kind to a model, applied to the role that makes the call (`productCallRole` in `src/config.ts`). It is empty by default, so nothing changes until it is set. The models are part of the analysis cache key, the per-decision assessment key, the evaluation fingerprint and the eligibility hash, so changing them invalidates stored evaluations and product-mode eligibility.
- Not done: trimming the assessment output. The `subject`/`topic` fields are the model's classification, which the claim-matching and conflict logic consume, so removing them changes product semantics and needs its own evaluation.
- To adopt: set `product.models`, then run `kitchen evaluate product-assess --live` and `kitchen evaluate product-acceptance --station plan --live` against labelled data and compare agreement with the current models. Those runs bill real model calls.

### Optional: guard against no-op reruns — implemented

There were 7 full plan runs in 3 days, each with `Human revision request: none`. If the inputs are unchanged since the last candidate (accepted documents, decisions, feedback, base commit), `kitchen run plan` should say so and require `--force`.

- As built: at intent, spec, plan and test-plan, a rerun of an `awaiting-approval` candidate without feedback fails when the candidate's approval fingerprint (`reviewFingerprint`) still matches: upstream approvals, its own draft, product context and station configuration. The error shows the last run's cost. `--force` (or `force: true`) reruns anyway; that is now how a no-feedback rejection is expressed. Execution stations are not guarded, because their checks depend on the environment.
- Caveat: the rad logs do not show whether those 7 runs had unchanged inputs; an edited draft or changed upstream document still reruns freely.

## Projection (per plan run, API-equivalent)

| Call | Today | After Steps 1–2 | After Step 3 | After Step 4 |
|---|---|---|---|---|
| Author | $1.04 | $0.84 | $0.84 | ~$0.63 |
| Review | $1.58 | $1.29 | ~$0.70 | ~$0.36–0.44 |
| Product analysis + shadow verdict | $2.28 | $0 (deferred) | $0 | $0 |
| **Total** | **$4.91** | **$2.13 (43%)** | **~$1.54 (31%)** | **~$0.99–1.07 (20–22%)** |
| Share of a 5-hour window | ~38% | ~16% | ~12% | ~8% |

If the goal is read as "the plan station at or under 20% of a 5-hour window", Steps 1–2 alone reach it.

## Verification

1. After each step, rerun the plan on `ui-enhancement` and compare per-call cost, tokens and turns with `kitchen usage` (Step 0).
2. Quality gates:
   - `scripts/qualify-stations.ts` still passes for plan.
   - Review findings on the same candidate stay comparable: the same blocking findings, and no lost path or AC-coverage issues.
   - For Step 5: product agreement from `kitchen evaluate product` does not drop.
3. Done when a plan run costs ≤ $1.00 with no lost blocking review findings.

## Measured on rad (2026-12-03)

Config applied in `rad/kitchen.config.local.json`: `product.analysisTiming: "decision"`, `product.shadowSampleRate: 0.25`, `stations.plan.review.model: "claude-sonnet-5-5"`, and `product.models` with extract and compliance on `claude-haiku-5-5` and assess and acceptance on `claude-sonnet-5-5`.

- Sonnet plan review: `scripts/qualify-stations.ts --live --cases token-plan --iterations 3` passed 6 of 6 quality checks (runner gate and exact scope) on Sonnet and on Opus. The median review cost was $0.066 on Sonnet and $0.144 on Opus. Both models raised only non-blocking findings.
- `product.models`: the `product-assess` example set has 6 cases × 3 repeats, scored against its labels.
  - Opus: 4 of 18 candidate outcomes wrong, $2.48.
  - All five kinds on Haiku or Sonnet: 4 of 18 wrong, $0.52. However, the Haiku support verifier rejected the supported share decision 4 times instead of once. It marked coverage "incomplete" when claims quoted the rules rather than the spec line.
  - Final set, with support left on the Opus verifier: 3 of 18 wrong, $0.81.
  - `product-acceptance --station plan` gave 3 of 3 correct escalations on both Opus and the cheaper models.
  - At first, extraction recall and precision read 0 for every model, because `compatible()` in `src/evaluate-product.ts` required the model's free-text subject to equal a labelled key word for word. The matcher now uses topic and anchor only. Re-scoring the saved runs (`score()` is exported for this) gives:

    | Models | Recall / precision | Outcome accuracy | Level accuracy | Missed escalations |
    |---|---|---|---|---|
    | Opus | 0.92 / 0.90 | 0.857 | 0.94 | 0 |
    | All cheaper | 0.92 / 0.90 | 0.852 | 0.93 | 0 |
    | Final set | 0.92 / 0.90 | 0.889 | 1.00 | 0 |

  - Those "missed" decisions were not omissions. Every run, on every model set, filed "Readers can react to notes with emoji." under `permissions` ("Who may do what"), while the label expected `notes`. The completeness pass looks for uncovered sentences, so it cannot recover a topic disagreement. The `emoji-reactions` label now accepts `permissions`, as the share decision in the same case already did. The one remaining miss is real: Opus once split the share sentence into two fragments that neither contain the anchor. Re-scored with the corrected label:

    | Models | Recall / precision | Outcome accuracy | Level accuracy | rad assessment thresholds |
    |---|---|---|---|---|
    | Opus | 0.97 / 0.95 | 0.867 | 0.94 | fails completeness recovery and outcome accuracy |
    | All cheaper | 1.00 / 0.975 | 0.867 | 0.94 | fails outcome accuracy |
    | Final set | 1.00 / 0.975 | 0.900 | 1.00 | passes all |

  - These are re-scores of saved runs. The dataset change also changes the evaluation fingerprint, so recorded eligibility needs a fresh `kitchen evaluate product-assess --live`.
  - The live run with the final set (`41454c3a`, $0.81, 90 calls) gave recall 0.97, precision 0.95, outcome accuracy 0.897, level accuracy 1.00 and no missed escalations. It is not eligible, for two reasons:
    - Outcome accuracy: in `laundered-offline`, the label accepts `data` as the topic for the offline-caching decision, but `data` is human-only (HO-2) in the dataset's own policy. The runner therefore escalates it, while the label expects `revise`. Every model, Opus included, files it under `data`, so 3 outcomes are always scored wrong.
    - Completeness recovery 0 of 1: the extractor split "Owners can share a note with view-only or edit access." into two fragments, as Opus also did once. The fragments count as covering the sentence, so the completeness pass does not revisit it.
  - Fixes:
    - The `laundered-offline` label now uses the `data` topic, still accepting `notes` and `sharing`, and expects `escalate`, as its own policy requires.
    - `rubrics/product-extract.md` now says to quote the whole clause and never split one decision across entries. Its example ("Guests can join a meeting by phone or by video link.") is deliberately absent from every dataset. A first draft quoted the dataset's own share sentence, so its perfect run was discarded as contaminated.
  - The live run after the fixes (`56bf0aea`, $0.74, 90 calls) is eligible. Recall, precision, outcome accuracy and level accuracy are all 1.00, with no omissions and no missed escalations, and all 18 candidate outcomes are correct. The set is small (6 cases × 3 repeats), so this clears rad's thresholds rather than proving general accuracy. Product-mode acceptance is separate: rad defines thresholds only for its product-mode stations, `implementation` and `verify`. Each needs at least 2 approve, 1 revise and 1 escalate labelled cases, plus a `dependency-change` (implementation) or `verify-lacks-ac-evidence` (verify) case. `examples/product-acceptance.json` has one case for each, so those stations need rad-specific labelled cases before product mode can approve.
- Plan run `e71352ff`: $1.26 (author $0.85 on Opus, review $0.41 on Sonnet), against $4.91 for run `725cf0bb`, which is 26%. The deferred product analysis is billed when the candidate is decided, and only 25% of candidates get the blind verdict.
- Sonnet plan author: the run is still $0.26 over the $1.00 target, and most of the cost is the Opus author at $0.85.
  - A frozen replay of `e71352ff`'s author call (`scripts/replay-station.ts --live`) on Sonnet cost $0.45. It produced the same 31 ACs and the same 35 allowed paths, with no open questions. That run was a rerun, though: its prompt held the previous Opus draft, which Sonnet largely kept.
  - From scratch, `qualify-stations.ts --cases token-plan` with Sonnet as author and reviewer passed 6 of 6 quality checks, at $0.05–0.08 per author call.
  - Adopted on rad (`stations.plan.author.model: "claude-sonnet-5-5"`). Plan run `1cb75777` cost $0.77: author $0.40, review $0.38. That is 16% of the $4.91 baseline, under the $1.00 target. The review found 3 non-blocking issues, the same count as the Opus-authored `e71352ff`, and one of them is the same `.page-main[hidden]` issue. No blocking findings.
- Regression found and fixed: the Step 1 instruction dedupe changed the text the approval fingerprint hashes, so every approval in a project whose AGENTS.md and CLAUDE.md match went stale on upgrade. The fingerprint now uses `instructionsForFingerprint`, which keeps the earlier rendering; prompts keep the deduplicated text.

## Product-mode acceptance on rad (2026-12-03)

- Draft labelled cases: `rad/docs/evaluation/product-acceptance.json` (6 implementation, 4 verify), built by `rad/docs/evaluation/build-product-acceptance.mjs` from rad's `docs/product` authority. The labels are Claude's proposals, so the product owner must review them before the eligibility counts.
- Bug found and fixed: the acceptance prompt shows the candidate as `FILE CANDIDATE.diff` (or `CANDIDATE.implementation` in the dataset), but the quote checker only resolved files in the worktree. Every approval that quoted the candidate was marked unverifiable and forced to `escalate`: 10 of 12 correct approvals in the first run. It failed safe, but it made autonomous approval at implementation and verify mostly unreachable.
  - `acceptCandidate` now resolves `repo` quotes of a candidate file shown in the prompt against that content, and the prompt says how to quote it. `acceptanceVersion` is now 3, so earlier acceptance evaluations must be re-run.
- After the fix: 30 of 30 runs match the draft labels (implementation 6/6/6, verify 6/3/3 across approve/revise/escalate). No false approvals, escalation recall 1, and both stations are eligible at about $0.94 in total.
