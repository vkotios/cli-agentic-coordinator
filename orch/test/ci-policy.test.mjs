import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { validatePolicy, selectPlan, changedSince, resolveBaseline, inputDependencies, readPolicy, testInventory, stressCallers, declaredTests, createPlan } from '../tools/ci-plan.mjs';
import { serialBatches, executeGroups, executeFiles, verifyFile } from '../tools/ci-run.mjs';
import { profile, selection, jobsFor, identity, verifyReports, checkJobs, checkFresh, OS_LABELS, BUNDLED_SHARD_PREFIX, groupDeadlineAt, shardTimeoutMinutes, checkCheckout, collectGateEvidence } from '../tools/ci-hosted.mjs';
import { verificationSteps, sourceDigest } from '../tools/ci-verify.mjs';
import { planSteps } from '../tools/pre-push-gate.mjs';

test('delivery shares the gate static checks and runs the commit inventory only through affected', () => {
    const all = planSteps({ has: () => null });
    const ordinary = verificationSteps(all, false);
    assert.deepEqual(ordinary.map(s => s.name), ['typecheck', 'lint (orch)', 'lint (hooks)', 'release scan']);
    assert.deepEqual(verificationSteps(all, true), [...ordinary, ...all.filter(s => !s.required)]);
    const changed = { ...all.find(s => s.name === 'tests (commit stage)'), args: ['other-check'] };
    assert.deepEqual(verificationSteps([changed], true), [changed]);
    const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    const policy = readPolicy();
    const files = Object.values(policy.groups).flatMap((group) => group.files);
    for (const id of ['setup', 'usage']) {
        const explicit = manifest.scripts['test:' + id].split(' ').filter(f => f.endsWith('.test.mjs'));
        assert.ok(explicit.length > 0);
        for (const file of explicit) assert.ok(files.includes('orch/' + file), file);
    }
});

test('delivery detects modified, untracked and removed inputs even with the same HEAD', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-inputs-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const git = (...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid',
        '-c', 'commit.gpgsign=false', ...args], { cwd: dir, windowsHide: true });
    git('init', '-q');
    const file = path.join(dir, 'input');
    fs.writeFileSync(file, 'a');
    git('add', 'input');
    git('commit', '-qm', 'baseline');
    const first = sourceDigest(dir);
    fs.writeFileSync(file, 'b');
    const dirty = sourceDigest(dir);
    assert.notEqual(first, dirty);
    fs.writeFileSync(path.join(dir, 'extra'), 'c');
    const untracked = sourceDigest(dir);
    assert.notEqual(dirty, untracked);
    fs.unlinkSync(file);
    assert.notEqual(sourceDigest(dir), untracked);
});
const policy = () => ({ version: 1, critical: ['orch/src/keeper.mjs'], shared: ['orch/test/helpers.mjs', 'orch/package-lock.json', 'orch/tools/**', '.github/**'], ignored: ['docs/**', 'README.md'], stress: ['orch/test/native.test.mjs'], groups: { contracts: { stage: 'commit', execution: 'parallel', files: ['orch/test/unit.test.mjs'], inputs: [] }, native: { stage: 'commit', execution: 'serial', files: ['orch/test/native.test.mjs'], inputs: ['orch/src/keeper.mjs'] }, review: { stage: 'integration', execution: 'serial', files: ['orch/test/review.test.mjs'], inputs: ['orch/src/review.mjs'] }, routing: { stage: 'integration', execution: 'parallel', files: ['orch/test/routing.test.mjs'], inputs: ['orch/src/routing.mjs'] } } });
test('inventory refuses new tests without a group instead of silently skipping them', () => { assert.throws(() => validatePolicy(policy(), ['orch/test/unit.test.mjs', 'orch/test/native.test.mjs', 'orch/test/review.test.mjs', 'orch/test/routing.test.mjs', 'orch/test/new.test.mjs']), /unclassified.*new.test/); });
test('inventory refuses duplicate and missing registered tests', () => { const p = policy(); p.groups.review.files.push('orch/test/unit.test.mjs'); assert.throws(() => validatePolicy(p, ['orch/test/unit.test.mjs', 'orch/test/native.test.mjs', 'orch/test/review.test.mjs', 'orch/test/routing.test.mjs']), /duplicate/); assert.throws(() => validatePolicy(policy(), ['orch/test/unit.test.mjs']), /missing/); });
test('inventory refuses stress files that are unregistered, duplicated or unsafe', () => { const unregistered = policy(); unregistered.stress = ['orch/test/review.test.mjs', 'orch/test/unregistered.test.mjs']; assert.throws(() => validatePolicy(unregistered, ['orch/test/unit.test.mjs', 'orch/test/native.test.mjs', 'orch/test/review.test.mjs', 'orch/test/routing.test.mjs']), /unregistered stress/); const duplicated = policy(); duplicated.stress = ['orch/test/native.test.mjs', 'orch/test/native.test.mjs']; assert.throws(() => validatePolicy(duplicated, ['orch/test/unit.test.mjs', 'orch/test/native.test.mjs', 'orch/test/review.test.mjs', 'orch/test/routing.test.mjs']), /duplicate stress/); const unsafe = policy(); unsafe.stress = ['../outside.test.mjs']; assert.throws(() => validatePolicy(unsafe, ['orch/test/unit.test.mjs', 'orch/test/native.test.mjs', 'orch/test/review.test.mjs', 'orch/test/routing.test.mjs']), /stress.*path/); const missing = policy(); delete missing.stress; assert.throws(() => validatePolicy(missing, ['orch/test/unit.test.mjs', 'orch/test/native.test.mjs', 'orch/test/review.test.mjs', 'orch/test/routing.test.mjs']), /Invalid CI policy/); });
test('inventory rejects unsupported execution and unsafe test paths', () => { const p = policy(); p.groups.review.execution = 'unbounded'; assert.throws(() => validatePolicy(p, []), /execution/); const q = policy(); q.groups.review.files = ['../outside.test.mjs']; assert.throws(() => validatePolicy(q, []), /path/); });
test('an unrelated documentation change retains commit checks without full integration', () => { const out = selectPlan(policy(), { changedFiles: ['docs/SETUP.md'] }); assert.deepEqual(out.commit, ['contracts', 'native']); assert.deepEqual(out.integration, []); assert.equal(out.stress, false); });
test('feature changes select their integration group and declared dependants', () => { const out = selectPlan(policy(), { changedFiles: ['orch/src/routing.mjs'], dependencies: { review: ['orch/src/routing.mjs'] } }); assert.deepEqual(out.integration, ['review', 'routing']); assert.equal(out.stress, false); });
test('new unknown runtime input falls back to all integration', () => { const out = selectPlan(policy(), { changedFiles: ['orch/src/new-runtime.mjs'] }); assert.deepEqual(out.integration, ['review', 'routing']); assert.match(out.reasons.join('\n'), /unknown.*new-runtime/); });
test('shared test helpers and locks select all integration', () => { for (const f of ['orch/test/helpers.mjs', 'orch/package-lock.json', 'orch/tools/ci-plan.mjs', '.github/workflows/test.yml'])
    assert.deepEqual(selectPlan(policy(), { changedFiles: [f] }).integration, ['review', 'routing']); });
