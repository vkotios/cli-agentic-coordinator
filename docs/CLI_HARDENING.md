# CLI hardening

Two independently mergeable changes. Change A is sections 1–6 and the tests in section 7. Change B is section 8. Change A does not add `orch resume` or change vendor session flags; Change B adds `orch resume` and changes vendor session flags as described in section 8.

Admission of a direct `run` or `review` stays as it is: a managed harness still requires `--capability` and `--size`, an unmanaged harness still skips quota, and a refusal never changes the requested CLI or model.

## 1. Quota ranking

`evaluateQuota` classifies each eligible candidate as **metered** or **ordinary**.

- **Metered:** accepted through a subscription route (`pool` set, subscription windows filled).
- **Ordinary:** accepted by `allowUnmanaged` for a CLI outside `managedHarnesses`, or by an explicit `localRoutes` match. These candidates have no subscription cycle. A null `pacingDeficit` on them is not missing telemetry. Each ordinary route records `ordinaryKind`: `local` when a `localRoutes` entry matched, including a local route whose CLI is inside `managedHarnesses`; `unmanaged` when the CLI is outside `managedHarnesses`. A CLI outside `managedHarnesses` that also has a `localRoutes` entry is `local`.

`allowUnmanaged` still returns before headroom checks. A CLI outside `managedHarnesses` does not need a `localRoutes` entry. A local model whose CLI is inside `managedHarnesses` still needs a matching `localRoutes` capability. `withQuotaAdmission` is unchanged.

Family preference stays first, including for reviews: a different family outranks the same family. `paced` is computed only from metered routes in the preferred family band (the band used today: all routes when every eligible route is `same_family`, otherwise only routes with `same_family` false). Ordinary routes are left out of that predicate.

Within a family band, sort:

1. Metered routes before ordinary routes.
2. Metered routes by the current rule: descending pacing deficit, then candidate index, when every metered route in the band has a numeric deficit. When any metered route in the band has a null deficit, sort metered routes by candidate index only. Ordinary routes do not enter that rotation.
3. Ordinary routes by candidate index.

The first route after that sort is the pick.

| Winner | `allocationMode` | `reason` |
|---|---|---|
| Metered, band is paced | `reset-cycle` | existing reset-cycle sentence |
| Metered, band has an unknown subscription cycle | `rotation-unknown-cycle` | existing unknown-cycle sentence |
| Ordinary | `ordinary-fallback` | `no eligible subscription route in the preferred family band; selected an ordinary <local\|unmanaged> route` |
| None | unchanged | existing deferred sentence, `pick: null`, `deferred: true` |

The ordinary reason names `ordinaryKind`. It does not claim that every subscription lacks headroom. A different-family ordinary route still outranks a same-family subscription that has headroom, because family preference stays first.

`selectRouting` still maps a null pick to `quota-deferred` and a non-null pick to `selected`. An ordinary fallback is a successful selection. A subscription with usable headroom is selected ahead of an ordinary profile in the same family band, so an ordinary profile in that band no longer rewrites subscription order and no longer suppresses `quota-deferred` when it is absent.

Advice may break a tie only inside the winner's tier. The shortlist keeps the current family, run-count, preference-rank, and deficit checks, and also requires the same class: metered with metered, ordinary with ordinary. The deficit check alone is not the tier rule. It already drops an ordinary route when the winner is paced. It does not drop one when `allocationMode` is `rotation-unknown-cycle`.

Required observations, using the existing P08 fixtures (80% remaining; codex elapsed fraction 0.9, deficit about 0.70; vibe elapsed fraction 0.1, deficit about -0.10):

