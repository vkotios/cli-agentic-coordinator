# Briefing: CI Stress Mode Speedup and Phase 1 Review-Loop Edge-Case Hardening

Repository: `https://github.com/vkotios/cli-agentic-coordinator`
Branch: `muse/ci-stress-and-p1-hardening` (branched from `main` at `2749306`, post-PR #57)
Status: Unfinished briefing branch pushed so Muse can implement Task 1 and Task 2 (together in one PR or split into two clean PRs; remove this briefing file before opening the final PR).

## Isolation & Hygiene Rules
- Work on branch `muse/ci-stress-and-p1-hardening` rebased onto latest `origin/main` before opening PR(s).
- Do NOT modify modules owned by the active landing train (PRs #59-#62):
  - `orch/src/foreman/attention.mjs`, `orch/src/foreman/digest.mjs`, `orch/src/foreman/notify.mjs`
  - `orch/src/foreman/drill.mjs`, `orch/src/foreman/canary.mjs`, `orch/src/foreman/mutations.mjs`
  - `orch/src/eval/**`
  - Phase 3 intake schema/migrations in `orch/src/foreman/schema.mjs`, `orch/src/foreman/store.mjs` (`batch_plans` / goal status intake)
- Pure ASCII only (`non_ascii=0`), no hardcoded user paths, hostnames, API keys, or private repo names (`node tools/release-scan.mjs` must report `unexpected hits: 0`).
- Follow `.agents/rules/verification-cadence.md` (Tier 1 fast loop -> Tier 2 pre-review -> Tier 3 once right before PR). Never use `--no-verify`.

---

## Task 1: Restrict `orch/tools/ci-run.mjs --mode stress` to Stress-Bearing Files

### Problem
In PR #57 CI, `stress (ubuntu-latest)` took `35m18s`, `stress (macos-latest)` took `38m30s`, and `stress (windows-latest)` took over 60 minutes because `orch/tools/ci-run.mjs` (lines 82-91) executes **every** group (`Object.keys(policy.groups)`) serially under `--mode stress`, re-running dozens of non-stress `commit` and `integration` test files that already passed in earlier jobs.

Only 7 test files actually use `testReps(...)` (`ORCH_TEST_REPS=stress`):
1. `orch/test/lane.test.mjs` (`ORCH_G2_REPS`)
2. `orch/test/monitor.test.mjs` (`ORCH_G3_REPS`)
3. `orch/test/keeper.test.mjs` (`ORCH_G4_REPS`)
4. `orch/test/cancel.test.mjs` (`ORCH_G5_REPS`)
5. `orch/test/waitlane.test.mjs` (`ORCH_G6_REPS`)
6. `orch/test/workflow.test.mjs` (`CLAIM_REPS`)
7. `orch/test/ledger.test.mjs` (`RECORD_REPS`)

### Scope & Requirements
- `orch/tools/ci-policy.json`, `orch/tools/ci-run.mjs`, `orch/tools/ci-plan.mjs` (if group/stress metadata needs validation), `orch/test/ci-policy.test.mjs`, and optionally `.github/workflows/test.yml`:
  1. Explicitly register stress-bearing test files in `ci-policy.json` (for example a `"stress"` list or per-group/per-file stress metadata, preserving existing `commit`, `integration`, `full`, and `critical` planning rules).
  2. Update `orch/tools/ci-run.mjs` so `--mode stress` runs ONLY the registered stress-bearing files (with `ORCH_TEST_REPS=stress` and `--test-concurrency=1` for safety) rather than `Object.keys(policy.groups)`. Keep `--mode full` running all groups (`ORCH_TEST_REPS=1`).
  3. Update `orch/test/ci-policy.test.mjs`:
     - Verify inventory completeness: scan `orch/test/*.test.mjs` and assert every test file calling `testReps(` is included in the registered stress test list (excluding synthetic temp files created inside tests), and no unregistered/missing paths exist.
     - Keep/extend `--mode stress` vs `--mode full` tests confirming `--mode stress` reaches `testReps(...)` for stress files while skipping non-stress suites.
  4. Optional in `.github/workflows/test.yml`: add the Windows PowerShell startup timing warm-up step to the `stress` job (already present on `commit` and `integration`) so cold CIM/WMI startup does not pollute stress timings.

---

## Task 2: Harden the 3 Deferred PR #57 Review-Loop Edge Cases

During PR #57 review, 3 deep behavioral edge cases were intentionally deferred rather than patched hastily. Investigate each carefully against `docs/SPEC-FOREMAN-REVIEW-LOOP.md`, design clean minimal fixes, and add focused regression tests:

### 2a. Operator `park` out of `reviewing` while a reviewer is still running
- **Current gap:** `reconcileReviews` in `orch/src/foreman/review-dispatch.mjs` (lines 263-283) releases bound claims for `reviews` rows in `('finished', 'abandoned')` when `items.state IN ('needs-review', 'parked')`, while manual `park` transitions in `api.mjs`/`store.mjs` out of `reviewing` do not explicitly cancel a live reviewer run or abandon/reconcile an in-flight `preparing`/`running` review row before `queueReview` / claim release runs later. Contrast with `requeueItem` in `orch/src/foreman/api.mjs` (lines 99-101), which abandons leftover non-terminal review rows.
- **Required behavior:** When an operator parks an item out of `reviewing`, cleanly terminate/cancel (or mark abandoned and request cancel for) any active reviewer run, prevent late `finishReview` from overwriting the parked state or releasing a newer replacement claim, and cover with a regression test in `orch/test/foreman-dispatch.test.mjs` or `orch/test/foreman-store.test.mjs`.

### 2b. Simultaneous advice `revert` + cloud escalation (`requiredRestore` enforcement)
- **Current gap:** In `orch/src/foreman/api.mjs` (`validateOperatorReview`, lines 390-429), when an assessment is in `validate-advice`, `valid` builds `correction:${id}` bound to `row.snapshot` / `row.snapshot_tree` (line 413-414) without carrying or enforcing `requiredRestore` / restored pre-advice file state if the same assessment also includes `revert` outcomes (`hasRevert` at line 418 is only checked in the `!confirmed.length` rejection branch).
- **Required behavior:** Check how `SPEC-FOREMAN-REVIEW-LOOP.md` sec 4b and `store.mjs` (`startRun` at lines 528-555, which already tracks `requiredRestore`) expect mixed `revert` + cloud `escalate` outcomes to behave: either restore reverted advice hunks/snapshots before binding the escalated `correction:${id}` intent (with exact tree binding) or enforce `requiredRestore` cleanup before launch so reverted changes cannot silently persist into the escalated cloud worker run. Add a regression test exercising mixed revert + confirmed cloud escalation.

### 2c. Cross-review defect key matching beyond reviewer-local `f.id` (`F1`)
- **Current gap:** `orch/src/foreman/store.mjs` (lines 803-811) matches a current blocking finding `f` against `previous?.findingsEvidence?.find(p => p.id === f.id && p.path === f.path)`. Because sequential reviewers (or re-reviews across rounds/tiers) number findings locally (`F1`, `F2`, ...), renumbering or reordering findings on the same defect breaks `repeated-finding` / `substantiveEdit` tracking if the defect is now `F2` instead of `F1`, or falsely aliases an unrelated defect that happens to be labeled `F1` on the same file.
- **Required behavior:** Add a deterministic secondary finding key / match heuristic (e.g., `path` + normalized `category` / `line` / `claim` fingerprint when `id` differs or across reviews, while guarding against false matches when a genuinely new defect is found at `F1` in the same file). Preserve backward compatibility with existing stored `findingsEvidence` and tests in `foreman-store.test.mjs`, `foreman-review-attempt.test.mjs`, and `foreman-dispatch.test.mjs`.

---

## Verification Gate (Run Before Opening PR)
1. **Tier 1:** `npm run typecheck` + touched test files.
2. **Tier 3 (once before push):**
   - `git diff --check`
   - `npm run typecheck`
   - `node tools/release-scan.mjs` (`unexpected hits: 0`)
   - `node --test --test-concurrency=1 --test-force-exit test/ci-policy.test.mjs test/foreman-store.test.mjs test/foreman-dispatch.test.mjs test/foreman-review-attempt.test.mjs test/foreman-advice-runtime.test.mjs test/foreman-review-runtime.test.mjs`