test('critical lifecycle changes retain full integration and stress on both OSs', () => { const out = selectPlan(policy(), { changedFiles: ['orch/src/keeper.mjs'] }); assert.deepEqual(out.integration, ['review', 'routing']); assert.equal(out.stress, true); });
test('changed tests select their owning group and unknown tests fail inventory', () => { assert.deepEqual(selectPlan(policy(), { changedFiles: ['orch/test/review.test.mjs'] }).integration, ['review']); });
test('missing reliable baseline selects integration and stress because lifecycle changes are unknown', () => { const out = selectPlan(policy(), { changedFiles: [], fullReason: 'missing baseline' }); assert.deepEqual(out.integration, ['review', 'routing']); assert.equal(out.stress, true); assert.match(out.reasons.join('\n'), /missing baseline/); });
test('PR baseline comes from its target revision; main uses last successful main run', async () => { assert.deepEqual(await resolveBaseline({ event: 'pull_request', payload: { pull_request: { base: { sha: 'base' } } }, head: 'head', successfulRuns: async () => [] }), { base: 'base', reason: null }); const out = await resolveBaseline({ event: 'push', payload: { ref: 'refs/heads/main' }, head: 'current', successfulRuns: async () => [{ head_sha: 'current' }, { head_sha: 'last-green' }] }); assert.equal(out.base, 'last-green'); });
test('unavailable main history broadens verification and does not guess HEAD~1', async () => { for (const fn of [async () => [], async () => { throw Error('unavailable'); }]) {
    const out = await resolveBaseline({ event: 'push', payload: { ref: 'refs/heads/main' }, head: 'current', successfulRuns: fn });
    assert.equal(out.base, null);
    assert.match(out.reason, /baseline/);
} });
test('Git selection includes both sides of renames, deletions and local new inputs', t => { const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-ci-policy-')); t.after(() => fs.rmSync(root, { recursive: true, force: true })); const git = (...args) => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); git('init', '-q'); fs.writeFileSync(path.join(root, 'old.mjs'), 'original\n'); fs.writeFileSync(path.join(root, 'deleted.mjs'), 'delete\n'); git('add', '.'); git('commit', '-qm', 'base'); const base = git('rev-parse', 'HEAD'); fs.renameSync(path.join(root, 'old.mjs'), path.join(root, 'renamed.mjs')); fs.unlinkSync(path.join(root, 'deleted.mjs')); git('add', '-A'); git('commit', '-qm', 'change'); fs.writeFileSync(path.join(root, 'new.mjs'), 'new\n'); const out = changedSince(root, base, 'HEAD'); assert.deepEqual(out.files.sort(), ['deleted.mjs', 'new.mjs', 'old.mjs', 'renamed.mjs']); assert.equal(out.reason, null); assert.match(changedSince(root, 'missing-ref', 'HEAD').reason, /baseline/); });
test('runner executes isolated files together, then exclusive files, retaining actual counts', async (t) => { const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-ci-run-')); t.after(() => fs.rmSync(root, { recursive: true, force: true })); fs.mkdirSync(path.join(root, 'orch/test'), { recursive: true }); const pre = "import {test} from 'node:test';import fs from 'node:fs';import assert from 'node:assert/strict';"; for (const id of ['a', 'b'])
    fs.writeFileSync(path.join(root, `orch/test/${id}.test.mjs`), pre + `test('parallel ${id}',async()=>{fs.writeFileSync('${id}.ready','');const end=Date.now()+5000;while(!fs.existsSync('${id === 'a' ? 'b' : 'a'}.ready')&&Date.now()<end)await new Promise(r=>setTimeout(r,10));assert.ok(fs.existsSync('${id === 'a' ? 'b' : 'a'}.ready'));fs.writeFileSync('${id}.done','');});`); fs.writeFileSync(path.join(root, 'orch/test/c.test.mjs'), pre + "test('exclusive starts last',()=>{assert.ok(fs.existsSync('a.done'));assert.ok(fs.existsSync('b.done'));});"); const p = { groups: { parallel: { execution: 'parallel', files: ['orch/test/a.test.mjs', 'orch/test/b.test.mjs'] }, serial: { execution: 'serial', files: ['orch/test/c.test.mjs'] } } }; const out = await executeGroups(root, p, ['serial', 'parallel'], { quiet: true, label: 'subset' }); assert.equal(out.scope, 'subset'); assert.equal(out.phases.length, 2); assert.equal(out.phases[0].concurrency, 2); assert.equal(out.phases[1].concurrency, 1); assert.equal(out.phases.reduce((n, x) => n + x.counts.pass, 0), 3); assert.equal(out.code, 0); });
test('runner propagates a real assertion failure and does not start later groups', async (t) => { const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-ci-fail-')); t.after(() => fs.rmSync(root, { recursive: true, force: true })); fs.mkdirSync(path.join(root, 'orch/test'), { recursive: true }); fs.writeFileSync(path.join(root, 'orch/test/a.test.mjs'), "import {test} from 'node:test';import assert from 'node:assert/strict';test('failure',()=>assert.equal(1,2));"); fs.writeFileSync(path.join(root, 'orch/test/b.test.mjs'), "import fs from 'node:fs';fs.writeFileSync('should-not-start','');"); const out = await executeGroups(root, { groups: { p: { execution: 'parallel', files: ['orch/test/a.test.mjs'] }, s: { execution: 'serial', files: ['orch/test/b.test.mjs'] } } }, ['p', 's'], { quiet: true, label: 'subset' }); assert.notEqual(out.code, 0); assert.equal(out.phases[0].counts.fail, 1); assert.equal(fs.existsSync(path.join(root, 'orch/should-not-start')), false); });
test('uncertain dependency matches cannot hide an otherwise unknown input', () => {
    const out = selectPlan(policy(), { changedFiles: ['orch/src/unmapped.mjs'], dependencies: { review: ['**'] } });
    assert.deepEqual(out.integration, ['review', 'routing']);
    assert.match(out.reasons.join('\n'), /unknown input/);
});

test('the real repository keeps documentation commit-only and an adoption test scoped to adoption', () => {
    const root = fileURLToPath(new URL('../../', import.meta.url)), p = readPolicy(root), dependencies = inputDependencies(root, p);
    assert.deepEqual(selectPlan(p, { changedFiles: ['docs/SETUP.md'], dependencies }).integration, []);
    assert.deepEqual(selectPlan(p, { changedFiles: ['orch/test/adoption-p04h.test.mjs'], dependencies }).integration, ['adoption']);
});

test('real import traversal includes test-only consumers of another registered source', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-ci-imports-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    execFileSync('git', ['init', '-q'], { cwd: root });
    const write = (f, text) => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), text); };
    const p = policy();
    for (const g of Object.values(p.groups)) for (const f of g.files) write(f, '');
    for (const f of ['keeper', 'review', 'routing']) write(`orch/src/${f}.mjs`, '');
    write('orch/test/review.test.mjs', "import '../src/routing.mjs';");
    write('orch/src/routing.mjs', "export {x} from './transitive.mjs'; import('./literal.mjs');");
    write('orch/src/transitive.mjs', 'export const x=1;'); write('orch/src/literal.mjs', '');
    const dependencies = inputDependencies(root, p);
    for (const file of ['orch/src/routing.mjs', 'orch/src/transitive.mjs', 'orch/src/literal.mjs']) {
        assert.deepEqual(selectPlan(p, { changedFiles: [file], dependencies }).integration, ['review', 'routing']);
    }
    write('orch/src/routing.mjs', 'import(process.env.FIXTURE_MODULE);');
    const uncertain = inputDependencies(root, p);
    assert.deepEqual(selectPlan(p, { changedFiles: ['orch/src/unmapped.mjs'], dependencies: uncertain }).integration, ['review', 'routing']);
});

