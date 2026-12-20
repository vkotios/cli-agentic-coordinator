# Subscription allocation and admission

Quota policy is optional and disabled unless `quotaPolicy` in the private orch config,
`ORCH_QUOTA_POLICY`, or `--quota-policy` selects a file. Existing usage telemetry and
ledger routing work without it. Every controller uses the same CLI/MCP service.

Configure account-bound subscription observations first ([usage setup](USAGE.md)), then
copy [the policy example](../quota.config.example.json) to private storage and replace
its illustrative rules. Its `usageConfig` path selects the telemetry configuration;
`stateRoot` is a **single shared quota store** used by every repository and controller
spending these accounts. Paths resolve relative to the policy file. Keep account
configuration, state, forecasts and routing decisions out of public commits.

Each policy pool names an existing usage pool. Windows declare their original unit,
controller/review/retry reserves and a low-headroom warning threshold. Each route binds
an exact existing usage binding, including role, harness and model, to an explicit
capability group and positive XS/S/M forecasts for every applicable window. A group
means the owner has qualified those routes for equivalent work; orch does not infer
ability from a model name or family. Telemetry support alone does not provide an orch
launch adapter. Controller bindings can still be monitored without a launch adapter.
For mixed rosters, optional `localRoutes` entries explicitly name `cli`, `model`, `role`
and `capability` for an unmetered local adapter. They spend no subscription quota and
remain available when cloud observations/shared reservation state are unavailable.
They still pass roster/reviewer checks and the existing serial lane guard. A cloud
adapter cannot be declared unmetered, and an unqualified local is never an automatic
capability downgrade. Installing policy does not infer local route declarations.

Set `managedHarnesses` to the launch adapters governed by the policy when other harnesses
should keep their existing workflow. Every subscription route in the policy must belong to
a managed harness. Direct launches outside that list use ordinary admission without quota
flags. A plain `pick` without a capability selects from unmanaged routes and names that
requirement in its reason. An empty `--capability` is invalid. A quota-aware
`pick --capability` uses the configured equivalence group. For task-fit routing, execution
profiles outside the list still have to pass the task-fit checks. Inside the preferred
family band, qualified subscription routes rank by reset-cycle deficit before ordinary
routes; an ordinary (unmanaged or explicit `localRoutes`) candidate is selected only when
that band has no eligible subscription, and it does not change subscription pacing or the
unknown-cycle rotation. The ordinary reason names a local or unmanaged route.
The selected launch profile must use the same subscription account as its telemetry
binding. Orch does not discover, switch or repair inference authentication.

Every applicable quota window must have a rule or an explicit `ignore` explanation.
Replace example ignores with actual blocking rules for session, weekly, monthly and
model-specific limits. Rules may have `models` scope; observations' model scopes also
apply. A different model/harness on one account shares the same pool. Duplicate billing
aliases are rejected; do not create separate stores to manufacture quota. Spend,
purchased-credit balances and local estimates are never included allowance. A reported
quota in credits is usable in its own unit even if its denominator is unknown.

```sh
orch quota --refresh --json
orch pick --workload implement --size S --capability scoped-coding --refresh --json
orch run --cli codex --model chosen-model --dir worktree --handoff handoff.md \
  --size S --capability scoped-coding
orch pick --workload review --size S --for-run RUN --capability scoped-review --json
orch review --run RUN --reviewer vibe --model other-model --prompt review.md \
  --size S --capability scoped-review --by CONTROLLER
```

MCP `quota`, `pick`, `run` and `review` accept the same options. Cached quota/pick reads
do not mutate anything; `--refresh` runs bounded telemetry helpers and can reconcile
finished holds. Inspect controller warnings at work-package start, before assignments,
at ordinary checkpoints and after results. Low controller headroom means save a durable
checkpoint/handoff; it does not transfer a claim or replace the controller.

Roster workload/size/permission rules, independent reviewers and failure exclusions
come first. Within eligible capability groups, allocation favors useful work in pools
behind their reset-cycle spending pace. For each blocking window, pacing deficit is
elapsed fraction of its reported cycle minus estimated consumed fraction (including
outstanding holds). The smallest deficit is the route's bottleneck. Review-family
preference remains ahead of pacing; existing rotation breaks ties. Missing reset,
duration or denominator means unknown pacing and a warning. If an eligible pool in the
preferred review-family tier is unpaced, existing rotation applies across that tier so
unknown cycle metadata does not starve a subscription with known headroom. No cycle or
capacity is invented. There are no jobs created simply
to spend unused quota.

### Forecast enforcement

The default top-level setting `"forecastMode": "advisory"` allows a
qualified subscription route when every applicable window reports a fresh,
positive balance. Estimated holds, reserves and job costs can trigger a
warning even when they exceed that balance. They cannot veto the launch.
An exhausted, stale, unreadable or unbound window still blocks the route.
Account, capability, reservation integrity and reviewer checks still apply.

Among equally qualified subscriptions in the same family preference group,
orch prefers routes that fit the estimated budget. If all are short, it
prefers the smallest fractional shortfall in the tightest window. Pacing
and rotation break ties. A direct launch stays on the requested route.
A provider can still stop a running job when the balance runs out.

Set `"forecastMode": "enforce"` explicitly to require the estimate to fit.
Normal work leaves controller, review and retry reserves. Reviews can use review
reserve; `--quota-purpose retry` lets an explicitly authorized retry use retry reserve.
Controller reserve remains protected for child launches. All numbers are native-unit
**forecasts**, not measured consumption or hard billing caps; size/model/context can
change real consumption. Configured costs supply initial forecasts for each route.
Holds may temporarily double-count consumption already reported for an active run.