- Vibe, then codex, with `allowUnmanaged`: pick codex, mode `reset-cycle`. This is the current subscription-only result and must stay.
- Those two plus unmanaged `opencode`, with `allowUnmanaged`: pick codex, mode `reset-cycle`. The reason is the reset-cycle sentence.
- Unmanaged `opencode` alone, with `allowUnmanaged`: pick `opencode`, mode `ordinary-fallback`, reason ending `ordinary unmanaged route`.
- Unmanaged `opencode` alone, without `allowUnmanaged`: `pick` null. This already exists.
- Both subscriptions ineligible on headroom, plus unmanaged `opencode`: pick `opencode`, mode `ordinary-fallback`.
- Both subscriptions ineligible and no ordinary candidate: `pick` null, `deferred` true.
- A matching `localRoutes` candidate beside the two subscriptions: pick codex, mode `reset-cycle`.
- A different-family ordinary route beside a same-family subscription with headroom: the ordinary route wins, and the reason says `preferred family band` and `ordinary unmanaged route` or `ordinary local route`. It does not say the subscription lacks headroom.
- The advice shortlist for the paced codex winner does not contain `opencode`.
- Unknown-cycle tier: one eligible metered route whose `pacingDeficit` is null, and one eligible ordinary route with the same `same_family`, the same candidate `runs`, and the same preference rank. `allocationMode` is `rotation-unknown-cycle`. The metered route wins. `adviceShortlist` contains the metered profile and excludes the ordinary profile.

`orch pick --capability` continues to call `evaluateQuota` without `allowUnmanaged`. Unmanaged CLIs stay out of that equivalence group. The tier rule still applies to any `localRoutes` match in that call.

## 2. Plain pick must show the scoped-policy branch

When a quota policy is enabled, `managedHarnesses` is set, capability is absent, and no routing policy is in effect, `cmdPick` keeps today's split: candidates are the ordinary roster (CLIs outside `managedHarnesses`) passed through `computePick`. It does not call `evaluateQuota`.

Capability is absent only when the key was not supplied. A supplied value that is empty or whitespace, including `--capability=` and `--capability` followed by an empty argument, is invalid. `cmdPick`, `cmdRun`, and `cmdReview` reject it with `bad-quota-selection` before any roster filter or unmanaged branch. Each command names itself:

```text
usage: orch pick --workload implement --size S --capability <group>
usage: orch run --cli <adapter> --model <id> --dir <worktree> --handoff <file> --capability <group> --size <XS|S|M>
usage: orch review --run <impl-run> --ref <commit> --reviewer <cli> --model <id> --prompt <file> --by <holder> --capability <group> --size <XS|S|M>
```

`excluded` is the full-roster exclusion list, plus one entry for every managed-CLI model that was a full-roster candidate:

`{ model: "<cli> <model>", why: "quota-managed route requires --capability" }`

A model already excluded for another reason (permission, failures, size, workload, review identity) keeps that reason. It is not dropped and not rewritten.

`reason`:

- Ordinary pick exists: `quota-managed harnesses need --capability; ` followed by the ordinary reason.
- No ordinary pick, and at least one capability exclusion was added: `quota-managed routes require --capability; no unmanaged model is suited for <workload> <size>`.
- No ordinary pick and no managed candidate: the ordinary `no suited model ...` reason.

Text mode prints the existing `pick:` line, which uses `reason`, and one line per capability exclusion:

```text
pick: opencode local-model - quota-managed harnesses need --capability; 0 recorded implement runs (fewest among 1 suited)
excluded: codex a-model — quota-managed route requires --capability
```

Exit 0 only when the ordinary pick exists. Exit 3 when it does not. `--json` carries the same `reason` and `excluded` and does not depend on the extra text lines.

A missing or mistyped capability flag must not reach this branch through a silent ignore. Section 3 makes the typo fail first. An empty supplied capability fails in this section and does not reach the branch either.

## 3. Parser

`parseArgs` accepts an option only when its name is in `BOOLEANS`, `REPEATABLE`, or a new `OPTIONS` set. `OPTIONS` is the inventory of every valued flag read under `orch/src`. The existing suite must still parse every flag it passes.

An unknown name throws `OrchError` with code `unknown-option` before the command runs:

```text
unknown option --capabilty
  orch pick --help
```

Use `orch --help` when no command was given. `--help` on the same argv does not suppress this error.

For every valued option except `flag`, a value taken from the next argv element must not start with `--`. If it does, throw code `missing-value` and do not consume that element:

```text
--handoff needs a value
  orch run --help
```

`--flag --sandbox` stays valid. It is the worker passthrough. `--help` stays a boolean. `orch run --help` still prints run help and does not run.

`--capabilty coding` on `pick` therefore exits 2 and does not select an unmanaged model.

JSON output mode is a property of the error, decided only from boolean `--json` tokens that parse as flags:

- `--json` and `--json=true` request JSON.
- `--json=false` requests text.
- `--flag --json` stores `--json` as a worker flag. It does not request JSON unless another boolean `--json` or `--json=true` appears.
- `--handoff --json` throws `missing-value` before `--json` becomes a flag. The error is text, because JSON mode was never selected.
- A boolean `--json` that already parsed, followed later by a `missing-value` or `unknown-option`, requests JSON. `orch pick --json --capability=` is the empty-capability rejection in JSON.

`parseArgs` puts that choice on the thrown `OrchError` as `json: true` or `json: false`. The process catch in section 5 reads `e.json` and does not scan argv again.

Each command rejects options it does not accept, including options that are legal on another command. The accepted set for a command is the same definition its `--help` prints. Repeatable flags, positionals, and shared options (`--json`, `--state-root`, `--help`) are part of that definition. An option no command accepts exits 2 with `unknown-option`; an option that is legal somewhere but not on this command, and any extra positional, exit 2 with `unexpected-option`. `orch resume` is specified in section 8. Change A does not add that command. Its check covers the commands that already exist, including the argv Foreman and MCP already pass through `parseArgs` and `runCommand`.

A table-driven test walks those definitions. Each row is one of: an accepted option, an unknown option, a repeatable flag, an unexpected positional, a shared option, a subcommand (`worktree`, `foreman`, `setup`, `eval`), and one internal Foreman or MCP invocation that must still parse. Help text and the rejection check are generated from the same table, so a flag cannot be documented and then refused, or accepted and then omitted from help.

## 4. Help

`orch` and `orch --help` print a command index and exit 0. One line per `COMMANDS` entry, plus `mcp`. Each line names the command and points at `orch <command> --help`. The index includes `enqueue`, `foreman`, and `gui`. Change A does not add `resume` to the index. Change B does.

`orch <known-command> --help` prints that command's help only and exits 0, before the command runs. The block has a usage line, the options that command accepts, and an Examples section with real invocations. Minimum examples for Change A:

```text
orch run --cli codex --model <id> --dir <worktree> --handoff <file>
orch pick --workload implement --size S --capability <group> --json
orch pick --workload implement --size S --json
orch quota --refresh --json
orch enqueue --file <item.json>
orch foreman status
orch gui serve
orch gui set-password --env <VARIABLE>
```

The plain `pick` example states that a scoped quota policy omits managed harnesses until `--capability` is set.

`orch foreman --help` lists the foreman subcommands the dispatcher already accepts, each with one invocation. It is not the global index. `orch gui --help` covers `serve` and `set-password`, including that the password is never a positional argument.

`orch <unknown> --help` exits 2 with `unknown command: <name>` and then the index.

## 5. Failures agents can parse

Text mode is unchanged: a thrown `OrchError` prints `orch: <message>` on stderr and exits 2. A non-`OrchError` prints the stack on stderr and exits 1.

With JSON mode selected by section 3, a thrown `OrchError` writes one JSON object to stderr and leaves stdout empty. No `orch:` prefix and no stack:

```json
{"error":true,"code":"bad-quota-selection","message":"...","usage":"usage: orch pick --workload implement --size S --capability <group>"}
```

`usage` is the first message line that starts with `usage: `, or `null`. Exit code stays 2. A non-`OrchError` with JSON mode writes `{"error":true,"code":"internal","message":"<message>"}` to stderr, omits the stack, and exits 1.

When section 3 sets `json: false`, including `--handoff --json`, `--json=false`, and `--flag --json` with no other boolean `--json`, the same failure stays text. A token rejected as a missing value is never treated as a request for JSON.

Commands that already log a JSON refusal and return `exitCode` (enqueue validation) stay on that path.

The `req()` helpers in `commands.mjs`, `review.mjs`, `worktrees.mjs`, and `gate.mjs` throw `missing-arg` with a `usage: orch ...` line and a concrete invocation. For `run`, any missing `--cli`, `--model`, `--dir`, or `--handoff` uses:

```text
usage: orch run --cli <adapter> --model <id> --dir <worktree> --handoff <file>
```

Review, worktree create, and gate record use the usage lines those commands already give for a missing positional.

## 6. Docs

