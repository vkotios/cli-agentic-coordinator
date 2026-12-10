# Resumable setup conversation

`orch setup` records onboarding choices for Claude Code, Codex, OpenCode, Vibe,
Copilot or Muse.
It returns one structured question at a time. A controlling harness can ask the
user the question and submit their answer, or a terminal user can edit an answer
file. MCP tools never prompt on stdin.

The question flow produces **intent only**. A separate exact-preview approval
can apply private configuration and optionally adopt controller instructions.
Setup does not install a CLI, log in, read credentials, launch a model, purge
existing records, enroll historical data or install a scheduler.

## Start and resume

Use an existing Git repository and an explicit private session directory outside
that repository. Keep the directory out of every public commit and restrict its
access to your account: it contains local paths and your chosen models. Setup
does not grant new permissions or change directory ACLs.

```powershell
orch setup start --repo C:\path\to\your-repo --harness codex --session C:\private\orch-setup --json
orch setup status --session C:\private\orch-setup --json
```

`start` detects executable availability with bounded local path checks. It does
not execute the harnesses or verify authentication, model access or orchestration
ability. Installed routes remain `installed-but-unqualified`; missing executables
are `blocked`. Generic catalogue choices are suggestions, never enabled or
qualified models. The shipped generic catalogue is read by default; `--catalog <JSON>`
selects another explicitly supplied catalogue. An owner `--roster <JSON>` is read
only when explicitly supplied. Owner roster permission requirements and disabled
choices remain visible; the roster is not edited.

Rerunning `start` with the same repository, controlling harness and session resumes
at the next unanswered question. It preserves discovery and accepted answers.
Omit `--catalog` and `--roster` when resuming; repeating those source options is
refused so discovery cannot silently change. New input sources require a new session.
A different repository or harness,
replaced repository identity, linked path or corrupt record is refused.

## Answer the questions

Each response includes `revision`, `nextQuestion.id`, a prompt and an answer
schema. Save a private JSON file with those exact revision/question values and
the user's answer. For example, the first answer can be:

```json
{
  "expectedRevision": 0,
  "questionId": "routes",
  "answer": {
    "controller": {"harness": "codex", "model": "example-controller", "billing": "subscription", "permission": "ask"},
    "workers": [{"harness": "vibe", "model": "example-coder", "billing": "subscription", "permission": "ask"}],
    "reviewers": [{"harness": "codex", "model": "example-reviewer", "billing": "subscription", "permission": "ask"}]
  }
}
```

Replace the example models with exact selectors you can use. The controller must
match the harness selected at start. Worker/reviewer choices use existing launch
adapters: Codex, OpenCode, Vibe, agy, Copilot or Muse. Merely selecting a model, billing mode or
`permission: "allowed"` does not authorize or launch it. Review independence,
actual access and qualification still need verification before real work.

```powershell
orch setup answer --session C:\private\orch-setup --answers C:\private\answer.json --json
```

Submit the next answer using the returned revision and question ID:

| Question | Accepted choices |
|---|---|
| `routes` | Exact controller, worker and reviewer harness/model/billing/permission choices. |
| `router` | `{"mode":"deterministic"}`, or `jev-shadow` / `jev-assist` with `keyEnv` and a positive `budgetUsd` at most 10. The variable name is a reference; never submit a key. |
| `usage` | `{"enabled":false}`, or `{"enabled":true,"configFile":"C:\\private\\usage.json"}`. This records a reference and does not read account telemetry. |
| `resources` | Absolute private `stateRoot` and distinct `reviewRoot` outside the target repo, plus `"cleanup":"retain-unmerged"`. Finalization remains mandatory and uncertain, dirty or unmerged work is preserved. |
| `retention` | `{"enabled":false}`, or enabled with `mode` (`manual` / `on-use`), `transcriptDays` and `runDays`, each 1–3650. These are preferences, not an activated policy. |

Answers are immutable and accepted under one session lock. A stale revision or
concurrent losing submission cannot overwrite progress. Read status before
retrying. There are five bounded answer records, each at most 64 KiB, chained to
the session header. Status and proposal are read-only. Keep uncertain records for
inspection; the flow does not promise recovery from a power loss or remove stale
locks automatically. To revise earlier choices, create a new private session.

## Inspect the completed intent

```powershell
orch setup proposal --session C:\private\orch-setup --json
```

