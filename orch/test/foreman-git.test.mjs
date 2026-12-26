// Foreman git inspection: a worker can write the worktree's git config, and git runs programs the
// config names (a clean filter, an fsmonitor, an external diff). These tests prove that no program
// the worker configures runs, including when the config changes between Foreman looking at the
// repository and git running (the window a "check, then run" design would leave open).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { TEST_ROOT } from './helpers.mjs';
import { makeRepo } from './wf-helpers.mjs';
import { gitSafe, openInspection, carryReviewTree, reviewTree as inspectReviewTree, refAbsent, advanceRef } from '../src/foreman/git.mjs';
import { IGNORED_LISTING_BUDGET, ignoredOutsideAllowlist } from '../src/foreman/acceptance.mjs';
import { worktreeFingerprint } from '../src/foreman/progress.mjs';

const fwd = (p) => p.replace(/\\/g, '/');
const sh = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', windowsHide: true });
const stamp = (p) => { const s = fs.statSync(p, { bigint: true }); return `${s.dev}:${s.ino}:${s.birthtimeNs}`; };
function fixtureResource(dir) {
  const common = path.join(dir, '.git');
  return { state: 'present', confirmed_at: 'fixture', path: dir, common_dir: common, common_identity: stamp(common), identity: { path: stamp(dir), admin_dir: common, admin: stamp(common) } };
}
function reviewTree(dir, baseline, written = [], ref = null, allowlist = [], seam = () => {}) {
  return inspectReviewTree(dir, baseline, written, ref, ref ? ['a.txt', ...allowlist] : allowlist, seam, ref ? fixtureResource(dir) : null);
}

test('snapshot rejects a mismatched trusted destination before writing', (t) => {
  const c = setup(t, 'destination');
  const other = path.join(c.base, 'other');
  makeRepo(other, { 'a.txt': 'other' });
  const resource = fixtureResource(c.dir);
  resource.common_dir = path.join(other, '.git');
  resource.common_identity = stamp(resource.common_dir);
  const result = inspectReviewTree(c.dir, sh(c.dir, 'rev-parse', 'HEAD').trim(), [], 'refs/orch/review/mismatch', ['a.txt'], undefined, resource);
  assert.equal(result.ok, false);
  assert.notEqual(gitSafe(other, ['show-ref', '--verify', 'refs/orch/review/mismatch']).status, 0);
});

test('snapshot detects a second edit to an already modified file', (t) => {
  const c = setup(t, 'second-edit');
  const result = reviewTree(c.dir, sh(c.dir, 'rev-parse', 'HEAD').trim(), [], 'refs/orch/review/race-content', [], () => fs.writeFileSync(path.join(c.dir, 'a.txt'), 'another edit\n'));
  assert.equal(result.ok, false);
  assert.match(result.error, /content changed/);
  assert.notEqual(gitSafe(c.dir, ['show-ref', '--verify', 'refs/orch/review/race-content']).status, 0);
});

/** A repository with a tracked, then modified, file and a program-writing script. */
function setup(t, name) {
  const base = path.join(TEST_ROOT, `fm-git-${name}-${process.pid}-${Date.now()}`);
  const dir = path.join(base, 'repo');
  makeRepo(dir, { 'a.txt': 'one\n', '.gitattributes': '*.txt filter=evil diff=evil\n', '.gitignore': 'hidden.log\n' });
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const marker = path.join(base, 'ran.txt');
  const script = path.join(base, 'mark.cjs'); // CommonJS: the package is an ES module package
  fs.writeFileSync(script, `require('fs').appendFileSync(${JSON.stringify(marker)}, 'ran\\n');\nprocess.stdin.resume();process.stdin.on('data',()=>{});process.stdin.on('end',()=>{});\n`);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one and more\n'); // size changed, so git has to look at the content
  fs.writeFileSync(path.join(dir, 'hidden.log'), 'x');
  const command = `node "${fwd(script)}"`;
  /** Every way a repository config can make git run a program. */
  const plant = (cfg) => {
    sh(dir, 'config', '--file', cfg, 'filter.evil.clean', command);
    sh(dir, 'config', '--file', cfg, 'filter.evil.smudge', command);
    sh(dir, 'config', '--file', cfg, 'filter.evil.process', command);
    sh(dir, 'config', '--file', cfg, 'diff.evil.textconv', command);
    sh(dir, 'config', '--file', cfg, 'diff.external', command);
    sh(dir, 'config', '--file', cfg, 'core.fsmonitor', command);
    sh(dir, 'config', '--file', cfg, 'core.hooksPath', fwd(base));
  };
  return { base, dir, marker, command, plant, cfg: path.join(dir, '.git', 'config') };
}

