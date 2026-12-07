// Foreman plan integration: assemble one reviewed item onto the plan tip (LANDING L3a) and
// integrate it into the plan branch crash-safely (L3b).
//
// assembleItem validates the item's reviewed snapshot and builds (never moves to) the
// commit that would become the next plan tip. integrateItem runs the whole integration:
// state checks, assembly, the injected seam check, a `preparing` delivery row, the
// compare-and-swap ref advance, a read-back, and one atomic store transaction. It never
// throws for an expected failure: every refusal is a `{ok: false, reason, ...}` result.
// reconcileIntegrations finishes `preparing` integrate rows against the actual refs after a
// crash, without ever moving a ref. Nothing here calls integrateItem yet; a later slice
// wires this in.

import { assembleSnapshot as defaultAssembleSnapshot, resolveCommit as defaultResolveCommit, isAncestor as defaultIsAncestor, readCommitFacts as defaultReadCommitFacts, advanceRef as defaultAdvanceRef } from './git.mjs';
import { isItemId, isLivePlanState } from './schema.mjs';

const HEX40 = /^[0-9a-f]{40}$/;
const RECEIPT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;

/** The git functions integrateItem uses, injectable for tests; the hardened git.mjs helpers by default. */
const defaultGit = {
  assembleSnapshot: defaultAssembleSnapshot,
  resolveCommit: defaultResolveCommit,
  isAncestor: defaultIsAncestor,
  readCommitFacts: defaultReadCommitFacts,
  advanceRef: defaultAdvanceRef,
};

/** One line of an unknown failure, for results that carry an `error`. */
const oneLine = (error) => String(error instanceof Error ? error.message : error ?? 'unknown failure').split(/\r?\n/)[0] || 'unknown failure';

/**
 * A one-line error for a thrown git failure.
 * @param {unknown} error
 * @returns {{ok: false, reason: string, error: string}}
 */
const gitFailure = (error) => ({
  ok: false,
  reason: 'git-failure',
  error: String(error instanceof Error ? error.message : error ?? 'git operation failed').split(/\r?\n/)[0] || 'git operation failed',
});

/**
 * Assemble one reviewed item onto the plan tip as a new commit, moving no ref.
 * @param {{repo: string, tip: string, snapshot: {sha: string, tree: string, baseline: string}, itemId: string, receiptId: string, git?: any}} input
 * @returns {{ok: true, commit: string, tree: string, mode: string, parent: string} | {ok: false, reason: string, error?: string, conflict?: true, files?: string[]}}
 */