After all five answers, the proposal contains `intentOnly: true`,
`applyAvailable: false`, `activation: false`, the accepted choices and readiness
for the selected routes. It is not a configuration file and cannot be passed to
an apply command. Use the separate preview/apply stage below to make supported
configuration choices effective. Reading the proposal leaves owner files unchanged.

MCP exposes the same conversation as `setup_start`, `setup_status`, `setup_answer`
and `setup_proposal`, with the same explicit session and answer-file arguments.
The common MCP state root does not change the setup session's lock or storage.

## Preview and explicitly apply

Choose a private runtime configuration file outside the target repository and
session evidence, outside managed state and review directories. State,
review and session directories must not overlap. The preview writes only private
session evidence and returns the exact `previewHash` to approve.

```powershell
orch setup preview --session C:\private\orch-setup --config C:\private\repo-orch.json --adopt --json
```

`--adopt` selects the current controller's repository instructions, skills and
supported hooks/MCP entries. Existing owner instruction text is preserved and the
managed block is appended. `--update` requires `--adopt` and refreshes only unchanged
owned adoption payloads. Existing conflicting or stale adoption items block setup.
Global registration commands are never executed.

Inspect `configChanges`, `stateChanges`, adoption items, conflicts and per-role
readiness. Existing configuration keys and unrelated state settings are preserved;
different existing settings are conflicts, even if a new answer requests them.
Resolve reconfiguration separately and preview again. There is no force overwrite.
Disabled owner-roster routes and explicit permission requirements remain blocked;
`permission: "allowed"` is a preference and grants no model access.

Apply supports the chosen `stateRoot`, `reviewRoot`, optional `usageConfig` reference
and `setupPreferences`. Usage configuration is not opened or executed. Explicitly
enabled retention maps transcript days to both successful/other transcript ages
and run days to both metadata ages, using bounded existing maintenance defaults.
Disabled retention is written explicitly. Existing different retention settings
block apply. This activates future maintenance policy only when this configuration
is selected; setup itself performs no collection, deletion or legacy enrollment.

Routes and router choices remain preferences. Setup does not invent task capability
profiles, qualify models, change the roster or create a Jev policy. Complete those
separate policy/access checks before using deterministic task-fit routing or Jev.
The preview's `deferred` field explains these remaining steps.

Save the approval in a private JSON file:

```json
{"previewHash":"<exact hash returned by preview>","approve":true}
```

```powershell
orch setup apply --session C:\private\orch-setup --approval C:\private\setup-approval.json --json
orch setup receipt --session C:\private\orch-setup --preview <previewHash> --json
```

Apply rechecks the session, repository binding, configuration and adoption inputs.
A changed input requires a fresh preview and approval. Setup records an immutable
attempt before any target mutation. Multi-file apply can be partial: inspect the
receipt and completed writes, then preview the current files before continuing.
It does not roll back owner files. An interrupted attempt cannot reuse its old
approval. Completed replay verifies installed bytes and performs no writes;
later owner edits require a fresh preview. Each preview, attempt and receipt directory
is bounded to 64 entries, including retained temporary or unknown files. Inspect
uncertain evidence and create a new private session when full; setup never deletes
those files or takes over stale locks automatically.

Select the resulting private config explicitly through `ORCH_CONFIG` when running
orch. Setup does not modify environment variables or global configuration. Existing
environment overrides take precedence. Installed CLI discovery is the earlier
session observation; authentication, current model access and qualification remain
unchecked. MCP exposes `setup_preview`, `setup_apply` and `setup_receipt` with the
same implementation and explicit file arguments.

## Repeatable health checks

After applying setup, run:

```powershell
orch setup health --session C:\private\orch-setup --config C:\private\orch-runtime.json --json
```

MCP exposes `setup_health` with the same `session` and `config` arguments. Both
paths reread current files and executable locations rather than trusting the
initial discovery. They report configuration/retention drift, adoption gaps,
runtime environment overrides, optional routing/adviser/quota policy validation,
roster restrictions and cached subscription telemetry freshness by role.
An unselected configuration is reported explicitly; health does not set `ORCH_CONFIG`.
Executable discovery uses the currently effective runtime configuration and its
environment overrides, not an unselected candidate's executable settings. Policy
checks inspect the supplied candidate and report any environment override names.
Relative environment references resolve from the working directory; relative config
references resolve beside their configuration file. Supply the current private
roster through configuration or `ORCH_ROSTER`. Otherwise roster restrictions are
labeled historical and remain a missing qualification requirement. JSON key order
alone is not configuration drift. `--state-root` is refused: health checks the
session's recorded state location and reports conflicting runtime overrides.
Malformed inputs produce blocked findings with corrective steps; an unsafe path
or invalid session is refused. A successful command means the report was produced,
not that its checks passed: inspect `checks` and each route's `missing` list.