const ran = (c) => fs.existsSync(c.marker);

function carryFixture(t) {
  const c = setup(t, 'carry');
  sh(c.dir, 'reset', '--hard', 'HEAD');
  const baseline = sh(c.dir, 'rev-parse', 'HEAD').trim();
  fs.writeFileSync(path.join(c.dir, 'a.txt'), 'reviewed\n');
  fs.writeFileSync(path.join(c.dir, 'binary'), Buffer.from([0, 1, 255]));
  fs.rmSync(path.join(c.dir, '.gitattributes'));
  fs.writeFileSync(path.join(c.dir, 'new.txt'), 'new\n');
  const snap = reviewTree(c.dir, baseline, [], 'refs/orch/review/carry', ['binary', '.gitattributes', 'new.txt']);
  assert.equal(snap.ok, true, snap.error);
  const wt = path.join(c.base, 'fresh');
  sh(c.dir, 'worktree', 'add', '-q', '-b', 'correction', wt, baseline);
  const admin = sh(wt, 'rev-parse', '--absolute-git-dir').trim();
  const common = path.join(c.dir, '.git');
  const resource = { state: 'present', confirmed_at: 'fixture', path: wt, common_dir: common, common_identity: stamp(common), identity: { path: stamp(wt), admin_dir: admin, admin: stamp(admin) } };
  const allowed = ['a.txt', 'binary', '.gitattributes', 'new.txt'];
  return { ...c, baseline, snap, wt, resource, allowed, carry: () => carryReviewTree(wt, baseline, snap.sha, snap.tree, allowed, resource) };
}

test('carry restores snapshot as unstaged changes and preserves setup output and branch', (t) => {
  const c = carryFixture(t);
  fs.writeFileSync(path.join(c.wt, 'setup-output'), 'keep');
  const branch = sh(c.wt, 'symbolic-ref', 'HEAD');
  const result = c.carry();
  assert.equal(result.ok, true, result.error);
  assert.equal(sh(c.wt, 'symbolic-ref', 'HEAD'), branch);
  assert.equal(sh(c.wt, 'rev-parse', 'HEAD').trim(), c.baseline);
  assert.equal(sh(c.wt, 'diff', '--cached', '--name-only'), '');
  assert.equal(fs.readFileSync(path.join(c.wt, 'setup-output'), 'utf8'), 'keep');
  assert.deepEqual(fs.readFileSync(path.join(c.wt, 'binary')), Buffer.from([0, 1, 255]));
  const digest = crypto.createHash('sha256').update('keep').digest('hex');
  const actual = inspectReviewTree(c.wt, c.baseline, [{ path: 'setup-output', sha256: digest }], null, c.allowed);
  assert.equal(actual.tree, c.snap.tree);
});

test('carry preserves checkout conversion, executable mode and symlinks where supported', (t) => {
  const c = setup(t, 'carry-modes');
  sh(c.dir, 'reset', '--hard', 'HEAD');
  sh(c.dir, 'config', 'core.autocrllf', 'true');
  const baseline = sh(c.dir, 'rev-parse', 'HEAD').trim();
  fs.writeFileSync(path.join(c.dir, 'a.txt'), 'changed\r\n');
  fs.writeFileSync(path.join(c.dir, 'script'), '#!/bin/sh\n');
  if (process.platform !== 'win32') fs.chmodSync(path.join(c.dir, 'script'), 0o755);
  let link = false;
  try { fs.symlinkSync('a.txt', path.join(c.dir, 'link')); link = true; } catch { /* host does not permit symlinks */ }
  const allowed = ['a.txt', 'script', ...(link ? ['link'] : [])];
  const snap = reviewTree(c.dir, baseline, [], 'refs/orch/review/modes', allowed);
  assert.equal(snap.ok, true, snap.error);
  const wt = path.join(c.base, 'fresh');
  sh(c.dir, 'worktree', 'add', '-q', '-b', 'modes', wt, baseline);
  const common = path.join(c.dir, '.git'), admin = sh(wt, 'rev-parse', '--absolute-git-dir').trim();
  const resource = { state: 'present', confirmed_at: 'fixture', path: wt, common_dir: common, common_identity: stamp(common), identity: { path: stamp(wt), admin_dir: admin, admin: stamp(admin) } };
  const result = carryReviewTree(wt, baseline, snap.sha, snap.tree, allowed, resource);
  assert.equal(result.ok, true, result.error);
  assert.equal(fs.readFileSync(path.join(wt, 'a.txt'), 'utf8'), 'changed\r\n');
  if (process.platform !== 'win32') assert.ok(fs.statSync(path.join(wt, 'script')).mode & 0o111);
  if (link) assert.equal(fs.readlinkSync(path.join(wt, 'link')), 'a.txt');
  assert.equal(inspectReviewTree(wt, baseline).tree, snap.tree);
});

