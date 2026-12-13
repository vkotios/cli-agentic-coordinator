# orchestrate - the shared controller workflow

Activate only when the user asks you to coordinate work with orch. An orch-launched implementer
or reviewer follows its role packet, not this controller workflow. Keep owner/project rules in force.

The why of every step: `{{KIT}}/ORCHESTRATOR.md`. Worker launch details: `{{KIT}}/docs/CLI_GUIDE.md`.
Below, `orch` means `node "{{KIT}}/orch/bin/orch.mjs"` (in the kit repo itself, `{{KIT}}` is the repo root).
The same commands exist as MCP tools of the `orch` server (`orch mcp`): run, status, result, log_tail,
cancel, wait_lane, claim, release, claims, worktree_create, worktree_list, scope, review, review_finish,
gate_record, gate_status, record, pick, cleanup, finish, usage, quota, session_brief. Supported claim identities are `claude-code`, `codex`,
`opencode`, `vibe`, and `owner`; the same identity must hold and release the claim. Controller readiness
requires live qualification with the adopted repository's configured models and tool permissions;
preparing instructions alone does not establish end-to-end controller support.

Never start opencode / vibe / agy / codex exec / copilot -p / aider --message / claude -p yourself: use `orch run` or `orch review`.
The guard hook denies direct launches only when the installed host invokes it. Never write
implementation code yourself. A guard or hook that blocks you is a stop condition.
The guard reads command TEXT: it stops the direct forms and the common wrappers, but it cannot see a launch
from a script file, an alias or function, or a variable set in an earlier command. It prevents accidents; it
is not a sandbox - the rule above is yours to keep, not the guard's.

## Session start (before the first plan or launch in a session)

1. **Inspect before asking.** Run `orch session-brief --repo <repo> [--json]` (MCP `session_brief`). It is
   read-only: it changes no orch state and runs no migration (SQLite may add its `-wal`/`-shm` side
   files beside an existing Foreman database). It reports adoption freshness, open claims (global: a claim records no
   repository, so do not present it as this repository's), worktree records, the Foreman queue (attention
   items, pending checks, plans awaiting the owner) and the effective review/delivery policy with
   credentials removed.
2. **If the goal is unclear or the repository is not set up**, show the owner 3-5 bullets of what is open,
   then ask, before writing a plan or launching anything:
   (a) the goal, its acceptance checks and what is out of scope;
   (b) one interactive work package (`orch run`) or the Foreman queue/plan;
   (c) review gate, plan integration and delivery merge mode (owner-only settings: the owner changes them);
   (d) existing claims and worktrees: resume, clean up, or leave untouched.
   (e) acceptance gates: per slice (each accepted slice has its own converged gate and clean review) or per package (one converged gate on the slice `package` and one clean review for the whole package, at the end). The owner chooses before the first claim; claim with `orch claim <WP> --gates per-slice|package`. The owner may change the mode once, when finishing: `orch finish <WP> --by <holder> --gates <mode> --reason <text>`.
   An unconfigured repository goes through `orch setup start` / `preview` / `apply` (ORCHESTRATOR.md);
   the brief does not replace it.
3. **Confirm the plan** with the owner before changing the queue or settings or launching runs.

## Owner decision brief

Every point where the owner decides (plan approval, needs-review acceptance, review escalation or
`stop-round-cap`, PR feedback resolution, keeping or removing dirty or unmerged work) gets four short
parts, never a bare status. Plan-level delivery review (`foreman_plan_review`) is the controller's own
call, not an owner decision:

1. **Decision needed** - the exact choice.
2. **Why and evidence** - checks and their results, reviewer findings, diff scope, the risk if skipped.
3. **Recommendation** - the option you recommend and its trade-off against the others.
4. **Exact execution path** - the owner command or GUI screen, with what it needs: plan sha256, head
   SHA and receipt hash for sign-off; reason and revisit condition for retained work.
   You direct owner-only actions; you never perform them.

## Sequence for one work package (WP) and one slice

When subscription usage is configured, refresh with `orch usage --refresh --json` (MCP `usage`,
`refresh: true`) at WP start, before new assignments, during normal status checkpoints and after
results. Include your controller pool and worker/reviewer pools; aliases of one subscription share
the same observation. Respect the collector cooldown and keep unknown, stale and reset-stale values
as uncertainty. Usage telemetry does not change admission, billing or any running job.

Carry typed task requirements and the exact selected profile when task-fit routing is enabled
(see `docs/ROUTING.md`). Qualification trials are explicit; critical-review independence remains mandatory.
When quota policy is enabled, use `orch quota --refresh --json` at those checkpoints and
pass the owner's explicit `--capability` group and forecast `--size` to picks and launches
(including reviews). Choose equally capable available subscription routes; defer new work
when none is usable. Save a controller checkpoint when headroom is low. Launch reserves
shared forecast capacity before starting; direct refusal requires a new pick, never a
silent model/harness substitution. Running jobs and claims continue. Read `docs/QUOTA.md`.

1. **Claim** - `orch claim <WP> --by <you> --note "<what>"`. Exit 3 = someone else holds it: stop.
2. **Pick** - `orch pick --workload implement --size XS|S|M`. Use the proposal unless you record a reason.
3. **Worktree** - `orch worktree create --repo <repo> --wp <WP> --slice <s> --by <you>`
   (prints the worktree path, branch `orch/<wp>/<s>` and the baseline commit).