test('stale critical-path mappings fail inventory rather than silently losing stress', () => {
    const p = policy(), files = Object.values(p.groups).flatMap(g => g.files), inputs = [...files, 'orch/src/keeper.mjs'];
    assert.equal(validatePolicy(p, files, inputs), true);
    p.critical = ['orch/src/keepre.mjs'];
    assert.throws(() => validatePolicy(p, files, inputs), /critical.*match/i);
});

test('shared launch dependencies broaden even when reached through a subprocess boundary', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-ci-launch-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    execFileSync('git', ['init', '-q'], { cwd: root });
    fs.mkdirSync(path.join(root, 'orch/src'), { recursive: true });
    const p = policy(); p.shared.push('orch/src/launch.mjs');
    for (const g of Object.values(p.groups)) for (const f of g.files) {
        fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), '');
    }
    for (const name of ['keeper', 'review']) fs.writeFileSync(path.join(root, `orch/src/${name}.mjs`), '');
    fs.writeFileSync(path.join(root, 'orch/src/launch.mjs'), "import './routing.mjs';");
    fs.writeFileSync(path.join(root, 'orch/src/routing.mjs'), '');
    const out = selectPlan(p, { changedFiles: ['orch/src/routing.mjs'], dependencies: inputDependencies(root, p) });
    assert.deepEqual(out.integration, ['review', 'routing']);
    assert.match(out.reasons.join('\n'), /shared input/);
});

test('stress mode reaches the real repetition helper even under the verify lifecycle', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-ci-stress-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, 'orch/test'), { recursive: true });
    const helper = new URL('./helpers.mjs', import.meta.url).href;
    fs.writeFileSync(path.join(root, 'orch/test/stress.test.mjs'), `import {test} from 'node:test';import assert from 'node:assert/strict';import {testReps} from ${JSON.stringify(helper)};process.env.npm_lifecycle_event='verify';test('actual repetitions',()=>assert.equal(testReps(7,'ORCH_G3_REPS'),7));`);
    const old = process.env.ORCH_G3_REPS; process.env.ORCH_G3_REPS = '1';
    try {
        const out = await executeGroups(root, { groups: { lifecycle: { execution: 'serial', files: ['orch/test/stress.test.mjs'] } } }, ['lifecycle'], { stress: true, quiet: true });
        assert.equal(out.code, 0); assert.equal(out.phases[0].counts.pass, 1);
    } finally { if (old === undefined) delete process.env.ORCH_G3_REPS; else process.env.ORCH_G3_REPS = old; }
});

test('every test file calling testReps is registered in stress coverage, and nothing else is', () => {
    const root = fileURLToPath(new URL('../../', import.meta.url)), p = readPolicy(root);
    assert.equal(validatePolicy(p, testInventory(root), undefined), true);
    // Parsed as code, so the synthetic fixture this file writes (a testReps call
    // inside a template literal) does not count as a stress-bearing test.
    assert.deepEqual(stressCallers(root), [...p.stress].sort());
    assert.deepEqual([...p.stress].sort(), ['orch/test/cancel.test.mjs', 'orch/test/keeper.test.mjs', 'orch/test/lane.test.mjs', 'orch/test/ledger.test.mjs', 'orch/test/monitor.test.mjs', 'orch/test/waitlane.test.mjs', 'orch/test/workflow.test.mjs']);
});

test('stress mode runs only the registered stress files, serially, with repetitions enabled', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-ci-stress-only-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, 'orch/test'), { recursive: true });
    const pre = "import {test} from 'node:test';import fs from 'node:fs';import assert from 'node:assert/strict';";
    fs.writeFileSync(path.join(root, 'orch/test/stress.test.mjs'), pre + "test('stress file runs',()=>{fs.writeFileSync('stress.ran','');assert.equal(process.env.ORCH_TEST_REPS,'stress');});");
    fs.writeFileSync(path.join(root, 'orch/test/plain.test.mjs'), pre + "test('non-stress file must not run',()=>{fs.writeFileSync('plain.ran','');});");
    const out = await executeFiles(root, ['orch/test/stress.test.mjs'], { quiet: true, label: 'stress', stress: true });
    assert.equal(out.scope, 'stress');
    assert.equal(out.code, 0);
    assert.equal(out.phases.length, 1);
    assert.equal(out.phases[0].concurrency, 1);
    assert.deepEqual(out.files, ['orch/test/stress.test.mjs']);
    assert.equal(out.phases[0].counts.pass, 1);
    assert.equal(fs.existsSync(path.join(root, 'orch/stress.ran')), true);
    assert.equal(fs.existsSync(path.join(root, 'orch/plain.ran')), false);
    await assert.rejects(executeFiles(root, [], { quiet: true, label: 'stress', stress: true }), /No CI files/);
});

test('runStressMode selects the stress inventory from policy', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-ci-stress-mode-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, 'orch/test'), { recursive: true });
    const stress = 'orch/test/stress.test.mjs', plain = 'orch/test/plain.test.mjs';
    fs.writeFileSync(path.join(root, stress), "import {test} from 'node:test';import assert from 'node:assert/strict';test('stress enabled',()=>assert.equal(process.env.ORCH_TEST_REPS,'stress'));");
    fs.writeFileSync(path.join(root, plain), "throw new Error('non-stress file ran');");
    const { runStressMode } = await import('../tools/ci-run.mjs');
    const out = await runStressMode(root, {
        stress: [stress], groups: { all: { execution: 'parallel', files: [stress, plain] } },
    }, { quiet: true });
    assert.equal(out.scope, 'stress');
    assert.equal(out.code, 0);
    assert.deepEqual(out.files, [stress]);
    assert.equal(out.phases[0].concurrency, 1);
    assert.equal(out.phases[0].counts.pass, 1);
});

test('local verify keeps affected coverage and repeats exactly the CI stress inventory', async t => {
    const { runVerificationTests } = await import('../tools/ci-verify.mjs');
    const { runStressMode } = await import('../tools/ci-run.mjs');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-ci-verify-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, 'orch/test'), { recursive: true });
    const plain = 'orch/test/plain.test.mjs', repeated = 'orch/test/repeated.test.mjs';
    fs.writeFileSync(path.join(root, plain), "import {test} from 'node:test';import assert from 'node:assert/strict';test('ordinary',()=>assert.equal(process.env.ORCH_TEST_REPS,'1'));");
    fs.writeFileSync(path.join(root, repeated), "import {test} from 'node:test';test('lifecycle',()=>{});");
    const policy = { stress: [repeated], groups: {
        fast: { execution: 'parallel', files: [plain] },
        native: { execution: 'serial', files: [repeated] },
    } };
    const plan = { groups: policy.groups, commit: ['fast'], integration: ['native'], stress: true, stressFiles: policy.stress };
    const ci = await runStressMode(root, policy, { quiet: true });
    const results = [];
    const options = { quiet: true, record: (_, result) => results.push(result) };
    assert.equal(await runVerificationTests(root, plan, options), 0);
    assert.deepEqual(results.map(r => r.scope), ['affected', 'required-lifecycle-stress']);
    assert.deepEqual(results[0].phases.flatMap(p => p.files), [plain, repeated]);
    assert.deepEqual(results[1].files, ci.files);
    assert.equal(results[1].stress, true);
    assert.equal(results[1].phases[0].concurrency, 1);
    results.length = 0;
    assert.equal(await runVerificationTests(root, { ...plan, stress: false }, options), 0);
    assert.deepEqual(results.map(r => r.scope), ['affected']);
});

