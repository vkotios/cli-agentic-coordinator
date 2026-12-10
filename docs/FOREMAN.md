# The Foreman

The Foreman is a deterministic dispatcher inside orch. It holds a backlog of **work items** in SQLite, starts them one at a time through orch's own commands, watches them, runs their acceptance checks, and hands finished work to a person or a frontier session. There is no model inside it. By default it never commits, pushes, merges, or deletes (items stop at `needs-review` for manual acceptance). When opt-in plan delivery is enabled for a project, the Foreman integrates reviewed plan items onto `orch/plan/<plan-id>`, pushes only to that branch, opens a PR, polls allowlisted PR review feedback and CI, and merges only via the PR provider when `delivery.merge` is `auto` — never writing directly to the default branch.

State lives in `<state root>/foreman/foreman.db`. Run evidence stays in orch's run folders. One Foreman runs per state root (a bound pipe or socket, released by the operating system when the process ends).

## Quick start

```
orch foreman project add --id alpha --repo C:\path\to\repo
orch foreman project update alpha --setup '["npm","ci"]'   # optional: install dependencies in each fresh worktree ("Project setup command")
orch enqueue --file item.json            # or the `enqueue` MCP tool
orch foreman goal approve g1 --project alpha
orch foreman settings --defaultRoute "{\"cli\":\"opencode\",\"model\":\"igm-local/qwen3.8-flash-next-halogen-flash\"}"   # fallback for legacy items without `task`, and `preferredLocal` constraint for structured `task` items routed through `routingPolicy` / `ORCH_ROUTING_POLICY`
orch foreman start                        # runs until `orch foreman stop`
orch foreman status
```

## A work item

```json
{
  "project": "alpha",
  "title": "Add a parser test",
  "goal_ref": "g1",
  "handoff": "TASK: ...  (the worker's instructions, as in templates/handoff.md)",
  "allowlist": ["test/parser.test.mjs"],
  "acceptance": [{"kind": "command", "argv": ["node", "--test", "test/parser.test.mjs"]}],
  "task": {
    "version": 1, "type": "helper", "class": "C2", "size": "XS",
    "risk": "standard", "tools": [], "modalities": ["text"],
    "contextTokens": 8192, "capability": "coding"
  },
  "priority": "P2",
  "latency": "whenever",
  "depends_on": []
}
```

`enqueue` refuses an item with no acceptance check, and lists every problem at once. Acceptance kinds are `command` and `validator` (an argv array, never a shell string) and `rubric` (text only, for a person to judge). An item runs only when its `goal_ref` names an **approved** goal; goals are per project and `enqueue` proposes an unknown one.

## What happens to an item

Item states are `ready`, `blocked`, `running`, `verifying`, `reviewing`, `awaiting-validation`, `needs-review`, `integration-pending`, `integrated`, `parked`, `done`, and `archived`. Standalone items (or projects without `integratePlanItems`, `delivery.enabled`, and an entry in `delivery.projects`) follow:

