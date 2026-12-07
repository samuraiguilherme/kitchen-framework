# Local Development Kitchen

A local Node 22 / TypeScript runner for a human-approved feature workflow. Codex authors by default; independent model review is opt-in at each station, with Claude as the default reviewer when enabled. Providers read the candidate and return structured proposals; the runner writes files and owns executable checks, approvals, Git commits and draft PR publication.

## Start locally

Use Node 22 or newer. This framework's development checkout uses pnpm 9.15.9 (pinned in `package.json`); target projects can use their own language and package manager. No database, queue, Docker service or daemon is required for the runner.

Install this repository once and expose the `kitchen` command:

```powershell
pnpm install --ignore-scripts
pnpm link --global
```

Then initialize any target Git repository that has an initial commit:

```powershell
cd C:/work/my-project
kitchen init
# Or select the project from anywhere:
kitchen --cwd C:/work/my-project init --base origin/main
```

To use Claude as the primary author throughout the flow, select the roles when
initializing a new project:

```powershell
kitchen init --author claude --review codex
```

`--author` and `--review` accept `codex` or `claude` and apply only to `init`.
Omitting them preserves the Codex author and Claude reviewer defaults. Selecting
only `--author claude` retains Claude as the configured reviewer; use the explicit
pair above for cross-provider review. Selecting a reviewer does not enable it:
review remains opt-in through each station's `reviewEnabled` setting. Repeated
initialization preserves configuration; conflicting role flags explain which
shared or local configuration field to edit before making any initialization writes.

`init` creates `kitchen.config.json`, copies the four document templates into `docs/_templates/`, and adds `.kitchen/` and `kitchen.config.local.json` to `.gitignore`. Existing config and templates are preserved; repeated initialization is safe. It does not fetch, commit, install project dependencies, or call providers. Review and commit the generated shared configuration and templates yourself.

The base is detected from the local `origin/HEAD`, then existing `origin/main`, `origin/master` or `origin/develop`, then the current local branch or a local default branch. Use `--base <branch>` to choose explicitly, such as `origin/release/next` or local `main` for an offline project. The ref must already resolve to a commit. Edit `base` in an existing config to change it; older configs that omit it retain `origin/develop` as their default.

Initialization leaves `profiles` empty so you can define checks for your project before the test-plan station. `kitchen.config.example.json` includes a Vitest profile to adapt if appropriate. Provider models inherit the installed CLIs' defaults. The GitHub repository is inferred from a GitHub `origin` URL when possible; set the exact `github.account` before publication.

Every command accepts `--cwd <path>`. File arguments (requests, feedback, JSON inputs, labels and report output) resolve relative to that selected directory, or to your current directory when omitted. Commands from subdirectories or linked worktrees share the main repository's configuration and Kitchen state. The framework and its dependencies stay in this installation; target projects need no Kitchen package or package script.

You can also install a local package archive using `npm pack` in this checkout followed by `npm install --global C:/path/to/kitchen-0.1.0.tgz`. The archive includes runtime dependencies in its manifest and all rubrics, examples and templates. Without a global link/install, invoke `node C:/path/to/kitchen/bin/kitchen.mjs --cwd C:/work/my-project <command>` directly.

```powershell
kitchen doctor
kitchen start completion-notifications --request-file C:/work/request.txt
kitchen run completion-notifications intent
kitchen approve completion-notifications intent --actor your-name --minutes 5
```

Authenticate the CLIs separately when doctor reports missing login: `codex login` and `claude auth login`. Doctor does not change accounts or log you in. GitHub is optional until publication. An explicit intended `github.account` in root `kitchen.config.json` is mandatory before pushing; the runner never selects an account for you.

Doctor always includes `claude-configuration`, showing the shared/local config
sources and effective Claude roles, models, executables and active status.
Configured Claude executables receive CLI and authentication checks even when
their roles are inactive. If Claude is not configured, doctor checks the default
`claude` installation. These setup checks are optional until an active role uses
that executable; they do not select Claude or enable review. An unused publish
author is listed as inactive without invoking its executable. When no active
role uses Claude, `claude-probe` explains why no model request was made and how
to select a Claude author or reviewer.

Doctor always includes DeepSeek setup diagnostics: `deepseek-configuration`, `dsh-cli`, `deepseek-node`, `ollama-server`, and `deepseek-local`. These checks are optional until an active author or enabled reviewer selects DeepSeek. They show the project root, pinned DSH runtime, local endpoint, installed DeepSeek models, digest pin, and configured context/output limits. An unselected provider gets a `deepseek-probe` explanation and setup command; doctor does not select it, download packages/models, or generate with it.

For active providers, doctor checks the CLI executable and authentication where applicable, then makes a small structured request for every distinct provider/model/executable/configuration and response contract combination, including station overrides. Author, review and enabled discovery contracts are probed separately; version/authentication checks are shared. Model probes skip disabled reviewers and the unused publish author. Hosted requests consume quota and have a maximum 60-second timeout; local DeepSeek probes allow up to 180 seconds, bounded by the configured timeout. Missing DSH, an unavailable Ollama server, missing models or digest mismatches are reported separately and prevent a configured DeepSeek probe. Required failures or skipped probes cause a nonzero exit. Ctrl+C cancels the checks.

Model checks identify the configured model and roles. When `model` is omitted, they say `CLI default (inherited)` and test that choice without adding an override. Probes run in separate scratch directories without the feature request or repository instructions. Raw evidence is retained under `.kitchen/doctor/<run-id>/`. Doctor does not rerun a feature station.

Start pins the configured base ref without fetching or changing your working checkout. Publication compares it with the same named branch on `origin` again and uses that branch as the draft PR's base. Local workflow stages can run without GitHub; publication requires a matching GitHub origin and intended account.

## Work through each station

Run and accept each row before advancing. Each execution station makes one authoring/revision pass and validates its output, then pauses for human approval. Independent model review runs only when that station's `reviewEnabled` is `true`. This opt-in also applies to intent and the publish preview. Guided question responses precede the authoring pass. If additional questions remain, status is `awaiting-input`; answer using a subsequent `--feedback-file` or interactive run.

When resuming `awaiting-input`, an interactive `run` asks the saved questions before calling the author again. Each answer is saved immediately, so interrupted input resumes at the remaining questions. A non-interactive `run` without feedback returns the pending state without another provider call. Feedback is retained in the conversation even when the author asks more questions.

A document station (intent, spec, plan, test-plan) refuses to rerun a candidate that is awaiting approval when nothing it depends on has changed and you give no feedback: same accepted upstream documents, product context, draft and station configuration. Such a rerun would repeat the same model work. Approve the candidate, give `--feedback-file`, edit the draft, or pass `--force` to reject it and generate a new one.

Unresolved author questions take precedence over any bundled draft or file proposals. The runner retains the response as local evidence but applies no changes or checks and skips independent review until a fresh candidate contains no questions. Interactive runs collect answers before requesting that candidate; non-interactive runs pause with `awaiting-input`.