test('stress inventory finds aliased calls and ignores strings and comments', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-ci-stress-alias-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, 'orch/test'), { recursive: true });
    const aliased = 'orch/test/aliased.test.mjs', plain = 'orch/test/plain.test.mjs';
    const imported = "import { testReps as reps } from './helpers.mjs';\n";
    fs.writeFileSync(path.join(root, aliased), imported + "reps(20, 'ORCH_TEST_REPS');\n");
    fs.writeFileSync(path.join(root, plain), imported + "// reps(20);\nconst text = 'reps(20)';\n");
    assert.deepEqual(stressCallers(root), [aliased]);
});
test('every GitHub Action in the workflow is pinned to a full commit SHA', () => {
  const wf = ['test.yml', 'qualify.yml'].map(file => fs.readFileSync(new URL('../../.github/workflows/' + file, import.meta.url), 'utf8')).join('\n');
  const uses = [...wf.matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)].map((m) => m[1]);
  assert.ok(uses.length > 0);
  for (const u of uses) {
    if (u === './.github/workflows/qualify.yml') continue; // pinned to the calling commit
    assert.match(u, /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/, `${u} is not pinned to a commit SHA`);
  }
});

test('draft preflight and fresh ready qualification share a SHA but never a result', () => {
  const pr = (action, draft, changes = undefined) => profile('pull_request', { action, pull_request: { draft }, changes });
  assert.equal(pr('edited', false, { title: {} }), 'metadata');
  assert.equal(pr('edited', false, { base: {} }), 'affected');
  assert.equal(pr('edited', false), 'affected');
  for (const action of ['opened', 'converted_to_draft', 'synchronize']) assert.equal(pr(action, true), 'draft');
  assert.equal(pr('ready_for_review', false), 'affected');
  assert.equal(profile('push', {}), 'affected');
  assert.equal(profile('release', {}), 'full');
  const ok = { result: 'success' };
  const needs = { plan: ok, lint: ok, security: ok, qualify: ok };
  checkJobs('draft', { ...needs, qualify: { result: 'skipped' } });
  assert.throws(() => checkJobs('draft', needs));
  checkJobs('affected', needs);
  for (const job of Object.keys(needs)) for (const result of ['skipped', 'failure', 'cancelled', undefined])
    assert.throws(() => checkJobs('affected', { ...needs, [job]: { result } }));
});

test('hosted selection matches local files across all OSs and rejects stale or partial attempts', () => {
  const p = readPolicy(), ids = Object.keys(p.groups);
  const integration = ids.filter(id => p.groups[id].stage === 'integration');
  const plan = selection({ head: 'tested', base: 'base', integration, stress: true }, 'affected', undefined);
  const jobs = jobsFor(p, plan);
  assert.deepEqual(jobs.commit, ids.filter(id => p.groups[id].stage === 'commit'));
  assert.deepEqual(Object.values(jobs).flat().sort(), [...ids, 'stress'].sort());
  const subset = jobsFor(p, { ...plan, integration: ['guard', 'review', 'eval'], stress: false });
  assert.deepEqual(subset, { commit: jobs.commit, 'short-a': ['guard', 'eval'], review: ['review'] });
  assert.throws(() => jobsFor(p, { ...plan, integration: ['usage', 'usage'] }), /Invalid/);
  assert.deepEqual(jobsFor(p, { ...plan, integration: [] }), { commit: jobs.commit, stress: ['stress'] });
  assert.deepEqual(jobsFor(p, { ...plan, mode: 'draft' }), {});
  for (const suite of ['fast', 'full', 'stress']) {
    const mode = profile('workflow_dispatch', { inputs: { suite } });
    assert.deepEqual(Object.values(jobsFor(p, selection(plan, mode, undefined))).flat(),
      suite === 'fast' ? jobs.commit : suite === 'full' ? ids : ['stress']);
  }
  const env = { GITHUB_RUN_ID: '17', GITHUB_RUN_ATTEMPT: '2' };
  const reports = [];
  for (const os of ['linux', 'darwin', 'win32']) for (const [shard, groups] of Object.entries(jobs)) {
    for (const group of groups) {
      const stress = group === 'stress';
      const phaseFiles = stress ? p.stress : p.groups[group].files;
      const dir = fileURLToPath(new URL('../../', import.meta.url));
      const perFile = Object.fromEntries(phaseFiles.map(f => {
        const { run, skip: skips, generated } = declaredTests(dir, f, os);
        const names = [...run, ...generated.map(() => 'dynamic')];
        const sites = [...run.map(() => null), ...generated];
        return [f, { sites, counts: { tests: names.length + skips.length, pass: names.length, fail: 0, cancelled: 0, skipped: skips.length }, skips, names, code: 0 }];
      }));
      const counts = { tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0 };
      for (const pf of Object.values(perFile)) for (const k of Object.keys(counts)) counts[k] += pf.counts[k];
      const phase = { groups: [group], files: phaseFiles, code: 0, skips: Object.values(perFile).flatMap(pf => pf.skips), counts, perFile };
      reports.push({ context: identity(p, plan, os, shard, env), group, result: { phases: [phase], stress, code: 0 } });
    }
  }
  verifyReports(p, plan, reports, env);
  assert.throws(() => verifyReports(p, plan, reports.slice(1), env), /Missing/);
  assert.throws(() => verifyReports(p, plan, [...reports, reports[0]], env), /duplicate/);
  assert.throws(() => verifyReports(p, plan, reports, { ...env, GITHUB_RUN_ATTEMPT: '3' }), /identity/);
  assert.throws(() => verifyReports(p, { ...plan, tested_sha: 'other' }, reports, env), /identity/);
  reports[0].result.phases[0].files = [];
  assert.throws(() => verifyReports(p, plan, reports, env), /Inventory/);
});

test('the gate rejects empty phases, inconsistent counts and unexpected skips', () => {
  const file = 'orch/test/linux-process-evidence.test.mjs';
  const group = 'contracts';
  const p = { groups: { contracts: { stage: 'commit', files: [file] } } };
  const plan = { mode: 'fast', integration: [], stress: false };
  const env = { GITHUB_RUN_ID: '17', GITHUB_RUN_ATTEMPT: '2' };
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const linux = 'Linux malformed procfs metadata remains unknown rather than proving a process gone';
  const reports = ['linux', 'darwin', 'win32'].map(os => {
    const { run: names, skip: skips } = declaredTests(root, file, os);
    assert.equal(skips.includes(linux), os !== 'linux');
    const counts = { tests: names.length + skips.length, pass: names.length, fail: 0, skipped: skips.length, cancelled: 0 };
    const entry = { code: 0, names, skips, counts: { ...counts } };
    const phase = { groups: [group], files: [file], code: 0, counts, skips, perFile: { [file]: entry } };
    return { context: identity(p, plan, os, 'commit', env), group, result: { phases: [phase], stress: false, code: 0 } };
  });
  verifyReports(p, plan, reports, env);
  function reject(change, reason) {
    const edited = structuredClone(reports);
    const phase = edited[0].result.phases[0];
    change(phase, phase.perFile[file]);
    assert.throws(() => verifyReports(p, plan, edited, env), reason);
  }
  reject(phase => { phase.counts.pass = 0; phase.counts.skipped = phase.counts.tests; }, /Invalid counts/);
  reject((phase, pf) => { pf.counts.tests = 0; }, /No executed tests/);
  reject((phase, pf) => { pf.names.pop(); }, /Incomplete pass/);
  reject((phase, pf) => { pf.skips = ['other']; }, /Incomplete skip/);
  reject(phase => { phase.counts.tests++; phase.counts.pass++; }, /do not sum/);
  reject((phase, pf) => {
    pf.skips = [pf.names.pop()];
    pf.counts.pass--;
    pf.counts.skipped++;
  }, /Unexpected or missing platform skip/);
});

