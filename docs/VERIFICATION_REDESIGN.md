# Verification redesign

**Locked implementation baseline.** Implement 0.1, 0.2 (Option A), 0.3 / 7, 3, 8 (measure first), 4, 5, 1 and 2. Defer 6 and 9. Keep all work local.

The goal is to reject bad changes cheaply, give reviewers a usable draft, and
qualify every ready revision across Windows, Linux and macOS. Preserve real
process, filesystem, Git and concurrency coverage. A faster partial check must
never be presented as comprehensive verification.

## Scope

Keep all three OS families, portable checks and standard runners (0.4 and 0.5). No branch protection changes. Keep the ordinary inventory and every stress repetition. No new skips, reduced globs, removed assertions or simulated substitutes for subprocesses, Git, worktrees, file I/O or IPC. Replace fixed holds only with evidence-based, short polling and generous bounded timeouts. Record baseline timings before fixture or scheduler changes. Every newly concurrent test set needs isolated ports, temporary paths and mutable state, plus three to five consecutive clean local passes without locks or leaks.

## Baseline and success measures

Reference the design against PR #87 at `6f8f0cd`. Its local stress selector
already uses the seven registered files. The four-file fixture patch
`cf8ed7e` is separate and excluded from that baseline. Recheck the inventory
against the eventual implementation base. Counts below describe observations,
never fixed quotas for future tests.

| Observation | Implication |
| --- | --- |
| Six successful broad Actions runs had a median duration of 68m07s. A representative run spent 23m08s in commit, 15m59s in integration and 27m48s in stress, including queues. | Measure time until the last required result and total runner time separately. |
| The workflow caps integration at four concurrent jobs. Thirty jobs consumed 3,697 runner-seconds in 959 elapsed seconds. | The limit is configured. Available account capacity remains unknown. Reordering alone has little headroom at four slots. |
| Ordinary local Windows verification took 83m21s before fixture changes. Native took 40m19s in that run and 34m07s in a later run. | The corrected end-to-end local duration remains unmeasured. Do not count the old repeated full suite as new savings. |
| The later local native run and hosted PR run matched all 495 test names and outcomes, including 22 skips. Hosted native took 18m27s. | Measure the platform difference before redesigning process queries. |
| The repository is public and uses standard runners. The audited 30 days had 147 PR and 35 main runs, including 12 draft runs on four PRs. | Optimise latency and runner availability. Direct compute savings at current pricing are zero. |

Initial targets are a draft preflight under two minutes on a warm hosted
runner, commit checks below ten minutes per OS, and a median broad workflow
below 50 minutes. Report misses. Do not relax assertions, timeouts or coverage
to meet them. Establish a new local baseline before promising a local duration.

## 1. Trigger and preflight contract (0.1)

Keep [test.yml](../.github/workflows/test.yml) as the event entrypoint. Retain
read-only permissions, pinned actions, existing security scan ranges and
full-history access where the planner or security job requires it. Do not run
untrusted PR code in a privileged review context.

| Event | Required work after successful preflight | Result |
| --- | --- | --- |
| PR opened, synchronised or reopened while draft, or converted to draft | None. Cancel obsolete qualification for this PR. | `Draft preflight` |
| PR marked ready, opened ready, reopened ready or synchronised while ready | All three OS commit sets, selected integration and required stress | `CI` for main, `Branch qualification` for other targets |
| PR edited to change the base branch | Replan from the new base, even with unchanged head. Apply the draft or ready row above. | Name for the new target and readiness |
| PR edited only to change metadata such as title or body | No preflight or qualification. Leave any active qualification running. | `Metadata edit` only |
| Push to main | Same qualification policy, using the existing successful-main baseline rules | `CI` |
| Feature branch push without PR, schedule | No new workflow | None |
| Published release or manual full | All registered groups at ordinary repetitions on every OS | Release or manual result |
| Manual fast | Existing three-OS commit coverage | Manual result |
| Manual stress | Registered stress files at full counts on every OS | Manual result |

Explicitly subscribe to `opened`, `synchronize`, `reopened`,
`ready_for_review`, `converted_to_draft` and `edited`. Classify a base edit
from the event's `changes.base` before evaluating workflow concurrency. If
the changes payload is ambiguous, replan conservatively. Do not treat a push
to the base branch as a PR retarget.

Use one cancellation group per PR for qualification, draft preflight and
retargets, including readiness changes. Route metadata-only edits to a
separate group keyed by run ID with cancellation disabled. A job-level skip
alone would still let such an edit supersede real work. Main, release and
manual runs remain independent.
Manual checks must not supply merge approval. Keep an explicit manual full or
stress run available for a draft branch. No changes to Cubic, Kody or other
review integrations. Verify their actual draft settings separately.

