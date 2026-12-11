# Foreman review queue

Inspect an item with `foreman_review_show` or `orch foreman review show <item> --json`.
Use `start_version` (`{attempt,snapshot}`) for manual Start; use `{round,snapshot}` as `version` for findings validation, advice skip, diff, and overrides. `foreman_review_diff`
and `orch foreman review diff <item> --request '<JSON>'` read a bounded diff of the recorded
snapshot. An unavailable diff is not evidence of an empty change. Quota status describes recorded
deferral, not a fresh admission decision.

Validate the complete displayed findings set with `foreman_review_validate`, setting each `answers[].id` to the exact displayed `ref` and recording a decision and one-line reason for every finding. Confirmed findings without a trusted correction decision are parked. `foreman_review_skip_advice` applies only to current advice validation. A stale response requires reloading. Investigate containment breaches. A pass or advice skip returns to ordinary needs-review; acceptance and merge are separate decisions. Public manual Start requires project qualification; the default daemon has no provider. Overrides require the displayed version and a reason.

When `waiting_for` is `acceptance`, use the displayed `{attempt,snapshot}` as the version and
validate each displayed reference. An acceptance reference describes the recorded command and
baseline replay, not a reviewer finding. Refuting early escalation sends the failed command back
for correction; it does not pass acceptance. Confirmed answers park when no trusted escalation route is available, and inconclusive answers always park.

## Plan senior review and delivery

- List and inspect plans with `foreman_plan_list` and `foreman_plan_show` (CLI: `orch foreman plan list`, `orch foreman plan show <plan> --json`). Read views redact URL userinfo and omit raw PR comment bodies and fenced prompts (`fenced.prompt`).
- When a plan awaits senior review (`plan-review`, or a `pr-open` plan with delivery status `plan-review-required`), verify the plan checks and diff against the goal, then call `foreman_plan_review` with `approve: true`, `head`, and `receipt` (exact displayed SHA and receipt hash) or with `reject: true`, `head`, and a clear `reason`.
- To send rework onto a live delivering plan (`integrating`, `plan-review`, or `pr-open`), call `foreman_plan_fix_item` with a valid item carrying a structured `task` and at least one `command` acceptance check.
- To stop a live plan, call `foreman_plan_abandon` (set `force: true` only when intentionally abandoning an in-flight `preparing` delivery).
- Present every owner decision here (plan approval, plan-review sign-off, feedback resolution) as the four-part decision brief in `workflow.md`.
- `plan approve`, `plan feedback-resolve`, and `settings` edits (including `integratePlanItems` and `delivery.*`) are owner-only through `orch foreman` CLI or the password-authenticated GUI; direct the owner there rather than attempting them via MCP.