test('an incomplete file fails immediately even with internally consistent counts', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const file = 'orch/test/foreman-review-runtime.test.mjs';
  const names = Array(41).fill('other');
  const counts = { tests: 41, pass: 41, fail: 0, skipped: 0, cancelled: 0 };
  assert.throws(() => verifyFile(root, file, { code: 0, names, skips: [], counts }, 'linux'), /Missing declared test/);
});

test('a sibling loop and a subtest cannot replace a missing generated declaration', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-generated-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'orch/test'), { recursive: true });
  const file = 'orch/test/loops.test.mjs';
  const run = async cases => {
    // Both loops share a line so the column matters too.
    fs.writeFileSync(path.join(root, file), `import { test } from 'node:test';
      const cases = ${JSON.stringify(cases)};
      for (const x of cases) test(x, () => {}); for (const y of ['a', 'b']) test(y, () => {});
      test('parent', async t => { await t.test('child', () => {}); });`);
    return executeFiles(root, [file], { quiet: true });
  };
  const ok = await run(['first']);
  assert.equal(ok.code, 0);
  const entry = ok.phases[0].perFile[file];
  assert.equal(entry.sites[entry.names.indexOf('child')], null);
  const replay = JSON.parse(JSON.stringify(entry));
  replay.sites[0] = replay.sites[1];
  assert.throws(() => verifyFile(root, file, replay, process.platform), /Missing generated test at .*:3:/);
  const empty = await run([]);
  assert.equal(empty.code, 1);
  assert.match(empty.phases[0].perFile[file].error, /Missing generated test at .*:3:/);
});

test('platform exceptions are limited to the suite’s explicit forms', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-platform-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'cases.mjs'), `
    test('linux', {skip: process.platform !== 'linux'}, () => {});
    test('tautology', {skip: process.platform !== 'plan9'}, () => {});
    test('unconditional', {skip: true}, () => {});
    test('computed', {skip: process.platform === 'win32' && '1' === 1}, () => {});
    for (const name of cases) test(name, () => {});
  `);
  assert.deepEqual(declaredTests(root, 'cases.mjs', 'win32'), {
    run: ['tautology', 'unconditional', 'computed'], skip: ['linux'], generated: ['6:31'],
  });
  const repo = fileURLToPath(new URL('../../', import.meta.url));
  const wrapper = 'orch/test/keeper-control.test.mjs';
  assert.equal(declaredTests(repo, wrapper, 'linux').skip.length, 8);
  assert.equal(declaredTests(repo, wrapper, 'win32').skip.length, 0);
});

test('the local plan refuses a head that is not checked out', async () => {
  await assert.rejects(() => createPlan({ head: 'HEAD~1' }), /Plan head must match/);
  // An unresolvable head (a shallow depth-1 qualification checkout has no
  // HEAD~1; this ref exists nowhere) fails closed with the same error.
  await assert.rejects(() => createPlan({ head: 'refs/heads/orch-no-such-plan-head' }), /Plan head must match/);
});

test('group deadlines share one shard budget and exempt stress from the per-group cap', () => {
  const now = 1000000, shard = now + 40 * 60000, cap = 20 * 60000;
  assert.equal(groupDeadlineAt(now, shard, cap, false), now + cap);
  assert.equal(groupDeadlineAt(now + 30 * 60000, shard, cap, false), shard, 'per-group cap is bounded by remaining budget');
  assert.equal(groupDeadlineAt(shard + 1, shard, cap, false), shard + 1, 'exhausted budget fires immediately');
  assert.equal(groupDeadlineAt(now, shard, cap, true), shard, 'stress may use the whole budget');
});

test('signal handlers are removed after each batch', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-ci-sig-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'orch/test'), { recursive: true });
  fs.writeFileSync(path.join(root, 'orch/test/a.test.mjs'), "import { test } from 'node:test';\ntest('a', () => {});\n");
  const policy = { groups: { g: { execution: 'parallel', files: ['orch/test/a.test.mjs'] } }, stress: [] };
  const before = [process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')];
  await executeGroups(root, policy, ['g'], { label: 't', quiet: true });
  await executeGroups(root, policy, ['g'], { label: 't', quiet: true });
  assert.deepEqual([process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')], before);
});

test('a stalled file is killed at the shared deadline and queued files are recorded as timed out', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-ci-deadline-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'orch/test'), { recursive: true });
  fs.writeFileSync(path.join(root, 'orch/test/hang.test.mjs'), "import { test } from 'node:test';\ntest('hang', () => { while (true) {} });\n");
  fs.writeFileSync(path.join(root, 'orch/test/ok.test.mjs'), "import { test } from 'node:test';\ntest('ok', () => {});\n");
  const policy = { groups: { g: { execution: 'serial', files: ['orch/test/hang.test.mjs', 'orch/test/ok.test.mjs'] } }, stress: [] };
  const before = [process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')];
  const started = Date.now();
  const r = await executeGroups(root, policy, ['g'], { label: 't', quiet: true, deadlineAt: started + 1500 });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 30000, 'deadline bounded the batch, took ' + elapsed + 'ms');
  assert.equal(r.code, 1);
  assert.ok(r.phases[0].timedOut, 'phase marked timed out');
  const perFile = r.phases[0].perFile;
  assert.ok(perFile['orch/test/hang.test.mjs']?.timedOut, 'hung file recorded as timed out');
  assert.ok(perFile['orch/test/ok.test.mjs']?.timedOut, 'queued file recorded as timed out without starting');
  assert.deepEqual([process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')], before);
});

test('the superseded-PR freshness check rejects every stale live state', async () => {
  const pr = { number: 88, head: { sha: 'h' }, base: { sha: 's', ref: 'main' }, draft: false };
  const env = { GITHUB_API_URL: 'https://api.example', GITHUB_REPOSITORY: 'o/r', GITHUB_TOKEN: 't' };
  const live = { state: 'open', head: { sha: 'h' }, base: { sha: 's', ref: 'main' }, draft: false };
  const okFetch = async () => ({ ok: true, status: 200, json: async () => live });
  await checkFresh(env, pr, okFetch);
  await checkFresh(env, null, okFetch);
  for (const patch of [{ state: 'closed' }, { head: { sha: 'x' } }, { base: { sha: 'x', ref: 'main' } }, { base: { sha: 's', ref: 'other' } }, { draft: true }])
    await assert.rejects(() => checkFresh(env, pr, async () => ({ ok: true, status: 200, json: async () => ({ ...live, ...patch }) })), /Superseded/);
  const fast = { backoffMs: 0 };
  await assert.rejects(() => checkFresh(env, pr, async () => ({ ok: false, status: 500, json: async () => ({}) }), fast), /Cannot confirm PR state/);
  // transient failures retry; a 500 then a network error then success passes
  let calls = 0;
  await checkFresh(env, pr, async () => {
    if (++calls === 1) return { ok: false, status: 500, json: async () => ({}) };
    if (calls === 2) throw Error('network blip');
    return okFetch();
  }, fast);
  assert.equal(calls, 3);
  // A successful HTTP status can precede a truncated or aborted response.
  calls = 0;
  await checkFresh(env, pr, async () => {
    if (++calls === 1) return new Response('{"head":');
    return okFetch();
  }, fast);
  assert.equal(calls, 2);
  calls = 0;
  await assert.rejects(() => checkFresh(env, pr, async () => {
    calls++;
    return { ok: true, status: 200, json: async () => { throw Error('body timeout'); } };
  }, fast), /body timeout/);
  assert.equal(calls, 3);
  // other 4xx and a superseded PR are never retried
  calls = 0;
  await assert.rejects(() => checkFresh(env, pr, async () => { calls++; return { ok: false, status: 404, json: async () => ({}) }; }, fast), /HTTP 404/);
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(() => checkFresh(env, pr, async () => { calls++; return { ok: true, status: 200, json: async () => ({ ...live, state: 'closed' }) }; }, fast), /Superseded/);
  assert.equal(calls, 1);
});