| Increment | Station        | Reviewable result                                                                          |
| --------- | -------------- | ------------------------------------------------------------------------------------------ |
| 0         | Foundation     | doctor, isolated worktrees, persisted state, adapters and deterministic fixtures           |
| 1         | intent         | problem, users, outcome, constraints, non-goals, success evidence                          |
| 2         | spec           | stable AC-n definitions, permissions, examples, failures and edge cases                    |
| 3         | plan           | repository-grounded approach, exact file scope, dependencies and rollout                   |
| 4         | test-plan      | AC/check mapping, unit files, preservation vs missing-behavior expectations                |
| 5         | unit-tests     | unit tests, minimal new interfaces, detached-baseline RED, tests-first commit              |
| 6         | implementation | feature code, planned integration/browser tests and GREEN                                  |
| 7         | verify         | business logic, architecture, edge cases, actual flows, test integrity and verification.md |
| 8         | publish        | exact local preview, acceptance, push and recoverable draft PR                             |

```powershell
kitchen run completion-notifications spec
kitchen approve completion-notifications spec --actor your-name
# Repeat for plan, test-plan, unit-tests, implementation, verify.
kitchen status completion-notifications
kitchen report completion-notifications
kitchen publish completion-notifications --preview
kitchen approve completion-notifications publish --actor your-name
kitchen publish completion-notifications
```

`start --issue https://github.com/owner/repository/issues/123` records an optional issue link. There is no issue/project management, merge or deployment step. Publication is intentionally a separate human checkpoint.

Documents live in the feature worktree at `docs/features/<feature>/`: `intent.md`, `spec.md`, `plan.md` and `test-plan.md`. Each successful document run writes its draft there. `approve <feature> <station>` commits that document on `codex/kitchen/<feature>` after validating the approval gates and any applicable independent review. Each document gets its own commit; unrelated staged files block approval. The main checkout is unchanged.

The CLI shows station status, the absolute document path, the approval commit and the next command. An `awaiting-input` result lists outstanding questions and has no new candidate document. Add `--json` to `start`, `run`, `approve` or `status` for the complete machine-readable state. With `run --json` and `approve --json`, next-step guidance goes to stderr so stdout remains valid JSON. Failed runs and rejected approvals also print a next command; use the suggested status command to inspect saved state when no more specific recovery command is available.

Edit documents in the feature worktree. Frontmatter status is descriptive; it never grants approval. Rerun a station after edits so the edited artifact is validated before acceptance, including independent review when enabled. Use `run --feedback-file <path>` to direct revisions. Accepted document/input changes invalidate later approvals while preserving files.

Each failed or unverified check keeps a bounded failure digest: up to eight failing tests (or test files that failed to load), each with its test name, its diagnostic without the stack trace, and its first project stack frame. A failed command check keeps the tail of its output instead. Paths are relative to the check root. `run` prints the first three failures under each check. When you rerun a station whose candidate failed its checks or was rejected by runner validation, the new author pass receives a `PREVIOUS CANDIDATE FAILURES` section. It holds the failing checks with their digests and any runner error. The section survives question pauses and provider failures until a new candidate is produced. Reviewer findings are not carried over; they stay with you. Full output remains in each check's evidence files.

The plan and test plan contain a visible JSON execution manifest appended by the runner. It records exact file scope, check profiles, test files, scaffold files and RED/GREEN expectations. Review it with the prose. Wildcards are not accepted as write scope. The author reads the existing intent/spec/plan templates and relevant repository instructions.

Generated test-plan check IDs are normalized to lowercase kebab-case before validation, writing the manifest and review; matching document references use those same IDs. Duplicate IDs after normalization remain blockers. Test plans require the exact nonempty headings `## Acceptance coverage`, `## Unit tests`, `## Regression` and `## Required evidence`, including when a feature worktree has an older template.

## Approvals and disputed findings

The local approval record binds the validated artifact, upstream approvals, policy/rubric contents, effective provider and review settings, check profiles, raw execution evidence and relevant source fingerprint. Internal context, prompt and session algorithm versions affect execution caches and session reuse, but do not invalidate completed human approvals. Existing approvals retain their identities when their material inputs still match. Edits after validation or changes to `reviewEnabled` require a new run (or a new publish preview). A required failed/unverified check cannot be accepted through a reviewer-resolution file.

`approve` checks the station status before asking for your name. An `awaiting-input` station is a normal workflow pause: the CLI lists the saved questions and the next run command, records no approval, and exits successfully. `--json` returns that unchanged pending state. Supply the answers through an interactive run or `run --feedback-file <path>`. Execution stations reach `awaiting-approval` after authoring, validation and any enabled independent review; publish reaches it after preparing and optionally reviewing the exact preview. Failed, stale or unstarted stations still produce an error when approval is attempted.

To dispute a reviewer finding, create a JSON object mapping its finding ID to your evidence-based reason, then use `approve --resolutions <file> --actor <name>`. This records your disagreement. Confirmed blockers require correction and a new run. Profile/coverage/scope failures cannot be waived. `--minutes` records review effort in the report.

### Is the reviewer worth it?

Every reviewed candidate gets one decision, recorded in `.kitchen/features/<feature>/review-outcomes.jsonl`. The decision is approved (by you or the product agent), revised (rerun with feedback), rejected (rerun without it), or invalidated (it went stale first). `kitchen review-value` sets those decisions against the review findings and the cost of review calls:

```powershell
kitchen review-value
kitchen review-value answer --station implementation --json
```

For each station:

- **caught**: candidates with a blocking review finding that were rerun instead of approved. The bracketed number counts those where nothing else blocked approval (no runner finding, no failed required check). In those cases the review alone changed the outcome.
- **overridden**: candidates approved despite a blocking review finding, which you disputed through `--resolutions`.
- **clean**: candidates where review raised no blocker.

The cost column adds up the review calls' reported cost; calls without a reported cost show as unpriced. Once a station has five decided candidates, the report gives a one-line signal for each station:

- if review caught nothing, it suggests turning `reviewEnabled` off;
- if approvers overrode review more often than they acted on it, it points at the rubric or the reviewer model;
- otherwise, it reports the cost per catch.

Candidates reviewed before the ledger existed count only if they are still current in `state.json`; earlier replaced candidates show as unrecorded.

### Engineering lessons

A review blocker that keeps coming back in feature after feature is something the author could have been told up front. Each recorded outcome also keeps three things, all bounded:

- the reviewer's proposed resolution for each blocking finding;
- your reasons for any finding you disputed;
- the revision feedback that replaced the candidate.

`kitchen lessons` groups blocking review findings by station and rubric rule. Any group that appears in at least two features becomes a **candidate**, with its citations (feature, run, finding, decision) and examples of that material:

```powershell
kitchen lessons
kitchen lessons --station implementation --min-features 3
```

A candidate is suggested for the author when review blockers under that rule were mostly acted on. It is suggested for the reviewer when approvers mostly disputed them.

Nothing reaches a prompt until you write the lesson yourself and promote it:

```powershell
kitchen lessons promote LC-1a2b3c4d --text "Handle empty inputs explicitly; return [] rather than throwing." --actor chef
kitchen lessons promote LC-5e6f7a8b --text "Logging format is owned by the platform team; do not flag it." --role review --stations implementation,verify --actor chef
kitchen lessons retire L-3 --actor chef --reason "now in the rubric"
```