**Preflight barrier.** Run the inventory and change planner, typecheck, lint,
release/privacy scan, existing security checks and a small named set of
deterministic tests on Linux. Run independent checks concurrently. Select the
quick subset from measured cases covering inventory validation, selection,
gate failure semantics and CLI argument validation. Review its manifest and
duration before enabling it. No worker farm, full native group, acceptance
drills, or complete commit suite in preflight. Every quick test keeps its
ordinary suite membership. Preserve security and lint even if the target is
missed. Expose the first failure immediately. No expensive job becomes
eligible until **every** required preflight check succeeds.

Keep the existing affected-file graph, both sides of renames, deletion handling
and conservative fallbacks. A valid plan with an unavailable or non-ancestor
base requires all integration and stress at qualification. A critical lifecycle
change does likewise. Shared and unknown inputs broaden integration under the
existing rules. An invalid inventory or unreadable plan fails preflight.
No workflow-level path exclusions. Documentation changes still get a plan.

## 2. Protected check and evidence contract (0.2)

Main currently requires the strict GitHub Actions check named `CI`. Preserve
its name, source and protection settings. The current gate in
[ci-run.mjs](../orch/tools/ci-run.mjs) checks job results. The new gate must
also verify the completeness of selected OS and group results.

### Check identity and cancellation

Keep one lightweight evaluator in the caller workflow, outside the reusable
OS jobs. Derive its displayed name from event fields alone, even if the plan
fails. Reserve the exact protected name `CI` for these two routes.

- A `push` with `github.ref == 'refs/heads/main'`.
- A qualifying `pull_request` action targeting `main` with an explicitly
  false draft flag. Exclude metadata-only edits before testing this route.

Use the other names in section 1 and distinct names for manual and release
results. No other job may publish `CI`. A draft can show an expected merge
check. Never emit a skipped, neutral or successful `CI` for draft preflight.
Do not rely on the absence of earlier checks with that name.

Keep job-level `if: always()` so upstream failures reach the evaluator.
Do not use job-level `if: !cancelled()` to bypass it. Skipping the protected
job can satisfy protection. A running evaluator can survive cancellation.
Reject cancellation and supersession explicitly before accepting evidence
and again before returning success. Bound the evaluator's runtime. No
unconditional success or cleanup step may override a failure. Check the live
PR head, target, base SHA and draft state against the event before acceptance.
An unavailable freshness check cannot authorise success. Test cancellation
while queued, during a shard and during final evaluation. Do not assume
that a cancelled workflow forces a particular check conclusion.

### Fresh qualification on readiness

Every ready transition requests a fresh required `CI` run under standard branch protection, even after green → draft → ready at the same SHA. Never reuse an earlier green result or its evidence. Drafts publish only preflight feedback. Validate on GitHub that ready events create new checks, cancellation and failure cannot produce success, and only the current attempt contributes evidence. Standard protection controls merge eligibility. Actions cannot guarantee atomic revocation before a webhook is delivered.

### Revision and attempt provenance

Capture the event's immutable `github.sha` as `tested_sha` in preflight.
For PRs record the head SHA, base ref and base SHA separately from the test
merge SHA. Pin every checkout to that event SHA and compare
`git rev-parse HEAD` with it before executing or accepting results. Pass
`tested_sha` to reusable jobs and verify it against the caller event. Never
resolve a moving merge ref independently. A rerun retains the original event
SHA. If the base moves, require a new event against current inputs.

The evaluator must compare expected work to actual work. Derive expectations
from the event, validated policy and plan, independently of the executor's
reported successes. Include the tested Git revision, PR head and base when
applicable, plan digest, workflow run and attempt, OS, group, shard, file
inventory, repetition mode, counts, exit code and elapsed time. Keep PR head
and tested merge revision distinct. Preserve per-group reports in consolidated
jobs. Do not rely on the last output from a matrix job. Use uniquely named
per-shard results and validate their union against the plan and job outcomes.
Use immutable artifact names such as
`evidence-<run_id>-<run_attempt>-<os>-<phase>-<group>-<shard>`.
Include the phase because ordinary and stress execution may cover the same
file. Download only the current run and attempt, verify the embedded identity,
and reject missing or conflicting reports. A partial rerun that lacks a
complete current-attempt set must fail with instructions to rerun the entire
workflow. Do not overwrite or merge evidence across attempts.