export function assembleItem(input) {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { ok: false, reason: 'invalid-input', error: 'refused: assembleItem needs an input object' };
  }
  const { repo, tip, snapshot, itemId, receiptId, git = { assembleSnapshot: defaultAssembleSnapshot, resolveCommit: defaultResolveCommit, isAncestor: defaultIsAncestor, readCommitFacts: defaultReadCommitFacts } } = input;
  if (!snapshot || typeof snapshot !== 'object') {
    return { ok: false, reason: 'invalid-input', error: 'refused: snapshot must carry sha, tree and baseline' };
  }
  if (!isItemId(itemId)) return { ok: false, reason: 'invalid-input', error: 'refused: itemId is not an item id' };
  if (typeof receiptId !== 'string' || !RECEIPT.test(receiptId)) {
    return { ok: false, reason: 'invalid-input', error: 'refused: receiptId must be 1-80 characters of letters, digits, dot, underscore, colon or dash' };
  }
  for (const [name, sha] of [['tip', tip], ['snapshot.sha', snapshot.sha], ['snapshot.tree', snapshot.tree], ['snapshot.baseline', snapshot.baseline]]) {
    if (typeof sha !== 'string' || !HEX40.test(sha)) return { ok: false, reason: 'invalid-input', error: `refused: ${name} must be a lower-case 40-hex id` };
  }
  let facts;
  try {
    facts = git.readCommitFacts(repo, snapshot.sha);
  } catch (error) {
    return gitFailure(error);
  }
  if (facts && facts.ok !== true && facts.setup === true) {
    return { ok: false, reason: 'git-failure', error: facts.error || 'the repository could not be opened for inspection' };
  }
  if (!facts || facts.ok !== true || facts.tree !== snapshot.tree || !Array.isArray(facts.parents) || facts.parents.length !== 1 || facts.parents[0] !== snapshot.baseline) {
    const detail = (facts && facts.error) || `snapshot ${snapshot.sha} is not a single-parent commit of ${snapshot.baseline} with tree ${snapshot.tree}`;
    return { ok: false, reason: 'snapshot-mismatch', error: detail };
  }
  let resolved;
  try {
    resolved = git.resolveCommit(repo, tip);
  } catch (error) {
    return gitFailure(error);
  }
  if (resolved !== tip) return { ok: false, reason: 'git-failure', error: `tip ${tip} does not resolve to a commit in the repository` };
  if (snapshot.baseline !== tip) {
    let inside;
    try {
      inside = git.isAncestor(repo, snapshot.baseline, tip);
    } catch (error) {
      return gitFailure(error);
    }
    if (!inside) return { ok: false, reason: 'baseline-not-in-tip', error: `baseline ${snapshot.baseline} is not the tip or an ancestor of the tip` };
  }
  let built;
  try {
    built = git.assembleSnapshot(repo, { tip, baseline: snapshot.baseline, snapshot: snapshot.sha, message: `Integrate item ${itemId} (review ${receiptId})` });
  } catch (error) {
    return gitFailure(error);
  }
  if (!built || built.ok !== true) {
    if (built && built.conflict) return { ok: false, reason: 'conflict', conflict: true, files: Array.isArray(built.files) ? built.files : [] };
    return { ok: false, reason: 'git-failure', error: (built && built.error) || 'the snapshot could not be assembled onto the tip' };
  }
  return { ok: true, commit: built.commit, tree: built.tree, mode: built.mode, parent: tip };
}

// ---- integration into the plan branch (L3b) -------------------------------------------
//
// Integration is: check the recorded state against the actual ref, assemble, run the seam
// check, write a `preparing` delivery row, move the ref compare-and-swap, read it back, then
// record everything in one database transaction. A crash anywhere leaves the `preparing`
// row behind, and reconcileIntegrations finishes it against the actual refs.

/**
 * Integrate one reviewed item into its plan branch, crash-safely. Steps, in order, stopping
 * at the first failure (no database write and no ref change happens before the seam check
 * passes; the delivery row is written before the ref is touched):
 *   1. input: `plan` and `item` strings, `seam` a function, `actor` a non-empty string;
 *   2. the plan exists, is live, has a branch and a 40-hex head_sha, the item belongs to
 *      the plan and is integration-pending, and the plan ref resolves to the recorded head;
 *   3. assembleItem builds the next tip commit (its failure is returned unchanged);
 *   4. the seam check runs on the assembled commit and must return `{ok: true}`; a
 *      `{ok: false, transient: true}` result, and a seam that throws, is infrastructure
 *      trouble (`seam-unavailable`): nothing is written or moved and the item stays
 *      integration-pending; only a non-transient refusal is a verdict (`seam-failed`);
 *      the item is re-read after the seam (the async gap) and must still be
 *      integration-pending at the same attempt;
 *   5. a `preparing` integrate delivery row is written BEFORE the ref is touched; a plan
 *      that stopped being live during the seam refuses the row (`plan-not-live`) and the
 *      ref never moves;
 *   6. the ref is advanced compare-and-swap (the row fails only when the ref is proven
 *      still at the tip; otherwise it stays `preparing` for reconcile; an `unknown: true`
 *      advance returns `ref-update-unknown` and likewise leaves the row `preparing`);
 *   7. the ref and the new commit are read back and must match the assembly (a definitive
 *      mismatch fails the row; an unknown or transient read-back leaves it `preparing`);
 *   8. one store transaction records the plan head, the item state and the delivery.
 * Never throws for an expected failure.
 * @param {{store: any, repo: string, plan: string, item: string, snapshot: {sha: string, tree: string, baseline: string}, receiptId: string, seam: (input: {plan: string, item: string, commit: string, tree: string, parent: string, mode: string}) => any, actor: string, git?: any}} input
 * @returns {Promise<{ok: true, commit: string, tree: string, mode: string, plan_head: string, delivery: number} | {ok: false, reason: string, error?: string, [key: string]: any}>}
 */