test('carry refuses mismatched identity, baseline, tree, scope, dirty files and collisions', (t) => {
  const c = carryFixture(t);
  const carry = (base = c.baseline, tree = c.snap.tree, allowed = c.allowed, resource = c.resource) => carryReviewTree(c.wt, base, c.snap.sha, tree, allowed, resource);
  assert.equal(carry(c.snap.sha).ok, false);
  assert.equal(carry(c.baseline, c.baseline).ok, false);
  assert.equal(carry(c.baseline, c.snap.tree, []).ok, false);
  assert.equal(carry(c.baseline, c.snap.tree, c.allowed, { ...c.resource, common_identity: 'changed' }).ok, false);
  fs.writeFileSync(path.join(c.wt, 'a.txt'), 'local');
  assert.equal(carry().ok, false);
  sh(c.wt, 'add', 'a.txt');
  assert.equal(carry().ok, false);
  sh(c.wt, 'reset', '--hard', 'HEAD');
  sh(c.wt, 'update-index', '--assume-unchanged', 'a.txt');
  assert.equal(carry().ok, false);
  sh(c.wt, 'update-index', '--no-assume-unchanged', 'a.txt');
  sh(c.wt, 'checkout', '--', 'a.txt');
  fs.writeFileSync(path.join(c.wt, 'new.txt'), 'setup');
  assert.equal(carry().ok, false);
  assert.equal(fs.readFileSync(path.join(c.wt, 'new.txt'), 'utf8'), 'setup');
  assert.equal(sh(c.wt, 'rev-parse', 'HEAD').trim(), c.baseline);
});

test('carry reports a potentially partial operation when reset fails', (t) => {
  const c = carryFixture(t);
  const original = childProcess.spawnSync;
  Object.defineProperty(childProcess, 'spawnSync', { configurable: true, writable: true, value: function (command, args, options) {
    if (args.includes('reset') && args.includes('--mixed')) return { status: 1, stderr: 'reset failed', stdout: '' };
    return original(command, args, options);
  } });
  syncBuiltinESMExports();
  try {
    const result = c.carry();
    assert.equal(result.ok, false);
    assert.equal(result.partial, true);
    assert.match(result.error, /partially applied.*reset failed/);
  } finally {
    Object.defineProperty(childProcess, 'spawnSync', { configurable: true, writable: true, value: original });
    syncBuiltinESMExports();
  }
});

test('review tree includes allowed ignored content and excludes orch-written files', (t) => {
  const c = setup(t, 'snapshot-ignored');
  const baseline = sh(c.dir, 'rev-parse', 'HEAD').trim();
  fs.writeFileSync(path.join(c.dir, 'generated.txt'), 'orch');
  fs.appendFileSync(path.join(c.dir, '.git', 'info', 'exclude'), '\nunrelated.log\n');
  fs.writeFileSync(path.join(c.dir, 'unrelated.log'), 'unrelated');
  const digest = crypto.createHash('sha256').update('orch').digest('hex');
  const tree = reviewTree(c.dir, baseline, [{ path: 'generated.txt', sha256: digest }], 'refs/orch/review/test', ['hidden.log']);
  assert.equal(tree.ok, true, tree.error);
  assert.equal(gitSafe(c.dir, ['show', `${tree.sha}:hidden.log`]).stdout, 'x');
  assert.notEqual(gitSafe(c.dir, ['cat-file', '-e', `${tree.sha}:generated.txt`]).status, 0);
  assert.notEqual(gitSafe(c.dir, ['cat-file', '-e', `${tree.sha}:unrelated.log`]).status, 0);
  fs.writeFileSync(path.join(c.dir, 'hidden.log'), 'changed');
  assert.notEqual(reviewTree(c.dir, baseline, [{ path: 'generated.txt', sha256: digest }], null, ['hidden.log']).tree, tree.tree);
});