Promotion has a few rules:

- **Where lessons go.** Promotion appends one line to `docs/kitchen/lessons.md` in the project root, as `- L-n [stations] (author|review|both): lesson (from LC-…; promoted by …)`. Review and commit that file like the product brief. Hand-written lines in the same format work too, and other lines are ignored.
- **Who sees them.** Active lessons go into the prompts of the stations and roles they name, from the next run, including features already in flight. They come with a note that accepted documents, the rubric and runner evidence take precedence.
- **Limits.** Each lesson is one line of at most 300 characters. Each station's author or reviewer carries at most 8 active lessons, so the context stays small. Promoting a ninth asks you to retire one first.
- **Retiring.** A retired lesson leaves every prompt, and its candidate is not proposed again.

Each run's `metrics.json` records which lessons each role carried (`lessons`), and the size of the `ENGINEERING LESSONS` section is counted in `promptBytes`. Lessons change prompts, not approvals: promoting one does not make existing approvals stale. Only reviewed stations produce candidates, because the evidence comes from review outcomes.

## Tests before feature code

The unit-tests station runs accepted test files and approved minimal interface scaffolds in a detached worktree at the original pinned base. Existing production code is not copied from the candidate. Dependencies can be restored with a configured offline, frozen pnpm install; missing packages are infrastructure failures, never RED.

A new-behavior check needs assertion failures for every mapped AC-n. Syntax/import/runtime errors, unexpected passes, missing reports, skipped coverage and zero executed tests block acceptance. A preservation check explicitly uses `expectation: "green"` and may pass at baseline. Tests must include their AC IDs in test names.

Minimal scaffolds are limited to new interfaces: types/signatures with throw-only bodies or `return undefined`. They cannot replace baseline production modules. The coding station can implement those bodies. The runner hashes approved unit tests and preserves a tests-first commit before implementation.

### Runner preparation

Runtime fixes and offline dependency provisioning belong to the operator, before
unit-test authoring. After accepting plan/test-plan, apply only their approved
runtime changes in the feature worktree and run:

```powershell
kitchen prepare plans-section --preparation C:/work/preparation.json
kitchen run plans-section unit-tests
```

The operator-owned JSON names exact accepted runtime paths and existing configured
profiles/check IDs, with the reason for the already-authorized preparation:

```json
{
  "reason": "Previously approved Windows architecture path and offline test dependencies",
  "files": ["packages/ui/scripts/check-architecture.mjs", "packages/data/package.json", "pnpm-lock.yaml"],
  "setupProfiles": ["data-unit"],
  "checks": ["k-architecture"]
}
```

`prepare` snapshots those files and executes the selected profiles' setup plus
accepted GREEN command checks. It records raw stdout/stderr, exit codes,
timestamps, cwd, profiles, Windows/Node/pnpm identities, source hashes and the
accepted document revisions under `.kitchen/features/<feature>/preparation/<run-id>/`.
Failures remain recorded and exit nonzero. Successful preparation supplies the
author's context, supersedes the old awaiting-input handoff and copies the exact
runtime snapshots into detached baselines. It does not count as behavioral RED,
final verification or a tests-first checkpoint. Checks still run normally.

Runtime support is separate from throw-only scaffolds. For older manifests that
list it in `scaffoldFiles`, only files in the verified operator preparation are
removed from that minimal-interface role. Feature implementations and test files
cannot enter preparation. Source, snapshot, profile, evidence or document changes
invalidate the record; rerun preparation after correcting them. Editing a document
station clears the current preparation registration while retaining its artifacts.

Implementation proposals that rewrite approved unit tests are rejected before any proposed file is written. To revise accepted tests, return to `unit-tests` with `--feedback "AC-2: <requirement-based reason>"`, run any enabled independent review and accept again. Revised tests run at the original base; the original checkpoint stays recorded and revision commits are listed separately. Implementation and verification must run again.

### Runner repair at implementation (opt-in)

By default, an implementation candidate that fails its checks waits for you to rerun it. With runner repair, the same run gives the author up to `maxAttempts` more passes (1 to 3), each with the failure digest of the candidate before it:

```json
{ "stations": { "implementation": { "repair": { "maxAttempts": 2 } } } }
```

Only failing required checks drive a repair. Review findings never do, and failures a code change cannot address (such as failed dependency setup) stop it. Each pass applies its files, and its checks run again into the run's `repair-<n>/` evidence directory. Repair stops when:

- required checks pass
- a pass leaves exactly the same failures
- a pass makes results worse; its files are restored and the earlier candidate is kept
- the author asks questions, proposes nothing, or proposes something the runner rejects (such as rewriting approved tests or leaving the approved scope); the earlier candidate is kept
- the limit is reached

Manual observations, product analysis and independent review all run once, on the candidate repair settles on. The run's `repair.json`, the station summary and `kitchen run` output list each pass and why repair stopped. Human approval and every gate are unchanged. Each pass is an extra author call, so check the cost with `kitchen usage`. Changing the setting invalidates existing implementation approvals.

## Product agent (opt-in)

The product agent answers the questions station authors raise, on behalf of the product owner, so a feature can move forward without a person answering every question. It answers only from a committed product brief and recorded decisions. Anything it cannot support goes to a human as usual. Station approvals stay human. The design and later phases (evaluation, shadow verdicts, autonomous approval, autopilot) are in [docs/design/product-agent.md](docs/design/product-agent.md).

Set it up once per project:

```powershell
kitchen product init
# Fill in docs/product/ (vision, rules, scope, policy.json), commit it to your base branch.
```

Then enable it in `kitchen.config.json` and run `kitchen doctor`, which validates the brief at the base and probes the product contracts:

```json
{ "product": { "enabled": true } }
```

Optional settings: `author` and `verifier` roles (they default to `providers.author` and `providers.review`), `maxQuestionRounds` (default 3), `storeLockTimeoutMs` (default 30000), `analysisTiming` and `shadowSampleRate` (see below).

`analysisTiming` sets when the candidate analysis (decision extraction and assessment) and the shadow verdict run on stations whose policy approval mode is `"human"` or `"shadow"`. Product-mode stations always analyze with the run, because their verdict gates approval.

- `"decision"` (default): the analysis runs when you decide on the candidate, either by approving it or by rerunning the station (revise or reject). Every decided candidate gets a verdict. A candidate you never act on costs nothing. Human-mode stations have no verdict, so their analysis waits for `kitchen approve`.
- `"approval"`: the analysis runs only when you call `kitchen approve`, before the approval is recorded. Reruns never pay for it, but shadow agreement then covers only approved candidates.
- `"run"`: the analysis runs with the station, as before.

`shadowSampleRate` (0 to 1, default 1) gives a blind verdict to only that fraction of shadow candidates. The fraction is chosen from the run ID before any outcome is known, so agreement stays unbiased. Unsampled candidates are analyzed at approval, without a verdict.