export async function integrateItem(input) {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { ok: false, reason: 'invalid-input', error: 'refused: integrateItem needs an input object' };
  }
  const { store, repo, plan, item, snapshot, receiptId, seam, actor, git = defaultGit } = input;
  // 1. Input. An absent seam is refused here: integration never moves a ref without a seam check.
  if (!store || typeof store !== 'object' || typeof repo !== 'string' || !repo ||
      typeof plan !== 'string' || !plan || typeof item !== 'string' || !item ||
      typeof seam !== 'function' || typeof actor !== 'string' || !actor.trim()) {
    return { ok: false, reason: 'invalid-input', error: 'refused: integrateItem needs a store, a repo, plan and item ids, a seam function and a non-empty actor' };
  }
  // 2. State from the store (read, no write) and the actual ref.
  let planRow, itemRow;
  try {
    planRow = store.getPlan(plan);
    itemRow = store.getItem(item);
  } catch (error) {
    return { ok: false, reason: 'record-failed', error: oneLine(error) };
  }
  if (!planRow || !isLivePlanState(planRow.state) || typeof planRow.branch !== 'string' || !planRow.branch ||
      typeof planRow.head_sha !== 'string' || !HEX40.test(planRow.head_sha)) {
    return { ok: false, reason: 'plan-not-ready', error: `plan ${plan} is not a live plan with a branch and a recorded head_sha` };
  }
  if (!itemRow || itemRow.plan_id !== plan || itemRow.state !== 'integration-pending') {
    return { ok: false, reason: 'item-not-pending', error: `item ${item} is not an integration-pending item of plan ${plan}` };
  }
  const ref = `refs/heads/${planRow.branch}`;
  const tip = planRow.head_sha;
  let resolved;
  try {
    resolved = git.resolveCommit(repo, ref);
  } catch (error) {
    return { ok: false, reason: 'git-failure', error: oneLine(error) };
  }
  if (resolved !== tip) {
    return { ok: false, reason: 'plan-head-mismatch', error: `plan ${plan} records head_sha ${tip} but ${ref} resolves to ${resolved === null ? 'no commit' : resolved}` };
  }
  // 3. Assemble the next tip commit; its failure is returned unchanged.
  let assembled;
  try {
    assembled = assembleItem({ repo, tip, snapshot, itemId: item, receiptId, git });
  } catch (error) {
    return { ok: false, reason: 'git-failure', error: oneLine(error) };
  }
  if (!assembled || assembled.ok !== true) return /** @type {{ok: false, reason: string, error?: string}} */ (assembled);
  const { commit, tree, mode } = assembled;
  // 4. Seam check on the assembled commit. Still no write. A `{ok: false, transient: true}`
  // result, and a seam that throws, is infrastructure trouble, not a verdict about the
  // commit: nothing is written or moved, and the item stays integration-pending so a
  // later call can retry it. Only a non-transient refusal is a verdict (`seam-failed`).
  let seamResult;
  try {
    seamResult = await seam({ plan, item, commit, tree, parent: tip, mode });
  } catch (error) {
    return { ok: false, reason: 'seam-unavailable', error: oneLine(error), attempt: itemRow.attempt };
  }
  if (!seamResult || typeof seamResult !== 'object') {
    return { ok: false, reason: 'seam-unavailable', error: 'the seam check returned no verdict', attempt: itemRow.attempt };
  }
  // A missing or non-Boolean verdict is not a verdict about the commit: the seam may have
  // returned a malformed result, so treat it as infrastructure trouble (retry later) rather
  // than parking the item as if its checks had failed.
  if (typeof seamResult.ok !== 'boolean') {
    return { ok: false, reason: 'seam-unavailable', error: 'the seam check returned no Boolean verdict', seam: seamResult, attempt: itemRow.attempt };
  }
  if (seamResult.ok !== true) {
    if (seamResult.transient === true) {
      return {
        ok: false,
        reason: 'seam-unavailable',
        error: typeof seamResult.error === 'string' ? seamResult.error : 'the seam check did not return a verdict',
        seam: seamResult,
        // The attempt the item was evaluated at, so a caller can tell an operator action
        // during the seam (a requeue, a new round) from the item it asked to integrate.
        attempt: itemRow.attempt,
      };
    }
    return {
      ok: false,
      reason: 'seam-failed',
      error: seamResult && typeof seamResult.error === 'string' ? seamResult.error : 'the seam check refused the assembled commit',
      seam: seamResult ?? null,
      // The attempt the item was evaluated at, so a caller can tell an operator action
      // during the seam (a requeue, a new round) from the item it asked to integrate.
      attempt: itemRow.attempt,
    };
  }
  // 4b. The seam is the async gap: re-read the item so an operator action during the seam
  // (a park, a requeue, a new round) cannot slip a `preparing` row in for an item that is
  // no longer the integration-pending item that was assembled. Still no write.
  let itemAfterSeam;
  try {
    itemAfterSeam = store.getItem(item);
  } catch (error) {
    return { ok: false, reason: 'record-failed', error: oneLine(error) };
  }
  if (!itemAfterSeam || itemAfterSeam.plan_id !== plan || itemAfterSeam.state !== 'integration-pending') {
    return { ok: false, reason: 'item-not-pending', error: `item ${item} is ${itemAfterSeam ? itemAfterSeam.state : 'gone'}; it is no longer an integration-pending item of plan ${plan}` };
  }
  if (itemAfterSeam.attempt !== itemRow.attempt) {
    return { ok: false, reason: 'item-not-pending', error: `item ${item} attempt changed from ${itemRow.attempt} to ${itemAfterSeam.attempt} during the seam; it is no longer the integration-pending item that was assembled` };
  }
  // 5. Record the intended ref move BEFORE the ref is touched.
  let row;
  try {
    row = store.beginDelivery({ plan, item, kind: 'integrate', attempt: itemRow.attempt, beforeSha: tip, targetSha: commit, data: { ref, receipt: receiptId, mode }, actor });
  } catch (error) {
    // A plan that stopped being live during the seam (an operator abandoned it while the
    // seam ran) refuses the row with foreman-plan-state: the ref must not move, so this
    // is a normal plan-not-live failure, not a record failure. Every other refusal keeps
    // the existing record-failed mapping.
    if (error && typeof error === 'object' && error.code === 'foreman-plan-state') {
      return { ok: false, reason: 'plan-not-live', error: oneLine(error) };
    }
    return { ok: false, reason: 'record-failed', error: oneLine(error) };
  }
  // 5b. Re-check the plan right before the ref moves: an operator in another process can
  // abandon the plan between the row and the update. This narrows that window to the
  // update itself (completeIntegration still refuses a plan that is not live); it cannot
  // close it without a lock shared with the operator commands.
  try {
    const planNow = store.getPlan(plan);
    if (!planNow || !isLivePlanState(planNow.state)) {
      try { store.finishDelivery(row.id, 'abandoned', { reason: 'plan-not-live', plan }, actor); } catch { /* the row stays preparing for reconciliation */ }
      return { ok: false, reason: 'plan-not-live', error: `plan ${plan} is no longer live; the ref was not moved` };
    }
  } catch (error) {
    return { ok: false, reason: 'record-failed', error: oneLine(error), delivery: row.id };
  }
  // 6. Move the ref compare-and-swap.
  let advanced;
  try {
    advanced = git.advanceRef(repo, ref, commit, tip);
  } catch (error) {
    advanced = { ok: false, error: oneLine(error) };
  }
  if (!advanced || advanced.ok !== true) {
    const error = (advanced && advanced.error) || 'the ref was not advanced';
    // An unknown:true advance (the packed-refs guard fired) says nothing about whether the
    // ref moved: the row must stay `preparing` so reconcileIntegrations decides against
    // the actual ref, and the row is never finished here, failed or otherwise.
    if (advanced && advanced.unknown === true) {
      return { ok: false, reason: 'ref-update-unknown', error, delivery: row.id };
    }
    // The ref may still have moved (a crash mid-update, a partial write): only a read-back
    // proving it is still at the tip fails the row; anything else stays `preparing` so
    // reconcileIntegrations decides against the actual ref.
    let now = null;
    try { now = git.resolveCommit(repo, ref); } catch { now = null; }
    if (now === tip) {
      let finishError = null;
      try { store.finishDelivery(row.id, 'failed', { error }, actor); } catch (error2) { finishError = oneLine(error2); }
      return { ok: false, reason: 'ref-advance-failed', error, delivery: row.id, ...(finishError ? { finish_error: finishError } : {}) };
    }
    return { ok: false, reason: 'ref-advance-failed', error, delivery: row.id, ref_moved: now === commit ? true : 'unknown' };
  }
  // 7. Read back: the ref must name the new commit, and the commit must carry the assembled
  // tree with the single parent tip. The ref is NOT moved back on a mismatch: it moved, a person decides.
  // Only DEFINITIVE evidence fails the row: a ref resolving to a different 40-hex commit, or
  // commit facts that contradict the assembly. An `ok:false` facts result (a timed-out or
  // failed cat-file, with or without setup) is NOT definitive: with the ref on the right
  // commit it falls into the unknown read-back below and leaves the row `preparing` so
  // reconcileIntegrations decides against the actual ref.
  let back, facts;
  try {
    back = git.resolveCommit(repo, ref);
    facts = git.readCommitFacts(repo, commit);
  } catch (error) {
    // The read-back itself failed after the ref moved: the row stays `preparing` so
    // reconcileIntegrations decides against the actual ref.
    const message = oneLine(error);
    return { ok: false, reason: 'read-back-mismatch', error: message, expected: commit, actual: null, delivery: row.id, ref_moved: true };
  }
  const factsOk = !!facts && facts.ok === true && facts.tree === tree && Array.isArray(facts.parents) && facts.parents.length === 1 && facts.parents[0] === tip;
  const definitive = (typeof back === 'string' && HEX40.test(back) && back !== commit)
    || (!!facts && facts.ok === true && !factsOk);
  if (definitive) {
    const error = back !== commit
      ? `read-back mismatch: ${ref} resolves to ${back === null ? 'no commit' : back}, not ${commit}`
      : `read-back mismatch: commit ${commit} does not carry tree ${tree} with the single parent ${tip}`;
    const expected = { ref: commit, tree, parent: tip };
    const actual = { ref: back, tree: facts && facts.ok === true ? facts.tree : null, parents: facts && facts.ok === true ? facts.parents : null };
    try { store.finishDelivery(row.id, 'failed', { error, expected, actual }, actor); } catch { /* the row stays preparing for reconciliation */ }
    return { ok: false, reason: 'read-back-mismatch', error, expected, actual, delivery: row.id, ref_moved: true };
  }
  if (back !== commit || !factsOk) {
    // Unknown or transient read-back after the ref moved: the row stays `preparing`.
    const detail = back === null
      ? `${ref} did not resolve to a commit`
      : (facts && facts.error) || 'the new commit could not be inspected';
    const error = `read-back unknown: ${oneLine(detail)}`;
    return { ok: false, reason: 'read-back-mismatch', error, expected: commit, actual: null, delivery: row.id, ref_moved: true };
  }
  // 8. Record everything in one transaction. The `preparing` row is left as it is on a throw.
  let completed;
  try {
    completed = store.completeIntegration({ plan, item, delivery: row.id, fromSha: tip, toSha: commit, actor });
  } catch (error) {
    return { ok: false, reason: 'record-failed', error: oneLine(error), ref_moved: true, delivery: row.id };
  }
  return { ok: true, commit, tree, mode, plan_head: completed && completed.plan ? completed.plan.head_sha : commit, delivery: row.id };
}