test('review tree treats ignored allowed filenames as literal pathspecs', (t) => {
  const c = setup(t, 'snapshot-literal');
  const baseline = sh(c.dir, 'rev-parse', 'HEAD').trim();
  fs.appendFileSync(path.join(c.dir, '.git', 'info', 'exclude'), '\n*.log\n');
  fs.writeFileSync(path.join(c.dir, 'result[1].log'), 'literal');
  fs.writeFileSync(path.join(c.dir, 'result1.log'), 'other');
  const tree = reviewTree(c.dir, baseline, [], 'refs/orch/review/literal', ['result[1].log']);
  assert.equal(tree.ok, true, tree.error);
  assert.equal(gitSafe(c.dir, ['show', `${tree.sha}:result[1].log`]).stdout, 'literal');
  assert.notEqual(gitSafe(c.dir, ['cat-file', '-e', `${tree.sha}:result1.log`]).status, 0);
});

test('review tree allows selected ignored descendants but refuses ordinary descendants', (t) => {
  const c = setup(t, 'snapshot-ignored-directory');
  const baseline = sh(c.dir, 'rev-parse', 'HEAD').trim();
  fs.appendFileSync(path.join(c.dir, '.git', 'info', 'exclude'), '\nresults/*.log\n');
  fs.mkdirSync(path.join(c.dir, 'results'));
  fs.writeFileSync(path.join(c.dir, 'results', 'allowed.log'), 'ignored');
  const accepted = reviewTree(c.dir, baseline, [], 'refs/orch/review/ignored-dir', ['results']);
  assert.equal(accepted.ok, true, accepted.error);
  assert.equal(gitSafe(c.dir, ['show', `${accepted.sha}:results/allowed.log`]).stdout, 'ignored');
  fs.writeFileSync(path.join(c.dir, 'results', 'ordinary.txt'), 'ordinary');
  const refused = reviewTree(c.dir, baseline, [], 'refs/orch/review/ordinary-dir', ['results']);
  assert.equal(refused.ok, false);
  assert.equal(refused.scope, true, refused.error);
  assert.match(refused.error, /results\/ordinary\.txt/);
  assert.notEqual(gitSafe(c.dir, ['show-ref', '--verify', 'refs/orch/review/ordinary-dir']).status, 0);
});

test('review tree uses the setup listing budget and skips listing for an empty allowlist', (t) => {
  const c = setup(t, 'snapshot-listing-budget');
  const baseline = sh(c.dir, 'rev-parse', 'HEAD').trim();
  const original = childProcess.spawnSync;
  let listings = 0;
  Object.defineProperty(childProcess, 'spawnSync', { configurable: true, writable: true, value: function (command, args, options) {
    if (args.includes('ls-files') && args.includes('--ignored')) {
      listings++;
      assert.equal(options.maxBuffer, IGNORED_LISTING_BUDGET.maxBuffer);
      assert.equal(options.timeout, IGNORED_LISTING_BUDGET.timeout);
      return { status: 0, stderr: '', stdout: 'unrelated/ignored-file\0'.repeat(190000) + 'hidden.log\0' };
    }
    return original(command, args, options);
  } });
  syncBuiltinESMExports();
  try {
    const tree = reviewTree(c.dir, baseline, [], null, ['hidden.log']);
    assert.equal(tree.ok, true, tree.error);
    assert.equal(listings, 1);
    assert.equal(reviewTree(c.dir, baseline).ok, true);
    assert.equal(listings, 1);
  } finally {
    Object.defineProperty(childProcess, 'spawnSync', { configurable: true, writable: true, value: original });
    syncBuiltinESMExports();
  }
});

test('review tree rejects a nested unborn repository as a scope violation', (t) => {
  const c = setup(t, 'snapshot-unborn');
  const baseline = sh(c.dir, 'rev-parse', 'HEAD').trim();
  fs.mkdirSync(path.join(c.dir, 'nested'));
  sh(path.join(c.dir, 'nested'), 'init', '-q');
  fs.writeFileSync(path.join(c.dir, 'nested', 'new.txt'), 'new');
  const result = reviewTree(c.dir, baseline, [], 'refs/orch/review/unborn');
  assert.equal(result.scope, true, result.error);
  assert.notEqual(gitSafe(c.dir, ['show-ref', '--verify', 'refs/orch/review/unborn']).status, 0);
});