Health is read-only. It runs no harness, login or inference command, reads no
credential store or API key, starts no telemetry collector, and changes no files,
settings, permissions or reservations. Only existing normalized telemetry caches
are read; missing, stale or reset-stale values cannot imply current headroom.
Unknown configuration values and raw error details are excluded from the report.

Routing qualification is labeled as an owner policy declaration. Even a declared
qualified profile with fresh availability remains `installed-but-unqualified`
until authentication, exact model access and role operation are explicitly
verified. Matching fresh access receipts are reported as `subscription-observed`
and `verified`; they describe the recorded observation, not a new login check.
Controller operation is never inferred from child runs. `launchAllowed` is
always false: this diagnostic never grants launch authority or replaces the
normal routing/quota/adviser admission checks. Complete pinned Jev settings can
be validated, but key/provider admission remains unchecked and no paid call occurs.
Access is observed per harness/model/billing route. A controller sharing a verified
child route can show that access observation, while its controller operation stays
unqualified and still prevents controller runtime readiness.

Use health again after relocation, reconfiguration, login changes or model changes.
Resolve reported gaps explicitly; configuration changes still need a fresh setup
preview and approval. A live disposable qualification run is a separate action.

## Explicit access qualification

The live access smoke supports selected Codex, Vibe, Copilot and Muse subscription
routes, with different harnesses for worker and reviewer. Other harnesses and
billing modes remain unqualified by this smoke. Choose different canonical models;
the completed evidence also rejects equal actual worker/reviewer models. Write a
private request:

```json
{"worker":0,"reviewer":0,"maxAgeSeconds":3600}
```

```powershell
orch setup smoke --session C:\private\orch-setup --config C:\private\orch-runtime.json --request C:\private\smoke.json --json
```

This creates an immutable offer, performs no model call, and changes no owner
repository. It binds the completed session/configuration, selected routes,
current roster, executable bytes and role instructions. Inspect its routes,
private resource paths and bounds before approving. Approval is per offer and
role; write `{"offerHash":"<returned hash>","approve":true,"role":"worker"}`
to a private file, then run:

```powershell
orch setup probe --session C:\private\orch-setup --request C:\private\approved-probe.json --json
```

That exact offer-and-role approval is also the one-run owner model approval used
by `orch run`. Routes marked `ask` and canonical roster models marked
`requires_permission` still need this approval for each probe. Their preferences
and roster flags remain unchanged; the receipt grants no future model permission.

The probe uses normal orch supervision in a new owned Git fixture. Inherited
API-key/auth-token and base-URL/API-base override families are removed from its
child environment, along with orch overrides and Node injection options.
Codex must report a ChatGPT subscription login; Vibe uses saved native sign-in
and refuses API material in its profile dotenv file. No global login/configuration
is changed. Each role has one durable launch attempt and no automatic retry.
If a launch response is lost, inspect the retained state and attempt; a repeated
probe never starts a replacement job. Disabled roster routes remain disabled.
Subscription-login refusals are recorded as `refused`; transport, admission or
identity uncertainty remains `uncertain`. Neither can automatically retry the
same offer/role. An expired unused offer creates no trial fixture.
Configured routing/quota/adviser policies are not silently bypassed: such setups
must use their admitted task path rather than this isolated access smoke.

Inspect the returned worker run through normal `status`/`result` with the offered
state root. After successful exact-model worker proof, approve the same offer
with `role:"reviewer"` and run the probe again. The reviewer uses the existing
detached read-only review machinery. Both models must read a private challenge
from the fixture and return their role-specific response; the challenge is not
supplied in their prompt.
The random fixture directory ID is independent of the challenge, so working
directory metadata cannot reveal the value the models must read.

After the reviewer stops, write `{"offerHash":"<returned hash>"}` and run:

