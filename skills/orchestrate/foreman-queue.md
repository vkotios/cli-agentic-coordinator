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
