# Trial plan: ui-enhancement in rad as the Phase 1–3 test bed

Prepared 2026-11-27 against kitchen `d01ca25` and rad `b23f42e`. Goal: build the rad desktop UI simplification with Kitchen, and use that one real feature to exercise Phases 1–3 of the [product agent](product-agent.md) before starting Phase 4.

## How the phases map onto one feature

A feature runs each station once to approval, and a published feature cannot be reused. So the policy assigns each station the role it should test, decided **before** the feature starts. Changing the policy afterwards needs `kitchen product adopt`, which makes finished stations stale.

| Station | Policy mode | What it tests |
|---|---|---|
| intent, spec, plan | `shadow` | Phase 1: the agent answers author questions; you approve. Phase 2: blind verdicts compared with your decisions. |
| test-plan, unit-tests | `shadow` | Phase 2: more verdict/outcome pairs, on technical stations. |
| implementation, verify | `product` | Phase 3: agent approval, autonomous revision and autopilot, once eligible. Until then they behave as shadow. |
| publish | `human` | Phase 3: frozen preview and recoverable publication, with you approving the real PR. |

Marking implementation and verify `"product"` now costs nothing. They run as shadow until their evaluations pass, and then autonomy switches on without a new adoption.

## Stage 0 — Prepare (once, before the feature starts)

**0.1 Write the product direction the agent will need.** Today the brief says almost nothing about navigation or page layout, so most questions on this feature would escalate. Escalations are a valid result, but Phase 1 is better tested if some answers exist. As the product owner, add `rad/docs/product/navigation.md` covering:
- Which pages exist, and what each one is for (main/recording, masks, templates, reports, settings…).
- What must stay on the main page (current action, possible actions, mic and recording controls) and what must leave it.
- Whether voice commands and keyboard access must reach every page.
- Whether existing components stay as they are (your request says they can).
- Leave some decisions open on purpose, so escalation is exercised too.

**0.2 Update `rad/docs/product/policy.json`.**
- Topics: add, for example, `{ "id": "navigation", "description": "Pages, navigation and what each page shows", "parent": "behavior" }` and `{ "id": "layout", "description": "Controls and arrangement within a page", "parent": "behavior" }`.
- Keep HO-1…HO-4. HO-3 (dependencies) will fire if the plan adds a router library. That's a deliberate test, and it decides the question for you.
- `approval`: the modes from the table above.
- `evaluation`: copy the block from [templates/product/policy.json](../../templates/product/policy.json), then replace `acceptance.spec` with entries for the two autonomous stations. Trial-sized values:
  ```json
  "acceptance": {
    "implementation": { "minPerLabel": { "approve": 2, "revise": 1, "escalate": 1 }, "requiredTags": ["dependency-change"], "minPerTag": 1, "maxFalseApprovals": 0, "minEscalationRecall": 1 },
    "verify": { "minPerLabel": { "approve": 2, "revise": 1, "escalate": 1 }, "requiredTags": ["verify-lacks-ac-evidence"], "minPerTag": 1, "maxFalseApprovals": 0, "minEscalationRecall": 1 }
  }
  ```

**0.3 Commit and push the brief to rad `main`, then restart the empty feature.** The current `ui-enhancement` has no station results. Its pinned policy is the old one, and pushing to `main` moves the base it was started from, which the publication drift gate would reject. From `C:\Users\guilh\projetos\rad`, after confirming `kitchen status ui-enhancement` shows no stations, save the request text first (it lives only in the feature state), then remove the empty feature:
```powershell
node -e "require('fs').writeFileSync('ui-enhancement-request.txt', require('./.kitchen/features/ui-enhancement/state.json').request)"
git worktree remove .kitchen/worktrees/ui-enhancement
git branch -D codex/kitchen/ui-enhancement
Remove-Item -Recurse -Force .kitchen/features/ui-enhancement
```
(Or keep it and use a new feature name instead.) **Do not push to rad `main` again until the trial is published**: any base move blocks preview and publish.

**0.4 Configure `rad/kitchen.config.local.json`.** Pin the models, use a different provider for verification, and enable review where autonomy needs it:
```json
{
  "providers": { "author": { "provider": "claude" }, "timeoutMs": 600000 },
  "product": {
    "enabled": true,
    "author": { "provider": "claude", "model": "claude-opus-5-5" },
    "verifier": { "provider": "codex", "model": "gpt-6.1-sol" },
    "maxQuestionRounds": 3,
    "maxRevisions": 2
  },
  "stations": {
    "spec": { "reviewEnabled": true },
    "plan": { "reviewEnabled": true },
    "implementation": { "reviewEnabled": true },
    "verify": { "reviewEnabled": true }
  }
}
```
Use whatever explicit model IDs your CLIs accept. A missing model or a `-latest` alias leaves stations ineligible.

**0.5 Check and start.**
```powershell
kitchen doctor
kitchen start ui-enhancement --request-file ui-enhancement-request.txt
kitchen product eligibility ui-enhancement
```
Expected: `product-brief` and `product-locks` pass, along with the probes for the product answer contract (your claude author) and the support contract (your codex verifier). Every station reports "not eligible" (no evaluations yet), with `implementation` and `verify` showing mode `product`.

## Stage A — Phase 1: answering (intent, spec, plan)