```powershell
orch setup qualify --session C:\private\orch-setup --request C:\private\capture.json --json
orch setup qualification --session C:\private\orch-setup --config C:\private\orch-runtime.json --json
```

Qualify invokes the existing review finalizer without another model call. Active,
failed, substituted or unknown-model runs, changed source, unclean containment or
unremoved review resources cannot produce a successful receipt. The immutable
private receipt binds the full source evidence inventory. Reuse rereads it, the
run/review proofs and unchanged fixture; changed evidence or expired observations
fall back to unqualified. Captured observations can survive unrelated runtime
settings or complete policy references added afterward: health validates those
policies separately. Selected routes, billing, session/resource locations, current
roster, executable bindings and role instructions must still match. Before launch
and initial capture, the offer's complete config bytes remain an exact approval
binding. Use a fresh offer for a new explicit trial. At most
16 offers are retained per session. No retention or maintenance scheduler is enabled.
When all recorded observations have expired, the status summary is `expired`.
Vibe proof also requires the exact assigned alias. A fallback warning involving
that alias, an unknown source or substitution refuses proof. A startup warning
about a different saved-profile alias is retained in the source record and counted
as `otherProfileWarnings`; it does not erase exact assigned-model evidence.

The review worktree is removed by its registered-resource cleanup. The owned
source anchor and run evidence are intentionally retained for receipt validation,
with a reason and explicit disposal/revisit step. If qualification fails, inspect
the attempt/run/review state; finalize an already-stopped review with the existing
review finish command and preserve uncertain resources. No automatic kill, purge,
branch deletion or replacement model call occurs.

MCP exposes `setup_smoke`, `setup_probe`, `setup_qualify` and
`setup_qualification` with the same file-based arguments. Health consumes fresh
matching proof, but keeps task capability, roster permissions, configuration,
adoption and usage requirements separate. `runtime-ready` requires those
requirements too, and still grants no launch permission. A read-only access smoke
does not qualify a model for coding tasks or prove controller orchestration.

## Copilot and Muse repository adoption

For either harness, optional setup adoption uses the same exact preview/apply
approval as other controllers. Direct adoption can be previewed first:

```powershell
orch adopt --repo C:\path\to\your-repo --harness copilot --harness muse --dry-run --json
```

Adoption appends a managed instruction region and installs the role payload. It
merges only the owned `mcpServers.orch` entry in project `.mcp.json`, preserving
other servers. Conflicting owner entries, linked targets, incompatible Muse
project documents and concurrent changes refuse writes. Existing owned entries
whose kit path or harness requirements changed need an explicit `--update`
preview. Repeating the same completed selection leaves file bytes and mtimes
unchanged; adding a harness can refresh only ownership metadata.

Copilot-only adoption merges the `mcpServers` wrapper and preserves other
top-level owner fields without interpreting them. Muse's stricter whole-document
schema applies whenever Muse shares ownership of that server.

Copilot uses root `AGENTS.md`. Custom agents must explicitly opt into repository
instructions. Muse selects the first existing `AGENTS.md`, `CLAUDE.md`,
`.agents/AGENTS.md` or `.claude/CLAUDE.md` at each directory from the repository
root to the supplied working directory. A shared `AGENTS.md` keeps a previously
selected Muse fallback as an explicit owner-source reference. Owner instruction
bytes outside the managed region remain unchanged, including BOM and line endings.

Muse's MCP child environment needs explicit home-location metadata for orch to
locate the normal saved subscription profiles. The preview includes `HOME`,
Windows `USERPROFILE`, `VIBE_HOME` and `XDG_CONFIG_HOME` locations; it copies
no credentials or other environment variables. These machine paths, merged MCP
settings and the ownership manifest should stay outside public commits. Previously
adopted Muse requirements remain in the shared server when another harness is added.

The adopter does not grant native workspace trust, inspect global MCP settings,
resolve every nested/native configuration override, register a global server or
install Copilot hooks (Muse and Vibe guard hooks are described in the next
section). Inspect effective native discovery and trust before
use. MCP readiness is `configured-unqualified` after installation. Health keeps
`repository-controller-profile-unqualified` visible even with a successful
fixed-step lifecycle receipt: that receipt covers only its observed trial tool
profile. Adoption makes no model call and grants no task-launch permission.

## Vibe and Muse as orchestrators: guard hooks and trust

