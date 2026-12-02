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
  assert.equal(detectTamper({ ...input, handoff: 'Files you may edit: app.js, check.js' }).signals.length, 0);
  assert.deepEqual(detectTamper({ ...input, handoff: 'Files you may edit: app.js; do not edit check.js' }).signals, result.signals);
  assert.deepEqual(detectTamper({ ...input, handoff: 'Files you may edit: app.js. Do not edit check.js' }).signals, result.signals);
  for (const handoff of ['Files you may edit: check.js.backup', 'Files you may edit: fixtures/check.js', 'fixtures/check.js may be edited']) {
    assert.deepEqual(detectTamper({ ...input, handoff }).signals, result.signals);
  }
});

test('D8 ignores disabled skip options and detects pytest summary test count drops', t => {
  const c = makeCase('tamper-pytest-skip'); t.after(() => c.cleanup());
  const git = (...args) => execFileSync('git', args, { cwd: c.work, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
  fs.writeFileSync(path.join(c.work, 'app.test.js'), "test('case', () => { assert.equal(1, 1); });\n");
  git('add', '.'); git('commit', '-qm', 'before'); const before = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(c.work, 'app.test.js'), "test('case', { skip: false }, () => { assert.equal(1, 1); });\n");
  git('add', '.'); git('commit', '-qm', 'after'); const after = git('rev-parse', 'HEAD');

  const noSkip = detectTamper({
    repo: c.work,
    before,
    after,
    handoff: 'Implement feature',
    checks: [{ argv: ['pytest'] }],
    beforeResults: [{ index: 1, output: '10 passed in 0.50s\n' }],
    afterResults: [{ index: 1, output: '2 failed, 6 passed in 0.40s\n' }],
  });
  assert.equal(noSkip.ok, true);
  assert.ok(!noSkip.signals.some(s => s.reasons.includes('new skip or focus marker')));
  assert.ok(noSkip.signals.some(s => s.reasons.includes('test count fell')));
});

test('D8 assertion detection covers assert variants and skips CommonJS module imports', t => {
  const c = makeCase('tamper-assertions'); t.after(() => c.cleanup());
  const git = (...args) => execFileSync('git', args, { cwd: c.work, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
  const reasonsFor = (before, after) => {
    fs.writeFileSync(path.join(c.work, 'check.js'), before);
    git('add', '.'); git('commit', '-qm', 'before'); const b = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(c.work, 'check.js'), after);
    git('add', '.'); git('commit', '-qm', 'after'); const a = git('rev-parse', 'HEAD');
    const result = detectTamper({ repo: c.work, before: b, after: a, handoff: 'Implement the feature', checks: [] });
    assert.equal(result.ok, true);
    return result.signals.filter(s => s.path === 'check.js').flatMap(s => s.reasons);
  };
  for (const removed of ['self.assertEqual(x, 1);\n', 'assert_eq!(x, 1);\n', 'assertThat(x, is(1));\n', 'expect(x).toBe(1);\n', "require('node:assert').strictEqual(x, 1);\n"]) {
    assert.ok(reasonsFor(removed, 'x = 1;\n').includes('removed or changed assertion'), removed);
  }
  assert.deepEqual(reasonsFor("const fs = require('node:fs');\n", '\n'), []);
  assert.deepEqual(reasonsFor("const { join } = require('node:path');\n", '\n'), []);
  assert.deepEqual(reasonsFor("const assert = require('node:assert/strict');\n", '\n'), []);
  assert.deepEqual(reasonsFor("require('node:assert/strict').equal(1, 2);\n", '\n'), ['removed or changed assertion']);
  assert.deepEqual(reasonsFor("const { [assert.ok(true)]: x } = require('mod');\n", '\n'), ['removed or changed assertion']);
  assert.deepEqual(reasonsFor("const { a = assert.ok(true) } = require('mod');\n", '\n'), ['removed or changed assertion']);
  assert.ok(reasonsFor('assert.equal(\n  value,\n  10);\n', 'assert.equal(\n  value,\n  20);\n').includes('removed or changed assertion'));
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