/**
 * Reconcile one `preparing` integrate delivery row against the actual ref. Never moves a
 * ref and never redoes an integration blindly; every store or git failure is contained in
 * the row's result entry.
 * @param {{store: any, repo: string, plan: string, ref: string, row: any, actor: string, git: any}} input
 * @returns {{delivery: number, item: string|null, outcome: string, error?: string, [key: string]: any}}
 */
function reconcileOne({ store, repo, plan, ref, row, actor, git }) {
  const finish = (state, data) => {
    try { store.finishDelivery(row.id, state, data, actor); return null; }
    catch (error) { return oneLine(error); }
  };
  // A finish that returned an error (the finishDelivery threw) is not a terminal outcome: the
  // row is still `preparing`, so the result is retry-pending and a later reconcile decides again.
  const finished = (outcome, error, extra) => error
    ? { delivery: row.id, item: row.item ?? null, outcome: 'retry-pending', error }
    : { delivery: row.id, item: row.item ?? null, outcome, ...extra };
  const target = typeof row.target_sha === 'string' ? row.target_sha.toLowerCase() : null;
  const before = typeof row.before_sha === 'string' ? row.before_sha.toLowerCase() : null;
  if (row.data?.ref !== ref) {
    const error = finish('failed', { ref: row.data?.ref ?? null, expected: ref, reason: 'the delivery row names another ref' });
    return finished('failed-unexpected-ref', error);
  }
  let actual = null;
  try { actual = git.resolveCommit(repo, ref); } catch { actual = null; }
  if (target !== null && actual === target) {
    // The ref moved before the crash.
    const planNow = store.getPlan(plan);
    const itemNow = row.item ? store.getItem(row.item) : null;
    if (planNow && before !== null && planNow.head_sha === before && itemNow && itemNow.state === 'integration-pending') {
      try {
        store.completeIntegration({ plan, item: row.item, delivery: row.id, fromSha: before, toSha: target, actor });
        return { delivery: row.id, item: row.item, outcome: 'completed', ref, from: before, to: target };
      } catch (error) {
        // The ref is at the target and the plan/item still satisfy the completion
        // preconditions, so the transaction may have failed for a transient reason: the
        // row stays `preparing` for a later reconcile instead of being failed.
        return { delivery: row.id, item: row.item, outcome: 'retry-pending', error: oneLine(error) };
      }
    }
    if (planNow && planNow.head_sha === target && itemNow && itemNow.state === 'integrated') {
      const finishError = finish('done', null);
      return finished('finished', finishError);
    }
    const finishError = finish('failed', { ref, expected: target, actual, plan_head: planNow?.head_sha ?? null, item_state: itemNow?.state ?? null });
    return finished('failed-inconsistent', finishError);
  }
  if (before !== null && actual === before) {
    // The ref never moved.
    const finishError = finish('abandoned', { reason: 'ref was not moved' });
    return finished('abandoned', finishError);
  }
  if (actual === null) {
    // The ref did not resolve to a commit: a transient git/inspection failure looks the
    // same as a missing ref, and only definitive evidence may fail a `preparing` row, so
    // it stays `preparing` for a later reconcile to decide against the real ref.
    return { delivery: row.id, item: row.item ?? null, outcome: 'retry-pending', error: 'the plan ref did not resolve to a commit' };
  }
  // The ref resolved to another commit: fail and leave the ref untouched.
  const finishError = finish('failed', { ref, expected: target, actual });
  return finished('failed-unexpected-ref', finishError);
}