test('review tree rejects an ignored allowlisted unborn repository without publishing a ref', (t) => {
  const c = setup(t, 'snapshot-ignored-unborn');
  const baseline = sh(c.dir, 'rev-parse', 'HEAD').trim();
  fs.appendFileSync(path.join(c.dir, '.git', 'info', 'exclude'), '\nnested/\n');
  fs.mkdirSync(path.join(c.dir, 'nested'));
  sh(path.join(c.dir, 'nested'), 'init', '-q');
  fs.writeFileSync(path.join(c.dir, 'nested', 'new.txt'), 'new');
  const result = reviewTree(c.dir, baseline, [], 'refs/orch/review/ignored-unborn', ['nested']);
  assert.equal(result.ok, false);
  assert.equal(result.scope, true, result.error);
  assert.notEqual(gitSafe(c.dir, ['show-ref', '--verify', 'refs/orch/review/ignored-unborn']).status, 0);
});

test('review tree does not publish a ref if status changes during the snapshot', (t) => {
  const c = setup(t, 'snapshot-race');
  const baseline = sh(c.dir, 'rev-parse', 'HEAD').trim();
  const result = reviewTree(c.dir, baseline, [], 'refs/orch/review/race', [], () => fs.writeFileSync(path.join(c.dir, 'new.txt'), 'changed'));
  assert.equal(result.ok, false);
  assert.match(result.error, /status changed/);
  assert.notEqual(gitSafe(c.dir, ['show-ref', '--verify', 'refs/orch/review/race']).status, 0);
});

test('review snapshot keeps index and head unchanged and never runs worker config', (t) => {
  const c = setup(t, 'snapshot');
  const baseline = sh(c.dir, 'rev-parse', 'HEAD').trim();
  const index = fs.readFileSync(path.join(c.dir, '.git', 'index'));
  c.plant(c.cfg);
  const before = gitSafe(c.dir, ['status', '--porcelain=v1', '-z', '--untracked-files=all']).stdout;
  const snap = reviewTree(c.dir, baseline, [], 'refs/orch/review/test/a1');
  assert.equal(snap.ok, true, snap.error);
  assert.equal(sh(c.dir, 'rev-parse', 'refs/orch/review/test/a1'), `${snap.sha}\n`);
  assert.equal(gitSafe(c.dir, ['status', '--porcelain=v1', '-z', '--untracked-files=all']).stdout, before);
  assert.deepEqual(fs.readFileSync(path.join(c.dir, '.git', 'index')), index);
  assert.equal(sh(c.dir, 'rev-parse', 'HEAD').trim(), baseline);
  assert.equal(ran(c), false);
  assert.equal(reviewTree(c.dir, baseline).tree, snap.tree);
});

test('review snapshot refuses gitlinks', (t) => {
  const c = setup(t, 'gitlink');
  makeRepo(path.join(c.dir, 'nested'), { 'file.txt': 'nested\n' });
  const baseline = sh(c.dir, 'rev-parse', 'HEAD').trim();
  const snap = reviewTree(c.dir, baseline, [], 'refs/orch/review/test/a1');
  assert.equal(snap.ok, false);
  assert.equal(snap.scope, true);
});

test('git: the planted config does run a program under plain git (so the other tests can detect one)', (t) => {
  const c = setup(t, 'control');
  c.plant(c.cfg);
  sh(c.dir, 'status', '--porcelain');
  assert.equal(ran(c), true, 'the control: ordinary git ran the configured filter');
});

test('git: config planted before the call never runs a program, and the answers are still right', (t) => {
  const c = setup(t, 'before');
  c.plant(c.cfg);
  const fp = worktreeFingerprint(c.dir);
  assert.match(fp.diffStat, /a\.txt/, 'the diff is still seen');
  assert.equal(fp.files, 1, 'status lists only the modified a.txt (hidden.log is ignored)');
  const ignored = ignoredOutsideAllowlist(c.dir, []);
  assert.equal(ignored.ok, true);
  assert.deepEqual(ignored.offending, ['hidden.log']);
  assert.equal(ran(c), false, 'no configured program ran');
});

