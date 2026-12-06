// Foreman L3a: assemble one reviewed item onto the plan tip as a new commit, without
// moving any ref. Tests build real temporary repositories and may run git there; the
// worktree under test is never touched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { TEST_ROOT } from './helpers.mjs';
import { makeRepo, commitAll, g } from './wf-helpers.mjs';
import { assembleSnapshot, resolveCommit, isAncestor, readCommitFacts } from '../src/foreman/git.mjs';
import { assembleItem } from '../src/foreman/integrate.mjs';

const realGit = { assembleSnapshot, resolveCommit, isAncestor, readCommitFacts };
const throwing = () => { throw new Error('git must not be called for invalid input'); };
const noGit = { assembleSnapshot: throwing, resolveCommit: throwing, isAncestor: throwing, readCommitFacts: throwing };

function setup(t, name) {
  const base = path.join(TEST_ROOT, `fm-integrate-${name}-${crypto.randomBytes(3).toString('hex')}`);
  fs.mkdirSync(base, { recursive: true });
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const repo = path.join(base, 'repo');
  const B = makeRepo(repo, { 'a.txt': 'one\n' });
  return { base, repo, B };
}

/** A side commit on a branch off `base`, ending back on main with a clean worktree. */
function side(repo, branch, base, files, msg = 'side') {
  g(repo, 'checkout', '-q', '-b', branch, base);
  for (const [rel, content] of Object.entries(files)) fs.writeFileSync(path.join(repo, rel), content);
  const sha = commitAll(repo, msg);
  g(repo, 'checkout', '-q', 'main');
  return sha;
}

const treeOf = (repo, sha) => g(repo, 'rev-parse', `${sha}^{tree}`).trim();
const snapshotOf = (repo, sha, baseline) => ({ sha, tree: treeOf(repo, sha), baseline });
const refsOf = (repo) => g(repo, 'for-each-ref', '--format=%(refname) %(objectname)');
const headOf = (repo) => g(repo, 'rev-parse', 'HEAD').trim();
const refsState = (repo) => ({ refs: refsOf(repo), head: headOf(repo), status: g(repo, 'status', '--porcelain') });
const parentsOf = (repo, sha) => g(repo, 'rev-list', '--parents', '-n', '1', sha).trim().split(' ');
const IDENTITY = 'Orch Foreman foreman@orch.invalid';

test('fast-forward: tip == baseline keeps the snapshot tree with one parent and the Foreman identity', (t) => {
  const { repo, B } = setup(t, 'ff');
  const S = side(repo, 'snap', B, { 'item.txt': 'item change\n' });
  const before = refsState(repo);
  const res = assembleItem({ repo, tip: B, snapshot: snapshotOf(repo, S, B), itemId: 'alpha-0001', receiptId: 'r1' });
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'fast-forward');
  assert.equal(res.parent, B);
  assert.match(res.commit, /^[0-9a-f]{40}$/);
  assert.equal(g(repo, 'rev-parse', `${res.commit}^{tree}`).trim(), treeOf(repo, S), 'commit tree is the snapshot tree');
  assert.deepEqual(parentsOf(repo, res.commit), [res.commit, B], 'exactly one parent: the tip');
  assert.equal(g(repo, 'log', '-1', '--format=%B', res.commit).trim(), 'Integrate item alpha-0001 (review r1)');
  assert.equal(g(repo, 'log', '-1', '--format=%an %ae', res.commit).trim(), IDENTITY, 'author');
  assert.equal(g(repo, 'log', '-1', '--format=%cn %ce', res.commit).trim(), IDENTITY, 'committer');
  assert.deepEqual(refsState(repo), before, 'no ref moved and the worktree is untouched');
  assert.equal(g(repo, 'cat-file', '-t', res.commit).trim(), 'commit', 'the object persists in the real repository');
  g(repo, 'cat-file', '-e', res.commit);
  g(repo, 'cat-file', '-e', res.tree);
  g(repo, 'fsck', '--no-dangling');
});

