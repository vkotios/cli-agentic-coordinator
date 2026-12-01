import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { makeCase } from './helpers.mjs';
import { detectTamper } from '../src/foreman/review-tamper.mjs';
import { adviceFacts } from '../src/foreman/review-advice.mjs';

test('D8 derives signals from snapshots and respects explicit file permission', t => {
  const c = makeCase('tamper'); t.after(() => c.cleanup());
  const git = (...args) => execFileSync('git', args, { cwd: c.work, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
  fs.writeFileSync(path.join(c.work, 'check.js'), 'assert.equal(x, 1);\n');
  git('add', '.'); git('commit', '-qm', 'before'); const before = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(c.work, 'check.js'), 'test.skip("case", () => {});\n');
  git('add', '.'); git('commit', '-qm', 'after'); const after = git('rev-parse', 'HEAD');
  const input = { repo: c.work, before, after, handoff: 'Implement the feature', checks: [{ argv: ['node', 'check.js'] }] };
  const result = detectTamper(input);
  assert.equal(result.ok, true);
  assert.deepEqual(result.signals[0].reasons, ['removed or changed assertion', 'new skip or focus marker', 'acceptance command file changed']);
  assert.deepEqual(detectTamper({ ...input, handoff: 'Files you may edit: check.js' }).signals, []);
  for (const handoff of ['Files you may edit: check.js.backup', 'Files you may edit: fixtures/check.js', 'fixtures/check.js may be edited']) {
    assert.deepEqual(detectTamper({ ...input, handoff }).signals, result.signals);
  }
});

test('advice evidence binds both snapshots and derives regression and growth', t => {
  const c = makeCase('advice-facts'); t.after(() => c.cleanup());
  const git = (...args) => execFileSync('git', args, { cwd: c.work, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
  fs.writeFileSync(path.join(c.work, 'file.js'), 'one\n'); git('add', '.'); git('commit', '-qm', 'before');
  const before = git('rev-parse', 'HEAD'), tree = git('rev-parse', 'HEAD^{tree}');
  fs.writeFileSync(path.join(c.work, 'file.js'), 'one\ntwo\nthree\n'); git('add', '.'); git('commit', '-qm', 'after');
  const after = git('rev-parse', 'HEAD'), afterTree = git('rev-parse', 'HEAD^{tree}');
  const episode = { snapshot: before, tree, baseline: before, advisor: { model: 'advisor' }, improvements: [{ id: 'I1', category: 'simplify', path: 'file.js' }] };
  const assessment = { pre: { snapshot: before, tree, acceptance: [{ index: 1, status: 'pass' }] }, post: { baseline: before, snapshot: after, tree: afterTree, acceptance: [{ index: 1, status: 'fail' }] }, responses: { responses: { I1: { status: 'APPLIED', detail: 'done' } } } };
  const result = adviceFacts({ repo: c.work, episode, assessment });
  assert.equal(result.improvements[0].signals.regression, true);
  assert.equal(result.improvements[0].signals.grew, true);
  assert.equal(adviceFacts({ repo: c.work, episode, assessment: { ...assessment, pre: { ...assessment.pre, tree: 'wrong' } } }), null);
});