In `docs/QUOTA.md`, state the tier rule next to the `managedHarnesses` paragraph: task-fit ranks qualified subscription routes by reset-cycle deficit inside the preferred family band; an ordinary route is selected only when that band has no eligible subscription route; its presence does not change subscription pacing or the unknown-cycle rotation. The ordinary reason names a local or unmanaged route. Plain `pick` text names the `--capability` requirement in the reason. An empty `--capability` is invalid.

In `docs/ROUTING.md`, state that `localRoutes` is required for a local profile whose harness is managed. A profile whose harness is outside `managedHarnesses` is an ordinary fallback and does not need `localRoutes`. Ordinary fallbacks do not enter subscription pacing. Advice does not cross the metered/ordinary tier, including when the winning subscription has no pacing deficit.

Change B updates `docs/CLI_GUIDE.md`. Change A does not.

## 7. Tests

These tests belong to Change A.

Extend `orch/test/quota-p08c.test.mjs` with the observations in section 1, including the unknown-cycle advice shortlist.

Add a pick test that, under `managedHarnesses` and no capability key:

- text output contains `quota-managed harnesses need --capability` and an `excluded:` line for a managed candidate;
- a managed model excluded for two recorded failures keeps that failure reason and does not gain the capability reason;
- when every suited model is managed, `reason` names `--capability`, the exit code is 3, and the text is not `no suited model`.

Add parser and selection tests:

- `parseArgs(['--capabilty','coding'])` throws `unknown-option`;
- `parseArgs(['--capability','coding'])` succeeds;
- `parseArgs(['--capability='])` and `parseArgs(['--capability',''])` yield an empty string, and `cmdPick` then throws `bad-quota-selection` without selecting an unmanaged model;
- `parseArgs(['--capability',' '])` is the same rejection;
- `parseArgs(['--handoff','--json'])` throws `missing-value` with `json: false` and does not set the output mode;
- `parseArgs(['--json','--handoff','--model'])` throws `missing-value` with `json: true`;
- `parseArgs(['--json=false','--capabilty','x'])` throws `unknown-option` with `json: false`;
- `parseArgs(['--flag','--json'])` yields `flag: ['--json']` and does not set JSON mode;
- `parseArgs(['--flag','--json','--json'])` yields a worker flag `--json` and JSON mode.

Add one CLI test that `orch pick --help` exits 0, mentions `--capability`, and does not mention `foreman plan`; and that `orch foreman --help` exits 0 and mentions `foreman status`.

Add the table-driven option tests in section 3. Include `cmdRun` and `cmdReview` empty-capability rejections, each asserting that command's own usage line.

## Out of scope for Change A

- New quota configuration fields, stdin protocols, or a dry-run for `cancel` and `worktree remove`. `ordinaryKind` is a decision result on a route. It is not a field of the quota policy file.
- Making `--capability` required for a plain pick. The unmanaged split stays; the result has to say so.
- Rewriting command errors that already include a `usage:` line, except where section 5 names the helper.
- Session persistence, `orch resume`, and review-finalization changes. Those are Change B.

## 8. Recorded sessions and resume

Change B. A finished implement or review run continues in its own vendor session. The public command is `orch resume <run-id> --handoff <file>`. The caller names the orch run. Orch supplies the vendor session id. There is no `--resume` on `orch run`, and no raw session id on the command line.

This change includes the Claude and Muse persistence edits, Foreman format repair, review finalization, and the fixtures at the end of this section. Format repair's existing safeguards stay: one prepared repair per identity, no second launch after an uncertain start, and a repair message is accepted only when the continuation is session-verified.

### 8.1 Persist Claude and Muse sessions

Worker and reviewer launches currently discard the session:

- `orch/src/adapters/claude.mjs` `build()` always passes `--no-session-persistence`.
- `orch/src/adapters/muse.mjs` `build()` always passes `--no-session-log`.

Drop those two flags from those two `build()` functions. Keep every other isolation flag: Claude keeps an empty settings source, an empty MCP config, disabled slash commands, the role tool list, and the role permission mode. Muse keeps `--json`, the workspace, approval mode, the reviewer write/shell disables, and the sandbox setting captured in section 8.5. Claude keeps `--output-format stream-json`. Muse keeps `--json`. Those streams are where the session id is read.

The controller probe in `orch/src/controller-subscriptions.mjs` keeps `--no-session-log`. That launch is not a work session. Its run record stores `resumable: false` and `resume_block: probe`.