test('merge: a moved tip merges both changes with one parent and moves no ref', (t) => {
  const { repo, B } = setup(t, 'merge');
  const S = side(repo, 'snap', B, { 'item.txt': 'item change\n' });
  const P = side(repo, 'tipb', B, { 'tip.txt': 'tip change\n' });
  const before = refsState(repo);
  assert.equal(before.status, '', 'the worktree starts clean');
  const res = assembleItem({ repo, tip: P, snapshot: snapshotOf(repo, S, B), itemId: 'alpha-0002', receiptId: 'r2' });
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'merge');
  assert.equal(res.parent, P);
  assert.deepEqual(parentsOf(repo, res.commit), [res.commit, P], 'exactly one parent: the tip');
  assert.equal(g(repo, 'show', `${res.commit}:item.txt`), 'item change\n', 'the snapshot change is present');
  assert.equal(g(repo, 'show', `${res.commit}:tip.txt`), 'tip change\n', 'the tip change is present');
  assert.equal(g(repo, 'show', `${res.commit}:a.txt`), 'one\n', 'shared content is unchanged');
  assert.equal(g(repo, 'log', '-1', '--format=%B', res.commit).trim(), 'Integrate item alpha-0002 (review r2)');
  assert.deepEqual(refsState(repo), before, 'no ref moved and the worktree and index are untouched');
  assert.equal(g(repo, 'cat-file', '-t', res.commit).trim(), 'commit', 'the object persists in the real repository');
});

test('conflict: both sides changing the same lines refuses and creates nothing', (t) => {
  const { repo, B } = setup(t, 'conflict');
  const S = side(repo, 'snap', B, { 'same.txt': 'snapshot side\n' });
  const P = side(repo, 'tipb', B, { 'same.txt': 'tip side\n' });
  const before = refsState(repo);
  const res = assembleItem({ repo, tip: P, snapshot: snapshotOf(repo, S, B), itemId: 'alpha-0003', receiptId: 'r3' });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'conflict');
  assert.equal(res.conflict, true);
  assert.deepEqual(res.files, ['same.txt'], 'the conflicted file is listed');
  assert.deepEqual(refsState(repo), before, 'the plan ref, every ref, HEAD, worktree and index are identical');
});

test('baseline not in tip: an unrelated history refuses assembly', (t) => {
  const { repo, B } = setup(t, 'orphan');
  const S = side(repo, 'snap', B, { 'item.txt': 'item change\n' });
  g(repo, 'checkout', '-q', '--orphan', 'side');
  fs.writeFileSync(path.join(repo, 'side.txt'), 'unrelated\n');
  const T = commitAll(repo, 'unrelated history');
  const before = refsState(repo);
  const res = assembleItem({ repo, tip: T, snapshot: snapshotOf(repo, S, B), itemId: 'alpha-0004', receiptId: 'r4' });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'baseline-not-in-tip');
  assert.deepEqual(refsState(repo), before, 'nothing was created');
});

