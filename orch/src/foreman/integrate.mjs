// Foreman plan integration: assemble one reviewed item onto the plan tip (LANDING L3a).
//
// assembleItem validates the item's reviewed snapshot and builds (never moves to) the
// commit that would become the next plan tip. It never throws for an expected failure:
// every refusal is a `{ok: false, reason, ...}` result. Nothing here moves a ref, writes
// a database row or runs an item check; a later slice wires this in.

import { assembleSnapshot as defaultAssembleSnapshot, resolveCommit as defaultResolveCommit, isAncestor as defaultIsAncestor, readCommitFacts as defaultReadCommitFacts } from './git.mjs';
import { isItemId } from './schema.mjs';

const HEX40 = /^[0-9a-f]{40}$/;
const RECEIPT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;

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