/**
 * Reconcile every `preparing` integrate delivery of the plan against the actual plan ref
 * (L3b): a row whose ref landed is completed or finished, a row whose ref never moved is
 * abandoned, anything else is failed. A store read or finish that fails never touched the
 * row: it stays `preparing` and is reported as `retry-pending`. A reconcile never moves a
 * ref and never throws for an expected failure.
 * @param {{store: any, repo: string, plan: string, actor: string, git?: any}} input
 * @returns {{ok: true, results: {delivery: number, item: string|null, outcome: string, error?: string}[]} | {ok: false, reason: string, error?: string}}
 */
export function reconcileIntegrations(input) {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { ok: false, reason: 'invalid-input', error: 'refused: reconcileIntegrations needs an input object' };
  }
  const { store, repo, plan, actor, git = { resolveCommit: defaultResolveCommit } } = input;
  if (!store || typeof store !== 'object' || typeof repo !== 'string' || !repo ||
      typeof plan !== 'string' || !plan || typeof actor !== 'string' || !actor.trim()) {
    return { ok: false, reason: 'invalid-input', error: 'refused: reconcileIntegrations needs a store, a repo, a plan id and a non-empty actor' };
  }
  let planRow;
  try {
    planRow = store.getPlan(plan);
  } catch (error) {
    return { ok: false, reason: 'record-failed', error: oneLine(error) };
  }
  if (planRow && !isLivePlanState(planRow.state)) {
    // A plan that left its live states with an integrate row still `preparing` (replaced,
    // failed or abandoned after the crash) would otherwise strand the item: the in-flight guard
    // keeps it integration-pending while no reconcile can ever resolve the row. The row is
    // abandoned with the evidence of why; nothing is completed and no ref is touched here.
    try {
      for (const row of store.listDeliveries({ plan, state: 'preparing' })) {
        if (row.kind !== 'integrate') continue;
        try { store.finishDelivery(row.id, 'abandoned', { reason: 'plan-not-live', plan_state: planRow.state }, actor); } catch { /* the row stays preparing and the next tick retries */ }
      }
    } catch { /* an unreadable store is reported by the normal path below */ }
  }
  if (!planRow || !isLivePlanState(planRow.state) || typeof planRow.branch !== 'string' || !planRow.branch) {
    return { ok: false, reason: 'plan-not-ready', error: `plan ${plan} is not a live plan with a branch` };
  }
  const ref = `refs/heads/${planRow.branch}`;
  let rows;
  try {
    rows = store.listDeliveries({ plan, state: 'preparing' });
  } catch (error) {
    return { ok: false, reason: 'record-failed', error: oneLine(error) };
  }
  const results = [];
  for (const row of rows) {
    if (row.kind !== 'integrate') continue;
    try {
      results.push(reconcileOne({ store, repo, plan, ref, row, actor, git }));
    } catch (error) {
      // A throw escaping reconcileOne (a store read failed) never touched the row: it stays
      // `preparing`, so the result is retry-pending, not a terminal failure.
      results.push({ delivery: row.id, item: row.item ?? null, outcome: 'retry-pending', error: oneLine(error) });
    }
  }
  return { ok: true, results };
}