`models` overrides the model per product call kind, for the role that makes the call: `product-answer`, `product-extract` (which also runs the completeness passes), `product-assess`, `product-support`, `product-compliance` and `product-acceptance`. For example `{ "product-extract": "claude-haiku-5-5", "product-support": "claude-haiku-5-5", "product-compliance": "claude-haiku-5-5", "product-assess": "claude-sonnet-5-5" }`. Changing it invalidates stored product evaluations, so a station in product mode needs `kitchen evaluate` again; check with `--live` that agreement holds before relying on cheaper models.

The cost of deferred analysis is added to the candidate's own run in `metrics.json`. `kitchen usage [<feature>] [--station <s>] [--since <date>] [--json]` reports provider cost, cache-write, cache-read and output tokens, turns and tool calls per station, call and run.

How it works:

- `kitchen start` pins a snapshot of `docs/product/` from the base commit. The agent never reads the brief from the mutable worktree. Plans cannot include `docs/product/**` (or the policy's `authorityPaths`) in their scope, and any change to those paths in the candidate fails the station.
- When an author asks questions, the agent answers each one as claims with verbatim quotes. The runner checks every quote against the cited lines. A tool-free verifier in an empty scratch directory checks that the quotes support the claims. A second verifier reads the whole policy and brief for contradictions or omitted exceptions. Inference and assumptions are allowed only where `policy.json` permits them. Your feature request counts as a human source for that feature, so answers can quote it. Repository code can only support claims about current behavior. Accepted answers are recorded as product turns, and the author runs again.
- Questions on `humanOnly` topics, unknown topics, conflicting decisions, and anything that fails validation are escalated. An interactive `run` asks you; otherwise the station pauses at `awaiting-input` and lists the escalated questions with the reason. Your answers are recorded as feature-scoped human decisions.
- After each authoring pass the agent lists the product decisions the candidate itself makes and checks them the same way. Problems appear as advisory findings for the human approver.
- Completeness checks inspect candidate text not already covered by exact decision spans. Unchanged product analysis is reused only when the candidate, source, authority, context, rubrics and provider settings match. Support and compliance checks run in small independent batches with a separate verdict for each case; missing or malformed case results fail closed only for that case.
- Decisions live in `.kitchen/product/decisions.jsonl`, shared across features. Agent decisions never apply outside their feature. Human decisions apply to their own feature unless you generalize them. Retracting or superseding a decision makes the stations that relied on it stale, and a relevant new decision blocks approval until the station is rerun.
- Every product step is written to `.kitchen/features/<feature>/events.jsonl` first. An interrupted run resumes without re-asking the author or duplicating decisions.

Managing decisions:

```powershell
kitchen product decisions --feature completion-notifications
kitchen product generalize LD-4 --topics copy --actor your-name
kitchen product retract LD-7 --reason "Superseded by new pricing" --actor your-name
kitchen product promote LD-4 --actor your-name
kitchen product adopt completion-notifications --ref origin/main --actor your-name
```

`promote` appends the decision to `docs/product/decisions.md` for you to review and commit. `adopt` pins a newer brief for a feature that is already running. Stations that relied on the old authority become stale.

### Measuring the product agent

Before the agent may approve anything (a later phase), its judgments are measured against human labels. Two sources of evidence exist today:

- **Shadow verdicts.** Set a station to `"shadow"` in `docs/product/policy.json` (`approval`). When a candidate there reaches `awaiting-approval`, the agent records whether it would approve, revise or escalate, before you decide. Verdicts stay out of `status`, reports and documents so they cannot anchor your review, and they never block a station. Your later decision is linked to the verdict: approved, revised (rerun with feedback) or rejected (rerun without it, which needs `--force` when nothing changed). A candidate that went stale first is invalidated and not counted.

  ```powershell
  kitchen product agreement
  kitchen product agreement ui-enhancement --reveal-shadow --export disagreements.json
  ```

  The report counts every candidate that has a verdict and a decision. With the default `product.analysisTiming` (`"decision"`) or `"run"`, that is every candidate you decided, not only approvals. With `"approval"`, only approved candidates get verdicts. `--reveal-shadow` shows verdicts still waiting for you; `--export` writes the disagreements as labelled acceptance cases.

- **Evaluation runs.** `kitchen evaluate` runs the real agent on labelled cases. `product-answer` checks answers (supported answers, plus traps that must escalate: unsupported assumptions, reserved topics, irrelevant quotes, invalid inferences, omitted exceptions). `product-assess` checks the candidate decisions it finds, with one-to-one matching against expected decisions. `product-acceptance` checks approve, revise and escalate verdicts per station.

  ```powershell
  kitchen evaluate product-answer
  kitchen evaluate product-acceptance --station spec --dataset disagreements.json --live
  ```

  Without `--live` it only reports coverage and the evaluation fingerprint. With `--live` it calls your models once per case and repeat (`evaluation.repeats`, default 3). Results go to `.kitchen/evaluations/`. A result counts as eligible only when every threshold in `policy.json`'s `evaluation` block is met (a missing threshold fails), and the product roles name an explicit model (CLI defaults and `-latest` aliases are not pinned). The seed datasets in `examples/product-*.json` use a fictional notes app, and their labels are proposals. Review them, or build your own from exported shadow disagreements.

### Letting the agent approve: autopilot

A station is **eligible** for product approval only when all of these hold. Check them with `kitchen product eligibility <feature>`:

- The pinned policy sets it to `"product"` (`approval`), and no human-only station rule applies.
- `stations.<station>.reviewEnabled` is true, so an independent reviewer also checks every candidate.
- `product.author` and `product.verifier` name explicit models.
- The latest `product-answer`, `product-assess` and `product-acceptance --station <station>` evaluations passed every threshold, with the same models, rubrics, contracts and policy the station uses now.

A station that is not eligible runs as shadow: the agent records a verdict, and you approve.

```powershell
kitchen autopilot ui-enhancement
kitchen autopilot ui-enhancement --until verify
```

Autopilot runs each station, lets the agent answer questions, and acts on the agent's verdict for eligible stations:
- **approve:** approves on the product path. The actor is `product-agent:<provider>/<model>`, and the same hard gates apply as for you. The agent never disputes findings.
- **revise:** reruns the station with the agent's feedback, labelled as coming from the agent, not you, up to `product.maxRevisions` (default 2) per station.
- **escalate:** stops.

It also stops, saying why and what to run next, for anything that needs you:
- an escalated question
- a station that isn't eligible
- a manual check observation
- runner preparation
- a repeated failure
- a blocked or conflicting publication
- a stalled revision (see below)
- a usage limit (see below)

**Stalled revisions.** Before asking for another revision of a candidate that came from the agent's own previous revision, autopilot checks whether that revision changed anything it can observe. It stops (`revision-stalled`) when the revision produced the same candidate, when the new request mostly repeats the last one (80% or more of its distinct words), or when the same required checks still fail. These checks come before the `maxRevisions` cap, so a stuck station stops early instead of using up its revisions. Revisions recorded before this check existed are not judged.

**Usage limits.** Set `product.autopilotLimits` to stop autopilot (`budget-reached`) before its next step once the feature's total usage reaches a limit:

```json
{ "product": { "autopilotLimits": { "costUsd": 5, "tokens": 2000000 } } }
```

`costUsd` counts provider-reported cost; calls that report no cost (often Codex) are not counted, and autopilot warns once when that happens. `tokens` counts uncached input, cache-write and output tokens, excluding cheap cache reads, so it bounds every provider. Usage covers all of the feature's runs, human-started ones included, as `kitchen usage <feature>` reports. The check runs before each step, so the step that crosses the limit finishes. `kitchen autopilot --max-cost-usd <n> --max-tokens <n>` overrides either limit for one invocation.

Fix it and run `kitchen autopilot` again. Each step is a separate locked command, so you can act in between: a human approval always works, in any mode, and `kitchen approve --expect-run <id>` makes sure you approve the candidate you reviewed.

On product-active features, approvals and publication are crash-safe:
- Each approval writes an intent before committing, and its commit carries a `Kitchen-Approval-Intent` trailer, so an interrupted approval is completed (or abandoned, if its checks no longer pass) the next time the feature is used.
- `publish --preview` freezes the PR title and body.
- Publishing records its push and PR creation as events, so a retry never creates a second PR. If the PR lookup fails, nothing is created; a PR that doesn't match what was approved stops the publication for you.

## Configure providers and package checks

Claude can author every execution station, including unit tests, implementation
and verification. For an existing project, merge the following into
`kitchen.config.json` or the ignored `kitchen.config.local.json`:

```json
{
  "providers": {
    "author": { "provider": "claude" },
    "review": { "provider": "codex" }
  }
}
```

The complete [Claude configuration example](kitchen.config.claude.example.json)
includes check profiles to adapt to your project. Omit models to inherit CLI
defaults, or configure each role's model independently. Inspect
`stations.<station>.author` overrides as well: they replace the global role for
that station. Changing providers in a local role replaces the previous role's
model, executable and provider-specific settings; include the desired new values.
Run `kitchen doctor`, then rerun affected stations and renew their approvals.
Doctor probes response shapes without tools; it does not establish repository
read readiness. Claude retains read-only tools and returns complete proposals;
Kitchen owns writes, checks, approvals and publication. Publish uses the runner's
preview and an optional reviewer, with no author call.

For an explicit live qualification from this development checkout:

```powershell
node --import tsx scripts/smoke-claude.ts --init
# Use the printed directory for each subsequent invocation:
node --import tsx scripts/smoke-claude.ts --live --directory <fixture-directory>
```

Initialization creates a disposable Git project under
`.kitchen/validation/claude-primary/` without provider calls. Live mode consumes
model quota, runs role-aware doctor probes and a repository read proof, and
executes one station at a time. It prints normal commands for human answers and
approvals; rerun the harness after each checkpoint. Use `--feedback-file` to
answer pending questions through the harness. Optional `--model`,
`--author-executable` and `--review-executable` apply during `--init`. Edit the
fixture's machine-local role settings for Codex Windows sandbox selection when
needed. The fixture uses real assertions for baseline RED and final GREEN,
enables discovery and Codex review at verify/publish, retains all attempts and
raw provider evidence, and ends at the approved publish preview. `report.json`
distinguishes a completed qualification from a pending or failed run. Restore
previous complete role objects and renew affected approvals to roll back a
project's author selection.

DeepSeek Harness with a local Ollama model is available as an opt-in provider.
See [local DeepSeek setup](docs/local-deepseek.md) for the pinned CLI, model alias,
machine-local configuration helper, readiness checks, and rollback. Existing
Codex/Claude defaults remain in place until local model qualification is complete.

Root `kitchen.config.json` supplies versioned finite profiles for the repository's Vitest packages, architecture checks and human observations. Select appropriate profiles in each test plan. Check profiles are human-controlled executable configuration; agents cannot supply arbitrary commands.

Before test-plan authoring, Kitchen requires a configured `kind: "unit"` profile. Missing configuration stops the run before calling a provider or replacing the previous candidate. Configure profiles in the main checkout's `kitchen.config.json` or `kitchen.config.local.json`; the error identifies that effective root. Rerunning test-plan can replace obsolete profile references in an earlier proposal.

Unit checks must be required and select explicit files from the accepted `unitTestFiles` manifest. Production modules and existing regression files cannot be added to that execution list. For a full existing suite, configure a separate `kind: "command"` profile with `parser: "vitest-json"` and no file filter: it still requires nonzero executed tests and a valid passing report. Use `acIds: []` for regression/build checks that do not establish a named criterion; the scoped new unit tests supply the behavioral RED/GREEN evidence. Duplicate unknown-profile diagnostics list all affected checks once per profile.

For large JSON test reports, add `"--outputFile={reportFile}"` to the Vitest profile arguments. Kitchen supplies a fresh path in the check's evidence directory, parses the complete report, and hashes it with the raw process evidence. Reports must be regular files no larger than 128 MiB; missing, stale, malformed or oversized reports block the check. Process output remains limited to 20 MB, and exit status, test counts, skipped cases and criterion coverage retain the same validation.

```json
{
  "providers": {
    "author": { "provider": "codex", "model": "gpt-6.1-sol" },
    "review": { "provider": "claude", "model": "sonnet" },
    "timeoutMs": 600000
  },
  "stations": {
    "spec": {
      "reviewEnabled": true,
      "author": { "provider": "claude", "model": "sonnet" },
      "review": { "provider": "codex", "model": "gpt-6.1-sol" }
    }
  }
}
```

Set `stations.<station>.reviewEnabled` to `true` to opt that station into independent model review. All eight stations default to `false`, including when the flag is omitted. A `review` provider/model override selects the reviewer but does not enable review. Enabled stations use their `review` override or fall back to `providers.review`. Human approval, document validation, tests-first history and required executable checks apply regardless of the flag. Explicit `evaluate --live` calibration still runs independently of station opt-ins.

Set `providers.author.model` and `providers.review.model` in root `kitchen.config.json` to select models independently of your global CLI settings, or omit them to inherit CLI defaults. Use a model available to your account, then run `kitchen doctor` to establish access. The doctor and feature stations use the same model settings and request adapter. There is no silent fallback when a selected model is rejected. Doctor requires pnpm only when the project pins it or a configured check/setup/preview uses it; an existing pnpm pin is checked exactly.

Claude roles use compact station context by default. Set `"compactContext": false` on a provider role to retain the full station/check state; set it to `true` to opt Codex into the same compact context. DeepSeek keeps its `dsh.tokenPolicy.compactContext` compatibility setting, and a role-level `compactContext` overrides it.

Claude roles also accept `"maxBudgetUsd"`, a per-call spending cap passed to `claude --max-budget-usd`. It is off by default. A call that reaches the cap fails without an answer, and its cost is already spent, so set the cap well above a normal call (about twice the usual cost; `kitchen usage` shows per-call costs). Product agent roles inherit it when they fall back to `providers.author` or `providers.review`.

At the spec, plan and test-plan stations both roles are told to treat the runner-verified context sections as facts, batch independent reads in one turn and aim for at most 6 tool rounds. The plan review also gets a `PLAN PATH CHECK`: for each of the candidate's `allowedPaths`, whether the file exists (with its line count), or, for a new file, whether its parent directory exists.

For machine-specific settings, create root `kitchen.config.local.json` (Git-ignored). It overrides shared settings, merging provider-role fields and station-role fields while preserving other settings. For example, select the Codex app's bundled CLI without putting a personal path in the shared configuration:

```json
{
  "providers": {
    "author": {
      "executable": "C:/path/to/Codex/bin/runtime-id/codex.exe"
    }
  }
}
```

The model and provider still come from the shared author settings. The chosen CLI reuses its saved login; Kitchen does not copy credentials, switch accounts, or require an API key for ChatGPT sign-in. A global `codex` command can resolve to an older CLI than the desktop app uses. If a model works in the app but the CLI rejects it, compare the versions and test the app's bundled executable. Doctor prints the selected executable with its version. Configure any additional Codex station roles the same way when needed.

If a configured `OpenAI/Codex/bin/<16-character runtime ID>/codex.exe` disappears after an app update, Kitchen resolves an installed runtime under that same `bin` directory: first the runtime on PATH, otherwise the most recently modified executable. Existing explicit executables and custom paths are preserved. Resolution happens only at launch, leaving configuration and approval fingerprints intact; process evidence and startup progress record the actual executable.

To run Codex's Windows sandbox without administrator setup, add `"windowsSandbox": "unelevated"` to each Codex role you use, normally in `kitchen.config.local.json`:

```json
{
  "providers": {
    "author": { "windowsSandbox": "unelevated" }
  }
}
```

Merge this field with any existing local executable setting. Kitchen passes `-c windows.sandbox="unelevated"` to Codex for both model probes and station requests; its `--sandbox read-only` policy stays in place. The setting changes only Kitchen's Codex child processes and keeps the existing ChatGPT login. Set any explicit Codex station role overrides separately. Omit the field to inherit Codex's default, or select `"elevated"` explicitly. Doctor and process evidence identify the requested selection; model-only doctor probes do not establish tool readiness.

Codex's [unelevated mode](https://learn.chatgpt.com/docs/windows/windows-sandbox) uses a restricted token with ACL filesystem boundaries and weaker network isolation than elevated mode. Administrator-managed requirements may disallow it; Kitchen reports the provider's rejection instead of overriding those requirements. This Windows-only option does not apply to Claude.

Merge overrides into the existing configuration. A station role overrides that entire default role, so include its model explicitly when desired. Omit `model` to inherit the CLI's model choice. Empty model strings are rejected. An optional `executable` selects a trusted CLI path (also used by the fake-executable tests). Provider usage/error metadata is retained when the CLI emits it. Provider failures include structured stdout errors as well as stderr diagnostics.

Each execution has a finite timeout and command/argument array. Unit/integration/browser profiles require JSON reports with executed counts. Plain command profiles establish lint/types/architecture evidence and cannot establish behavioral AC coverage. New dependencies must already be available in the local pnpm store or be installed deliberately before offline baseline setup can succeed.

For an additional package, add a versioned profile with an exact cwd, command, arguments, parser and timeout. `{files}` expands to absolute candidate paths. No watch/dev commands or pass-with-no-tests behavior is allowed. Non-unit checks are run at implementation and verification, with final GREEN required.

## Local integration and browser checks

Integration/browser profiles require an existing disposable local fixture path. Explicit endpoint environment settings must be loopback URLs/hosts. A worktree isolates source and Git state; it is not an operating-system or network security sandbox. Inspect test configuration and use disposable local services. The runner does not provision Docker or databases.

Browser profiles must build the candidate, start their own preview on an assigned dedicated port, and pass `{baseUrl}` to the browser test command. The runner stops only the preview process tree it started. Existing `pnpm dev` services are preserved. Use a dedicated browser config that does not start/reuse another dev server.

Example profile to adapt and review for your package:

```json
{
  "version": "1.0.0",
  "kind": "browser",
  "cwd": "apps/example",
  "command": "node",
  "args": ["test/kitchen-browser-check.mjs", "{baseUrl}", "{files}"],
  "parser": "playwright-json",
  "fixture": "test/fixtures/local.json",
  "timeoutMs": 180000,
  "preview": {
    "build": { "command": "pnpm", "args": ["build"] },
    "command": "pnpm",
    "args": [
      "exec",
      "vite",
      "preview",
      "--host",
      "127.0.0.1",
      "--port",
      "{port}",
      "--strictPort"
    ]
  }
}
```

Implement the package's planned `test/kitchen-browser-check.mjs` wrapper to accept that URL, invoke Playwright with a dedicated config and JSON reporter, and set `use.baseURL` from `KITCHEN_BASE_URL`. The wrapper/config belong in the approved file scope and integration test plan. The explicit argument plus environment makes the target reviewable; missing wrappers or fixtures block verification.

Interactive `run` commands collect missing manual profile observations in the terminal, with two answers per check:

1. The result and what you observed, for example `passed: The sidebar subtitle displays ESPAÇO DE LAUDOS (test).` Start with `passed:`, `failed:`, or `not-applicable:`; include the reason for N/A.
2. The existing evidence file path(s), relative to the feature worktree or absolute inside it. Separate multiple files with semicolons; paths containing spaces can be quoted. Save new screenshots in an ignored directory such as `.local/evidence/` so collecting evidence does not change candidate source.

The prompt identifies the check, its acceptance criteria and the worktree. Invalid answers are requested again; a blank answer leaves the check unverified. Kitchen records the observation and snapshots the evidence before approval. Human waiting time is excluded from active run time. No JSON file is needed for this flow.

For non-interactive runs, or to supply observations in advance, use `run --observations <json>`. Checks already supplied this way do not prompt:

```json
[
  {
    "id": "owner-flow",
    "status": "passed",
    "observation": "Completed a task in local workspace A; its owner saw exactly one notification.",
    "evidence": ["docs/features/completion-notifications/flow-observation.txt"]
  }
]
```

Evidence paths must exist in the candidate and be included in approved scope if committed. The runner snapshots their contents locally. N/A observations need an explicit `reason`. Required missing observations block acceptance.

## Verifier calibration

Each station has a versioned rubric and acceptable/flawed examples under `rubrics/` and `examples/`. The supplied labels are proposals, not claims of human calibration.

```powershell
kitchen evaluate spec
kitchen evaluate spec --labels C:/work/spec-labels.json --live
```

Label JSON maps IDs such as `spec-acceptable` and `spec-flawed` to `acceptable` or `flawed`. Without human labels and explicit `--live`, no hosted model calls or quality measurements run. Evaluation stores missed problems, unnecessary findings, per-case findings, labels and rubric version locally. Add realistic project examples as you discover failures. Review effort is collected with station acceptance.

## Persistence, cancellation and recovery

### Station latency and bounded parallelism

Progress starts before approval refresh, source scans and context construction.
Every station run retains `metrics.json` beside its evidence: monotonic phase
durations, prompt-section byte counts, source file/byte counts, provider timings,
tool counts, input/output tokens split into uncached and cache input classes,
reported provider cost by call type, and product-analysis cache hits. Token
totals are marked partial when a provider call has no complete usage record.
Provider cache reads and writes have a separate completeness status; cached input
remains part of total input-token usage. Cache hits can lower input cost or
latency without lowering the reported token count.
Machine duration excludes time spent answering interactive
questions. `report` includes station timing; old runs show unavailable
metrics rather than inferred zeroes. Provider process records include start/end
timestamps and metrics, with timestamped event metadata in a separate
`<role>-timing-events.jsonl`; raw event logs remain unchanged. A startup event or
heartbeat is not an actionable answer.

Use `pnpm benchmark:qualify --token-efficiency` to select paired compact-context
cases for all eight stations. `--offline` checks the fixture and workflow gates;
`--live --config <pinned-role.json>` compares measured token use. A full
`kitchen.config.json` is also accepted and preserves station author assignments,
enabled reviewers, plan discovery, and specialists. Live token qualification
defaults to ten pairs per station and requires explicit provider/model pins for
every measured role. Add `--review-config <pinned-review-role.json>` to enable
that reviewer across stations as a shorter alternative to a full config. Use the
printed planned call count as `--max-calls`. The report keeps cache-read/write
telemetry separate from the 30% total-token reduction gate.

Starting a station run when its current candidate is already awaiting approval
prints the previous run's prompt bytes and provider usage before replacing that
candidate. The message is informational; intentional reruns remain available.

Intent receives focused product context. Later prompts include authoritative
documents once, compact station/check metadata and source diffs without repeating
feature documents or past file proposals. Providers still use fresh read-only
sessions. Source scans retain full mutation detection and identical fingerprints;
directory resolution is reused only inside one scan.

Dependency setup is cached under each worktree's `.kitchen/cache/setup`, keyed by
dependency/workspace contents, runtime, pnpm version, environment and setup
command. Successful installation markers must still match. Installs are
serialized; shared setup finishes before checks start. A stale install lock fails
with its exact path so an operator can inspect ownership before removing it.
Failed infrastructure never counts as behavioral RED.

`unit-tests`, `implementation`, and `verify` can run up to two checks at a time.
The example Vitest profiles use `"parallelSafe": true`. For another package,
use its own `cwd` and opt in when its commands have isolated outputs and
fixtures. Checks sharing a resolved working directory, fixture path, or
`resourceGroup` run serially with respect to each other. Use the same
`resourceGroup` for checks that share resources such as a local database or
output directory across packages. Browser, manual, and unopted-in profiles
run alone. The runner records results and evidence in manifest order and runs
the required checks again at verification.

Optional `"discovery": { "enabled": true }` in Kitchen configuration runs two
read-only agents at plan: implementation/conventions and tests/runtime readiness.
Their cited findings are source-verified, cached and reused downstream; one author
integrates them. They cannot write or replace independent review, executable
checks or any of the eight human approvals. This consumes additional model calls
and defaults to disabled until matched measurements establish a net improvement.

Enable read-only specialist analysis per station in `kitchen.config.json` or
`kitchen.config.local.json`:

```json
{
  "stations": {
    "spec": { "specialistsEnabled": true },
    "test-plan": { "specialistsEnabled": true },
    "verify": { "specialistsEnabled": true }
  }
}
```

Each enabled author pass makes two additional calls using that station's author
provider. Codex and Claude use up to two workers per station run. DeepSeek runs
one worker at a time and uses its discovery token budget. The author receives
the ordered results after the runner verifies the citations and source snapshot.
If either task fails, rerun the station after resolving the failure. An author
pass after human answers collects fresh findings. Verification still runs its
required checks before any independent review. Each station requires human
approval, and changing its opt-in invalidates its existing approval and any
dependent approvals.

Pilot parallel file proposals by assigning two groups of files for a feature.
Set `proposalGroups` under `unit-tests` and, when ready, `implementation` in
`kitchen.config.local.json` or `kitchen.config.json`:

```json
{
  "stations": {
    "unit-tests": {
      "proposalGroups": {
        "completion-notifications": [["src/send.test.ts"], ["src/preferences.test.ts"]]
      }
    },
    "implementation": {
      "proposalGroups": {
        "completion-notifications": [["src/send.ts"], ["src/preferences.ts"]]
      }
    }
  }
}
```

Each station requires two nonempty, disjoint groups. Assign every approved unit
test and minimal scaffold for `unit-tests`. For `implementation`, assign every
approved editable path, excluding accepted unit tests, feature documents, and
operator-prepared runtime files. Use exact repository-relative paths. Keep files
that must be designed together in the same group, including new interfaces and
their dependent tests. Omit the feature entry or set it to `false` to use the
single author. Changing the assignment requires renewed approval for that
station and its dependents.

Hosted workers draft concurrently and DeepSeek workers draft serially. The
runner joins proposals in group and assigned-file order, then validates and
applies one candidate. A question from either worker pauses the whole candidate
until both workers can draft with the answers. Tests still run against the pinned
baseline before the tests-first approval and against the joined implementation
before implementation approval. Each run retains separate worker evidence.

Use `pnpm benchmark:qualify` to list the paired station cases and their call
count. `--offline` exercises the disposable fixtures with deterministic
responses. `--live --config <pinned-role.json>` uses the named provider and
model on both arms and records active time, fixture quality checks, token usage,
and any provider-reported dollar cost. See the [qualification and rollback
guide](docs/design/station-qualification.md) for the matrix and rollout gates.

Reproduce the bounded hashing comparison without provider calls:

```powershell
pnpm exec tsx scripts/benchmark-hashing.ts --files 500 --iterations 3
pnpm exec tsx scripts/benchmark-intent.ts --baseline-ref HEAD --iterations 3 --offline
```

The benchmark scripts operate on this standalone repository. The intent comparison reads `src/prompts.ts` and `rubrics/intent.md` from the selected baseline commit.

The intent harness uses matched synthetic initial/resume inputs and records the
actual source guards. `--offline` measures context and local overhead without
model calls; omit both flags for a dry run. Explicit `--live` sends repository
context to the configured author in four fresh read-only calls per iteration,
retaining raw evidence and never applying proposals or recording approvals.
`--provider-timeout-ms` sets an equal cap for both modes (default 120000,
bounded by the configured provider timeout). Pin `--baseline-ref` to the original
commit when evaluating after the optimizations have been committed.

Initial 500-file comparisons measured 3.1–3.5 seconds before versus 0.6–0.7
seconds after, with identical hashes. A full 10,476-file comparison measured
89.81 seconds before versus 13.69 seconds after (6.56x), also with identical
hashes. Three matched offline initial/resume comparisons reduced prompt sizes
by 19.4%/21.1%; all twelve source guards matched. A historical unit-tests prompt rebuilt
against the same saved state shrank from 837,630 to 304,879 bytes (63.6%). These
are component measurements, not claims of end-to-end model latency improvement.
For end-to-end comparisons, hold model/source/answers fixed, separate initial
intent from answered resumes, exclude human wait, and compare three matched runs
plus a complete feature workflow. Keep discovery disabled unless total time
improves; targets are 50% lower median first actionable intent latency and 30%
lower total machine time.

A live sorting-workload comparison on 2026-10-15 completed three matched
initial/resume pairs (12 fresh Codex calls, same `gpt-6.1-sol` model, inherited
reasoning setting and source). Pair order alternated; resumed calls used the same
fixed question and operator answers. Median machine times, including source
guards before and after the provider, were:

| Intent workload | Original prompts | Focused prompts | Reduction |
| --- | --- | --- | --- |
| Initial useful response | 100.2 s | 54.9 s | 45.3% |
| Draft after fixed answers | 215.0 s | 84.0 s | 60.9% |
| Initial plus answered resume | 310.1 s | 143.9 s | 53.6% |

All 24 source guards matched; all six resumed documents passed schema and blocking
intent lint. Focused prompts made zero tool calls versus 114 across baseline
calls. Both arms used the current source guards and provider adapter, so this
isolates intent prompt/context changes, not the complete original/current
runner. The 50% initial-response target was narrowly missed; the full
eight-station 30% target remains unmeasured. Existing sorting code was present in
the shared checkout. No implementation, approvals or publication occurred in
this live benchmark. Discovery remains disabled because its net benefit has not
been measured.

Raw evidence and computed assessment are retained locally under
`.kitchen/benchmarks/22a75762-635b-44d4-bb44-cf6f4b383a98/assessment.json`.
The earlier 120-second pilot is excluded: baseline resume timed out, and one
pre-provider source scan took 176 seconds. The main run used an equal 300-second
cap throughout, with source scans of 2.46–4.85 seconds. Investigate that startup
outlier separately before attributing it to a cache or filesystem cause.

`.kitchen/features/<feature>/` contains atomic JSON state, approvals, conversations, raw transcripts, evidence, publication preview/body and per-run IDs. Worktrees are in `.kitchen/worktrees/`; detached RED baselines are retained in `.kitchen/baselines/` for diagnosis. Everything under `.kitchen/` is ignored.

Ctrl+C cancels owned provider/check subprocess trees. Finite timeouts prevent unattended hangs. Per-feature process locks reject concurrent mutations; the next command recovers a dead process's running station as failed, requiring a rerun. Provider/schema failures remain inspectable and retryable. Raw local files are trusted operator storage, not an access-control boundary.

`run` prints provider/station progress to stderr, including Codex tool starts/results and a 15-second heartbeat. Its final JSON remains on stdout. Each provider directory under `runs/<run-id>/` gets `<role>-events.jsonl` (raw stdout) and `<role>-stderr.log`, appended during execution; `<role>-process.json` records the final result and any `failureReason`. Claude currently supplies a final JSON response, so its intermediate progress is the heartbeat.

Known Codex Windows sandbox setup failures stop the owned provider process promptly and mark the station failed as an infrastructure error. Ordinary tool failures remain available for agent recovery. When the error says `setup refresh had errors`, correlate the run's stderr timestamp with `%USERPROFILE%\.codex\.sandbox\sandbox.<date>.log` for the underlying Windows error. A successful model-only doctor probe does not verify sandbox tool execution.

Publication rechecks source, accepted tests, branch, local/remote base, every origin fetch/push destination and intended GitHub identity. It uses a body file and explicit repository/base/head. No force pushes. A remote/base reconciliation that changes the candidate requires renewed approvals and verification. Retrying after an unknown create result recovers an existing open PR before creating another.

## Validate the framework

Use the core lane while editing, then run the complete gate before accepting a
framework change:

```powershell
pnpm test:core
pnpm test:watch
pnpm test
pnpm check:types
pnpm lint
```

`test:core` runs deterministic contracts, configuration, token/retry accounting,
RAD failure fixtures and replay validation. `test:watch` watches that same lane.
Use `pnpm test:integration` for the remaining Git, CLI, worktree, process,
loopback and filesystem tests. New test files belong to integration until
explicitly classified in `test-lanes.ts`; `pnpm test` always includes both lanes.
Files run in at most two isolated workers; tests inside each file remain serial.
The workflow tests share fixture helpers, with separate approval, dialogue,
document, execution, preparation, publication and latency suites.

`pnpm test:preflight` checks loopback HTTP, directory symlinks, process-tree
termination and Git file transport. Integration and full runs execute that
preflight first and retain `.kitchen/test-runs/<id>/environment.json`. Missing
capabilities exit with code 2 before running tests; they never count as skipped
or passing tests. Git transport is restricted to local files for these tests.
On Node 26 the runner suppresses only `DEP0205` in child processes, preserving
other warnings. Run integration in an environment with the required capabilities.

### Replay a saved station

Capture from the main checkout's effective configuration root. Capture reads the
project and creates a new local evidence directory without calling a model:

```powershell
pnpm test:replay --capture <saved-role-directory> --project <main-checkout> --output <new-bundle>
pnpm test:replay --bundle <bundle> --output <new-offline-result>
```

The bundle contains eligible source files, hashes, the saved and rebuilt current
prompts, effective provider configuration and raw provider evidence. Keep it in
trusted local storage: it contains project source and prompts. The source is
captured now; it does not reconstruct a historical checkout. Saved check-profile
and acceptance-criterion inputs are extracted from the original prompt when
available, with fallback provenance recorded in the report. Offline replay
requires no access to the original project and makes no provider calls. Rejected
candidates exit with code 1 and retain their diagnostics.

For an explicit live experiment, select the saved or current prompt. Each run
gets a separate source copy, fresh provider session and new evidence directory:

```powershell
pnpm test:replay --bundle <bundle> --live --mode current --output <new-live-result>
```

Use `--config <json>` to compare another `providers.author` or `providers.review`
configuration for the captured role. Bundle hashes are verified before and after
replay, and source changes by a provider reject its candidate. No captured
approval is imported, and no candidate is applied to the original project.
Reports include prompt/configuration identities, duration, every provider attempt
and available token usage. Compare matching frozen bundles serially for local
inference, alternate baseline/candidate order, and separate cold/warm results.

`pnpm test:live` lists the explicit live qualification commands. Pass
`--live --config <pinned-config.json>` to run the existing paired token benchmark;
other benchmark flags such as `--cases`, `--iterations` and `--stop-on-failure`
are forwarded. Neither parser
success nor the token benchmark's source inspection establishes model quality.
Promote a prompt/model change only after independent requirement review,
seeded-defect detection and normal Kitchen baseline RED and candidate GREEN
execution. The live replay report always records `qualityQualified: false`.

The framework's own intent, spec, plan, test plan and verification record are in `docs/design/`.

Tests use temporary Git repositories, fake provider executables, fake GitHub writes and a local preview server. No paid hosted model calls or real PRs run in the test suite. Hosted availability checks run when you invoke `doctor`; live verifier calibration requires `evaluate --live`. Model quality remains to be calibrated by you.

Provider interfaces follow [Codex non-interactive execution](https://learn.chatgpt.com/docs/non-interactive-mode), [Codex configuration](https://learn.chatgpt.com/docs/config-file/config-reference), [Claude headless execution](https://code.claude.com/docs/en/headless) and [Claude CLI flags](https://code.claude.com/docs/en/cli-reference). Adapters use fresh read-only sessions, disable user hooks/plugins/MCP integrations, and use configured models or inherited CLI defaults. Machine-managed provider policy remains trusted infrastructure.