test('snapshot mismatch: wrong tree, two parents, wrong parent and non-commits refuse assembly', (t) => {
  const { base, repo, B } = setup(t, 'mismatch');
  const S = side(repo, 'snap', B, { 'item.txt': 'item change\n' });
  const P = side(repo, 'tipb', B, { 'tip.txt': 'tip change\n' });
  const treeB = treeOf(repo, B);
  const blobFile = path.join(base, 'blob.txt');
  fs.writeFileSync(blobFile, 'blob\n');
  const blob = g(repo, 'hash-object', '-w', blobFile).trim();
  assert.match(blob, /^[0-9a-f]{40}$/);
  g(repo, 'checkout', '-q', '-b', 'm1', B);
  fs.writeFileSync(path.join(repo, 'm1.txt'), 'm1\n');
  const M1 = commitAll(repo, 'm1');
  g(repo, 'checkout', '-q', '-b', 'm2', B);
  fs.writeFileSync(path.join(repo, 'm2.txt'), 'm2\n');
  const M2 = commitAll(repo, 'm2');
  g(repo, 'checkout', '-q', 'm1');
  g(repo, 'merge', '--no-ff', '-q', 'm2', '-m', 'merge m2');
  const M = g(repo, 'rev-parse', 'HEAD').trim();
  g(repo, 'checkout', '-q', 'main');
  assert.equal(parentsOf(repo, M).length, 3, 'the fixture really has two parents');
  /** @type {[string, {sha: string, tree: string, baseline: string}][]} */
  const cases = [
    ['wrong tree', { sha: S, tree: treeB, baseline: B }],
    ['two parents', { sha: M, tree: treeOf(repo, M), baseline: M1 }],
    ['wrong parent', { sha: S, tree: treeOf(repo, S), baseline: P }],
    ['tree sha as commit', { sha: treeB, tree: treeB, baseline: B }],
    ['blob sha as commit', { sha: blob, tree: treeB, baseline: B }],
  ];
  for (const [name, snapshot] of cases) {
    const before = refsState(repo);
    const res = assembleItem({ repo, tip: P, snapshot, itemId: 'alpha-0005', receiptId: 'r5' });
    assert.equal(res.ok, false, name);
    assert.equal(res.reason, 'snapshot-mismatch', name);
    assert.deepEqual(refsState(repo), before, `nothing was created (${name})`);
  }
});

test('invalid input: refused before any git call', (t) => {
  const { base, repo, B } = setup(t, 'invalid');
  const S = side(repo, 'snap', B, { 'item.txt': 'item change\n' });
  const good = { sha: S, tree: treeOf(repo, S), baseline: B };
  /** @type {[string, {tip: string, snapshot: {sha: string, tree: string, baseline: string}, itemId: string, receiptId: string}][]} */
  const bad = [
    ['uppercase tip', { tip: B.toUpperCase(), snapshot: good, itemId: 'alpha-0006', receiptId: 'r6' }],
    ['short snapshot sha', { tip: B, snapshot: { ...good, sha: 'abc123' }, itemId: 'alpha-0006', receiptId: 'r6' }],
    ['bad item id', { tip: B, snapshot: good, itemId: 'nope', receiptId: 'r6' }],
    ['uppercase item id', { tip: B, snapshot: good, itemId: 'ABC-0006', receiptId: 'r6' }],
    ['receipt with space', { tip: B, snapshot: good, itemId: 'alpha-0006', receiptId: 'has space' }],
    ['receipt too long', { tip: B, snapshot: good, itemId: 'alpha-0006', receiptId: `${'r'.repeat(81)}` }],
  ];
  for (const [name, input] of bad) {
    const res = assembleItem({ repo, ...input, git: noGit });
    assert.equal(res.ok, false, name);
    assert.equal(res.reason, 'invalid-input', name);
  }
  const missing = path.join(base, 'no-such-repo');
  for (const [name, message] of [['empty message', ''], ['NUL message', 'has\0nul'], ['long message', 'x'.repeat(501)]]) {
    /** @type {any} */
    const res = assembleSnapshot(missing, { tip: B, baseline: B, snapshot: S, message });
    assert.equal(res.ok, false, name);
    assert.match(res.error, /message/, `${name} is refused before any git call, even with a missing repo`);
  }
});

test('assembleItem refuses a missing or non-object input instead of throwing', () => {
  /** @type {any} */
  let missing = null;
  assert.doesNotThrow(() => {
    // @ts-expect-error: a missing input must be refused, not throw
    missing = assembleItem();
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'invalid-input');
  /** @type {any[]} */
  const bad = [null, 'x', []];
  for (const input of bad) {
    /** @type {any} */
    let res = null;
    assert.doesNotThrow(() => { res = assembleItem(input); });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'invalid-input');
  }
});

test('git failure injection: a throwing isAncestor becomes git-failure, not an exception', (t) => {
  const { repo, B } = setup(t, 'inject');
  const S = side(repo, 'snap', B, { 'item.txt': 'item change\n' });
  const P = side(repo, 'tipb', B, { 'tip.txt': 'tip change\n' });
  const injected = { ...realGit, isAncestor: () => { throw new Error('boom'); } };
  const res = assembleItem({ repo, tip: P, snapshot: snapshotOf(repo, S, B), itemId: 'alpha-0007', receiptId: 'r7', git: injected });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'git-failure');
  assert.match(res.error, /boom/);
});