/**
 * Integrate every integration-pending item of one plan in `seq` order (L3c): reconcile
 * leftover `preparing` rows first, then integrate each item from its latest finished
 * passing review. A reconcile that leaves a row `retry-pending` stops the run with that
 * retryable failure (and its delivery id) instead of starting new deliveries on top of an
 * unresolved row. A `conflict` or `baseline-not-in-tip` failure parks the item
 * (`base-stale`) and moves on; a `seam-failed` failure parks it (`check-failed`) only if a
 * re-read shows it is still integration-pending at the evaluated attempt (the seam is an
 * async gap an operator can act in) and moves on; a `seam-unavailable`, `plan-not-live`
 * or `ref-update-unknown` failure stops the run without parking (the item stays
 * integration-pending for a later retry); any other failure stops the run and is
 * returned unchanged.
 * The optional `limit` caps how many items integrateItem is called for (a seam run),
 * whatever the outcome; reconcile is not limited and always runs first. The `ok: true`
 * result always carries `more`: true when the limit stopped the run while further
 * integration-pending items remained, false otherwise. An invalid limit (zero, negative,
 * non-integer) is refused with reason 'invalid-input'.
 * Never throws for an expected failure.
 * @param {{store: any, repo: string, plan: string, seam: (input: {plan: string, item: string, commit: string, tree: string, parent: string, mode: string}) => any, actor: string, git?: any, limit?: number}} input
 * @returns {Promise<{ok: true, integrated: {item: string, commit: string, delivery: number}[], parked: {item: string, reason: string}[], more: boolean} | {ok: false, reason: string, error?: string, item?: string, delivery?: number, integrated?: {item: string, commit: string, delivery: number}[], parked?: {item: string, reason: string}[]}>}
 */