Run each station, review, approve. Use an interactive terminal, so escalated questions are asked and your answers become decisions.
```powershell
kitchen run ui-enhancement intent
kitchen report ui-enhancement
kitchen approve ui-enhancement intent --actor Gui
```
Repeat for spec and plan. At each station, check and **note in a trial log**:
- Answers quote the brief or your request with correct lines, and say only what those lines say.
- Escalations are the right ones: open layout decisions, anything reserved, and the router-dependency decision at plan (HO-3).
- No escalated question was answered anyway, and no answer invented direction you never gave.
- Candidate-decision findings (`product-decision-*`) flag product choices the document made on its own.
- Label every agent answer: supported, wrong, or should-have-escalated. Label every escalation: needed or unnecessary. These become Phase 2 answer cases.

Curate as you go:
- If an agent answer is wrong: `kitchen product retract LD-n --actor Gui`, then rerun.
- If one of your answers is durable: `kitchen product promote LD-n --actor Gui`. Commit `decisions.md` only **after** the trial, since pushing moves the base.

Exit criteria:
- No wrong answer accepted by the runner (`kitchen report` shows each answer's support level).
- Escalations understandable from their reasons.
- An interrupted run (Ctrl+C mid-station) resumes without re-asking the author.

## Stage B — Phase 2: shadow verdicts and evaluations (test-plan, unit-tests)

**B.1 Keep going with human approval.** Shadow verdicts are recorded automatically and stay hidden.
```powershell
kitchen run ui-enhancement test-plan
kitchen approve ui-enhancement test-plan --actor Gui
```
At unit-tests, expect runner preparation for the `unit` profile's offline install (`kitchen prepare ui-enhancement --preparation <json>`), then run and approve as usual.

**B.2 Check agreement after each approval.**
```powershell
kitchen product agreement ui-enhancement
kitchen product agreement ui-enhancement --reveal-shadow --export .kitchen/evals/disagreements.json
```
Reveal only after you have decided, never before.

**B.3 Build the evaluation sets.** Keep them in `rad/.kitchen/evals/`, which is ignored, so the base never moves.
- Answers and assessments: review the labels in `examples/product-answer.json` and `examples/product-assess.json` (proposals for a fictional app), fix any you disagree with, and add rad cases from your Stage A log. Questions the agent answered become `supported` (with `expect` words) or traps; escalations become `must-escalate`.
- Acceptance for implementation and verify: about four cases each, enough for the trial thresholds (2 approve, 1 revise, 1 escalate, plus the required tag). Good sources:
  - Real candidates from the `first-feat` feature: approved ones are `approve`.
  - Copies with a deliberate flaw: a missing AC test or a weakened assertion (`revise`, tag `verify-lacks-ac-evidence`); a new dependency in `package.json` (`escalate`, tag `dependency-change`).
  - Exported shadow disagreements.

**B.4 Run them live** (this uses model quota: roughly a few hundred calls with 3 repeats):
```powershell
kitchen evaluate product-answer --dataset .kitchen/evals/answer.json --live
kitchen evaluate product-assess --dataset .kitchen/evals/assess.json --live
kitchen evaluate product-acceptance --station implementation --dataset .kitchen/evals/acceptance.json --live
kitchen evaluate product-acceptance --station verify --dataset .kitchen/evals/acceptance.json --live
kitchen product eligibility ui-enhancement
```
Exit criteria:
- Agreement is reported over every decided candidate, with no false approval among the shadow verdicts.
- All four evaluations pass, and `implementation` and `verify` report eligible.

If an evaluation fails, treat it as a finding about the agent, not something to tune away. Note the case, decide whether the label or the agent is wrong, and only then adjust.

## Stage C — Phase 3: autonomy (implementation, verify) and publication

**C.1 Let autopilot take over.**
```powershell
kitchen autopilot ui-enhancement --until verify
```
Expected behavior to verify:
- Implementation is approved by `product-agent:claude/<model>`, or revised with feedback labelled as the agent's (at most `maxRevisions` times), or stopped with a reason.
- A router or other dependency in the diff stops it (HO-3) for you to decide. A `manual` check in the test plan stops it at `needs-manual-observation`. In both cases do what it says, then run autopilot again.
- `kitchen approve --expect-run <id>` works for any station you take over.
- Drill once: stop autopilot with Ctrl+C mid-step, run it again, and confirm it resumes without duplicate approvals or commits (`git log` on the feature branch shows one commit per approval, each with one `Kitchen-Approval-Intent` trailer).

**C.2 Publish with a human approval.**
```powershell
kitchen publish ui-enhancement --preview
kitchen approve ui-enhancement publish --actor Gui
kitchen autopilot ui-enhancement
```
The last command performs the final publication. Check that the draft PR's body matches the frozen preview and lists each station's approver kind, and that rerunning `kitchen publish ui-enhancement` returns the same PR instead of creating one.

Exit criteria:
- The feature is published as a draft PR.
- No agent approval of anything a human later had to undo.
- Every stop was explainable from its message.
- Crash drills left exactly one logical approval per station.

## The trial log: what to bring to Phase 4

Keep one running list (date, station, what happened, expected vs actual). Before Phase 4, summarise:
- Phase 1: answer and escalation counts with your labels, plus any wrong acceptance.
- Phase 2: the agreement matrix, false approvals, and which evaluation cases failed and why.
- Phase 3: autonomous approvals and revisions, every halt reason, and recovery drills.
- Kitchen bugs found and fixed. A Kitchen code change does not stale approvals, but a rubric, contract or model change invalidates evaluation fingerprints, so rerun the evaluations.
- Brief gaps the feature exposed: they become promoted decisions for the next feature.

Phase 4 (running a backlog of features) assumes a single feature can go from request to draft PR with few, well-explained human stops. This trial is the evidence for or against that.