test('the metadata-only edit predicate is identical and exact-count everywhere in test.yml', () => {
  const wf = fs.readFileSync(new URL('../../.github/workflows/test.yml', import.meta.url), 'utf8');
  const predicate = "github.event_name == 'pull_request' && github.event.action == 'edited' && github.event.changes != null && github.event.changes.base == null";
  // concurrency group + cancel, plan/qualify/security/lint ifs, evaluator name, reject step (x3 on one line)
  assert.equal(wf.split(predicate).length - 1, 10, 'exact copy count of the metadata predicate');
  assert.equal((wf.match(/github\.event\.action == 'edited'/g) || []).length, 10, 'no extra action clauses');
  // pin the job-level copies including their negation, not just the predicate
  assert.match(wf, /^ {4}if: \$\{\{ !\(/m, 'plan job copy is negated');
  assert.match(wf, new RegExp("^ {4}if: \\$\\{\\{ \\!\\(" + predicate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + "\\) \\}\\}$", 'm'), 'a job if carries the full negated predicate');
  // the JS classifier in profile() must agree on the same fields
  assert.equal(profile('pull_request', { action: 'edited', pull_request: { draft: false }, changes: { title: {} } }), 'metadata');
  assert.equal(profile('pull_request', { action: 'edited', pull_request: { draft: false }, changes: { base: {} } }), 'affected');
});

test('bundled shard timeouts are derived from member count and the per-group cap', () => {
  const os = fs.readFileSync(new URL('../../.github/workflows/qualify.yml', import.meta.url), 'utf8');
  assert.match(os, /fromJSON\(inputs\.shard_timeouts\)\[matrix\.shard\]/, 'qualify.yml consumes planner-derived shard timeouts');
  assert.doesNotMatch(os, /startsWith\(matrix\.shard/, 'no name-prefix timeout derivation left in qualify.yml');
  // members x per-group cap + buffer; a single group keeps its whole cap
  // after runShard reserves 5 minutes for upload (20 + 10 = 30)
  assert.equal(shardTimeoutMinutes(BUNDLED_SHARD_PREFIX + 'a', 3), 70);
  assert.equal(shardTimeoutMinutes('review', 1), 30);
  const p = readPolicy();
  const integration = Object.keys(p.groups).filter(id => p.groups[id].stage === 'integration');
  const plan = selection({ head: 't', base: 'b', integration, stress: true }, 'affected', undefined);
  const jobs = jobsFor(p, plan);
  for (const [shard, members] of Object.entries(jobs)) {
    if (['commit', 'full', 'stress'].includes(shard)) continue;
    const expected = shardTimeoutMinutes(shard, members.length);
    assert.ok(expected >= 30 && (shard.startsWith(BUNDLED_SHARD_PREFIX) ? expected >= members.length * 20 + 10 : true),
      'shard ' + shard + ' timeout covers its groups');
  }
});

test('the commit job lets a slow group use its whole shard budget', () => {
  const os = fs.readFileSync(new URL('../../.github/workflows/qualify.yml', import.meta.url), 'utf8');
  const commit = os.match(/^ {2}commit:\n([\s\S]*?)(?=^ {2}\S)/m);
  assert.ok(commit, 'commit job exists');
  // The native group's isolated and serial batches share one group deadline
  // and measured up to ~23 min on a slow Windows runner; the 20-min default
  // cap would kill it while the 40-minute shard budget still has room.
  assert.match(commit[1], /^ {6}ORCH_CI_GROUP_TIMEOUT_MS: 2100000$/m,
    'the commit shard raises the per-group cap above the 20-minute default');
});

test('gate runner labels match the qualify matrix in test.yml', () => {
  const wf = fs.readFileSync(new URL('../../.github/workflows/test.yml', import.meta.url), 'utf8');
  const matrix = wf.match(/^\s+os:\s*\[([^\]]+)\]/m)?.[1].split(',').map(x => x.trim()).sort();
  assert.deepEqual(matrix, Object.values(OS_LABELS).sort(), 'the gate must accept exactly the matrix runner labels');
});

test('workflow expressions use only GitHub Actions operators (no ?? nullish coalescing)', () => {
  for (const file of ['test.yml', 'qualify.yml']) {
    const wf = fs.readFileSync(new URL('../../.github/workflows/' + file, import.meta.url), 'utf8');
    assert.doesNotMatch(wf, /\?\?/, file + ' must not use ?? (unsupported in workflow expressions)');
  }
  const osWf = fs.readFileSync(new URL('../../.github/workflows/qualify.yml', import.meta.url), 'utf8');
  assert.equal((osWf.match(/fromJSON\(inputs\.shard_timeouts\)\[matrix\.shard\] \|\| 30/g) || []).length, 2,
    'both shard timeout expressions fall back with ||');
});

test('executeGroups rejects unexpected skips and captures their names end to end with per-file attribution and count reconciliation', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-ci-skips-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'orch/test'), { recursive: true });
  const file = 'orch/test/skips.test.mjs';
  fs.writeFileSync(path.join(root, file), `import { test } from 'node:test';\n` +
    `test('runs here', () => {});\n` +
    `test('skipped one', { skip: true }, () => {});\n` +
    `test('skipped one', { skip: 'other os only' }, () => {});\n`);
  const policy = { groups: { g: { execution: 'parallel', files: [file] } }, stress: [] };
  const r = await executeGroups(root, policy, ['g'], { label: 't', quiet: true });
  assert.equal(r.code, 1);
  assert.match(r.phases[0].perFile[file].error, /Unexpected or missing platform skip/);
  const phase = r.phases[0];
  assert.equal(phase.counts.skipped, 2);
  assert.deepEqual(phase.skips, ['skipped one', 'skipped one']);
  assert.deepEqual(phase.perFile[file].skips, ['skipped one', 'skipped one']);
  assert.deepEqual(phase.perFile[file].names, ['runs here']);
  assert.equal(phase.perFile[file].counts.skipped, 2);
  assert.equal(phase.skips.length, phase.counts.skipped);
});

function runFixtureScript(script) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env.GITHUB_STEP_SUMMARY;
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env });
}

