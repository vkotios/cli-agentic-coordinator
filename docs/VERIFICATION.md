# Verification contract

The goal is faster feedback and less repeated work while preserving the
tests that qualify a revision. The following outcomes define acceptance.

- **Coverage.** Every ready revision gets commit checks on Linux, macOS and
  Windows, the selected integrations and all registered stress repetitions
  when required. Keep real process, filesystem, Git and concurrency coverage.
  Draft preflight and manual runs cannot authorize a merge. Title and body
  edits do not trigger CI. GitHub groups base changes with those edits, so
  after retargeting a PR, close and reopen it or push a new commit to run
  checks against the new base.
- **Correctness.** Failed, cancelled, incomplete or unexpectedly skipped work
  cannot qualify. A missing file or missing required test result is a failure
  even if the runner exited successfully. Preserve legitimate platform skips.
- **Evidence.** Results must match the event revision, plan, workflow run and
  attempt, OS, group, files and repetition mode. Reject duplicate and stale
  results. A partial rerun with missing results requires a full rerun.
- **Diagnostics.** Report failed assertions and missing results as soon as
  the executing job can detect them. Include the file and actionable details.
- **Efficiency.** Avoid duplicate work and cross-platform barriers. Compare
  equivalent selections. Report elapsed time, total runner time, first failure,
  retries and coverage. Measure stress separately from ordinary qualification.
- **Reliability.** Bound stalled tests and clean up owned processes. Preserve
  isolation, repeatability and a serial comparison for concurrent fixtures.
- **Security.** Preserve scans, read-only permissions and credential boundaries.
  CI detects accidental omissions, regressions and incorrect qualification.
  It cannot authenticate itself against deliberate interference by code
  with the same authority as the verifier.
- **Maintainability.** Each mechanism must address a demonstrated failure or
  measurable cost proportionate to its complexity.

## Acceptance review

For each blocker cite the violated outcome, reproduction or conclusive code
path, and material consequence. Block on demonstrated coverage loss, incorrect
qualification, reproducible failure, material performance regression or a
security boundary violation. Record other hardening and ideas separately.
Changing the contract requires an explicit decision outside the review.