export async function integratePlanItems(input) {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { ok: false, reason: 'invalid-input', error: 'refused: integratePlanItems needs an input object' };
  }
  const { store, repo, plan, seam, actor, git = defaultGit, limit } = input;
  if (!store || typeof store !== 'object' || typeof repo !== 'string' || !repo ||
      typeof plan !== 'string' || !plan || typeof seam !== 'function' || typeof actor !== 'string' || !actor.trim()) {
    return { ok: false, reason: 'invalid-input', error: 'refused: integratePlanItems needs a store, a repo, a plan id, a seam function and a non-empty actor' };
  }
  let maxCalls = Infinity;
  if (limit !== undefined) {
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit <= 0) {
      return { ok: false, reason: 'invalid-input', error: 'refused: integratePlanItems limit must be a positive integer' };
    }
    maxCalls = limit;
  }
  const reconciled = reconcileIntegrations({ store, repo, plan, actor, git });
  if (reconciled.ok !== true) return /** @type {{ok: false, reason: string, error?: string}} */ (reconciled);
  const integrated = [];
  const parked = [];
  // A row the reconcile left `retry-pending` is unresolved: stop the batch and return the
  // retryable failure with its delivery id. Completed, finished, abandoned and failed rows
  // are resolved, so the run continues normally past them.
  const retry = reconciled.results.find((r) => r.outcome === 'retry-pending');
  if (retry) {
    return { ok: false, reason: 'delivery-retry-pending', error: retry.error ?? 'a preparing delivery is still unresolved', delivery: retry.delivery, integrated, parked };
  }
  let pending;
  try {
    pending = store.q('SELECT id FROM items WHERE plan_id = ? AND state = ? ORDER BY seq').all(plan, 'integration-pending');
  } catch (error) {
    return { ok: false, reason: 'record-failed', error: oneLine(error), integrated, parked };
  }
  let calls = 0;
  for (const { id } of pending) {
    // The limit counts items integrateItem was called for (a seam run), whatever the
    // outcome; an item stopped before its call (no review receipt) is not counted.
    if (calls >= maxCalls) break;
    let inputs;
    try {
      inputs = store.integrationInputs(id);
    } catch (error) {
      return { ok: false, reason: 'record-failed', error: oneLine(error), item: id, integrated, parked };
    }
    if (!inputs) return { ok: false, reason: 'no-review-receipt', item: id, integrated, parked };
    const outcome = await integrateItem({ store, repo, plan, item: id, snapshot: inputs.snapshot, receiptId: inputs.receiptId, seam, actor, git });
    calls += 1;
    if (outcome.ok !== true) {
      const res = /** @type {{reason: string, error?: string, attempt?: number}} */ (outcome);
      const parkTag = res.reason === 'seam-failed' ? 'check-failed'
        : res.reason === 'conflict' || res.reason === 'baseline-not-in-tip' ? 'base-stale' : null;
      if (!parkTag) {
        const withDelivery = /** @type {{delivery?: number}} */ (outcome).delivery;
        return { ok: false, reason: res.reason, error: res.error, item: id, ...(withDelivery !== undefined ? { delivery: withDelivery } : {}), integrated, parked };
      }
      // A seam failure is the one parkable failure with an async gap before it: the operator
      // may have requeued (or otherwise moved) the item while the seam ran. Re-read it and
      // park only if it is still integration-pending at the attempt that was evaluated;
      // otherwise the operator's action stands and the item is left exactly as it is.
      if (res.reason === 'seam-failed') {
        let itemNow;
        try {
          itemNow = store.getItem(id);
        } catch (error) {
          return { ok: false, reason: 'record-failed', error: oneLine(error), item: id, integrated, parked };
        }
        if (!itemNow || itemNow.state !== 'integration-pending' || itemNow.attempt !== res.attempt) continue;
      }
      try {
        store.transition(id, 'parked', { actor, parkTag, reason: res.error ?? res.reason, data: { plan, error: res.error ?? res.reason } });
      } catch (error) {
        return { ok: false, reason: 'record-failed', error: oneLine(error), item: id, integrated, parked };
      }
      parked.push({ item: id, reason: res.reason });
      continue;
    }
    integrated.push({ item: id, commit: outcome.commit, delivery: outcome.delivery });
  }
  // `more` is true only when the limit stopped the run while pending items remained
  // unattempted; a run that reached every pending item reports false.
  return { ok: true, integrated, parked, more: calls < pending.length };
}