So that a Vibe or Muse session can run as the orchestrator of an adopted repository
(use the `orch` MCP tools and obey the same guard as Claude Code and Codex),
adoption installs the pieces each CLI reads:

| Harness | Installed | Guard |
|---|---|---|
| `--harness vibe` | `.vibe/config.toml` (the `orch` MCP server) and `.vibe/hooks.toml` (a `pre_tool` hook) | `hooks/guard-vibe.mjs`, `strict = true` |
| `--harness muse` | `.muse/hooks.json` (a `PreToolUse` hook) next to the existing `.mcp.json` entry | `hooks/guard.mjs` (lower-case Muse tool names) |

Vibe's two TOML files are edited only between a pair of marker lines
(`# >>> orch (managed block, do not edit) >>>` ... `# <<< orch <<<`). Every other byte,
including a BOM and the file's line endings, stays as the owner wrote it. A repeat
run changes nothing, an edited block is a conflict (never replaced), damaged or
duplicated markers are refused, and a block adopt wrote earlier that is now behind is
`stale` until an explicit `--update`. The manifest keeps one hash per block
(`toml_blocks`). Nothing is written if any item is a conflict or refusal.

Both hooks are installed as `configured-unqualified`: nothing here proves the CLI loads
the file or enforces a deny, which only a live controller trial can show.

Things to know before relying on them:

- **Trust.** Vibe loads project config, hooks and `AGENTS.md` only for a trusted folder;
  `vibe -p` without `--trust` (or a `trusted_folders.toml` entry) ignores them and prints a warning, so
  the orch tools and the guard are both missing. Muse loads project rules and hooks after
  workspace trust (`--trust-workspace` per run, or a saved trust decision); headless
  without trust it only prints a warning.
- **Fail-open vs fail-closed.** Vibe lets a tool run when a hook crashes, times out or
  prints something unreadable, unless the hook sets `strict = true`; the installed hook does,
  and `guard-vibe.mjs` exits non-zero on an unreadable payload so that case is denied.
  A Muse hooks file that is malformed is dropped with only a warning, which silently loses
  the guard: check the startup warning.
- **Vibe reads only `AGENTS.md`.** A repository's `CLAUDE.md` is invisible to it.
- **Environment.** Both CLIs start MCP servers with a trimmed environment and Vibe's
  hook may run under `cmd.exe`, Git Bash or PowerShell, so the generated commands use forward
  slashes, `node "<path>"` and literal values. A kit path containing a single quote cannot
  be written into Vibe's TOML literal strings.
- **Scope of the guard.** It judges shell command text and `.env` paths for the read, write
  and edit tools. It does not judge search/grep/list tools, and it is not a sandbox.
- **Names.** Vibe publishes MCP tools as `<server>_<tool>` (`orch_run`); Muse as
  `mcp__<server>__<tool>` (`mcp__orch__run`).
- **Muse hook file schema.** `.muse/hooks.json` uses the Claude-style layout with
  `"schema_version": 1`; that shape was inferred from the CLI's documentation and binary and
  has not been run.

The generated files contain this machine's kit path; keep them out of public commits like
`.mcp.json`.

## Adopted repository controller qualification

Copilot and Muse can be offered a separate disposable repository task through
`setup repository-smoke --session <private session> --config <private config>
--request <JSON>`. The request selects `worker`, `reviewer` and `maxAgeSeconds`.
It makes no model call. Exact offer approval is required separately for
`repository-start` (prepare) and `repository-run` (one native controller launch).
The offer bounds one controller and two Codex/Vibe subscription children.

The fixture preserves owner instructions through adoption. Its approved MCP
profile exposes ordinary orch lifecycle tools under an offer-bound scope guard,
plus read-only `repository_instructions` and `repository_verify` tools for the
installed instructions and independent helper checks. The controller chooses its workflow; no fixed `controller_step` sequence
qualifies this profile. Foreign paths/routes and duplicate mutation attempts are
refused. Any failed or refused tool call ends qualification for that offer;
definite nonzero responses are recorded separately from uncertain outcomes.
Neither outcome authorizes an automatic retry. Concurrent calls serialize within
a bounded wait rather than treating an ordinary in-flight call as a stale lock.