Aider already writes a per-run history and passes `--no-restore-chat-history` on the first launch. Leave the first launch that way. A resume of an Aider run drops `--no-restore-chat-history`, passes `--restore-chat-history`, and reuses the original `--chat-history-file`.

### 8.2 What is recorded

On every terminal worker or reviewer run, `postExit` reports the identity observed on that turn. The monitor stores two fields:

- `session_expected`: the vendor identity this launch was required to continue. Null on a first launch. On a continuation, copied from the parent's verified identity before spawn.
- `session_observed`: the identity `postExit` proved for this turn. Null when `postExit` returns no id, returns more than one id, or throws.

The current monitor keeps a pre-seeded `session_identity` when `postExit` returns null and there is no model mismatch (`monitor.mjs`). That copy is not proof of the new turn. Change B deletes that preservation for verification. A regression test starts a continuation with `session_expected` set and `postExit` returning null without a model mismatch. After the monitor, `session_observed` is null and `session_verified` is false. Format repair, reading that record, refuses it.

`session_verified` is true only when `session_observed` is one id and, for a continuation, it equals `session_expected`. Missing evidence, ambiguous evidence, and a contradictory id each set `session_verified` false. A contradictory id also sets `resume_block` to `session-identity-changed`. Missing or ambiguous evidence sets `resume_block` to `session-unverified`. The process status may still be `completed`. Verification is a separate field.

`model_verified` is a second field. On a continuation it is true only when `model_actual` is the one canonical id pinned by the run record's `launch_binding` (section 8.5, fields `model_actual` and `model_canonical` — `session_expected` itself carries no launch binding) and `model_mismatch` is not true. A matching session id does not make a mismatched model acceptable. This applies to every harness, not only Vibe. Format repair and a successful review verdict accept a continuation only when both `session_verified` and `model_verified` are true. They do not read `session_expected` as a substitute for either field.

```json
{
  "provider": "claude",
  "id": "<vendor id>",
  "cwd": "<worktree realpath>",
  "evidence": "<file or directory that must exist before resume, or null>"
}
```

`orch result --json` adds `resumable`, `resume_block`, `session_verified`, and `session_observed.provider`. It does not need the raw vendor id in text mode. Text mode prints `resumable: yes` or `resumable: no (<resume_block>)`. `resumable` is true only when `session_verified` is true, the evidence required below exists, the run status is `completed`, the worktree path still exists, the model rule in section 8.3 passes, and, for a reviewer run, the review record is unfinished.

| Provider | Id is taken from | Evidence required before resume | Miss behavior this must not hit |
|---|---|---|---|
| codex | existing rollout binding (`thread_id`) | the rollout file | `codex exec resume` already exits on a missing rollout |
| claude | the single `result.session_id` in stream-json | null; Claude exits on an unknown id | `--no-session-persistence` would leave no transcript |
| copilot | a UUID orch generates and passes as `--session-id` on the first launch | `events.jsonl` under that session directory | `--session-id` of an unused UUID starts a new session |
| aider | the per-run `--chat-history-file` path | that file, non-empty, and a proved served model (absent today) | a missing history file still runs `--message` as a new chat |
| opencode | none today: `build()` uses plain `--print-logs` and there is no `postExit` | resume refused until a real `postExit` records one session id from that run's own output, then an exact `opencode session list` match | current docs disagree on whether a missing `--session` exits or creates |
| agy | `conversation_id` from the JSON result | that id listed for this workspace | `--continue` starts a fresh chat when the workspace key is missing |
| vibe | the single session directory already bound to this worktree and run window | that directory | `--resume` of a missing id exits 1; record the full id, not the 8-character form |
| muse | the single `stream.id` with `stream.kind=session` | the `session.jsonl` found for that id during the run window | `muse exec --session-id` of an unused UUID starts a new session |

When the table's id cannot be proved as exactly one value, `session_observed` is null and `resumable` is false.

### 8.3 Command and model

```text
orch resume <run-id> --handoff <file> [--by <holder>] [--quota-purpose retry] [--owner-approved-model] [--json]
```