test('git: config changed between setup and the git call does not run a program', (t) => {
  const c = setup(t, 'between');
  const inspection = openInspection(c.dir);
  assert.equal(inspection.ok, true);
  // The worker rewrites its config now, after Foreman has looked at the repository and before git runs.
  c.plant(c.cfg);
  const status = inspection.run(['status', '--porcelain']);
  const diff = inspection.run(['diff', '--stat']);
  const listing = inspection.run(['ls-files', '--others', '--ignored', '--exclude-standard', '-z']);
  inspection.close();
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /a\.txt/);
  assert.equal(diff.status, 0, diff.stderr);
  assert.equal(listing.stdout, 'hidden.log\0');
  assert.equal(ran(c), false, 'no configured program ran');
});

test('git: a worker rewriting its config continuously while Foreman inspects it never gets a program run', { timeout: 120000 }, async (t) => {
  const c = setup(t, 'race');
  const clean = fs.readFileSync(c.cfg, 'utf8');
  c.plant(c.cfg);
  const planted = fs.readFileSync(c.cfg, 'utf8');
  fs.writeFileSync(c.cfg, clean);
  fs.writeFileSync(path.join(c.base, 'clean.cfg'), clean);
  fs.writeFileSync(path.join(c.base, 'planted.cfg'), planted);
  // A separate process flips the config between clean and booby-trapped as fast as it can.
  const flipper = spawn(process.execPath, ['-e', `
    const fs = require('fs'); const [file, a, b] = process.argv.slice(1);
    const A = fs.readFileSync(a, 'utf8'), B = fs.readFileSync(b, 'utf8');
    let i = 0; setInterval(() => { for (let n = 0; n < 50; n++) { try { fs.writeFileSync(file, (i++ % 2) ? A : B); } catch {} } }, 1);
  `, c.cfg, path.join(c.base, 'clean.cfg'), path.join(c.base, 'planted.cfg')], { stdio: 'ignore', windowsHide: true });
  t.after(() => flipper.kill());
  await new Promise((r) => setTimeout(r, 300));
  for (let i = 0; i < 12; i++) {
    worktreeFingerprint(c.dir);
    assert.equal(ignoredOutsideAllowlist(c.dir, []).ok, true);
  }
  flipper.kill();
  await /** @type {Promise<void>} */ (new Promise((resolve) => {
    if (flipper.exitCode !== null) { resolve(); return; }
    flipper.once('exit', resolve);
    setTimeout(resolve, 5000);
  }));
  assert.equal(ran(c), false, 'no configured program ran in any of the runs');
});

test('git: a linked worktree is inspected through Foreman\'s own git directory too', (t) => {
  const c = setup(t, 'linked');
  sh(c.dir, 'stash', '-u'); // a clean main checkout to branch from
  const wt = path.join(c.base, 'linked-wt');
  sh(c.dir, 'worktree', 'add', '-q', wt, '-b', 'work');
  fs.writeFileSync(path.join(wt, 'a.txt'), 'changed in the worktree\n');
  fs.writeFileSync(path.join(wt, 'hidden.log'), 'x');
  c.plant(c.cfg); // worktrees share the repository config
  const fp = worktreeFingerprint(wt);
  assert.match(fp.diffStat, /a\.txt/);
  assert.deepEqual(ignoredOutsideAllowlist(wt, []).offending, ['hidden.log']);
  assert.equal(ran(c), false, 'no configured program ran');
});

test('git: a clean checkout reports nothing changed (the copied file-mode and line-ending settings agree)', (t) => {
  const base = path.join(TEST_ROOT, `fm-git-clean-${process.pid}-${Date.now()}`);
  const dir = path.join(base, 'repo');
  makeRepo(dir, { 'a.txt': 'one\n', 'run.sh': '#!/bin/sh\n' });
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  sh(dir, 'config', 'core.autocrlf', 'true');
  sh(dir, 'config', 'core.filemode', 'false');
  assert.equal(gitSafe(dir, ['status', '--porcelain']).stdout, '');
  assert.equal(worktreeFingerprint(dir).files, 0);
});

test('git: a worktree that cannot be set up fails closed, never as "nothing changed"', (t) => {
  const base = path.join(TEST_ROOT, `fm-git-bad-${process.pid}-${Date.now()}`);
  fs.mkdirSync(path.join(base, 'notarepo'), { recursive: true });
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const r = gitSafe(path.join(base, 'notarepo'), ['status', '--porcelain']);
  assert.notEqual(r.status, 0);
  assert.equal(ignoredOutsideAllowlist(path.join(base, 'notarepo'), []).ok, false);
  fs.writeFileSync(path.join(base, 'notarepo', '.git'), 'gitdir: ../nowhere\n');
  assert.notEqual(gitSafe(path.join(base, 'notarepo'), ['status']).status, 0);
  assert.equal(openInspection(path.join(base, 'notarepo')).ok, false);
});