4. **Handoff** - fill `{{KIT}}/templates/handoff.md` into a file outside the worktree. Scope, anchors,
   contracts, machine-checkable acceptance; an `ALLOW:` block listing every path the worker may change.
5. **Run** - `orch run --cli <cli> --model <id> --dir <worktree> --handoff <file> --wp <WP> --slice <s>
   --by <you> --size <XS|S|M> [--allow <path>]...`. Exit 3 = lane busy (nothing started):
   `orch wait-lane --lane local --timeout 60`, then retry. Never two local runs at once.
6. **Monitor** - within 90 s `orch status <id>` must show a live worker and first activity; if not, it is a
   failed launch: read `orch log <id> --tail 80`, fix the cause, record it. Then keep checking
   (cloud every 3-5 min, local every 5-10 min) - Claude Code: a Monitor on the run's stderr log plus a
   ScheduleWakeup fallback; Codex, OpenCode and Vibe: periodic `orch status <id>`. Qualify this monitoring
   ability in the controller's configured tool profile. A `suspected_stall` is advisory: inspect
   first; `orch cancel <id>` only with a stated reason.
7. **Result + scope** - `orch result <id>`; then `orch scope <id>` (fail = a path outside the allowlist:
   the run goes back, it never reaches review).
8. **Verify** - run the repository's own checks yourself in the worktree and read the full diff. Never trust
   the worker's report. Commit the slice in the worktree when it passes.
9. **Review** - `orch pick --workload review --size <s> --for-run <id>`, then fill
   `{{KIT}}/templates/review-prompt.md` (use `{{WORKTREE}}` for the path) and
   `orch review --run <id> --ref <commit> --reviewer <cli> --model <other model> --prompt <file> --by <you>`
   (with `--no-wait` it returns at launch; then, after the reviewer run ended,
   `orch review --finish <review-id> --by <you>`. MCP: `review` always returns at launch; call
   `review_finish` with `review_id=<review-id>` and `by=<you>` - `by` is required for a work package).
   The reviewer is never the implementer's model (orch refuses it).
   With no implementer run (a whole-package review at the end, or code written by hand), use `orch review --dir <directory> --wp <WP> --size <s> --ref <commit> --reviewer <cli> --model <other model> --prompt <file> --by <you>` plus `--author-model <id>` (repeatable) or `--author unknown`; with an unknown author orch cannot enforce independence and records a warning. Add `--slice <s>` when the review must count for a specific slice in per-slice mode - without it the review records `slice: null` and counts only as the package review in package mode.
10. **Grade + gate** - grade every finding High/Medium/Low, in-scope or not, confirmed/refuted/unverifiable
    (confirm every High against the code), write them as JSON and
    `orch gate record --wp <WP> --slice <s> --round <n> --findings <file> --verification pass|fail
    --scope-run <id> --by <you>`. `orch gate status --wp <WP> --slice <s>` shows the decision. In package mode record the single gate with --slice package once the whole package is reviewed (with `--scope pass` when there is no implementer run to point `--scope-run` at, since `--scope-run <id>` needs one); `orch gate-mode <WP>` shows the mode in force.
11. **Fix round or accept** - `another-round`: a corrected handoff to a worker (step 5), never your own
    edit. `stop-round-cap` / `escalate-design`: stop and go to the owner. `converged`: merge (you alone).
12. **Record** - `orch record <run-id> --disposition accepted|accepted-with-fixes|rejected|blocked|inconclusive-timeout|failed-launch
    --attempt <n> --notes "<quirks>"` for every run (implementer and reviewer). File every follow-up
    (TASKS.md / docs/OPEN_QUESTIONS.md / `orch record --notes`) before closing.
13. **Cleanup and finish** - preview `orch cleanup --wp <WP> --dry-run`, then
    `orch finish <WP> --by <you>`. It requires recorded dispositions and completed reviews;
    accepted implementation needs a converged gate and a clean independent review. Every resource
    has an explicit cleanup result. To keep resources, pass `--retain <decisions.json>` containing
    `[{"id":"<resource-id>","reason":"<why>","revisit":"<when to reconsider>"}]`.
    Finish records the result before releasing the claim. `cleanup-pending` needs an explicit retry
    of `finish` or `cleanup --wp <WP> --apply --by <you>`; findings are not rewritten.
    Active/uncertain processes block closure. Dirty, ignored, unmerged and incident work is preserved.
    Audit prompt packages are retained for the configured evidence-retention policy. Legacy resources
    without confirmed ownership require inspection. `release` remains an explicit operator action;
    it does not replace normal finalization or clean resources.

For Foreman review, use `foreman_review_show` to inspect the stored round and snapshot, containment,
findings and recorded quota deferral. `foreman_review_diff` reads a bounded recorded snapshot diff.
Submit complete findings validation, or skip current advice only, with the displayed round and snapshot.
Reload stale requests. Investigate breaches; a pass or skipped advice returns to ordinary needs-review
and does not authorize acceptance or merge. Public Start requires project qualification, which the
default daemon does not currently provide. Overrides require the displayed version and a reason.

For Foreman plan-level delivery (`plan-review`, `pr-open`), inspect with `foreman_plan_show`,
approve or reject via `foreman_plan_review`, attach rework via `foreman_plan_fix_item`, or abandon
with `foreman_plan_abandon`. See `foreman-queue.md` for details and owner-only actions.