test('structured evidence ignores printed results and retains late assertion diagnostics', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-ci-report-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'orch/test'), { recursive: true });
  const file = 'orch/test/report.test.mjs';
  const source = `import { test } from 'node:test';
    import assert from 'node:assert/strict';
    console.log('✔ fake (1ms)');
    for (let i = 1; i <= 47; i++) test('case ' + i, () => {});`;
  fs.writeFileSync(path.join(root, file), source);
  const result = await executeFiles(root, [file], { quiet: true });
  assert.equal(result.code, 0);
  assert.equal(result.phases[0].counts.pass, 47);
  assert.equal(result.phases[0].perFile[file].names.at(-1), 'case 47');

  fs.appendFileSync(path.join(root, file), "test('last', () => assert.equal(1, 2, 'late assertion'));");
  const runner = new URL('../tools/ci-run.mjs', import.meta.url).href;
  const script = `import { executeFiles } from '${runner}';
    process.exitCode = (await executeFiles(${JSON.stringify(root)}, ['${file}'])).code;`;
  const run = runFixtureScript(script);
  assert.equal(run.status, 1);
  assert.match(run.stdout + run.stderr, /late assertion/);
  assert.match(run.stdout + run.stderr, /report\.test\.mjs:\d+/);
});

test('workflow keeps the protected name in the caller and each OS waits only for its own commit', () => {
  const caller = fs.readFileSync(new URL('../../.github/workflows/test.yml', import.meta.url), 'utf8');
  const os = fs.readFileSync(new URL('../../.github/workflows/qualify.yml', import.meta.url), 'utf8');
  assert.match(caller, /ready_for_review, converted_to_draft, edited/);
  assert.match(caller, /qualify:\s+needs: \[plan, security, lint\]/);
  assert.match(caller, /github\.event\.pull_request\.draft == false && github\.base_ref == 'main'/);
  assert.match(caller, /github\.ref == 'refs\/heads\/main'/);
  assert.match(caller, /Draft preflight/);
  const cli = fs.readFileSync(new URL('./cli-hardening-a.test.mjs', import.meta.url), 'utf8');
  const smoke = caller.match(/--test-name-pattern="([^"]+)" orch\/test\/cli-hardening-a\.test\.mjs/);
  assert.ok(smoke);
  const names = [...cli.matchAll(/^test\('([^']+)'/gm)].map(m => m[1]);
  for (const prefix of smoke[1].split('|')) assert.equal(names.filter(n => new RegExp(prefix).test(n)).length, 1);
  assert.equal(smoke[1].split('|').length, 2);
  assert.match(caller, /if: always\(\)/);
  assert.match(caller, /pattern: evidence-.*github.run_attempt/, 'the gate downloads only this run and attempt (evidence artifacts)');
  assert.doesNotMatch(caller + os, /digest-\$\{\{/);
  assert.match(os, /name: evidence-.*github.run_attempt/);
  assert.equal((os.match(/uses: actions\/upload-artifact@/g) ?? []).length, 3);
  assert.match(os, /integration:\s+needs: commit/);
  assert.match(os, /stress:\s+needs: commit/);
  assert.match(os, /max-parallel: 4\s*$/m);
});
test('the security job runs a pinned, checksum-verified gitleaks that supports every CI event', () => {
  const wf = fs.readFileSync(path.join(fileURLToPath(new URL('../../', import.meta.url)), '.github', 'workflows', 'test.yml'), 'utf8');
  assert.doesNotMatch(wf, /gitleaks\/gitleaks-action/, 'the action rejects release events and defaults to a gitleaks without [[allowlists]]');
  const version = (wf.match(/^\s+GITLEAKS_VERSION: (\d+)\.(\d+)\.(\d+)$/m) || []).slice(1).map(Number);
  assert.ok(version.length === 3 && (version[0] > 8 || (version[0] === 8 && version[1] >= 25)), 'gitleaks 8.25+ reads [[allowlists]]');
  assert.match(wf, /^\s+GITLEAKS_SHA256: [0-9a-f]{64}$/m);
  assert.match(wf, /sha256sum -c -/);
  assert.match(wf, /gitleaks" dir --config \.gitleaks\.toml/);
  assert.doesNotMatch(wf, /go install/, 'scanners are pinned release binaries, not built from source in CI');
  assert.match(wf, /^\s+OSV_SCANNER_SHA256: [0-9a-f]{64}$/m);
  assert.match(wf, /osv-scanner" scan -L orch\/package-lock\.json/);
});
test('the CI gate job waits for the security job and requires it to succeed', () => {
  const wf = fs.readFileSync(path.join(fileURLToPath(new URL('../../', import.meta.url)), '.github', 'workflows', 'test.yml'), 'utf8');
  const sec = wf.match(/^ {2}security:\n([\s\S]*?)(?=^ {2}\S)/m);
  assert.ok(sec, 'security job exists');
  assert.match(sec[1], /^ {4}if: \$\{\{ !\(github\.event_name == 'pull_request' && github\.event\.action == 'edited' && github\.event\.changes != null && github\.event\.changes\.base == null\) \}\}$/m, 'security skips only metadata-only PR edits');
  const gate = wf.match(/^ {2}ci:\n([\s\S]*?)(?=^ {2}\S|(?![\s\S]))/m);
  assert.ok(gate, 'CI gate job exists');
  const needs = (gate[1].match(/^ {4}needs: \[(.+)\]$/m) || [])[1]?.split(',').map((s) => s.trim());
  assert.ok(needs?.includes('security'), 'CI gate needs security');
  assert.match(gate[1], /needs\.security\.result != 'success'/);
});
test('the CI gate job waits for the lint job and requires it to succeed', () => {
  const wf = fs.readFileSync(path.join(fileURLToPath(new URL('../../', import.meta.url)), '.github', 'workflows', 'test.yml'), 'utf8');
  const lint = wf.match(/^ {2}lint:\n([\s\S]*?)(?=^ {2}\S)/m);
  assert.ok(lint, 'lint job exists');
  assert.match(lint[1], /^ {4}if: \$\{\{ !\(github\.event_name == 'pull_request' && github\.event\.action == 'edited' && github\.event\.changes != null && github\.event\.changes\.base == null\) \}\}$/m, 'lint skips only metadata-only PR edits');
  const gate = wf.match(/^ {2}ci:\n([\s\S]*?)(?=^ {2}\S|(?![\s\S]))/m);
  assert.ok(gate, 'CI gate job exists');
  const needs = (gate[1].match(/^ {4}needs: \[(.+)\]$/m) || [])[1]?.split(',').map((s) => s.trim());
  assert.ok(needs?.includes('lint'), 'CI gate needs lint');
  assert.match(gate[1], /needs\.lint\.result != 'success'/);
});
test('gitleaks allows exactly the two reviewed false positives, each in its own file', () => {
  const toml = fs.readFileSync(path.join(fileURLToPath(new URL('../../', import.meta.url)), '.gitleaks.toml'), 'utf8');
  assert.match(toml, /^\[extend\]\s*\nuseDefault = true$/m);
  const blocks = toml.split(/^\[\[allowlists\]\]\s*$/m).slice(1);
  assert.equal(blocks.length, 2);
  assert.doesNotMatch(toml, /^\[allowlist\]|^\[\[rules/m, 'no other allowlist form or rule override');
  const paths = blocks.map((b) => (b.match(/^paths = \['''(.+)'''\]$/m) || [])[1]);
  assert.deepEqual(paths, ['^orch/src/adviser\\.mjs$', '^orch/test/helpers\\.mjs$']);
  const regexes = blocks.map((b) => (b.match(/^regexes = \['''(.+)'''\]$/m) || [])[1]);
  // The exact patterns are not repeated here (a literal copy is itself a gitleaks finding):
  // each must be anchored to one whole line, without an open-ended wildcard.
  assert.equal(regexes.length, 2);
  for (const r of regexes) {
    assert.match(r, /^\(\?m\)\^.+\$$/, 'anchored to a whole line');
    assert.doesNotMatch(r, /\.[*+]/, 'no open-ended wildcard');
  }
  // each exception matches exactly one line of its own file, and nothing in the other file
  const files = ['orch/src/adviser.mjs', 'orch/test/helpers.mjs'].map((f) => fs.readFileSync(path.join(fileURLToPath(new URL('../../', import.meta.url)), f), 'utf8').split(/\r?\n/));
  regexes.forEach((r, i) => {
    const re = new RegExp(r.replace(/^\(\?m\)/, ''));
    assert.equal(files[i].filter((l) => re.test(l)).length, 1, `exception ${i + 1} matches exactly one line`);
    assert.equal(files[1 - i].filter((l) => re.test(l)).length, 0);
  });
  for (const b of blocks) assert.match(b, /^condition = "AND"$/m);
  // .gitleaksignore holds only reviewed history false positives, each one exact fingerprint
  const ignore = fs.readFileSync(path.join(fileURLToPath(new URL('../../', import.meta.url)), '.gitleaksignore'), 'utf8').split(/\r?\n/).filter((l) => l && !l.startsWith('#'));
  assert.deepEqual(ignore, [
    'beb4ad274db4aac9f41529e91594f8434f314311:orch/test/ci-policy.test.mjs:generic-api-key:197',
    '59a59aaae6939714d9509f4393b49fc8322b620b:orch/test/gate.test.mjs:generic-api-key:449',
  ]);
});

test('native partition preserves every file once, defaults to exclusive and supports serial fallback', () => {
    const policy = readPolicy();
    const group = policy.groups.native;
    const batches = serialBatches(group);
    assert.deepEqual(batches.map(b => b.concurrency), [2, 1]);
    assert.deepEqual(batches[0].files, group.isolatedFiles);
    assert.deepEqual(batches.flatMap(b => b.files).sort(), [...group.files].sort());
    assert.deepEqual(serialBatches(group, true), [{ files: group.files, concurrency: 1 }]);
    assert.deepEqual(serialBatches({ files: ['new'] }), [{ files: ['new'], concurrency: 1 }]);
    const inventory = Object.values(policy.groups).flatMap(g => g.files);
    for (const invalid of [null, ['unknown'], [group.files[0], group.files[0]]]) {
        group.isolatedFiles = invalid;
        assert.throws(() => validatePolicy(policy, inventory), /Invalid isolated/);
    }
    group.isolatedFiles = [policy.stress[0]];
    group.files.push(policy.stress[0]);
    assert.throws(() => validatePolicy(policy, inventory), /Invalid isolated/);
});

test('every npm ci in both CI workflows disables install scripts', () => {
  for (const file of ['test.yml', 'qualify.yml']) {
    const wf = fs.readFileSync(new URL('../../.github/workflows/' + file, import.meta.url), 'utf8');
    const installs = wf.split('\n').filter(l => /npm ci/.test(l) && !l.trim().startsWith('#'));
    assert.ok(installs.length >= 3, file + ' has npm ci install steps to check');
    for (const line of installs)
      assert.match(line, /--ignore-scripts/, file + ' must install dependencies without lifecycle scripts: ' + line.trim());
  }
});

test('the macOS process helper is built by an explicit step, not the install lifecycle', () => {
  const os = fs.readFileSync(new URL('../../.github/workflows/qualify.yml', import.meta.url), 'utf8');
  assert.equal((os.match(/build-darwin-helper\.mjs/g) || []).length, 3, 'all three qualify jobs build the helper explicitly');
  assert.equal((os.match(/if: runner\.os == 'macOS'\n\s*run: node orch\/tools\/build-darwin-helper\.mjs/g) || []).length, 3,
    'each helper build is gated on macOS and runs the reviewed tool directly');
});

test('hosted checkout boundaries catch accidental changes', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-ci-checkout-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'base');
  const head = git('rev-parse', 'HEAD');
  checkCheckout(root, head);
  assert.throws(() => checkCheckout(root, 'wrong'), /HEAD moved/);
  fs.writeFileSync(path.join(root, 'unexpected'), 'change');
  assert.throws(() => checkCheckout(root, head), /Worktree changed/);
});

test('a failed checkout check preserves evidence written as each group completes', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-shard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const dir = path.join(root, 'orch/.state-test/evidence');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'stale.json'), '{}');
  fs.writeFileSync(path.join(root, '.gitignore'), 'orch/.state-test/');
  fs.mkdirSync(path.join(root, 'orch/test'));
  fs.writeFileSync(path.join(root, 'orch/test/unit.test.mjs'), "import { test } from 'node:test'; test('first', () => {});");
  fs.writeFileSync(path.join(root, 'orch/test/native.test.mjs'), `import { test } from 'node:test';
    import fs from 'node:fs';
    test('second', () => {
      fs.readFileSync('.state-test/evidence/contracts.json');
      fs.writeFileSync('unexpected', 'change');
    });`);
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'base');
  const plan = { mode: 'fast', integration: [], tested_sha: git('rev-parse', 'HEAD') };
  const hosted = new URL('../tools/ci-hosted.mjs', import.meta.url).href;
  const run = runFixtureScript(`import { runShard } from '${hosted}';
    await runShard(${JSON.stringify(root)}, ${JSON.stringify(policy())}, ${JSON.stringify(plan)}, { CI_SHARD: 'commit' });`);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Worktree changed/);
  assert.match(run.stderr, /unexpected/);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['contracts.json', 'native.json']);
  for (const group of ['contracts', 'native']) {
    const report = JSON.parse(fs.readFileSync(path.join(dir, group + '.json'), 'utf8'));
    assert.equal(report.result.code, 0);
    assert.equal(report.context.tested_sha, plan.tested_sha);
  }
});