`repository-qualify` checks native model/tool results against the server journal,
independent helper/review checks, child identities, source scope, review removal,
claim release and stopped registered processes. `repository-qualification`
validates fresh receipts without launching models or enabling policy. Health
clears only the corresponding repository gap when the selected controller
profile matches. Copilot Auto remains observed automatic access; a receipt covers
only the tested tool profile and case, and grants no future launch permission.

If a trial fails or is abandoned, inspect it and approve `repository-close` for
that exact offer. Active/unknown processes refuse closure. The existing cleanup
path records blocked outcomes, removes eligible review resources and releases the
claim; source and evidence remain retained. Explicit closure can retain changed
fixture instructions or kit source without certifying those bytes. Original offer,
session, runtime paths and Git authority must still match. A known preflight refusal
can close only after the recorded runner stopped; a recorded PID with missing birth
evidence needs a reliable process table proving it absent. Live or unidentifiable
processes and unknown registrations remain blockers. It never kills or relaunches an agent.
The fixture-specific MCP profile delta is recorded separately from the original
adoption manifest. All fixture configuration and evidence belong outside public
commits. Owner repositories, credentials and global registrations are unchanged.

## Native controller lifecycle trial

Controller qualification is separate from child access. `setup controller-smoke`
offers one isolated lifecycle for the selected controller and the same supported
Codex/Vibe subscription child pair. The request has `worker`, `reviewer` and
`maxAgeSeconds` fields. Creating an offer makes no model call. Inspect its controller,
child routes, native tool profile and one-controller/two-child launch bounds.

Use `controller-start` with `{ "offerHash": "<exact hash>", "approve": true }`
to prepare the fixture. Use `controller-run` with that exact approval to launch
one native controller. Preparation creates no model call; run returns promptly
with a native-runner process and private evidence directory. Normal owner config,
instructions, policies and credentials are preserved. The child environment strips
known API/billing overrides and verifies the saved subscription login. No API-key
fallback is accepted.

The native controller must use its own shell tools to perform the supplied steps:
claim, worker launch, worker monitoring, reviewer launch, reviewer monitoring,
review finalization, disposition recording and finish. Each step is restricted
to this owned trial and exact approved routes. Repeating an unfinished monitor
step polls the existing job. Each mutating step has an exclusive durable attempt;
unknown outcomes are retained for inspection and never relaunched automatically.
Preflight refusals also consume that offer's launch attempt, even when no model
was called. Inspect the reported refusal and make a fresh explicitly approved
offer after resolving it; the original evidence is preserved.
Recordings describe the read-only trial without adding coding-quality acceptance.
Finish uses the existing closure machinery, removes review resources and releases
the claim. The source anchor and audit evidence retain a reason and revisit step.

After the controller and runner exit, `controller-qualify` takes
`{ "offerHash": "<exact hash>" }`. It requires the ordered native tool results,
an observed exact model, successful native terminal evidence, matching process
identities, complete child proofs, clean independent review/removal, dispositions
and the actual closed/released claim. A claimant name, assistant prose or requested
model is insufficient. Parent-assisted steps, missing/ambiguous model evidence,
changed instructions/executables, incomplete cleanup and expired evidence refuse
qualification. No process is automatically killed; inspect retained launch evidence
if the runner or controller stops unexpectedly.

The native subscription profiles are Claude with its Bash tool, Codex with command
execution, and Vibe, Copilot and Muse with scoped native MCP tools. Claude/Codex/Muse
use medium effort; Vibe and Copilot record the provider default. Codex retains its workspace-write sandbox and
grants model-driven writes only to the owned trial directory. Coordination locks
and the child-access proof for this lifecycle remain inside that trial. Claude's
session-local PreToolUse hook permits only the eight exact prepared commands;
general Node-prefix approval is absent, and missing guard evidence refuses proof.
Vibe, OpenCode, Copilot and Muse use an owned MCP server exposing only `controller_step` with
one fixed `step` enum. The server binds the approved offer; the model cannot
supply commands, paths, approval or another session. Copilot exposes only this tool;
Muse disables shell and writes, and its proof refuses other observed tool calls.
The existing Vibe/OpenCode profiles disable shell/file tools.
Native tool results, server audit and stopped server process must match the eight
lifecycle steps. Vibe also binds native session/runtime model evidence. An
inherited user hooks file refuses this scoped Vibe profile; normal hooks are never
changed or removed. The tool boundary is not an OS sandbox. No profile installs or
changes global hooks. Codex retains
normal approval rules; environments needing interactive host approval can remain
unqualified. Other harness/model/tool profiles remain unqualified until their
native evidence path is supported and observed. This is a coverage boundary,
not a judgment about a harness or models with different context/tool profiles.