test('git: line-ending settings from the user\'s global config are honoured (a CRLF checkout is not "modified")', (t) => {
  const base = path.join(TEST_ROOT, `fm-git-global-${process.pid}-${Date.now()}`);
  const dir = path.join(base, 'repo');
  const file = path.join(dir, 'a.txt');
  fs.mkdirSync(base, { recursive: true });
  const globalConfig = path.join(base, 'global-gitconfig');
  fs.writeFileSync(globalConfig, '[core]\n\tautocrlf = true\n[filter "evil"]\n\tclean = definitely-not-run\n');
  const saved = { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM };
  t.after(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } fs.rmSync(base, { recursive: true, force: true }); });
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_CONFIG_GLOBAL = globalConfig;
  makeRepo(dir, { 'a.txt': 'one\ntwo\n' });
  fs.rmSync(file);
  sh(dir, 'checkout', '--', 'a.txt'); // git itself writes the CRLF checkout, as on a Windows machine with core.autocrlf=true
  assert.match(fs.readFileSync(file, 'utf8'), /\r\n/, 'the scenario: a CRLF working file');
  // git skips the content comparison while a file's stat data still matches the index, so each check below first changes the mtime
  let bump = 0;
  const touch = () => { const when = new Date(Date.now() + 5000 * ++bump); fs.utimesSync(file, when, when); };
  touch();
  assert.equal(sh(dir, 'status', '--porcelain'), '', 'ordinary git agrees it is clean');
  touch();
  const r = gitSafe(dir, ['status', '--porcelain']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '', 'with the global autocrlf=true copied, Foreman\'s git agrees too');
  process.env.GIT_CONFIG_GLOBAL = path.join(base, 'no-such-global');
  touch();
  assert.match(gitSafe(dir, ['status', '--porcelain']).stdout, /M a\.txt/, 'control: without the setting every CRLF file would look modified');
});

test('git: refAbsent is true only when git positively says the ref is missing', (t) => {
  const c = setup(t, 'refabsent');
  const head = sh(c.dir, 'rev-parse', 'HEAD').trim();
  const ref = 'refs/heads/orch/plan/alpha-plan-0001';
  assert.equal(refAbsent(c.dir, 'refs/heads/main'), false, 'an existing ref is not absent');
  assert.equal(refAbsent(c.dir, 'refs/heads/nope'), true, 'a missing ref is absent');
  assert.equal(refAbsent(c.dir, ref), true, 'a missing plan ref is absent');
  sh(c.dir, 'update-ref', ref, head);
  assert.equal(refAbsent(c.dir, ref), false, 'the existing plan ref is not absent');
  sh(c.dir, 'pack-refs', '--all');
  assert.equal(refAbsent(c.dir, ref), false, 'a packed existing ref is not absent');
  assert.equal(refAbsent(c.dir, 'refs/heads/also-nope'), true, 'a missing ref stays absent when everything is packed');
  // Refused shapes are never reported absent: they are unknown, not missing.
  for (const bad of /** @type {any[]} */ (['', '-x', 'a'.repeat(257), null, undefined, 7])) {
    assert.equal(refAbsent(c.dir, bad), false, String(bad));
  }
  // An inspection that cannot be set up is unknown, not absent.
  const plain = path.join(c.base, 'notarepo');
  fs.mkdirSync(plain, { recursive: true });
  assert.equal(openInspection(plain).ok, false, 'the control: the inspection fails on a plain directory');
  assert.equal(refAbsent(plain, 'refs/heads/main'), false, 'a setup failure is not absence');
  fs.writeFileSync(path.join(plain, '.git'), 'gitdir: ../nowhere\n');
  assert.equal(refAbsent(plain, 'refs/heads/main'), false, 'a broken .git file is not absence either');
});