test('the gate accepts exactly one evidence directory for each expected origin', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-ci-artifacts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const shards = ['commit'];
  const build = () => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    for (const platform of ['linux', 'darwin', 'win32']) {
      const name = 'evidence-17-2-' + OS_LABELS[platform] + '-commit';
      const p = path.join(dir, name);
      fs.mkdirSync(p);
      fs.writeFileSync(path.join(p, 'commit.json'), JSON.stringify({ context: { platform, shard: 'commit' }, result: { code: 0 } }));
    }
  };
  build();
  assert.equal(collectGateEvidence(dir, shards, '17', '2').length, 3, 'every origin is collected');
  // A missing evidence origin fails closed.
  build();
  fs.rmSync(path.join(dir, 'evidence-17-2-' + OS_LABELS.linux + '-commit'), { recursive: true, force: true });
  assert.throws(() => collectGateEvidence(dir, shards, '17', '2'), /Missing evidence origin/);
  // Unexpected origins fail closed.
  build();
  fs.mkdirSync(path.join(dir, 'evidence-17-2-ubuntu-latest-review'));
  assert.throws(() => collectGateEvidence(dir, shards, '17', '2'), /Unexpected evidence origin/);
  // Non-JSON evidence files fail closed.
  build();
  fs.writeFileSync(path.join(dir, 'evidence-17-2-' + OS_LABELS.win32 + '-commit', 'notes.txt'), 'x');
  assert.throws(() => collectGateEvidence(dir, shards, '17', '2'), /Unexpected evidence files/);
});