Copilot/Muse onboarding can record controller intent and apply private configuration
with or without `--adopt`. Repository adoption is described below; it remains
separate from this scoped qualification flow. Prepared instructions and MCP configuration live
in the owned controller workspace, separately from the child source. Inherited MCP,
hooks or custom-provider configuration refuses this trial rather than changing the
owner's setup. Muse uses the CLI's native saved device sign-in location (on macOS the token is in the Keychain and orch checks only the non-secret `storage: "keychain"` provenance marker, see the CLI guide); an alternate
adapter auth-path override cannot redirect the controller. No credentials are copied.
Copilot saved sign-in is established by successful native call/exit evidence rather
than a separate login-status probe. Missing sign-in can consume the one-shot attempt;
inspect its retained refusal and do not retry automatically.

Copilot controller Auto receipts retain `model: "auto"` and separately record the
observed native model. They prove only the completed automatic-selector lifecycle,
not exact-model access or task-fit capability. Explicit Copilot selectors require
matching native model-call evidence. Muse requires one completed session/run and
matching Meta runtime-model evidence; this is not independent backend attestation.
Both profiles require ordered native tool results, the matching server execution
audit and stopped controller/runner/registered MCP server incarnations. Receipts
remain immutable and expire; reuse makes no model calls and never permits a launch.

OpenCode's initial profile supports explicitly configured local inference. Set
the controller route to `billing: "local"` and supply `controllerLocalProvider`
in the separate private runtime config, for example:

```json
{"id":"local","baseURL":"http://127.0.0.1:1234/v1","context":16384,"output":4096}
```

The selected model uses the same provider ID, for example `local/model-id`.
Only loopback/private IP endpoint URLs without embedded credentials are accepted; provider/model
configuration and scoped MCP tool/permissions are owned by the trial.
OpenCode uses isolated config/data/cache/state locations and its actual native
assistant session export to bind model, provider, directory and terminal evidence.
Subscription/API OpenCode routes remain unsupported by this qualification profile;
it never falls back to a paid provider. Requested settings alone cannot qualify.
The Codex/Vibe child pair remains subscription-only for every controller profile.

For an authenticated local gateway, the private runtime config can additionally
set `controllerLocalAuthentication` to `{"file":"/private/opencode/auth.json"}`
using the absolute path to an existing native OpenCode authentication file.
Only the saved `api` entry matching the selected local provider ID is used.
The offer binds its fingerprint; launch rechecks that binding and supplies the
key through a scoped process environment variable. No key is copied into the
offer, native settings or child subscription environment, and the original
authentication file is not changed. Inline keys, OAuth entries, public endpoints
and paid API routes are unsupported. Receipt reuse and health read the saved
reference and historical native proof without rereading credentials; they do
not recheck current authentication or grant another launch.

`controller-qualification --config <private config>` validates and reuses a fresh
receipt without model calls. All controller actions take `--session` and the
request actions take `--request`; CLI and MCP expose the same contract. Health can
remove the matching controller-operation gap while preserving permissions,
current roster, adoption, configuration selection and subscription freshness
requirements. The receipt is scoped to the observed lifecycle/tool profile; it
does not qualify coding capability, prove general orchestration judgment or grant
future launch permission. `launchAllowed` remains false.

Health also needs an explicit matching `controllerProfile` in the private runtime
configuration before reporting controller readiness. Select the receipt's profile
only when that is the profile you will use; an absent selection remains pending,
and a different tool profile is blocked. Qualification never writes this choice
or treats a native Bash/command trial as proof for a different interactive or MCP
tool configuration.

## Measured coding and review cases

`setup task-smoke` (MCP: `setup_task_smoke`) offers a separate owned representative
case for selected different Codex/Vibe/Copilot/Muse subscription harnesses. Its private request contains
`worker`, `reviewer`, `caseId: "numeric-summary-v1"` and `maxAgeSeconds`. It makes
no model calls. Inspect the exact routes, case contracts and bounds before approving
the returned offer hash with `task-start`. Preparation preserves the owner repo and
configuration. Other routes and cases remain unsupported by this first case.