Accepted options are only those, plus `--state-root` and `--help`. The check is per command. A global `OPTIONS` set that includes `cli`, `model`, and `dir` does not make them legal here. `--cli`, `--model`, `--dir`, any repeatable flag, and any extra positional exit 2 with `unexpected-option` (section 3's per-command code) and:

```text
usage: orch resume <run-id> --handoff <file>
```

Missing `--handoff` uses that same usage line.

The handoff file is the entire next turn. Orch does not prepend the original role packet again. The vendor session already contains it.

The new process uses the recorded launch binding from section 8.5. The caller cannot override CLI, model, directory, or permissions.

A continuation requires an observed canonical model, a recorded session id, and a resume argv that pins that same model before spawn. Copilot Auto stays `model-unresolved`: repeating `--model auto` does not pin the model that served the first turn. The same refusal applies when `model_actual` is null, ambiguous, or a mismatch. `model-unresolved` is one of the `resume-unavailable` reasons of section 8.7, not a separate exit code.

Owner approval of a restricted model (`requires_permission`) is per launch and never inherited: a continuation of a run that used one requires a fresh `--owner-approved-model` on this resume, and an automatic repair cannot supply that flag, so a repair of a restricted-model reviewer is refused instead of silently relaunched.

| Adapter | Session evidence | Model evidence | How resume pins the model | Until that evidence exists |
|---|---|---|---|---|
| codex | rollout `thread_id` | existing rollout model attribution | `--model` of `model_actual`, sandbox from `launch_binding` | resumable when both are one id |
| claude | one `result.session_id` | assistant-message model already read by `postExit` | `--model` of that canonical id, plus the recorded tools and permission mode | resumable when both are one id |
| copilot | `events.jsonl` for the preassigned `--session-id` | native call usage, already read by `postExit` | `--model` of that canonical id | Auto, and any turn whose usage is not one model, is `model-unresolved` |
| muse | one `stream.kind=session` id and its `session.jsonl` | `run.model.configured` for that same stream | `--model` of that canonical id, sandbox and write/shell flags from `launch_binding` | resumable when both are one id |
| agy | `conversation_id` listed for this workspace | the model `postExit` already resolves for the run | `--model` of that canonical id and the recorded `--mode` | `model-unresolved` when the resolved model is missing or `unknown` |
| vibe | the one session directory bound to this worktree and run window | the active model bound in that session | the session freezes the model; resume does not pass a different one | `model-unresolved` unless `model_actual` is one canonical id |
| aider | per-run chat history file | none: `postExit` returns `actual_model: null` because the transcript does not prove the served model | none | `model-unresolved`, and a fixture that injects `model_actual` does not count |
| opencode | none: plain `--print-logs` stdout and no `postExit` | none | none | `model-unresolved` until `postExit` records one session id and one served model from that run's own output |

A success fixture is allowed only for a row whose evidence columns are implemented by that adapter. Aider and OpenCode get a tested `orch resume` refusal and no successful continuation fixture.

Success text:

```text
resumed <new-id> from <original-id>
cli: <cli>
worktree: <dir>
```

JSON adds `continued_from`, `session_key`, `admission`, and `session_expected.provider`. The new run is a normal run id. Quota admission and a bound routing profile run again when the original run had them, against that same profile and the observed model. The continuation may pass `--quota-purpose retry`. The default purpose is `normal`. A quota or routing refusal does not switch harness or model.

`continued_from` is provenance. It is not the lock key. `session_key` is `provider + "\n" + id` of the verified vendor session. Every continuation of that session copies the same `session_key`.

The Foreman format repair calls this same path. It stops using a Codex-only `resumeRun` policy of its own. Its prompt and "do not change files" rule stay with the repair. It still refuses an uncertain launch. It accepts a message only when that continuation is both `session_verified` and `model_verified`.

### 8.4 One session, one live continuation

Before spawn, acquire an exclusive lock named by `session_key`. Under that lock:

- Load every run with that `session_key`, including the original and every ancestor or descendant.
- If any of those runs is non-terminal, exit 2 with `resume-in-progress` and do not spawn.
- Write the new run record with `continued_from`, `session_key`, and `session_expected` before releasing the lock.

The lock is held from the check through the registration insert and the keeper's admission answer: the record written under the lock is itself what a later resume sees, so the lock never guards a bare directory. Two concurrent `orch resume` calls on the same run serialize on it. `orch resume` of a descendant, while any other run in the chain is non-terminal, hits the same lock and the same refusal. A completed continuation does not block a later one. Repeating `orch resume` after success starts another turn. It is not an idempotent no-op.

Tests required for this rule:

- Two concurrent resumes of completed run A. One is admitted. The other exits `resume-in-progress`.
- A completes, resume A produces B, B completes, resume A produces C, and C is non-terminal. Resume B exits `resume-in-progress` even though `continued_from` differs.

Registration order under those locks is: write the new run record with status `registered` and no keeper pid, then, for a reviewer, point `rv.latest_run_id` at that id, then spawn. Both writes happen before the lock is released.

If the controller exits after the run record exists and before a keeper has started, reconcile from artifacts rather than from the status word:

- No `keeper.ndjson`, no worker pid, and no admission record: the launch did not start. A later resume or finish sets that run to `blocked` with reason `resume-not-started`. It stops occupying `session_key`. The review's `latest_run_id` may still name it. Finish then treats that id as a terminal unsuccessful continuation, not as `review-still-running`.
- Any keeper artifact, or an admission that was attempted: the launch is uncertain. The run stays non-terminal, `session_key` stays occupied, and nothing spawns a second continuation. An operator inspects it. This is the same rule as an uncertain quota hold.
- A review record names a `latest_run_id` that has no run record: finish treats that continuation as `not-launched`. It can still inspect containment, record an unsuccessful outcome, and clean up. It cannot record `reviewed`.

### 8.5 Effective permissions and scope

At the original launch, persist `launch_binding` on the run record. It contains the argv that was actually spawned, the resolved Muse sandbox mode (`enabled` or `disabled`), Claude tools and permission mode, Codex sandbox, the role, and the scope object already stored on the run: allowlist, baseline, baseline source, worktree id, and worktree realpath. After the monitor verifies the run, `launch_binding` also carries `model_actual` and `model_canonical`: the canonical ids the section 8.2 model check reads.

A continuation rebuilds argv from `launch_binding`. It does not re-read `muse.sandbox` or any other live setting. If the recorded binding is missing a field the adapter needs, resume exits `resume-unavailable` with `permission-drift` and does not spawn. A test changes `muse.sandbox` from `enabled` to `disabled` after the original run and asserts the continuation argv still disables neither the sandbox nor the recorded reviewer write/shell flags, matching the original binding.

The continuation reuses the original scope and baseline. It does not call `runWorkflowFields` in a way that unions a new allowlist or takes a fresh HEAD. `--allow` is not an accepted resume option. An `ALLOW:` block in the continuation handoff that adds a path, or that replaces the list, exits `resume-unavailable` with `scope-expand` before spawn. The scope guard then checks the continuation diff against the original baseline and the original allowlist.

### 8.6 Review finalization

`orch review --finish` today waits on `rv.run_id` only (`review.mjs`). A continuation of that reviewer is a different run. Change B keeps `rv.run_id` as the first launch and adds `rv.continuation_ids` plus `rv.latest_run_id`. The effective run is `rv.latest_run_id` when that field is set, otherwise `rv.run_id`.

`finishReview` today acquires the work-package operation lock, then the original reviewer run operation lock (`withRunOperation` on `rv.run_id`), then the exclusive `reviews/<id>.finish.lock` file. Resume and finish use that same order, with the session lock inserted after the work-package lock and before the original-run lock:

1. Work-package operation lock, when the review has a work package.
2. `session_key` lock.
3. Original reviewer run operation lock, on `rv.run_id`.
4. `reviews/<id>.finish.lock`.

Either side reads `finished_at` only after step 4. An implementer resume has no review, so it stops after the session lock. It still takes the work-package lock first when the run has a work package.

Resume requires `finished_at` to be absent. A finalized review is `resume_block: review-finalized`, including when cleanup left the worktree on disk. Resume appends the new run id and sets `rv.latest_run_id` before spawn, in the registration order of section 8.4.

Finish refuses with `review-still-running` while the effective run, `rv.run_id`, or any id in `rv.continuation_ids` is non-terminal, after the reconciliation in section 8.4. It does not inspect or remove the worktree in that case.

Two different results are allowed once every associated run is terminal:

- **Successful acceptance** (`outcome: reviewed`) requires the effective run to be `completed`, `session_verified`, and `model_verified`. For an ordinary review that has no continuation, the existing rule remains: `completed` is enough, and `session_verified` is not added as a new requirement. `not-launched` and a first launch that never completed stay `not-launched` and `not-reviewed`, and cleanup still runs.
- **Administrative finalization** is what a failed, cancelled, blocked, or completed-but-unverified continuation uses. The outcome is `not-reviewed`. Containment is still inspected. The worktree is still removed. A successful verdict is not recorded. A failed continuation cannot leave the review permanently unfinished, and it cannot be accepted as `reviewed`.

The finish receipt includes `run_id`, `latest_run_id`, and `effective_run_id`. Foreman currently parses `receipt.run_id` and looks up format-repair rows by that id (`review-dispatch.mjs`). Change B makes Foreman read `effective_run_id`, fetch that run's result, and bind the parsed verdict to that id. Format-repair rows for a continuation are keyed by the effective id. After parsing, and before the verdict is stored, Foreman finishes again and requires the final receipt's `effective_run_id` to equal the id it parsed. If it differs, the parsed verdict is discarded and the new effective run is assessed. A test where the original reviewer reports pass and its continuation reports changes-required must store changes-required.

`orch review` of a new commit stays a new session in a new worktree. A follow-up on the reviewer that already ran is `orch resume` of that reviewer run, and only while the review is unfinished and its worktree is still the recorded cwd.

`orch review --help` states that follow-up. `orch resume --help` shows `orch resume <run-id> --handoff <file>`. The command index from section 4 gains `resume` in this change.

### 8.7 Other refusals

Every check below fails closed, before the vendor process is spawned, with exit 2 and code `resume-unavailable`, except the live-continuation case. The message names the failed check and ends with `usage: orch resume <run-id> --handoff <file>`.

- The named run exists, its status is `completed`, and `resumable` is true. Any other status, including `failed`, `cancelled`, and `blocked`, is refused.
- The evidence in section 8.2 is re-checked immediately before spawn. Copilot, Aider, Muse, OpenCode, and agy are refused when that evidence is missing. Codex, Claude, and Vibe are refused by orch when their recorded id or file is missing.
- The worktree realpath still exists and is the recorded cwd. The child cwd is that path.
- The argv contains no `--continue`, `--last`, `--all`, or `--allow-workspace-switch`.
- Codex places `--sandbox` before `resume`, using the sandbox in `launch_binding`. A reviewer continuation uses `read-only`. An implementer continuation uses `workspace-write`.
- When the original run belongs to a work package, `--by` holds that package's claim. The Foreman passes the same claim token it already requires for a launch.

### 8.8 Change B docs and fixtures

In `docs/CLI_GUIDE.md`, record that worker and reviewer launches of Claude Code and Muse Code persist the vendor session, that the controller probe does not, and that `orch resume` is the only continuation command. Note the capability matrix, the create-on-miss refusals, the session lock, crash reconciliation, and that a successful review verdict comes from the latest verified continuation while a failed one can still be closed.

Fixtures use each adapter's stand-in, not a live vendor login. A row in section 8.3 that is `model-unresolved` is tested only as a refusal.

- Codex, Claude, Copilot with an explicit model, Muse, agy, and Vibe: a completed run with one session id and one canonical `model_actual` is resumable. Missing evidence does not spawn.
- Aider and OpenCode: `orch resume` exits `model-unresolved` and does not spawn, including when a test writes `model_actual` onto the run record by hand.
- A changed observed id leaves `session_verified` false. A matching session id with `model_mismatch` leaves `model_verified` false. Format repair and successful review acceptance reject both.
- The null-`postExit` monitor regression in section 8.2.
- Permission drift and `ALLOW:` expansion refuse before spawn.
- The two session-lock sequences in section 8.4.
- A crash after the `registered` run record and before keeper start reconciles to `resume-not-started` and allows another resume. A crash after a keeper artifact stays uncertain and blocks another resume.
- Finish during an active continuation refuses. Resume after finish refuses. A failed continuation finishes as `not-reviewed`, with containment inspected and the worktree removed. An ordinary review that never continued still finishes as it does today, including `not-launched`.
- The original reviewer reports pass and the continuation reports changes-required. The stored Foreman verdict is changes-required.
- Copilot Auto is non-resumable.