test('git: refAbsent is false for a dangling symbolic ref that exists', (t) => {
  const c = setup(t, 'refabsent-symref');
  sh(c.dir, 'symbolic-ref', 'refs/heads/dangler', 'refs/heads/nonexistent');
  let verified = false;
  try { sh(c.dir, 'show-ref', '--verify', '--quiet', '--', 'refs/heads/dangler'); verified = true; } catch { /* exits 1 */ }
  assert.equal(verified, false, 'the scenario: show-ref cannot verify a dangling symbolic ref');
  assert.equal(refAbsent(c.dir, 'refs/heads/dangler'), false, 'a dangling symbolic ref exists, so it is not absent');
  assert.equal(refAbsent(c.dir, 'refs/heads/nonexistent'), true, 'its unborn target really is absent');
});

test('git: refAbsent is false when packed-refs exists but could not be copied', (t) => {
  const c = setup(t, 'refabsent-packed');
  const head = sh(c.dir, 'rev-parse', 'HEAD').trim();
  const ref = 'refs/heads/orch/plan/alpha-plan-0001';
  sh(c.dir, 'update-ref', ref, head);
  sh(c.dir, 'pack-refs', '--all'); // the ref now lives only in packed-refs
  // A loose ref HEAD points at, so the inspection still opens without packed-refs.
  sh(c.dir, 'update-ref', 'refs/heads/loose', head);
  sh(c.dir, 'symbolic-ref', 'HEAD', 'refs/heads/loose');
  // The repository is this test's own: replace packed-refs by a directory, so the copy fails.
  const packedPath = path.join(c.dir, '.git', 'packed-refs');
  fs.rmSync(packedPath, { force: true });
  fs.mkdirSync(packedPath);
  assert.equal(refAbsent(c.dir, ref), false, 'a packed ref the inspection could not see is unknown, not absent');
  assert.equal(refAbsent(c.dir, 'refs/heads/never-made'), false, 'even a name that is not in the packed file is unknown while packed-refs is unreadable');
  // A missing packed-refs file stays fine: the read goes through again. (The ref that lived
  // only in the packed file went away with it, so the loose ref is the control.)
  fs.rmSync(packedPath, { recursive: true, force: true });
  assert.equal(refAbsent(c.dir, 'refs/heads/loose'), false, 'the loose ref is still not absent');
  assert.equal(refAbsent(c.dir, 'refs/heads/never-made'), true, 'the missing name is absent again');
});

test('git: advanceRef reports unknown when packed-refs changes during the update, and the old behaviour when it does not', (t) => {
  const c = setup(t, 'advance-packed-race');
  const head = sh(c.dir, 'rev-parse', 'HEAD').trim();
  const ref = 'refs/heads/orch/plan/alpha-plan-0001';
  sh(c.dir, 'update-ref', ref, head);
  const tree = sh(c.dir, 'rev-parse', `${head}^{tree}`).trim();
  const first = sh(c.dir, 'commit-tree', tree, '-p', head, '-m', 'first').trim();
  const second = sh(c.dir, 'commit-tree', tree, '-p', first, '-m', 'second').trim();
  sh(c.dir, 'pack-refs', '--all');
  const packedPath = path.join(c.dir, '.git', 'packed-refs');
  assert.equal(fs.existsSync(packedPath), true, 'the fixture really packed its refs');
  // Unchanged packed-refs: the old behaviour (a clean move) is kept.
  assert.deepEqual(advanceRef(c.dir, ref, first, head), { ok: true });
  assert.equal(sh(c.dir, 'rev-parse', ref).trim(), first, 'the ref moved');
  // packed-refs changes between the update and the second hash: the result is unknown.
  // The mutation appends a valid packed line (git rejects `#` comment lines), so the file
  // stays usable and the change is purely the concurrent pack this guard watches for.
  const res = advanceRef(c.dir, ref, second, first, {
    afterUpdate: () => fs.appendFileSync(packedPath, `${second} refs/heads/orch/plan/probe\n`),
  });
  assert.equal(res.ok, false);
  assert.equal(res.unknown, true);
  assert.equal(res.error, 'packed-refs changed during the ref update; the result is unknown');
  assert.equal(sh(c.dir, 'rev-parse', ref).trim(), second, 'the ref itself still moved');
  assert.equal(sh(c.dir, 'rev-parse', 'refs/heads/orch/plan/probe').trim(), second, 'the appended line is a valid packed ref');
  // A non-function afterUpdate is refused without touching the ref.
  const bad = advanceRef(c.dir, ref, second, second, { afterUpdate: /** @type {any} */ (7) });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /afterUpdate/);
});