test('conflict: non-ASCII and space names come back unquoted', (t) => {
  const { repo, B } = setup(t, 'conflict-names');
  const accented = 'caf\u00e9.txt';
  const spaced = 'with space.txt';
  const S = side(repo, 'snap', B, { [accented]: 'snapshot side\n', [spaced]: 'snapshot side\n' });
  const P = side(repo, 'tipb', B, { [accented]: 'tip side\n', [spaced]: 'tip side\n' });
  const before = refsState(repo);
  const res = assembleItem({ repo, tip: P, snapshot: snapshotOf(repo, S, B), itemId: 'alpha-0008', receiptId: 'r8' });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'conflict');
  assert.equal(res.conflict, true);
  assert.deepEqual([...res.files].sort(), [accented, spaced].sort(), 'exactly the two real names, not quoted forms');
  assert.deepEqual(refsState(repo), before, 'the plan ref, every ref, HEAD, worktree and index are identical');
});

test('setup failure: a missing repository path is git-failure, not snapshot-mismatch', (t) => {
  const { base, repo, B } = setup(t, 'missing-repo');
  const S = side(repo, 'snap', B, { 'item.txt': 'item change\n' });
  const missing = path.join(base, 'no-such-repo');
  const facts = readCommitFacts(missing, S);
  assert.equal(facts.ok, false);
  assert.equal(facts.setup, true);
  const res = assembleItem({ repo: missing, tip: B, snapshot: snapshotOf(repo, S, B), itemId: 'alpha-0009', receiptId: 'r9' });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'git-failure');
});

test('unresolvable tip: an unknown 40-hex id is git-failure', (t) => {
  const { repo, B } = setup(t, 'bad-tip');
  const S = side(repo, 'snap', B, { 'item.txt': 'item change\n' });
  const tip = '0123456789abcdef0123456789abcdef01234567';
  assert.equal(resolveCommit(repo, tip), null, 'the fixture id really names no commit');
  const res = assembleItem({ repo, tip, snapshot: snapshotOf(repo, S, B), itemId: 'alpha-0010', receiptId: 'r10' });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'git-failure');
});

test('git version: the merge path refuses with an actionable message on git older than 2.40 (injected version); 2.40 merges and fast-forward needs no floor', (t) => {
  const { repo, B } = setup(t, 'old-git');
  const S = side(repo, 'snap', B, { 'item.txt': 'item change\n' });
  const P = side(repo, 'tipb', B, { 'tip.txt': 'tip change\n' });
  const before = refsState(repo);
  const old = assembleSnapshot(repo, { tip: P, baseline: B, snapshot: S, message: 'm' }, { version: 'git version 2.39.5' });
  assert.equal(old.ok, false);
  assert.ok(!old.ok && 'error' in old && /git 2\.40 or later/.test(old.error), JSON.stringify(old));
  assert.ok(!old.ok && 'error' in old && /2\.39\.5/.test(old.error), JSON.stringify(old));
  assert.ok(!old.ok && 'error' in old && /upgrade git/.test(old.error), JSON.stringify(old));
  assert.deepEqual(refsState(repo), before, 'nothing was created');
  const exact = assembleSnapshot(repo, { tip: P, baseline: B, snapshot: S, message: 'm' }, { version: 'git version 2.40.0' });
  assert.equal(exact.ok, true, JSON.stringify(exact));
  assert.equal(exact.mode, 'merge');
  // The fast-forward path does not call merge-tree, so it needs no 2.40.
  const ff = assembleSnapshot(repo, { tip: B, baseline: B, snapshot: S, message: 'm' }, { version: 'git version 2.20.1' });
  assert.equal(ff.ok, true, JSON.stringify(ff));
  assert.equal(ff.mode, 'fast-forward');
});