| Situation | Mandatory outcome |
| --- | --- |
| Draft passes or fails preflight | Report that outcome under the draft name. Zero heavy jobs. No merge approval. |
| Title or body edit while qualifying | No new `CI`, no cancellation, and the original qualification can complete. |
| Retarget to main with an unchanged head | Recompute selection. No green result from a different target counts. |
| Full rerun or failed-jobs-only rerun | Full rerun writes separate artifacts. Incomplete partial attempt cannot pass. |
| Ready preflight fails or planner is missing | No heavy jobs. Protected result fails. |
| Ready plan legitimately selects no integration or stress | Commit remains required on every OS. Only explicitly unselected work may be absent. |
| One OS fails, times out, is cancelled, or lacks required results | No successful protected result, even if other OS jobs pass. |
| Empty test execution, unexpected skip, duplicate file, unknown shard, missing report, wrong SHA, or incorrect repetition mode | Fail with the relevant OS and missing or mismatched evidence. Account for existing legitimate platform skips. |
| New push, draft conversion or superseded run | Cancel obsolete work. Never reuse its completion as evidence for the new event. |

Review references include GitHub's [required check resolution](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks),
[PR event types](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request),
[workflow cancellation](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-cancellation),
[rerun semantics](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs)
and [artifact immutability](https://github.com/actions/upload-artifact/blob/v4.6.2/README.md).

## 3. Per-OS scheduling and short jobs (3, 7 / 0.3)

Today integration waits for the entire commit matrix and stress waits for all
integration. A dependency on a matrix job ID cannot pick a matching child.
Use a caller matrix over Windows, Ubuntu and macOS invoking one reusable
workflow per OS. Pass validated OS and selection data. Within each invocation,
use ordinary job dependencies to express the following graph.

```text
Preflight succeeds
  ├─ Windows commit ─┬─ Windows selected integration
  │                  └─ Windows required stress
  ├─ Linux commit ───┬─ Linux selected integration
  │                  └─ Linux required stress
  └─ macOS commit ───┬─ macOS selected integration
                     └─ macOS required stress
All required results ── protected CI evaluator
```

Retain per-OS typechecking and release scanning during qualification. Each
downstream job uses a fresh checkout of the same tested revision. A failed OS
commit blocks its descendants and fails qualification. Other OS legs can
finish for diagnosis. Stress must run when selected even if the integration
list is empty. Keep independent failure reporting and PR supersession.

**Capacity experiment.** The current `max-parallel: 4` applies to one
integration matrix. Copying it into each OS workflow permits twelve integration
jobs plus stress and other jobs. Measure available capacity and shared queues
first. Replay observed job durations at four, six and eight integration slots.
Use a per-OS pilot capped at two integration
jobs per OS, at most six integration jobs and three stress jobs concurrently
after commits. This is an experiment, not a global quota. If capacity is
insufficient, lower or stagger the pilot. Compare qualifying latency, queue
time, runner-seconds, time to first failure and work consumed on failed PRs.
The earlier four-slot simulation is a hypothesis, not guaranteed savings.

**Consolidation.** Keep separate commits for scheduling and bundling. Compare separate jobs
against balanced bundles of adoption, usage, adapters, MCP, guard and evaluation
per OS. Include only selected groups. Keep review, workflow, setup and cleanup
independently schedulable initially. Keep each group's process boundary,
timeout, output and result. Run remaining selected groups after a group fails
unless superseded. Fail the bundle on any failure. Retain separate jobs if
bundling increases the critical path or hides diagnostics.

## 4. Local coordinator (1) and deferred command tiers (9)

Use one validated inventory and one stage executor for local and hosted work.
Update platform metadata to cover all three OS families. Keep the direct
setup and usage commands compatible and test their file lists against policy.
Print the exact base, head, dirty state, selection reasons, stages, stress
files, concurrency and estimated cost before a long run. Include tracked and
non-ignored untracked changes locally. Preserve the plan-only option.

| Interface | Contract |
| --- | --- |
| Follow-up 9 only — `npm run check` | Fast local static checks, planner validation and quick tests. Clearly report any hosted-only security checks. |
| `npm test` | Existing commit groups, including native. Correct the README description. |
| `npm run verify` | Typecheck, lint, release scan, commit, affected integration and required registered stress. Never silently narrow the existing command. |
| `npm run gate` | Preserve standalone pre-push checks and available local security scanners. |
| `npm run verify -- --delivery` | Union of verify and gate requirements in one invocation. Execute identical stages once and report unavailable optional scanners. |
| `npm run test:full` / `npm run test:stress` | Preserve ordinary all-group and registered full-repetition modes respectively. |
| Follow-up 9 only — `npm run qualify` | Explicit local comprehensive run with static checks, every ordinary group and all registered stress repetitions. |

Reuse successful work only within the same invocation, against the same
source and configuration. Bind the plan to file content including dirty inputs,
policy, lockfile, installed tool versions, relevant configuration, platform,
flags and repetition mode. Invalidate on changes. A previous process's log
is never a cache hit. A single ordinary repetition never satisfies stress.
Report failed, stopped, cancelled and incomplete runs without promoting them
to a higher level. Local completion cannot replace the hosted gate.

## 5. Windows benchmark and teardown (8)

Run the same bounded diagnostic harness locally and on hosted Windows before
changing process handling. Use an explicit opt-in diagnostic invocation,
never a scheduled suite. Record revision, OS build, CPU and available memory,
runtime and package manager versions, Git, PowerShell, dependency state,
storage class, worker count and relevant flags. Avoid private paths, secrets,
raw environment dumps and unrelated process details.

The earlier probes found warm local PowerShell startup around 278 ms versus
126 ms hosted. A process query including startup took about 0.90 s locally
versus 0.29 s hosted. The Node patch versions differed. These observations
justify measurement. They do not establish Defender as the cause.

1. Match source, Node patch, dependencies, test flags and serial execution.
   Record any mismatch. Separate the first invocation from warm samples.
2. Measure an empty Node child, a Git version query, an empty PowerShell
   child, and the production-equivalent filtered CIM query for an owned
   process. Capture 20 warm samples each. Report median, p95, maximum,
   timeouts and failed probes. Never silently discard slow samples.
3. Measure ten independent miniature fixtures covering Git initialisation,
   baseline commit, worktree creation and removal, SQLite open and migration,
   worker launch, status, identity checks, cancellation and cleanup. Time
   each component separately. Record retry counts, lock errors and survivors.
4. Compare the same representative dispatch, Git, keeper and monitor cases
   on both hosts. Distinguish startup, setup, test body, polling and teardown.
   Reconcile per-case data with phase wall time. Avoid summing nested tests
   or overlapping durations. Estimate attribution from measured call counts.
5. Use paired before/after runs for material changes. Preserve original failure
   evidence. No Defender exclusions, host configuration changes, privileged
   production probes or blanket process termination. An unavailable probe
   is a reported measurement gap.

Investigate redundant teardown queries only after attribution. A terminal
record alone cannot prove every helper exited. Preserve creation-time checks,
PID-reuse protection, uncertain identity handling and recovery evidence.
Require no new leaks, unrelated process changes or cleanup warnings.

## 6. Test execution changes (2, 4, 5, 6)

| Item | Proposed change | Required coverage proof |
| --- | --- | --- |
| 2. Synchronisation | Review parked `cf8ed7e` separately. Extend release signals to worker holds where elapsed time is incidental. | Verify worker birth and relevant state before release, bounded failure cleanup, all guard cases through real stdin and exit status, full monitor polls before negative assertions, and independent receipt copies. |
| 4. Native partitioning | Classify the 34 native files by mutable resources. Start with exclusive lifecycle, isolated Foreman, isolated Git, private services and platform-specific fixtures. Default unknowns to serial. | Inventory lane IDs, state roots, ports, environment, databases, Git config and helper paths. Prove isolation before allowing two independent files locally. Keep process isolation and a serial fallback. Compare serial, reversed and concurrent runs. |
| 5. Fixture construction | Profile dispatch first. Trial immutable Git seeds and verified prerequisites only where construction is incidental. | Independent writable checkout, refs, index, object mutations, database and worktrees. Preserve fresh init, migration, CLI, failure, tampering and drill determinism tests. Prove no cross-test state or order dependence. |
| Follow-up 6 only. Stress | Keep the registered seven files and every scenario's existing repetition count. Trial isolated families on separate runners after scheduling is stable. Evaluate a worker barrier for monitor interruption. | Preserve active work across the kill, all output events, final artifacts, read-only status, reattachment and matching verdicts. Retain timed workload if pacing is part of the tested property. Keep keeper observations at 2s and 10s, cancellation offsets, admission contention and frozen-holder tests. |

No blanket increase to test-file concurrency, arbitrary timeout inflation, reduced repetitions,
retry-until-green policy, removed assertions or replacement of genuine
integration with mocks. Record file and case identities, pass/fail/skip/cancel
counts and actual repetitions for each OS. Explicitly exercise negative
fixtures that the original suite detects. Treat any unexplained difference
as a blocker to promoting that change.

## 7. Acceptance and follow-up

Run static and policy checks, then compare the same benchmark commands before and after. Record wall time, executed counts, skips, failure and cleanup evidence, and repeat-run pass rates. Separate local observations from hosted validation still needed. Keep logical commits independently reversible. Do not publish changes.

Defer item 6 (stress scheduling and pacing changes) and item 9 (new quick and qualification commands). No automatic retries to hide failures.