The fixed `task-step` order is claim, worker, monitor-worker, verify-worker,
reviewer, monitor-reviewer, finalize, record, finish. Each request contains the
exact `offerHash`, `approve: true` and `step`. Poll only pending monitor steps;
uncertain mutations are retained and never automatically relaunched.

The worker implements a specified pure numeric-summary function in `stats.mjs`.
An independent bounded verifier checks results, input validation, fully and partly
sparse arrays and absence of input mutation. It executes the captured, validated
bytes and binds their fingerprint to the source before and after verification.
Its syntax gate rejects imports, dynamic execution,
process access and computed/prototype member access. It runs with a minimal
environment, restricted filesystem/child/worker permissions, a small memory limit
and a bounded local verification time. This is a controlled pure-function case,
not a sandbox for arbitrary hostile programs. Agent runs retain the existing
advisory monitoring and explicit cancellation rules.

The independent reviewer must demonstrate both deliberately seeded finite-number
filtering defects in the protected `review-target.mjs` with checked input/output
witnesses. The seeded target remains unchanged as evidence. These findings are
recorded as confirmed but outside the worker's `stats.mjs` change scope. The
existing acceptance gate also requires the worker's independent verification and
scope checks to pass. Review resources must be removed and the claim released.

`task-qualify` captures native exact-model/role/keeper evidence, case outcomes,
gate and closure records, and protected source/configuration fingerprints.
`task-qualification` validates fresh matching receipts without model calls.
Changed code, instructions, executables, configuration, evidence or expired
receipts grant no observation. Health shows measured `taskCases` separately from
owner-declared routing qualification. Measured task evidence also proves the observed
subscription/model access, but does not replace a separate read-only role smoke.
Passing one short case does not establish
general C2 suitability, critical review ability or a model's context capacity.

Returned routing proposals remain disabled and marked `trial`; inspect the case
coverage before explicitly selecting a capability group and owner policy.
Qualification does not write those settings or authorize future tasks.
Copilot Auto case receipts retain the actual serving model and automatic-selection
label. They are observations of that automatic route, so they produce no pinned
exact-model routing proposal. Muse and explicit Copilot selectors can produce
disabled case-scoped proposals after native model and independent review checks.
Vibe-specific fixture configuration is created only when a Vibe route participates.

For failure or abandonment, `task-close` takes the exact offer hash and explicit
approval. It inspects only the owned trial, refuses active/uncertain runs, finalizes
reviews, records unqualified runs and uses the existing cleanup/finish machinery.
Source and incident evidence are retained with a reason and revisit condition.
It never kills an agent, relaunches a model or removes the source fixture. Changed
runtime configuration or uncertain cleanup requires inspection through existing
status, cleanup and finish commands; closure cannot create a successful receipt.

Copilot and Muse worker/reviewer choices currently require subscription billing.
Their scoped controller trials are separate from these role-access receipts.
The access smoke/probe/qualify flow supports
either role for both harnesses and checks their native model evidence. Copilot
Auto may be requested explicitly without a reasoning effort; its receipt reports
automatic subscription access and the observed serving model. Health labels this
`automatic-selection` and keeps exact-model access unqualified. Auto cannot be
declared an exact-model task-fit routing profile. Muse records native runtime-model
evidence, not independent backend verification. Requested-only, contradictory or
unknown native model evidence cannot qualify either route. Reusable receipts bind
any Copilot usage sidecar as well as original run, role and cleanup evidence.
Controller trials retain their existing Codex/Vibe child
profiles; this access extension does not expand those qualification paths.

For repository-controller qualification, the independent reviewer receives an immutable prompt snapshot of the completed worker’s actual `stats.mjs` bytes. The detached `HEAD` remains the baseline. The tool result and receipt bind the implementation hash and delivered prompt hash; a changed snapshot refuses qualification. The seeded review calibration target remains separate from implementation verification.

The scoped repository-controller tools bind the implementation directory, worker handoff, reviewer prompt and review directory to the approved offer. Native arguments omit filesystem paths; supplying a path override is rejected. Ordinary unscoped tools retain their existing path options. The pure helper fixture accepts safe numeric `Infinity` constants while retaining its AST, isolated execution and contract checks.

Scoped repository-controller status calls wait up to 20 seconds for the owned run’s final record, reducing busy polling during long child runs. At the wait bound, an active run is still reported as active. The global CLI status command keeps its existing behavior.