`ready` -> `running` (claim, worktree, the project's setup command if it has one, `orch run`) -> `verifying` -> (`reviewing` / `awaiting-validation` ->) `needs-review`, or `parked` with a tag (`spec-ambiguous`, `flaky-test`, `timeout`, `scope-violation`, `capability-wall`, `needs-input`, `check-failed`, `setup-failed`, `review-breach`, `review-failed`, `review-unresolved`, `base-stale`, `operator`) and a reason, and end via `accept` -> `done`. When opt-in plan delivery is active for the item's project, reviewed items instead transition through `integration-pending` -> `integrated` on `orch/plan/<plan-id>` and become `done` when the PR merges (see [Plan integration and delivery](#plan-integration-and-delivery-off-by-default)).

When the worker has finished, in this order:

1. `orch scope` (tracked and untracked files against the allowlist). A violation parks the item **before anything is run**.
2. A purge of worker-created or worker-changed ignored caches matching `purgeIgnored`. The Foreman keeps byte-identical setup files, removes directories the purge emptied, and records the count, bytes and up to 50 paths in a `purged` event. A matching path that resolves outside the worktree is left in place and reported as a violation.
3. A check for **remaining git-ignored files** outside the allowlist. Unchanged setup files and root-level directories in `toleratedIgnored` pass this check. A violation parks the item before acceptance runs.
4. The acceptance commands, in the worktree, with a reduced environment (no keys or tokens), a time limit and a log cap. A bare program name is resolved through `PATH`, never the worktree.
5. All passed: `needs-review`. The worktree is kept and the claim released. **Reviewing, grading findings and merging stay with a person or a frontier session**: a deterministic daemon cannot grade, and nothing here merges.

Use `purgeIgnored` for caches that contain executable content, such as Python bytecode, and for build caches that acceptance should regenerate. Its defaults are `["__pycache/","node_modules/.vite/","tsconfig.tsbuildinfo"]`. A pattern ending in `/` matches a directory segment sequence at any depth. A file pattern matches the exact filename at any depth. View the current list with `orch foreman settings` or replace it with `orch foreman settings --purgeIgnored '<JSON array of strings>'`. Use `toleratedIgnored` for data-only caches such as `.pytest_cache/` that can stay in the worktree. Its entries apply at the root.

A failed run is never retried automatically (orch's rule: a second attempt needs a recorded change). Requeue with `orch foreman requeue <id>` after amending. After you merge a verified item yourself, record it with `orch foreman accept <id>` or the `foreman_accept` MCP tool.

For review audit, use `orch foreman review show <item> --json` or `foreman_review_show`. It shows recorded rounds, containment, reviewer identity source, findings and recorded quota deferral, without claim credentials. The quota display is audit evidence, not a fresh admission decision. Use `orch foreman review diff <item> --request '<JSON>'` or `foreman_review_diff` with `{"version":{"round":1,"snapshot":"<displayed SHA>"}}` to read the recorded snapshot diff. The read is bounded; unavailable diffs are refused, while oversized diffs return a truncated `--stat` preview (`truncated: true`). It never substitutes the current worktree.

For a findings validation, submit the complete displayed set with one-line reasons and the displayed round and snapshot using `orch foreman review validate <item> --request '<JSON>'` or `foreman_review_validate`. For advice only, `orch foreman review skip-advice <item> --request '<JSON>'` or `foreman_review_skip_advice` uses the same version shape. Reload after a stale response. Skipping advice returns the item to ordinary `needs-review`; it does not accept or merge it. Confirmed findings without a trusted correction decision are parked for human resolution. Containment breaches require investigation and are not bypassed by advice skip. The GUI exposes these review views and actions under item details.

Manual Start and Override Pass/Changes are exposed by the CLI, MCP and item panel. Start uses the displayed `{attempt,snapshot}` and currently returns `qualification-required`: the production daemon has no project qualification provider. Overrides use the displayed `{round,snapshot}` and a reason; Changes also requires a findings array and charges an attempt. Stale or unsafe requests are refused. Escalation uses the original run's qualified routing task; older runs without it park rather than choosing a client-provided route. No review action implies permission to merge or deploy.

New Foreman items require the structured routing `task` described in the routing documentation; task size, class and capability must agree with any corresponding item fields. Existing saved items retain legacy routing. `orch foreman project routing-rules <project> --rules '<JSON>'` records path rules with `pattern`, `minClass`, `cloud` and optional `minBand` (A–D, matching roster `capability_tier`); rules raise requirements and may require cloud. For tasks that do not require cloud or specify an item route, `defaultRoute` selects its exact profile and parks the item if that profile cannot meet the task rather than falling back to another local profile; the Foreman never loads or switches a gateway model. Verified critical scope is checked again before review. Qualified subscription routes still require the configured quota binding. Routing integration remains under verification; project review qualification is a separate rollout gate.

The GUI can record and promote project learnings only with password authentication; a passwordless local session is insufficient. CLI and MCP learning writes currently refuse requests because those entry points have no trusted operator proof; listing remains available. Superseded worktrees can be previewed and explicitly removed through the item panel or `orch foreman superseded list|cleanup`; current resource and claim protections still apply.

## Project setup command

A fresh worktree has no dependencies installed, so a worker (and the acceptance commands) cannot run the project's tests. A project can name one **setup command** that the Foreman runs once in each fresh worktree, after it is created and before the worker starts:

```
orch foreman project add --id alpha --repo C:\path\to\repo --setup '["npm","ci"]' [--setup-timeout 900]
orch foreman project update alpha --setup '["uv","sync"]' [--setup-timeout 1800]
orch foreman project update alpha --setup none          # clear it
orch foreman project list                                # shows it
```

- It is an **argv array** (never a shell string), at most 32 strings; the timeout is 1 to 3600 s (default 900). It applies to runs that start after the change. Setting it needs the command line: the web GUI shows it (Overview, Projects) but does not edit it, and the MCP tools do not set it. Like `enqueue` and acceptance commands, it runs with the Foreman's privileges (see Trust boundary).
- **Environment:** the acceptance environment (no keys or tokens) plus package-manager settings: `NPM_CONFIG_*`, `PIP_*`, `UV_*`, `PNPM_*`, `YARN_*`, `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `ALL_PROXY`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`, `NODE_EXTRA_CA_CERTS`, `XDG_CACHE_HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`. A variable whose name contains TOKEN, SECRET, PASSWORD, AUTH, KEY or CREDENTIAL is dropped even under those prefixes. A private registry's credentials belong in the tool's own user-level config (`.npmrc`, `pip.conf`). A proxy URL that embeds a password is passed as it is.
- **Limits:** the same output cap as acceptance, and its own timeout. The log is `<state root>/foreman/setup/<item>-a<attempt>.log`.
- **It may only create git-ignored files** (`node_modules`, `.venv`). Afterwards `git status` must show nothing changed or new; otherwise the item is parked, because orch's scope guard compares the worktree with its starting commit and would blame the worker. Add what setup creates to `.gitignore`.
- **What it created is baselined, not trusted.** After a successful setup the Foreman records every git-ignored file with its size and SHA-256 (at most 200,000 files and 4 GiB). At acceptance time those files are accepted only while unchanged: a new file or a changed one under `node_modules` is still a `scope-violation`, so a worker cannot hide code where `npm test` would run it. A symlink is recorded by its text and by a digest of what it resolves to, inside the worktree or not (a venv's `python` linked to a shared interpreter, or a link into a tolerated cache directory that the ignored-file check skips), following links nested inside a linked tree and cutting loops; a directory entry is recorded by a digest of its tree; a special file, or anything too big or with too many entries to hash (4 GiB and 20,000 entries per tree), makes setup fail rather than go unverified. A file whose size changed is reported without being read, and one hashing budget covers the whole check. The baseline is a file under `<state root>/foreman/setup/`; its SHA-256 is recorded in the Foreman's database when it is written and checked on every read, and a baseline that is missing or does not match is not used, which is the strict direction (every ignored file outside the allowlist is then a violation). A worker running as the same OS user could still rewrite the database itself; that is true of every decision the Foreman stores, not only this one.
- Both the setup baseline and the ignored-file check skip an ignored path reached through a symlink or Windows junction when it resolves to a non-ignored path inside the same worktree. For example, the scope check covers edits under `packages/pkg` even if Git also lists them through `node_modules/pkg`. A link into another ignored location or outside the worktree is still subject to the baseline and ignored-file check. Purging through a junction requires Git to list the actual file as ignored too.
- **A failure parks the item as `setup-failed`**, with the exit code, a timeout or a "could not run" message and the tail of the log in the reason. No worker is started, the claim is released and the worktree is kept. Fix the project's setup or the cause, then `orch foreman requeue <id>`.
- **Windows:** `npm` and `npx` work (they are started through node, because a `.cmd` file cannot be spawned without a shell). Another `.cmd` or `.bat` is refused with a message; name the program it wraps instead.

## Trust boundary

An item's `acceptance` argv runs with the Foreman's privileges on the machine, and `handoff` is the worker's prompt. Whoever can call `enqueue` (the MCP server, the CLI, the web GUI) can therefore run commands there, exactly like anyone who can call `orch run`. The gate is who has that access, plus goal approval. A project's setup command is the same kind of command and is set from the command line. `route.flags` (adapter flags that can loosen a worker's own sandbox) is accepted for the test adapter only. There is no per-item approval step; add one before exposing `enqueue` to anything less trusted than your own sessions.

**Git in a worker's worktree.** The worker can write the repository's git config, and git runs programs that config names (a clean filter during `git status`, `core.fsmonitor`, an external diff). Checking the config and then running git would leave a window between the two, so the Foreman's own git calls (the ignored-file check and the progress fingerprint) never read it: each call runs against a git directory the Foreman builds for that call, with its own config (no programs, plus a short list of plain values such as `core.filemode` and `core.autocrlf`, picked after validation from the system, the user's global and the repository's config, in git's order, so a CRLF checkout made under a global `autocrlf=true` is not reported as modified), the commit id read from the worktree's `HEAD`, the real object store through `alternates`, a copy of `info/exclude`, and the worktree's real index. With `GIT_DIR` set, git never opens the worktree's `.git` again, so a config change at any moment has no effect. Index, objects, `.gitignore` and `.gitattributes` stay worker-controlled but are data once no program is configured. If the worktree cannot be set up this way, the call fails and the item parks; it is never read as "nothing changed". Limits: LFS-style filters configured in the repository are not applied, so such files may show as modified in the fingerprint; orch's own scope-guard git calls (`orch scope`, review, cleanup) are not covered by this and still use the repository's config (see "Limits").

## Progress checks

For every finished run with an orch run ID, except lane-busy admissions, the Foreman records its outcome in the shared ledger. It retains the disposition and retries transient errors after the monitor finalizes the run, including after restart. A previous incomplete ledger marker without a row is never retried automatically: the Foreman records a `ledger-uncertain` event and continues the item transition. Launches without a run ID have no ledger row; unknown usage remains null.

When checks pass, the Foreman saves the reviewed worktree as a snapshot under `refs/orch/review/<item>/a<attempt>` without changing its branch or index. The tree includes allowlisted ignored files and excludes unchanged orch-written files. CLI and GUI acceptance require the current run's snapshot to match and the verified attempt and review evidence to remain current when completion is recorded; genuinely older items without a snapshot retain their previous acceptance behavior. Overlapping GUI cancellation requests for the same run receive a retryable conflict while the first request completes.

Every tick (60 s by default) each running item gets **tier-1 signals**: no activity (orch's `suspected_stall`), no change in the worktree for 15 min, the same step three times in a row, test failures repeating (a heuristic), or the size-class time budget passed (XS 15, S 30, M 60 min). A signal only **asks for a check**. Nothing is ever cancelled on a number.

A **tier-2 check** writes a packet (goal, acceptance, allowlist, signals, `git diff --stat`, the last 200 log lines) to `<state root>/foreman/checks/` and waits for a verdict from a frontier session or an executor:

```
orch foreman checks --status pending
orch foreman verdict <check-id> --verdict looping --reason "same edit five times" --by claude-code
```

`progressing` and `unsure` let the run continue (a second `unsure` notes that the next check should ask a different model family). `looping`, `off-track` and `blocked` cancel the run **with your verdict as the recorded reason** and park the item (`capability-wall`, `spec-ambiguous` or `scope-violation`, `needs-input`). At most four checks run per run; after that the next alarm parks the item. A person can ask for a check with `orch foreman check-now <item>`. Re-routing a looping item to a cloud worker is not automatic yet.

## Inference gateway events

Set the gateway URL and keep the control key in an environment variable (the key is never stored):

```
orch foreman settings --igmUrl http://gateway.example:9000        # key: $env:IGM_CONTROL_KEY
```

On each tick the Foreman reads `GET /api/admission/events` with a cursor. An operator abort or drop of a request from `orch/<run-id>` is recorded on the run and asks for an immediate check. It never cancels the run by itself. For the gateway to see the run id, give the opencode provider these headers (the worker environment carries `ORCH_RUN_ID`):

```jsonc
"options": { "headers": { "X-IGM-Priority": "batch", "X-Client-Name": "orch/{env:ORCH_RUN_ID}" } }
```

## Control-plane web GUI

```
$env:ORCH_GUI_PASSWORD = "a password of at least 12 characters"
orch gui set-password --env ORCH_GUI_PASSWORD
orch gui serve --host 0.0.0.0 --port 7842 --allowed-hosts myhost.lan     # the Foreman runs in the same process
orch gui serve --no-foreman                                              # GUI only (loopback)
```

`orch gui serve` refuses a non-loopback address until a password is set. Sign-in uses an HttpOnly, SameSite=Strict cookie, a per-session CSRF token on every change, Host and Origin checks, and a login rate limit; the page is plain HTTP, so keep it on a trusted LAN. The password is stored only as a scrypt hash in `<state root>/gui/auth.json`, and never goes on the command line.

Screens: **Overview** (Foreman state, **Plans** card with `#plan=<id>` deep-links, expandable plan details showing `planChecks`, item integrated SHAs, receipt/senior-review status, PR link, and feedback rounds, password-gated plan actions `Approve review`, `Reject review…`, `Resolve feedback…`, `Abandon…`, plus the **Plan integration & delivery** settings form for `integratePlanItems`, `delivery.*`, per-project enablement, and `merge: inherit | owner | auto`), **Queue** (items with `integration-pending` and `integrated` filters, `#item=<id>` deep-links, progress checks, and review audit/actions; manual `park`/`requeue`/`archive` actions are intentionally omitted in the GUI for `integration-pending`/`integrated` items), **Claims**, **Runs**, and **Worktrees**. Changes use the shared engine and are audited with the browser session. Review quota data reflects recorded deferrals, not live quota admission. Long operations such as finish and cleanup apply run as jobs.

## Plan integration and delivery (off by default)

Two switches must both hold before the Foreman integrates anything: the global `integratePlanItems` setting (off by default, settable via `orch foreman settings --integrate-plan-items true` or the GUI's Plan integration & delivery card) AND plan delivery enabled for the project (`delivery.enabled` true and the project listed in `delivery.projects`). In addition, entering `integration-pending` requires each item to have a finished, passing review (`review.enabled` true, the project listed in `review.projects`, and the project qualified; automatic review is off by default, so without a passing review completed items stop at `needs-review` even when both delivery switches are enabled). Creating a plan branch needs `delivery.url` (integration itself only moves local refs): the fetch pulls exactly that owner-configured URL with https/ssh only and credential helpers disabled, so a private HTTPS remote must be reachable without one. A fetch that fails transiently is retried; after five consecutive transient failures the item is parked `base-stale` instead of retrying forever.

On every tick the Foreman first recovers leftover seam scratch records (a crashed integration's worktree and claim) and reconciles every plan's `preparing` integrate delivery rows against the actual refs; neither starts a new seam, and both run even when paused or switched off. Only when unpaused and both switches hold does it start at most ONE seam per tick across all plans (oldest plan with `integration-pending` items first; the next plan waits for the next tick). Once an item is `integrated`, dependent items within the plan unblock and start their worktrees from the current `orch/plan/<plan-id>` tip rather than the default branch.

A seam takes its own claim on the item's work package, creates a scratch worktree at the assembled commit (the item's reviewed snapshot assembled onto the plan tip), runs the project's setup command, then the item's own acceptance checks followed by those of every overlapping already-integrated item, and cleans up after itself. A transient failure inside the seam (claim refused, setup or check could not run, cleanup failed) never parks the item: it stays `integration-pending` and a later tick retries it. That 'never parks' promise covers the seam only, not the plan-branch fetch above. Only a real check failure parks it (`check-failed`, and only if the item is still waiting at the same attempt when the seam ends), and a merge conflict or a stale base parks it `base-stale`. Turning the switch off later stops new seams and leaves items already `integration-pending` exactly where they are; nothing is moved or lost by the switch itself. Recovery and reconciliation still run while switched off, though, so a `preparing` delivery whose ref already moved can still be reconciled to `integrated` on a later tick.

### Plan states and delivery settings

Plan states are `proposed`, `approved`, `integrating`, `plan-review`, `pr-open`, `merged`, `failed`, and `superseded`.

Configure delivery with `orch foreman settings --integrate-plan-items true|false --delivery <json|@file>` or through the password-authenticated Overview settings form. Validated `delivery` keys and defaults:

- `enabled` (`false`): master switch; must be `true` alongside `integratePlanItems` and a project entry in `delivery.projects`.
- `remote` (`"origin"`): remote name validated to 1–64 safe characters.
- `url` (`null`): trusted fetch/push URL in `https://`, `ssh://`, scp-like `user@host:path` form, or `null` (passwords in `user:pass@` are refused; userinfo in read output is redacted and preserved when resubmitting the redacted URL unless `--replace-delivery-urls` is passed to CLI `settings` or `replaceDeliveryUrls: true` is sent to `/api/foreman/integration`).
- `draft` (`false`): open PRs ready for review by default so external review agents trigger (`true` opens drafts).
- `provider` (`"github-gh"`): PR host adapter identifier.
- `seniorReviewMode` (`"auto"`): `"auto"` triggers senior review on matching conditions; `"always"` requires it for every plan.
- `seniorReviewFiles` (`20`, 1–500): diff file count threshold that triggers senior review in `"auto"` mode.
- `prFeedbackRounds` (`3`, 1–10): maximum feedback rounds per plan, across head SHAs, before halting (`pr-feedback-limit`); repeated feedback on the same head SHA does not consume an additional round.
- `merge` (`"owner"`): `"owner"` never calls merge (wait for owner merge); `"auto"` enables guarded auto-merge.
- `reviewAgents` (`["coderabbitai[bot]", "cubic-dev-ai[bot]"]`) and `ownerLogins` (`[]`): allowlisted logins whose PR feedback/reviews are read (up to 20 entries each).
- `projects`: map keyed by registered project IDs with optional per-project overrides (`merge`, `seniorReviewMode`, `provider`, `reviewAgents`, `ownerLogins`, `url`).

### Plan acceptance checks, senior review, and PR delivery

When every item in a plan is `integrated`, plan-level acceptance runs all item acceptance checks on the `orch/plan/<plan-id>` tip in a scratch worktree. In `seniorReviewMode: "always"`, or in `"auto"` when any item touched a risk path, escalated past T1, holds `needs-validation`, plan acceptance failed, or the plan diff exceeds `seniorReviewFiles`, the plan enters `plan-review` for senior review. A deterministic SHA-256 plan receipt records the goal, plan hash, item review and integration SHAs, plan-check results, senior-review verdict (`approved` / `not-required` / `changes-requested`), and `head_sha`.

Once approved (or not required), the Foreman pushes `orch/plan/<plan-id>` without `--force` through hardened git (`https`/`ssh` only, hooks and credential helpers disabled), opens a PR against the repository derived strictly from `delivery.url` (never `.git/config`), and posts the plan receipt (with optional GUI `#plan=<id>` link) in the PR body. While `pr-open`, each tick polls CI checks and PR feedback only from `reviewAgents` and `ownerLogins` (ignored bot/user authors are logged once so missing logins surface). Raw comment text is fenced (D15) before triage and omitted from `plan show` / GUI read endpoints. Blocking feedback beyond `prFeedbackRounds` across the plan halts delivery at `pr-feedback-limit`; rework attached with `plan fix-item` integrates back onto the plan branch, renews the receipt, and pushes to the same PR.

In `merge: "owner"`, the Foreman never merges; once the owner merges the PR, reconciliation marks the plan `merged` and moves its items to `done`. In `merge: "auto"`, it merges only via `--match-head-commit <receipt head>` with verified `expectedBase`, green required checks, no open blocking feedback, a `preparing` delivery checkpoint before merging, and post-merge read-back, then marks the plan `merged` and moves items to `done`. In both modes, local snapshot refs and the plan branch may remain until explicitly cleaned up.

### Plan CLI, MCP, and attention interfaces

- **CLI (`orch foreman`):** `orch enqueue --plan <file|json>`, `plan list [--project <id>] [--goal <id>]`, `plan show <plan>`, `plan approve <plan> --sha <sha256>`, `plan review <plan> (--approve --receipt <sha256> | --reject --reason <r>) --head <sha>`, `plan fix-item <plan> (--item <json> | --file <file>)` (rework uses `fix-item`; `plan review` has no `--findings` flag), `plan feedback-resolve <plan> --head <sha> [--note <n>]`, `plan abandon <plan> [--reason <r>] [--force]`, `attention` (emits plan attention entries with `#plan=<id>`), and `digest` (includes `Plans:` summary).
- **MCP:** `foreman_plan_submit`, `foreman_plan_list`, `foreman_plan_show`, `foreman_plan_review`, `foreman_plan_fix_item`, and `foreman_plan_abandon`, plus `foreman_items` (`integration-pending`, `integrated`). `plan approve`, `plan feedback-resolve`, and `settings` writes are intentionally CLI / password-authenticated GUI only (not MCP tools) because approving plans, clearing `pendingBlocking` out-of-band, and editing delivery/auto-merge policy require owner proof.

Known limits: the packed-refs window between the ref update and its read-back is narrowed, not closed; and one Foreman must be the only writer of plan refs (two writers can race the compare-and-swap).

## Limits in this version

One run at a time by default (`maxConcurrent`); raise it together with `lanes.local.permits`. Dependent items start from the project's default branch, so merge a dependency before accepting it. The tier-2 executor is manual unless one is supplied in code. orch's own git calls in worker worktrees (the scope guard, review, cleanup, ledger) use the repository's config and the user's global git config; closing that the same way needs their handling of `--exclude-standard`, `core.excludesFile` and worktree-private refs designed, so it is a separate piece of work.