Orch infers the controller from the MCP client name or, for direct CLI calls,
Codex or Claude session markers. No controller setting is required. Existing
usage bindings must identify one pool for the caller. Controller bindings take
precedence when present. An unknown caller, ambiguous account or missing
measurement gives a zero controller reserve. The caller name never grants
permissions or verifies a billing account.

Each decision window reports `controllerReserve` separately. Orch uses the
largest matching measured 80th percentile plus 25%, up to the window's
`controller` amount. When controller usage is unavailable, measured worker
usage for the same harness, pool, size and window serves as a proxy. Model
restrictions still apply. This estimate belongs to the current request and
never changes the shared pool contract.

By default the review reserve is limited to the largest reviewer forecast
for the requested size and applicable window, across capabilities.
Retry uses the selected job's forecast. For example, a review forecast of
1% uses no review reserve. With a 4% controller forecast and 5% configured
controller and retry allowances, the total is 6% (1% job + 4% controller
+ 1% retry). Explicit `"capReservesAtForecast": false` retains fixed amounts
for review and retry reserves. All clients sharing a pool should load the same policy and code.

### Automatic forecasts

Each subscription learns separately by account, binding, harness, capability,
model, role, size, window and unit. Each admitted subscription run starts a detached local helper that watches
for the worker to finish and its output streams to close. It then checks only
the charged subscription, waiting out the collector cooldown if necessary.
This runs independently of the CLI, MCP session and model. It does not delay the
run result or hold the lane. A later admission or refresh can still reconcile
the hold if the helper or collector fails.

The helper checks for completion for up to 24 hours. After the worker exits,
it takes the first available reading even when the monitor is still verifying
the model. It allows up to eight
minutes for the monitor to publish model verification and retries transient
read failures and busy locks within ten minutes of completion. A refresh
that arrives before verification preserves the ending reading and holds the
reservation during that grace period. The helper never cancels a run.

Selection and launch use the same forecast. Existing holds keep their original
amounts. The policy file stays unchanged. With no qualifying readings in the
past 30 days, orch uses the configured forecast. The revised series identifier
excludes measurements collected before harness and capability were recorded.

Orch takes the 80th percentile (nearest rank) of the last eight positive decreases
and adds 25%. Enforced forecasts stay at least one quarter of the configured
cost. After three positive observations, advisory mode uses a quarter of the largest recent charge as its floor, capped at a quarter of the configured cost. The upper bound is twice the configured
forecast. Orch then rounds up to 0.01 percentage points, 0.000001 credits or one
whole count or second. With a 10% configured forecast, a first decrease of
0.5 points gives 2.5%. Three such observations give 0.63% in advisory mode.

The shared store keeps one zero reading per series for diagnostics. At the
byte limit, zero readings go first, followed by the oldest reading from the
series with the most samples. Active holds take priority over history.

Only successful runs with a verified matching model qualify. An unmonitored
run can release its hold but lacks model verification. The starting reading
must be within ten minutes before launch and the ending reading within ten minutes
after completion. Separate runs need a reading between them. If a cooldown
leaves two jobs sharing the same interval, orch skips both samples because
it cannot split the account charge reliably. Only shared windows lose their samples. Disjoint windows keep learning independently.
Changes in reset time or increases in remaining allowance invalidate that window.
Where both reset times are absent, resets may go undetected. Other account use
and reporting delays can affect measurements. An unchanged reading never makes
a job free.

`orch quota --refresh --json` shows up to 32 recent readings in `accountDeltas`,
including the original forecast and the current estimate. Each decision window
includes `forecast`, `forecastSource`, `sampleCount` and `configuredForecast`.

Unknown/stale/reset-stale, failed or incompatible telemetry defers that route. `pick`
explains every exclusion, window, forecast, reserve, hold and warning; if a qualified
alternative is usable, it proposes it. If none is usable, defer new launches. `run` and
`review` recheck the chosen route and reserve it atomically before adapter preflight or
keeper start. A direct refusal reports `quota-deferred` and directs the controller to
`pick`; it never silently changes the harness/model of an existing handoff. Reviews check quota before creating a worktree and repeat admission at launch. Running jobs
continue. Billing modes, overages, API fallback and controller claims are unchanged.

Reservations live in `quota/reservations.json` below the shared store, bounded to 256
holds and 256 KiB. A shared operation lock serializes admission across processes;
provider refresh happens before that lock. Forecasts remain held across crashes,
uncertain launches, resets and policy changes.
All controllers must agree on each pool's window, model scope and protected-reserve
contract, including mode, route identity and per-size forecasts. A differing contract defers that pool while earlier holds remain; changing
an ignore rule cannot hide a peer controller's unfinished consumption.
On a definite pre-keeper failure, orch waits up to 20 seconds for the admission
lock to release its own hold. If cleanup fails, the hold stays visible. Otherwise release requires keeper completion/closed-stream
evidence (or an explicit keeper refusal before spawn), and fresh compatible telemetry
observed after completion. A terminal status alone is insufficient. Compact run evidence
retains the quota decision and forecast provenance.

A verified ending reading remains usable after the collector goes stale.
The quota report flags failed automatic checks and account changes.
When evidence is unavailable, the next admission or refresh expires a hold
24 hours after it was created. This removes only an estimate, even if the
worker is still running. It never changes worker status or records a sample.
Cached reports do not mutate the store. Use `orch quota --refresh` to reconcile.

Corrupt, linked, oversized or incompatible state defers admission instead of discarding
holds. An interrupted lock is never automatically taken over. Inspect the recorded run,
keeper and any remote activity before an operator repairs state; preserve evidence and
never kill unrelated processes or clear holds just because a timeout/reset elapsed.
No daemon or installed scheduled maintenance is needed. Enabling policy is an owner
configuration decision; installation does not activate it.
