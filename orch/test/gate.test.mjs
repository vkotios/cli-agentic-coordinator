// Slice 2, gate S5: the review gate. Table-driven over the pure `computeGate`, plus the
// CLI's record/status path (validation, ordering, immutability, closed gate, override).
// G1: the acceptance-gate granularity (per-slice|package) chosen at claim time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeCase, orch } from './helpers.mjs';
import { craftFinishedRun } from './wf-helpers.mjs';
import { computeGate, normalizeFindings } from '../src/gate.mjs';
import { loadConfig } from '../src/config.mjs';
import { parseArgs } from '../src/cli.mjs';
import { readClaim, readGateMode } from '../src/claims.mjs';
import { cmdFinish, cmdGateMode } from '../src/cleanup.mjs';
import { dependencies, receiptGateMode } from '../src/retention.mjs';
import { reviewCoversRun, reviewCoversPackage } from '../src/ledger.mjs';
import { modelIdentity } from '../src/models.mjs';

const EMPTY_CONFIG = process.env.ORCH_CONFIG; // the empty fixture config helpers.mjs installs

test('H4: damaged claims and incomplete same-claim receipts cannot resume finish', async (t) => {
  const c = makeCase('h4-damaged-resume');
  t.after(() => c.cleanup());
  const wp = 'WP-H4';
  assert.equal((await orch(['claim', wp, '--by', 'owner', '--gates', 'package', '--json'], c.env)).code, 0);
  const cfg = loadConfig(c.stateRoot);
  const claimFile = path.join(c.stateRoot, 'claims', 'wp-h4.json');
  const claim = readClaim(cfg, wp).value;
  const receipt = { wp, by: 'owner', claim_token: claim.token, closed_at: '2026-01-01T00:00:00.000Z', state: 'finished', gates_mode: 'package', gates_source: 'claim', run_ids: [], resources: [] };
  const receiptFile = path.join(c.stateRoot, 'finishes', 'wp-h4.json');
  closureWrite(c, wp, receipt);
  const bytes = fs.readFileSync(receiptFile, 'utf8');
  const finish = () => cmdFinish(cfg, { _: [wp], by: 'owner' }, { log() {} });
  fs.writeFileSync(claimFile, JSON.stringify({ ...claim, gates_mode: null }));
  await assert.rejects(finish, (e) => /** @type {any} */ (e).code === 'gate-mode-unreadable');
  assert.ok(fs.existsSync(claimFile));
  assert.equal(fs.readFileSync(receiptFile, 'utf8'), bytes);
  fs.writeFileSync(claimFile, 'null');
  await assert.rejects(finish, (e) => /** @type {any} */ (e).code === 'gate-mode-unreadable' && !(e instanceof TypeError));
  fs.writeFileSync(claimFile, JSON.stringify(claim));
  const { closed_at: _closed, ...incomplete } = receipt;
  closureWrite(c, wp, incomplete);
  const incompleteBytes = fs.readFileSync(receiptFile, 'utf8');
  await assert.rejects(finish, (e) => /** @type {any} */ (e).code === 'gate-mode-unreadable' && /no closed_at/.test(String(/** @type {any} */ (e).message)));
  assert.ok(fs.existsSync(claimFile));
  assert.equal(fs.readFileSync(receiptFile, 'utf8'), incompleteBytes);
});

test('H4: finish-time change receipts are validated as a unit', (t) => {
  const wp = 'WP-H4R';
  const valid = { wp, closed_at: '2026-01-01T00:00:00.000Z', gates_mode: 'package', gates_source: 'finish', gates_changed_from: 'per-slice', gates_reason: 'approved' };
  const { gates_reason: _reason, ...noReason } = valid;
  const { gates_mode: _mode, ...noMode } = valid;
  const { closed_at: _closed, ...noClosed } = valid;
  for (const receipt of [noReason, { ...valid, gates_reason: '  ' }, { ...valid, gates_changed_from: 'package' }, noMode, { ...valid, gates_source: 'claim' }, { wp, gates_mode: 'package', gates_source: 'bogus' }, noClosed, { ...valid, closed_at: true }, { ...valid, closed_at: 'not-a-date' }]) {
    assert.throws(() => receiptGateMode(receipt, wp), (e) => /** @type {any} */ (e).code === 'gate-mode-unreadable');
  }
  assert.deepEqual(receiptGateMode(valid, wp), { mode: 'package', source: 'finish' });
  assert.deepEqual(receiptGateMode({ wp, closed_at: '2026-01-01T00:00:00.000Z', gates_mode: 'package', gates_source: 'claim' }, wp), { mode: 'package', source: 'claim' });
  const c = makeCase('h4-retire-damaged');
  t.after(() => c.cleanup());
  const id = '20260101-000000-h4r001';
  const { cfg, rec, authority } = retireFixture(c, wp, id, noReason);
  assert.equal(dependencies(cfg, rec, authority).reason, 'finish receipt gate mode unreadable');
});

test('H4: legacy resumed finish reports its default without adding it to the receipt', async (t) => {
  const c = makeCase('h4-legacy-resume');
  t.after(() => c.cleanup());
  const wp = 'WP-H4L';
  assert.equal((await orch(['claim', wp, '--by', 'owner', '--json'], c.env)).code, 0);
  const cfg = loadConfig(c.stateRoot);
  const token = readClaim(cfg, wp).value.token;
  closureWrite(c, wp, { wp, by: 'owner', claim_token: token, closed_at: '2026-01-01T00:00:00.000Z', state: 'finished', run_ids: [], resources: [] });
  const logs = [];
  const result = await cmdFinish(cfg, { _: [wp], by: 'owner' }, { log: (s) => logs.push(s) });
  assert.deepEqual([result.gates_mode, result.gates_source], ['per-slice', 'legacy-receipt']);
  assert.match(logs.join('\n'), /gates_mode: per-slice/);
  assert.match(logs.join('\n'), /gates_source: legacy-receipt/);
  assert.equal('gates_mode' in receiptOf(c, wp), false);
  const json = await orch(['finish', wp, '--by', 'owner', '--json'], c.env);
  assert.equal(json.code, 0, json.stderr);
  assert.deepEqual([j(json).gates_mode, j(json).gates_source], ['per-slice', 'legacy-receipt']);
  assert.equal('gates_mode' in receiptOf(c, wp), false);
});

test('H4: finish rejects missing option values before touching state', async (t) => {
  const c = makeCase('h4-missing-values');
  t.after(() => c.cleanup());
  const wp = 'WP-H4V';
  assert.equal((await orch(['claim', wp, '--by', 'owner', '--json'], c.env)).code, 0);
  const file = path.join(c.stateRoot, 'claims', 'wp-h4v.json');
  const before = fs.readFileSync(file, 'utf8');
  for (const option of ['reason', 'gates']) for (const value of ['--json', true]) {
    await assert.rejects(() => cmdFinish(loadConfig(c.stateRoot), { _: [wp], by: 'owner', [option]: value }, { log() {} }), (e) => /** @type {any} */ (e).code === 'missing-arg');
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    assert.equal(fs.existsSync(path.join(c.stateRoot, 'finishes', 'wp-h4v.json')), false);
  }
});

test('H4: readGateMode uses the supplied claim snapshot', (t) => {
  const c = makeCase('h4-claim-snapshot');
  t.after(() => c.cleanup());
  const cfg = loadConfig(c.stateRoot);
  const claim = { state: 'ok', value: { wp_key: 'wp-h4s', gates_mode: 'package' } };
  assert.deepEqual(readGateMode(cfg, 'WP-H4S', claim), { mode: 'package', source: 'claim' });
});

const F = (severity, area, { in_scope = 'yes', status = 'confirmed', id = null, reraised_of = null } = {}) => ({ severity, area, in_scope, status, id, reraised_of });
const R = (round, findings, verification = 'pass', scope = 'pass') => ({ round, findings: normalizeFindings(findings), verification, scope });

const TABLE = [
  // --- convergence
  { name: 'no findings, verification pass, scope pass -> converged', rounds: [R(1, [])], decision: 'converged' },
  { name: 'only Lows -> converged (Lows never trigger a round)', rounds: [R(1, [F('L', 'docs'), F('L', 'style')])], decision: 'converged' },
  { name: 'out-of-scope High -> converged (filed, not fixed here)', rounds: [R(1, [F('H', 'other', { in_scope: 'no' })])], decision: 'converged' },
  { name: 'refuted High -> converged', rounds: [R(1, [F('H', 'lane', { status: 'refuted', id: 'h1' })])], decision: 'converged' },
  { name: 'unverifiable Medium -> converged', rounds: [R(1, [F('M', 'lane', { status: 'unverifiable' })])], decision: 'converged' },
  { name: 'filed Medium -> converged', rounds: [R(1, [F('M', 'lane', { status: 'filed' })])], decision: 'converged' },
  { name: 'in-scope confirmed Medium -> another round', rounds: [R(1, [F('M', 'parser')])], decision: 'another-round', next: 2 },
  { name: 'no findings but verification fail -> another round', rounds: [R(1, [], 'fail')], decision: 'another-round', next: 2 },
  { name: 'no findings but scope fail -> another round', rounds: [R(1, [], 'pass', 'fail')], decision: 'another-round', next: 2 },
  { name: 'scope unknown is not pass', rounds: [R(1, [], 'pass', 'unknown')], decision: 'another-round', next: 2 },
  { name: 'round 2 clean after round 1 Medium -> converged', rounds: [R(1, [F('M', 'parser')]), R(2, [])], decision: 'converged' },
  // --- round cap and the 4th-round exception
  { name: 'round 3 with a Medium -> stop (cap), no 4th', rounds: [R(1, [F('M', 'a')]), R(2, [F('M', 'b')]), R(3, [F('M', 'c')])], decision: 'stop-round-cap' },
  { name: 'round 3 with only verification fail -> stop (cap)', rounds: [R(1, [F('M', 'a')]), R(2, [F('M', 'b')]), R(3, [], 'fail')], decision: 'stop-round-cap' },
  { name: 'round 3 with an in-scope confirmed High -> a 4th round is allowed', rounds: [R(1, [F('M', 'a')]), R(2, [F('M', 'b')]), R(3, [F('H', 'c')])], decision: 'another-round', next: 4, fourth: true },
  { name: 'round 3 High but OUT of scope -> stop (the exception needs in-scope)', rounds: [R(1, [F('M', 'a')]), R(2, [F('M', 'b')]), R(3, [F('M', 'c'), F('H', 'x', { in_scope: 'no' })])], decision: 'stop-round-cap' },
  { name: 'round 3 High but refuted -> stop (the exception needs confirmed)', rounds: [R(1, [F('M', 'a')]), R(2, [F('M', 'b')]), R(3, [F('M', 'c'), F('H', 'x', { status: 'refuted' })])], decision: 'stop-round-cap' },
  { name: 'round 4 still failing -> stop, never a 5th', rounds: [R(1, [F('M', 'a')]), R(2, [F('M', 'b')]), R(3, [F('H', 'c')]), R(4, [F('H', 'd')])], decision: 'stop-round-cap' },
  { name: 'round 4 clean -> converged', rounds: [R(1, [F('M', 'a')]), R(2, [F('M', 'b')]), R(3, [F('H', 'c')]), R(4, [])], decision: 'converged' },
  // --- escalate-design
  { name: 'same area blocking in rounds 1 and 2 -> escalate-design', rounds: [R(1, [F('M', 'Lane Pipe')]), R(2, [F('H', 'lane pipe ')])], decision: 'escalate-design', areas: ['lane pipe'] },
  { name: 'same area in rounds 1 and 3 but not 2 -> not consecutive, another round', rounds: [R(1, [F('M', 'a')]), R(2, [F('M', 'b')]), R(3, [F('H', 'a')])], decision: 'another-round', next: 4 },
  { name: 'same area, but round 2 finding is a Low -> not failing, another round', rounds: [R(1, [F('M', 'a')]), R(2, [F('L', 'a'), F('M', 'b')])], decision: 'another-round', next: 3 },
  { name: 'same area, but round 2 finding out of scope -> another round only for b', rounds: [R(1, [F('M', 'a')]), R(2, [F('M', 'a', { in_scope: 'no' }), F('M', 'b')])], decision: 'another-round', next: 3 },
  { name: 'escalate-design outranks the cap at round 3', rounds: [R(1, [F('M', 'a')]), R(2, [F('M', 'b')]), R(3, [F('M', 'b')])], decision: 'escalate-design', areas: ['b'] },
  // --- re-raised refuted findings do not count
  { name: 'a refuted finding re-raised (same id) as confirmed does not count -> converged', rounds: [R(1, [F('H', 'lane', { status: 'refuted', id: 'X1' }), F('M', 'parser')]), R(2, [F('H', 'lane', { id: 'X1' })])], decision: 'converged', reraised: 1 },
  { name: 're-raised via reraised_of does not count', rounds: [R(1, [F('M', 'lane', { status: 'refuted', id: 'X1' }), F('M', 'p')]), R(2, [F('M', 'lane', { id: 'NEW', reraised_of: 'X1' })])], decision: 'converged', reraised: 1 },
  { name: 're-raised refuted does not feed escalate-design', rounds: [R(1, [F('M', 'lane'), F('M', 'x', { status: 'refuted', id: 'r1' })]), R(2, [F('M', 'lane', { id: 'r1' }), F('M', 'other')])], decision: 'another-round', next: 3, reraised: 1 },
  { name: 're-raised refuted does not grant the 4th round', rounds: [R(1, [F('H', 'a', { status: 'refuted', id: 'h' }), F('M', 'q')]), R(2, [F('M', 'b')]), R(3, [F('M', 'c'), F('H', 'a', { id: 'h' })])], decision: 'stop-round-cap', reraised: 1 },
  { name: 'a DIFFERENT id in the same area counts normally', rounds: [R(1, [F('M', 'lane', { status: 'refuted', id: 'X1' }), F('M', 'p')]), R(2, [F('M', 'lane', { id: 'X2' })])], decision: 'another-round', next: 3 },
];

test('S5: the gate decision table', () => {
  const lines = [];
  for (const row of TABLE) {
    const g = computeGate(row.rounds);
    lines.push(`${g.decision.padEnd(16)} ${row.name}`);
    assert.equal(g.decision, row.decision, `${row.name}: got ${g.decision} (${g.reason})`);
    if (row.next !== undefined) assert.equal(g.next_round, row.next, `${row.name}: next round`);
    if (row.fourth) assert.equal(g.fourth_round_exception, true, row.name);
    if (row.areas) assert.deepEqual(g.areas, row.areas, row.name);
    if (row.reraised) {
      const n = g.per_round.reduce((a, r) => a + r.reraised_refuted.length, 0);
      assert.equal(n, row.reraised, `${row.name}: re-raised count`);
    }
    assert.equal(g.rounds_used, row.rounds.length);
    assert.ok(g.reason && g.reason.length > 10, 'every decision carries a reason');
  }
  console.log(`S5: ${TABLE.length} table rows\n  ${lines.join('\n  ')}`);
  assert.equal(computeGate([]).decision, 'no-rounds');
});

test('S5: findings validation - every judgment is mandatory', () => {
  assert.throws(() => normalizeFindings([{ severity: 'X', area: 'a', in_scope: 'yes', status: 'confirmed' }]), /severity/);
  assert.throws(() => normalizeFindings([{ severity: 'H', area: '', in_scope: 'yes', status: 'confirmed' }]), /area/);
  assert.throws(() => normalizeFindings([{ severity: 'H', area: 'a', status: 'confirmed' }]), /in_scope/);
  assert.throws(() => normalizeFindings([{ severity: 'H', area: 'a', in_scope: 'yes', status: 'maybe' }]), /status/);
  assert.throws(() => normalizeFindings({}), /array/);
  const n = normalizeFindings([{ severity: 'High', area: ' x ', in_scope: true, status: 'Confirmed', title: 't' }]);
  assert.deepEqual([n[0].severity, n[0].area, n[0].in_scope, n[0].status, n[0].title], ['H', 'x', true, 'confirmed', 't']);
});

test('S5: gate record/status through the CLI - order, immutability, scope from `orch scope`, closed gate, override', { timeout: 120000 }, async (t) => {
  const c = makeCase('s5-cli');
  t.after(() => c.cleanup());
  const base = ['--wp', 'WP-G', '--slice', 's1', '--json'];
  const st0 = await orch(['gate', 'status', ...base], c.env);
  assert.equal(st0.code, 4);
  assert.equal(JSON.parse(st0.stdout).decision, 'no-rounds');
  const outOfOrder = await orch(['gate', 'record', ...base, '--round', '2', '--findings', '[]', '--verification', 'pass', '--scope', 'pass'], c.env);
  assert.equal(outOfOrder.code, 2);
  assert.match(outOfOrder.stderr, /next round .* is 1/);
  const f1 = JSON.stringify([{ id: 'A', severity: 'M', area: 'parser', in_scope: 'yes', status: 'confirmed' }, { id: 'B', severity: 'H', area: 'lane', in_scope: 'yes', status: 'refuted' }]);
  const r1 = await orch(['gate', 'record', ...base, '--round', '1', '--findings', f1, '--verification', 'pass', '--scope', 'pass'], c.env);
  assert.equal(r1.code, 0, r1.stderr);
  assert.equal(JSON.parse(r1.stdout).gate.decision, 'another-round');
  const dup = await orch(['gate', 'record', ...base, '--round', '1', '--findings', '[]', '--verification', 'pass', '--scope', 'pass'], c.env);
  assert.equal(dup.code, 2, 'a round is never rewritten');
  // Round 2: findings from a FILE; scope from a recorded `orch scope` result.
  const runDir = path.join(c.stateRoot, 'runs', '20260923-130000-abcdef');
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, 'scope.json'), JSON.stringify({ result: 'pass', checked_at: '2026-09-23T13:00:00Z' }));
  const ff = path.join(c.base, 'findings.json');
  fs.writeFileSync(ff, '﻿' + JSON.stringify([{ id: 'B', severity: 'H', area: 'lane', in_scope: 'yes', status: 'confirmed' }, { severity: 'L', area: 'docs', in_scope: 'yes', status: 'confirmed' }]));
  const r2 = await orch(['gate', 'record', ...base, '--round', '2', '--findings', ff, '--verification', 'pass', '--scope-run', '20260923-130000-abcdef'], c.env);
  assert.equal(r2.code, 0, r2.stderr);
  const g2 = JSON.parse(r2.stdout).gate;
  assert.equal(g2.decision, 'converged', `the re-raised refuted High B must not count: ${g2.reason}`);
  assert.equal(g2.per_round[1].reraised_refuted[0].id, 'B');
  const st = await orch(['gate', 'status', '--wp', 'WP-G', '--slice', 's1'], c.env);
  assert.equal(st.code, 0);
  assert.match(st.stdout, /decision: converged/);
  assert.match(st.stdout, /finding B \(lane\) re-raises one refuted in round 1 - not counted/);
  // The gate is closed: a 3rd round needs a recorded override reason.
  const closed = await orch(['gate', 'record', ...base, '--round', '3', '--findings', '[]', '--verification', 'pass', '--scope', 'pass'], c.env);
  assert.equal(closed.code, 2);
  assert.match(closed.stderr, /already decided \\?"converged\\?"/);
  const ov = await orch(['gate', 'record', ...base, '--round', '3', '--findings', '[]', '--verification', 'fail', '--scope', 'pass', '--override-reason', 'owner asked for one more pass'], c.env);
  assert.equal(ov.code, 0, ov.stderr);
  const saved = JSON.parse(fs.readFileSync(path.join(c.stateRoot, 'gates', 'wp-g', 's1', 'round-3.json'), 'utf8'));
  assert.equal(saved.override_reason, 'owner asked for one more pass');
  // A scope run that was never checked is `unknown`, not pass.
  const c2 = ['--wp', 'WP-H', '--slice', 's1', '--json'];
  const u = await orch(['gate', 'record', ...c2, '--round', '1', '--findings', '[]', '--verification', 'pass', '--scope-run', 'never-checked'], c.env);
  assert.equal(JSON.parse(u.stdout).gate.decision, 'another-round');
  assert.equal(JSON.parse(u.stdout).recorded.scope, 'unknown');
  const bad = await orch(['gate', 'record', ...c2, '--round', '2', '--findings', '[{"severity":"H"}]', '--verification', 'pass', '--scope', 'pass'], c.env);
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /status must be/);
});


/* ------------------------------------------------------------- G1 tests -- */
// The mode lives only in the claim record: `gate-mode` reads it and writes nothing.
const modeDir = (c) => path.join(c.stateRoot, 'gate-modes');
const closureWrite = (c, wp, obj) => {
  fs.mkdirSync(path.join(c.stateRoot, 'finishes'), { recursive: true });
  fs.writeFileSync(path.join(c.stateRoot, 'finishes', `${wp.toLowerCase()}.json`), JSON.stringify(obj));
};
const gateRound = (c, wp, slice) => {
  const dir = path.join(c.stateRoot, 'gates', wp.toLowerCase(), slice);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'round-1.json'), JSON.stringify({ round: 1, findings: [], verification: 'pass', scope: 'pass' }));
};
const craftReview = (c, obj) => { // worktree_removed keeps the evidence out of finish's legacy inventory
  fs.mkdirSync(path.join(c.stateRoot, 'reviews'), { recursive: true });
  fs.writeFileSync(path.join(c.stateRoot, 'reviews', `${obj.id}.json`), JSON.stringify({ worktree_removed: true, worktree_created: false, ...obj }));
};
const gateRecord = (c, wp, slice) => orch(['gate', 'record', '--wp', wp, '--slice', slice, '--round', '1', '--findings', '[]', '--verification', 'pass', '--scope', 'pass', '--json'], c.env);
const j = (r) => JSON.parse(r.stdout);

test('G1: claim --gates and the acceptance.gates config default; refusals write nothing', async (t) => {
  const c = makeCase('g1-claim');
  t.after(() => c.cleanup());
  const bad = await orch(['claim', 'WP-A', '--by', 'owner', '--gates', 'bogus', '--json'], c.env);
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /--gates must be per-slice or package/);
  const plain = await orch(['claim', 'WP-A', '--by', 'owner', '--json'], c.env);
  assert.equal(plain.code, 0, plain.stderr);
  assert.deepEqual([j(plain).gates_mode, j(plain).gates_source], ['per-slice', 'default']);
  const recA = readClaim(loadConfig(c.stateRoot), 'WP-A').value;
  assert.deepEqual([recA.gates_mode, recA.gates_source], ['per-slice', 'default'], 'a default claim fixes the mode in its own record');
  const refused = await orch(['claim', 'WP-A', '--by', 'codex', '--gates', 'package', '--json'], c.env);
  assert.equal(refused.code, 3, refused.stderr);
  assert.equal(j(refused).claim, 'refused');
  assert.deepEqual([j(refused).gates_mode, j(refused).gates_source], ['per-slice', 'default'], 'a refused claim reports the configured default and writes nothing');
  assert.equal(readClaim(loadConfig(c.stateRoot), 'WP-A').value.by, 'owner', 'the refused claim left the holder alone');
  const r = await orch(['claim', 'WP-B', '--by', 'owner', '--gates', 'package', '--json'], c.env);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual([j(r).gates_mode, j(r).gates_source], ['package', 'claim']);
  const recB = readClaim(loadConfig(c.stateRoot), 'WP-B').value;
  assert.deepEqual([recB.gates_mode, recB.gates_source], ['package', 'claim'], 'the claim record carries the mode (one atomic publish)');
  assert.deepEqual(j(await orch(['gate-mode', 'WP-B', '--json'], c.env)), { wp: 'WP-B', mode: 'package', source: 'claim' }, 'gate-mode reads it back from the claim');
  const text = await orch(['claim', 'WP-C', '--by', 'owner', '--gates', 'package'], c.env);
  assert.ok(text.stdout.includes('gates: package (claim)'), text.stdout);
  // The config key acceptance.gates is the default when no claim file exists; a bad value is bad-config.
  const cfgFile = path.join(c.base, 'orch.config.json');
  const env = { ...c.env, ORCH_CONFIG: cfgFile };
  fs.writeFileSync(cfgFile, JSON.stringify({ acceptance: { gates: 'package' } }));
  const rc = await orch(['claim', 'WP-E', '--by', 'owner', '--json'], env);
  assert.equal(rc.code, 0, rc.stderr);
  assert.deepEqual([j(rc).gates_mode, j(rc).gates_source], ['package', 'config']);
  assert.deepEqual([readClaim(loadConfig(c.stateRoot), 'WP-E').value.gates_mode, readClaim(loadConfig(c.stateRoot), 'WP-E').value.gates_source], ['package', 'config'], 'the configured default is fixed at claim time');
  assert.equal(fs.existsSync(modeDir(c)), false, 'no gate-modes directory is ever created');
  fs.writeFileSync(cfgFile, JSON.stringify({ acceptance: { gates: 'bogus' } }));
  const badCfg = await orch(['gate-mode', 'WP-E2', '--json'], env); // WP-E2 has no claim: the config is consulted
  assert.equal(badCfg.code, 2);
  assert.match(badCfg.stderr, /acceptance\.gates/);
  const badClaim = await orch(['claim', 'WP-F', '--by', 'owner', '--json'], env);
  assert.equal(badClaim.code, 2);
  assert.match(badClaim.stderr, /acceptance\.gates/);
  // An explicitly empty value is malformed too: it fails closed instead of reading as unset.
  fs.writeFileSync(cfgFile, JSON.stringify({ acceptance: { gates: '' } }));
  const emptyCfg = await orch(['gate-mode', 'WP-E3', '--json'], env);
  assert.equal(emptyCfg.code, 2);
  assert.match(emptyCfg.stderr, /acceptance\.gates/);
});

test('G1: a refused claim reports the holder mode, not the configured default', async (t) => {
  const c = makeCase('g1-refused-holder');
  t.after(() => c.cleanup());
  assert.equal((await orch(['claim', 'WP-H', '--by', 'owner', '--gates', 'package', '--json'], c.env)).code, 0);
  const refused = await orch(['claim', 'WP-H', '--by', 'codex', '--gates', 'package', '--json'], c.env);
  assert.equal(refused.code, 3, refused.stderr);
  assert.equal(j(refused).claim, 'refused');
  // `package` differs from the default (`per-slice`, acceptance.gates unset): the refusal
  // reports what the holder fixed at claim time, not the default.
  assert.deepEqual([j(refused).gates_mode, j(refused).gates_source], ['package', 'claim'], 'the refusal reports the holder mode and its source');
  assert.equal(readClaim(loadConfig(c.stateRoot), 'WP-H').value.by, 'owner', 'the refused claim left the holder alone');
});

test('G1: a refused claim against a holder with no gates_mode reports the configured default', async (t) => {
  const c = makeCase('g1-refused-legacy');
  t.after(() => c.cleanup());
  assert.equal((await orch(['claim', 'WP-L', '--by', 'owner', '--gates', 'package', '--json'], c.env)).code, 0);
  const file = path.join(c.stateRoot, 'claims', 'wp-l.json');
  const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete rec.gates_mode;
  delete rec.gates_source;
  fs.writeFileSync(file, JSON.stringify(rec));
  const refused = await orch(['claim', 'WP-L', '--by', 'codex', '--json'], c.env);
  assert.equal(refused.code, 3, refused.stderr);
  assert.deepEqual([j(refused).gates_mode, j(refused).gates_source], ['per-slice', 'default'], 'a holder written before the mode existed falls back to the configured default');
});

test('G1: a refused claim against an unreadable holder reports no mode at all', async (t) => {
  const c = makeCase('g1-refused-unreadable');
  t.after(() => c.cleanup());
  assert.equal((await orch(['claim', 'WP-U', '--by', 'owner', '--gates', 'package', '--json'], c.env)).code, 0);
  fs.writeFileSync(path.join(c.stateRoot, 'claims', 'wp-u.json'), '{ this is not json');
  const refused = await orch(['claim', 'WP-U', '--by', 'codex', '--json'], c.env);
  assert.equal(refused.code, 3, refused.stderr);
  assert.equal(j(refused).claim, 'refused');
  assert.deepEqual([j(refused).gates_mode, j(refused).gates_source], [null, 'unknown'], 'an unreadable holder has no mode to report: never the configured default');
  const text = await orch(['claim', 'WP-U', '--by', 'codex'], c.env);
  assert.equal(text.code, 3, text.stderr);
  assert.match(text.stdout, /^gates: unknown$/m, 'the text output says unknown too');
});

test('G1: gate-mode is read-only; --set, --reason and --by are refused', async (t) => {
  const c = makeCase('g1-gate-mode');
  t.after(() => c.cleanup());
  assert.deepEqual(j(await orch(['gate-mode', 'WP-G', '--json'], c.env)), { wp: 'WP-G', mode: 'per-slice', source: 'default' }); // read needs no claim
  assert.equal((await orch(['claim', 'WP-G', '--by', 'owner', '--json'], c.env)).code, 0);
  const refusals = /** @type {Array<[string[], RegExp]>} */ ([
    [['--set', 'package', '--reason', 'one gate', '--by', 'owner'], /fixed at claim time/],
    [['--set', 'package'], /fixed at claim time/],
    [['--set', 'bogus'], /fixed at claim time/],
    [['--reason', 'x'], /fixed at claim time/],
    [['--by', 'owner'], /fixed at claim time/],
  ]);
  for (const [extra, re] of refusals) {
    const r = await orch(['gate-mode', 'WP-G', ...extra, '--json'], c.env);
    assert.equal(r.code, 2, JSON.stringify(extra));
    assert.match(r.stderr, re, JSON.stringify(extra));
    await assert.rejects(
      () => cmdGateMode(loadConfig(c.stateRoot), { ...parseArgs(extra), _: ['WP-G'], json: true }, { log() {} }),
      (e) => /** @type {any} */ (e).code === 'bad-gates',
      JSON.stringify(extra),
    );
  }
  assert.deepEqual(j(await orch(['gate-mode', 'WP-G', '--json'], c.env)), { wp: 'WP-G', mode: 'per-slice', source: 'default' }, 'the refusals changed nothing');
  assert.equal(fs.existsSync(modeDir(c)), false, 'gate-mode never writes a mode file');
});

test('G1: finish in package mode needs one converged package gate and one clean review', async (t) => {
  const c = makeCase('g1-finish-package');
  t.after(() => c.cleanup());
  assert.equal((await orch(['claim', 'WP-F', '--by', 'owner', '--gates', 'package', '--json'], c.env)).code, 0);
  const id = craftFinishedRun(c.stateRoot, { dir: c.work, baseline: '0'.repeat(40), allow: ['a.txt'], wp: 'WP-F', slice: 's1' });
  assert.equal((await orch(['record', id, '--disposition', 'accepted', '--json'], c.env)).code, 0);
  let r = await orch(['finish', 'WP-F', '--by', 'owner', '--json'], c.env);
  assert.equal(r.code, 3, r.stderr);
  let out = j(r);
  assert.ok(out.issues.includes('package lacks a converged acceptance gate (record it with: orch gate record --slice package)'), JSON.stringify(out.issues));
  assert.ok(out.issues.includes('package lacks a clean completed independent review'), JSON.stringify(out.issues));
  assert.equal((await gateRecord(c, 'WP-F', 'package')).code, 0);
  r = await orch(['finish', 'WP-F', '--by', 'owner', '--json'], c.env);
  assert.equal(r.code, 3);
  assert.deepEqual(j(r).issues, ['package lacks a clean completed independent review']);
  craftReview(c, { id: 'rv-a', wp: 'WP-F', source_repo: c.base, finished_at: new Date().toISOString(), outcome: 'reviewed', containment: 'clean' });
  r = await orch(['finish', 'WP-F', '--by', 'owner', '--json'], c.env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  out = j(r);
  assert.equal(out.state, 'finished');
  assert.equal(out.gates_mode, 'package');
});

test('G1: package mode requires the package gate and a clean run-less review even with no accepted runs; a run-attached review does not count', async (t) => {
  const c = makeCase('g1-finish-package-runless');
  t.after(() => c.cleanup());
  assert.equal((await orch(['claim', 'WP-RL', '--by', 'owner', '--gates', 'package', '--json'], c.env)).code, 0);
  // No implementer run at all: only a run-less review exists.
  craftReview(c, { id: 'rv-rl', wp: 'WP-RL', source_repo: c.base, finished_at: new Date().toISOString(), outcome: 'reviewed', containment: 'clean' });
  let r = await orch(['finish', 'WP-RL', '--by', 'owner', '--json'], c.env);
  assert.equal(r.code, 3, r.stderr);
  assert.ok(j(r).issues.includes('package lacks a converged acceptance gate (record it with: orch gate record --slice package)'), JSON.stringify(j(r).issues));
  assert.equal((await gateRecord(c, 'WP-RL', 'package')).code, 0);
  r = await orch(['finish', 'WP-RL', '--by', 'owner', '--json'], c.env);
  assert.equal(r.code, 0, r.stdout + r.stderr + ' (the run-less review satisfies the package review)');
  assert.equal(j(r).state, 'finished');

  // A package with runs: the package review must be run-less, package-scoped and of a repo containing a run dir.
  assert.equal((await orch(['claim', 'WP-RA', '--by', 'owner', '--gates', 'package', '--json'], c.env)).code, 0);
  const id = craftFinishedRun(c.stateRoot, { dir: c.work, baseline: '0'.repeat(40), allow: ['a.txt'], wp: 'WP-RA', slice: 's1' });
  assert.equal((await orch(['record', id, '--disposition', 'accepted', '--json'], c.env)).code, 0);
  assert.equal((await gateRecord(c, 'WP-RA', 'package')).code, 0);
  craftReview(c, { id: 'rv-ra', wp: 'WP-RA', implementer_run: id, source_repo: c.base, finished_at: new Date().toISOString(), outcome: 'reviewed', containment: 'clean' });
  r = await orch(['finish', 'WP-RA', '--by', 'owner', '--json'], c.env);
  assert.equal(r.code, 3, r.stderr);
  assert.deepEqual(j(r).issues, ['package lacks a clean completed independent review'], 'a run-attached review is not the package review');
  craftReview(c, { id: 'rv-s1', wp: 'WP-RA', slice: 's1', source_repo: c.base, finished_at: new Date().toISOString(), outcome: 'reviewed', containment: 'clean' });
  r = await orch(['finish', 'WP-RA', '--by', 'owner', '--json'], c.env);
  assert.equal(r.code, 3, r.stderr);
  assert.deepEqual(j(r).issues, ['package lacks a clean completed independent review'], 'a slice-scoped run-less review is not the package review');
  craftReview(c, { id: 'rv-foreign', wp: 'WP-RA', source_repo: path.resolve(c.base, '..', 'elsewhere'), finished_at: new Date().toISOString(), outcome: 'reviewed', containment: 'clean' });
  r = await orch(['finish', 'WP-RA', '--by', 'owner', '--json'], c.env);
  assert.equal(r.code, 3, r.stderr);
  assert.deepEqual(j(r).issues, ['package lacks a clean completed independent review'], 'a review of an unrelated checkout is not the package review');
  craftReview(c, { id: 'rv-rl2', wp: 'WP-RA', source_repo: c.base, finished_at: new Date().toISOString(), outcome: 'reviewed', containment: 'clean' });
  r = await orch(['finish', 'WP-RA', '--by', 'owner', '--json'], c.env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(j(r).state, 'finished');
});

test('H2: finish refuses to overwrite a receipt file that parses to JSON null', async (t) => {
  const c = makeCase('h2-finish-null-receipt');
  t.after(() => c.cleanup());
  assert.equal((await orch(['claim', 'WP-NR', '--by', 'owner', '--json'], c.env)).code, 0);
  fs.mkdirSync(path.join(c.stateRoot, 'finishes'), { recursive: true });
  const receiptFile = path.join(c.stateRoot, 'finishes', 'wp-nr.json');
  fs.writeFileSync(receiptFile, 'null');
  const fin = await orch(['finish', 'WP-NR', '--by', 'owner', '--json'], c.env);
  assert.notEqual(fin.code, 0);
  assert.match(fin.stderr, /finish receipt of WP-NR is unreadable/);
  assert.equal(fs.readFileSync(receiptFile, 'utf8'), 'null', 'the damaged receipt is not overwritten');
  assert.ok(fs.existsSync(path.join(c.stateRoot, 'claims', 'wp-nr.json')), 'the claim was not released');
});

test('H3: reviewCoversRun treats only null/absent implementer_run as run-less', () => {
  const root = path.resolve('fixture-repo');
  const run = { id: 'r1', wp: 'WP-X', slice: 's1', dir: path.join(root, 'wt') };
  const base = { wp: 'WP-X', slice: 's1', source_repo: root };
  assert.equal(reviewCoversRun({ ...base, implementer_run: 'r1' }, run), true, 'a review naming the run covers it');
  assert.equal(reviewCoversRun({ ...base, implementer_run: null }, run), true, 'null is run-less');
  assert.equal(reviewCoversRun({ ...base }, run), true, 'absent is run-less');
  assert.equal(reviewCoversRun({ ...base, implementer_run: '' }, run), false, 'empty string is malformed, not run-less');
  assert.equal(reviewCoversRun({ ...base, implementer_run: 0 }, run), false, 'non-string values never cover');
  assert.equal(reviewCoversRun({ ...base, implementer_run: 'other-run' }, run), false, 'a different run never covers');
  // An unknown-author run-less review is still not credited to a run whose implementer model matches the reviewer.
  const authored = { ...base, author: 'unknown', reviewer_canonical: modelIdentity('some-impl-model') };
  assert.equal(reviewCoversRun(authored, { ...run, model_requested: 'some-impl-model' }), false, 'author unknown does not defeat independence against the run model');
  assert.equal(reviewCoversRun(authored, { ...run, model_requested: 'other-model' }), true, 'a different run model still counts');
});

test('H3: reviewCoversPackage requires a run-less, package-scoped review of a repo containing a package run', () => {
  const root = path.resolve('fixture-repo');
  const dirs = [path.join(root, 'wt')];
  const base = { source_repo: root };
  assert.equal(reviewCoversPackage({ ...base }, dirs), true, 'no slice is package-scoped');
  assert.equal(reviewCoversPackage({ ...base, slice: 'package' }, dirs), true);
  assert.equal(reviewCoversPackage({ ...base, slice: 's1' }, dirs), false, 'a slice-scoped review is not the package review');
  assert.equal(reviewCoversPackage({ ...base, implementer_run: 'r1' }, dirs), false, 'run-attached is not run-less');
  assert.equal(reviewCoversPackage({ ...base, source_repo: path.resolve('other-repo') }, dirs), false, 'a foreign repo does not cover the package runs');
  assert.equal(reviewCoversPackage({ ...base, source_repo: '' }, dirs), false, 'an empty source_repo never counts');
  assert.equal(reviewCoversPackage({ ...base }, []), true, 'a package without runs needs only a non-empty source_repo');
});

test('G1: finish in per-slice mode still requires per-slice gates; a run-less same-slice review counts', async (t) => {
  const c = makeCase('g1-finish-perslice');
  t.after(() => c.cleanup());
  assert.equal((await orch(['claim', 'WP-P', '--by', 'owner', '--json'], c.env)).code, 0);
  const id = craftFinishedRun(c.stateRoot, { dir: c.work, baseline: '0'.repeat(40), allow: ['a.txt'], wp: 'WP-P', slice: 's1' });
  assert.equal((await orch(['record', id, '--disposition', 'accepted', '--json'], c.env)).code, 0);
  let r = await orch(['finish', 'WP-P', '--by', 'owner', '--json'], c.env);
  let out = j(r);
  assert.equal(r.code, 3, r.stderr);
  assert.ok(out.issues.includes('slice s1 lacks a converged acceptance gate'), JSON.stringify(out.issues));
  assert.ok(out.issues.includes(`run ${id} lacks a clean completed independent review`), JSON.stringify(out.issues));
  assert.match((await orch(['finish', 'WP-P', '--by', 'owner'], c.env)).stdout, /gates_mode: per-slice/);
  assert.equal((await gateRecord(c, 'WP-P', 's1')).code, 0);
  out = j(await orch(['finish', 'WP-P', '--by', 'owner', '--json'], c.env));
  assert.deepEqual(out.issues, [`run ${id} lacks a clean completed independent review`]);
  craftReview(c, { id: 'rv-x', wp: 'WP-P', slice: 's1', source_repo: c.base, finished_at: new Date().toISOString(), outcome: 'reviewed', containment: 'clean' });
  r = await orch(['finish', 'WP-P', '--by', 'owner', '--json'], c.env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  out = j(r);
  assert.equal(out.state, 'finished');
  assert.equal(out.gates_mode, 'per-slice');
});

test('G1: run retirement honors the gate mode of the finish receipt', async (t) => {
  const c = makeCase('g1-retire');
  t.after(() => c.cleanup());
  const cfg = loadConfig(c.stateRoot);
  const id = '20260101-000000-abc123';
  const rec = { id, cli: 'fake', lane: 'cloud', status: 'completed', ended_at: '2026-01-01T00:00:00.000Z', created_at: '2026-01-01T00:00:00.000Z', dir: c.work, wp: 'WP-R', slice: 's1' };
  fs.writeFileSync(path.join(c.stateRoot, 'ledger.jsonl'), JSON.stringify({ run_id: id, disposition: 'accepted', recorded_at: '2026-01-01T00:00:00.000Z' }) + '\n');
  const closure = (mode) => ({ wp: 'WP-R', state: 'finished', closed_at: '2026-01-01T00:00:00.000Z', run_ids: [id], claim_token: 'tok', ...(mode ? { gates_mode: mode } : {}) });
  closureWrite(c, 'WP-R', closure(null));
  const authority = { finalized_at: '2026-01-01T00:00:00.000Z' };
  assert.match(dependencies(cfg, rec, authority).reason, /acceptance gate or independent review/); // no receipt mode and no claim: the per-slice default
  gateRound(c, 'WP-R', 's1');
  craftReview(c, { id: 'rv-1', wp: 'WP-R', slice: 's1', implementer_run: null, source_repo: c.base, finished_at: '2026-01-01T00:00:00.000Z', outcome: 'reviewed', containment: 'clean' });
  assert.equal(dependencies(cfg, rec, authority).finalized_at, '2026-01-01T00:00:00.000Z');
  closureWrite(c, 'WP-R', closure('package'));
  fs.rmSync(path.join(c.stateRoot, 'gates', 'wp-r', 's1'), { recursive: true });
  assert.match(dependencies(cfg, rec, authority).reason, /acceptance gate or independent review/);
  gateRound(c, 'WP-R', 'package');
  assert.match(dependencies(cfg, rec, authority).reason, /acceptance gate or independent review/, 'a slice-scoped run-less review is not the package review');
  craftReview(c, { id: 'rv-pkg', wp: 'WP-R', source_repo: c.base, finished_at: '2026-01-01T00:00:00.000Z', outcome: 'reviewed', containment: 'clean' });
  assert.equal(dependencies(cfg, rec, authority).finalized_at, '2026-01-01T00:00:00.000Z', 'a clean run-less package-scoped review satisfies package mode');
  closureWrite(c, 'WP-R', closure('per-slice'));
  fs.rmSync(path.join(c.stateRoot, 'gates', 'wp-r', 'package'), { recursive: true });
  fs.rmSync(path.join(c.stateRoot, 'reviews', 'rv-1.json'));
  craftReview(c, { id: 'rv-2', wp: 'WP-R', slice: 's1', source_repo: c.base, finished_at: '2026-01-01T00:00:00.000Z', outcome: 'reviewed', containment: 'clean' });
  gateRound(c, 'WP-R', 's1');
  assert.equal(dependencies(cfg, rec, authority).finalized_at, '2026-01-01T00:00:00.000Z', 'a run-less review of the same slice satisfies per-slice mode');
});

/* ------------------------------------------------------------- G2 tests -- */
// The mode in force is fixed at claim time in the claim record, an unreadable claim fails
// closed, and package-mode run retirement only accepts this package's reviewed evidence.

test('G2: a new claim fixes the mode at claim time; a stale mode does not survive', async (t) => {
  const c = makeCase('g2-reclaim');
  t.after(() => c.cleanup());
  const c1 = await orch(['claim', 'WP-N', '--by', 'owner', '--gates', 'package', '--json'], c.env);
  assert.equal(c1.code, 0, c1.stderr);
  assert.deepEqual([j(c1).gates_mode, j(c1).gates_source], ['package', 'claim']);
  assert.equal((await orch(['release', 'WP-N', '--by', 'owner', '--json'], c.env)).code, 0);
  const c2 = await orch(['claim', 'WP-N', '--by', 'owner', '--json'], c.env);
  assert.equal(c2.code, 0, c2.stderr);
  assert.deepEqual([j(c2).gates_mode, j(c2).gates_source], ['per-slice', 'default']);
  const gm = j(await orch(['gate-mode', 'WP-N', '--json'], c.env));
  assert.deepEqual([gm.mode, gm.source], ['per-slice', 'default'], 'the re-claim fixed the mode afresh, not the stale package one');
  assert.equal(fs.existsSync(modeDir(c)), false, 'nothing but the claim record is written');
});

test('G2: the configured default is fixed at claim time and survives a later config change', async (t) => {
  const c = makeCase('g2-config');
  t.after(() => c.cleanup());
  const cfgFile = path.join(c.base, 'orch.config.json');
  const env = { ...c.env, ORCH_CONFIG: cfgFile };
  fs.writeFileSync(cfgFile, JSON.stringify({ acceptance: { gates: 'package' } }));
  const r = await orch(['claim', 'WP-CFG', '--by', 'owner', '--json'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual([j(r).gates_mode, j(r).gates_source], ['package', 'config']);
  assert.deepEqual([readClaim(loadConfig(c.stateRoot), 'WP-CFG').value.gates_mode, readClaim(loadConfig(c.stateRoot), 'WP-CFG').value.gates_source], ['package', 'config'], 'the claim record carries the configured default');
  fs.writeFileSync(cfgFile, JSON.stringify({ acceptance: { gates: 'per-slice' } }));
  const gm = j(await orch(['gate-mode', 'WP-CFG', '--json'], env));
  assert.deepEqual([gm.mode, gm.source], ['package', 'config'], 'the record fixed at claim time wins over the changed config');
});

test('G2: an unreadable claim record fails the gate mode closed (gate-mode, finish)', async (t) => {
  const c = makeCase('g2-corrupt');
  t.after(() => c.cleanup());
  assert.equal((await orch(['claim', 'WP-X', '--by', 'owner', '--gates', 'package', '--json'], c.env)).code, 0);
  fs.writeFileSync(path.join(c.stateRoot, 'claims', 'wp-x.json'), '{ this is not json');
  assert.throws(() => readGateMode(loadConfig(c.stateRoot), 'WP-X'), (e) => /** @type {any} */ (e).code === 'gate-mode-unreadable' && /claim record of WP-X is unreadable/.test(String(/** @type {any} */ (e).message)));
  const gm = await orch(['gate-mode', 'WP-X', '--json'], c.env);
  assert.notEqual(gm.code, 0, 'never a silent default');
  assert.match(gm.stderr, /claim record of WP-X is unreadable/);
  const fin = await orch(['finish', 'WP-X', '--by', 'owner', '--json'], c.env);
  assert.notEqual(fin.code, 0);
  assert.match(fin.stderr, /claim record of WP-X is unreadable/);
});

test('G2: a claim record that is not an object fails the gate mode closed', async (t) => {
  const c = makeCase('g2-null-record');
  t.after(() => c.cleanup());
  assert.equal((await orch(['claim', 'WP-N9', '--by', 'owner', '--gates', 'package', '--json'], c.env)).code, 0);
  fs.writeFileSync(path.join(c.stateRoot, 'claims', 'wp-n9.json'), 'null');
  assert.throws(() => readGateMode(loadConfig(c.stateRoot), 'WP-N9'), (e) => /** @type {any} */ (e).code === 'gate-mode-unreadable' && /claim record of WP-N9 is unreadable or belongs to another work package/.test(String(/** @type {any} */ (e).message)));
  const gm = await orch(['gate-mode', 'WP-N9', '--json'], c.env);
  assert.notEqual(gm.code, 0, 'never a silent default');
  assert.match(gm.stderr, /claim record of WP-N9 is unreadable or belongs to another work package/);
});

test('G2: a claim record of another work package fails the gate mode closed', async (t) => {
  const c = makeCase('g2-foreign-record');
  t.after(() => c.cleanup());
  assert.equal((await orch(['claim', 'WP-F9', '--by', 'owner', '--gates', 'package', '--json'], c.env)).code, 0);
  const file = path.join(c.stateRoot, 'claims', 'wp-f9.json');
  const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
  rec.wp_key = 'wp-somebody-else';
  fs.writeFileSync(file, JSON.stringify(rec));
  assert.throws(() => readGateMode(loadConfig(c.stateRoot), 'WP-F9'), (e) => /** @type {any} */ (e).code === 'gate-mode-unreadable' && /claim record of WP-F9 is unreadable or belongs to another work package/.test(String(/** @type {any} */ (e).message)));
  const gm = await orch(['gate-mode', 'WP-F9', '--json'], c.env);
  assert.notEqual(gm.code, 0, 'never a silent default');
  assert.match(gm.stderr, /claim record of WP-F9 is unreadable or belongs to another work package/);
});

test('G2: a claim record without wp_key fails the gate mode closed', async (t) => {
  const c = makeCase('g2-missing-wp-key');
  t.after(() => c.cleanup());
  assert.equal((await orch(['claim', 'WP-K1', '--by', 'owner', '--gates', 'package', '--json'], c.env)).code, 0);
  const file = path.join(c.stateRoot, 'claims', 'wp-k1.json');
  const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete rec.wp_key;
  fs.writeFileSync(file, JSON.stringify(rec));
  assert.throws(() => readGateMode(loadConfig(c.stateRoot), 'WP-K1'), (e) => /** @type {any} */ (e).code === 'gate-mode-unreadable' && /claim record of WP-K1 is unreadable or belongs to another work package/.test(String(/** @type {any} */ (e).message)));
  const gm = await orch(['gate-mode', 'WP-K1', '--json'], c.env);
  assert.notEqual(gm.code, 0, 'never a silent default');
  assert.match(gm.stderr, /claim record of WP-K1 is unreadable or belongs to another work package/);
});

test('G2: a claim record whose wp_key is not a string fails the gate mode closed', async (t) => {
  const c = makeCase('g2-number-wp-key');
  t.after(() => c.cleanup());
  assert.equal((await orch(['claim', 'WP-K2', '--by', 'owner', '--gates', 'package', '--json'], c.env)).code, 0);
  const file = path.join(c.stateRoot, 'claims', 'wp-k2.json');
  const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
  rec.wp_key = 42;
  fs.writeFileSync(file, JSON.stringify(rec));
  assert.throws(() => readGateMode(loadConfig(c.stateRoot), 'WP-K2'), (e) => /** @type {any} */ (e).code === 'gate-mode-unreadable' && /claim record of WP-K2 is unreadable or belongs to another work package/.test(String(/** @type {any} */ (e).message)));
  const gm = await orch(['gate-mode', 'WP-K2', '--json'], c.env);
  assert.notEqual(gm.code, 0, 'never a silent default');
  assert.match(gm.stderr, /claim record of WP-K2 is unreadable or belongs to another work package/);
});

test('G2: package-mode run retirement accepts only this package\'s reviewed evidence', async (t) => {
  const c = makeCase('g2-retire');
  t.after(() => c.cleanup());
  const cfg = loadConfig(c.stateRoot);
  const id = '20260101-000000-def456';
  const rec = { id, cli: 'fake', lane: 'cloud', status: 'completed', ended_at: '2026-01-01T00:00:00.000Z', created_at: '2026-01-01T00:00:00.000Z', dir: c.work, wp: 'WP-Q', slice: 's1' };
  fs.writeFileSync(path.join(c.stateRoot, 'ledger.jsonl'), JSON.stringify({ run_id: id, disposition: 'accepted', recorded_at: '2026-01-01T00:00:00.000Z' }) + '\n');
  fs.mkdirSync(path.join(c.stateRoot, 'finishes'), { recursive: true });
  fs.writeFileSync(path.join(c.stateRoot, 'finishes', 'wp-q.json'), JSON.stringify({ wp: 'WP-Q', state: 'finished', closed_at: '2026-01-01T00:00:00.000Z', run_ids: [id], claim_token: 'tok', gates_mode: 'package' }));
  const authority = { finalized_at: '2026-01-01T00:00:00.000Z' };
  gateRound(c, 'WP-Q', 'package');
  // A clean reviewed run of ANOTHER package does not retire this run.
  craftReview(c, { id: 'rv-cross', wp: 'WP-OTHER', implementer_run: id, finished_at: '2026-01-01T00:00:00.000Z', outcome: 'reviewed', containment: 'clean' });
  assert.match(dependencies(cfg, rec, authority).reason, /acceptance gate or independent review/);
  // A clean finished review of this package whose outcome is not 'reviewed' does not either.
  craftReview(c, { id: 'rv-out', wp: 'WP-Q', finished_at: '2026-01-01T00:00:00.000Z', outcome: 'changes-requested', containment: 'clean' });
  assert.match(dependencies(cfg, rec, authority).reason, /acceptance gate or independent review/);
  // A reviewed, clean, finished review of this package does.
  craftReview(c, { id: 'rv-ok', wp: 'WP-Q', source_repo: c.base, finished_at: '2026-01-01T00:00:00.000Z', outcome: 'reviewed', containment: 'clean' });
  assert.equal(dependencies(cfg, rec, authority).finalized_at, '2026-01-01T00:00:00.000Z');
});

/* ------------------------------------------------------------- G3 tests -- */
// The claim record is the only place the mode lives: it decides the mode and its source,
// and package-mode retirement requires only the 'package' gate to converge (like finish).

const unconvergedRound = (c, wp, slice) => {
  const dir = path.join(c.stateRoot, 'gates', wp.toLowerCase(), slice);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'round-1.json'), JSON.stringify({ round: 1, findings: [{ severity: 'M', area: 'parser', in_scope: 'yes', status: 'confirmed' }], verification: 'pass', scope: 'pass' }));
};
const retireFixture = (c, wp, id, closureExtra = {}) => {
  const cfg = loadConfig(c.stateRoot);
  const rec = { id, cli: 'fake', lane: 'cloud', status: 'completed', ended_at: '2026-01-01T00:00:00.000Z', created_at: '2026-01-01T00:00:00.000Z', dir: c.work, wp, slice: 's1' };
  fs.writeFileSync(path.join(c.stateRoot, 'ledger.jsonl'), JSON.stringify({ run_id: id, disposition: 'accepted', recorded_at: '2026-01-01T00:00:00.000Z' }) + '\n');
  fs.mkdirSync(path.join(c.stateRoot, 'finishes'), { recursive: true });
  fs.writeFileSync(path.join(c.stateRoot, 'finishes', `${wp.toLowerCase()}.json`), JSON.stringify({ wp, state: 'finished', closed_at: '2026-01-01T00:00:00.000Z', run_ids: [id], claim_token: 'tok', ...closureExtra }));
  return { cfg, rec, id, authority: { finalized_at: '2026-01-01T00:00:00.000Z' } };
};

test('G3: with no --gates the configured default decides: unset per-slice/default, config package/config', async (t) => {
  const c = makeCase('g3-defaults');
  t.after(() => c.cleanup());
  assert.equal((await orch(['claim', 'WP-M2', '--by', 'owner', '--json'], c.env)).code, 0);
  assert.deepEqual(j(await orch(['gate-mode', 'WP-M2', '--json'], c.env)), { wp: 'WP-M2', mode: 'per-slice', source: 'default' });
  const cfgFile = path.join(c.base, 'orch.config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ acceptance: { gates: 'package' } }));
  const env = { ...c.env, ORCH_CONFIG: cfgFile };
  assert.equal((await orch(['claim', 'WP-M2B', '--by', 'owner', '--json'], env)).code, 0);
  assert.deepEqual(j(await orch(['gate-mode', 'WP-M2B', '--json'], env)), { wp: 'WP-M2B', mode: 'package', source: 'config' });
});

test('G3: a claim record rewritten without gates_mode falls back to the configured default', async (t) => {
  const c = makeCase('g3-legacy-record');
  t.after(() => c.cleanup());
  const r = await orch(['claim', 'WP-M1', '--by', 'owner', '--gates', 'package', '--json'], c.env);
  assert.equal(r.code, 0, r.stderr);
  const rec = readClaim(loadConfig(c.stateRoot), 'WP-M1').value;
  assert.deepEqual([rec.gates_mode, rec.gates_source], ['package', 'claim']);
  const file = path.join(c.stateRoot, 'claims', 'wp-m1.json');
  delete rec.gates_mode;
  delete rec.gates_source;
  fs.writeFileSync(file, JSON.stringify(rec));
  assert.deepEqual(j(await orch(['gate-mode', 'WP-M1', '--json'], c.env)), { wp: 'WP-M1', mode: 'per-slice', source: 'default' }, 'a claim written before the mode existed falls back to the default');
  const cfgFile = path.join(c.base, 'orch.config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ acceptance: { gates: 'package' } }));
  const env = { ...c.env, ORCH_CONFIG: cfgFile };
  assert.deepEqual(j(await orch(['gate-mode', 'WP-M1', '--json'], env)), { wp: 'WP-M1', mode: 'package', source: 'config' }, 'the fallback is the configured default');
});

test('G3: the claim record decides the source: config and default survive, anything else is claim', async (t) => {
  const c = makeCase('g3-source');
  t.after(() => c.cleanup());
  assert.equal((await orch(['claim', 'WP-M3', '--by', 'owner', '--gates', 'package', '--json'], c.env)).code, 0);
  const file = path.join(c.stateRoot, 'claims', 'wp-m3.json');
  const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
  const rows = [['package', 'config', 'package', 'config'], ['package', 'default', 'package', 'default'], ['package', 'bogus', 'package', 'claim']];
  for (const [mode, source, wantMode, wantSource] of rows) {
    rec.gates_mode = mode; rec.gates_source = source;
    fs.writeFileSync(file, JSON.stringify(rec));
    assert.deepEqual(j(await orch(['gate-mode', 'WP-M3', '--json'], c.env)), { wp: 'WP-M3', mode: wantMode, source: wantSource }, `${mode}/${source}`);
  }
  // A claim that carries a gates_mode key with an invalid value is damaged, not legacy: it fails closed, never a silent default.
  rec.gates_mode = 'bogus'; rec.gates_source = 'claim';
  fs.writeFileSync(file, JSON.stringify(rec));
  const damaged = await orch(['gate-mode', 'WP-M3', '--json'], c.env);
  assert.notEqual(damaged.code, 0, 'an invalid gate mode is never silently defaulted');
  assert.match(damaged.stderr, /claim record of WP-M3 carries an invalid gate mode/);
});

test('G3: package-mode retirement needs only the package gate to converge; per-slice still blocks on another slice', async (t) => {
  const c = makeCase('g3-retire-package');
  t.after(() => c.cleanup());
  const id = '20260101-000000-g3d001';
  const { cfg, rec, authority } = retireFixture(c, 'WP-D', id, { gates_mode: 'package' });
  gateRound(c, 'WP-D', 'package');
  unconvergedRound(c, 'WP-D', 's1');
  craftReview(c, { id: 'rv-d', wp: 'WP-D', source_repo: c.base, finished_at: '2026-01-01T00:00:00.000Z', outcome: 'reviewed', containment: 'clean' });
  assert.equal(dependencies(cfg, rec, authority).finalized_at, '2026-01-01T00:00:00.000Z', 'package mode: the unconverged s1 gate does not block retirement');
  closureWrite(c, 'WP-D', { wp: 'WP-D', state: 'finished', closed_at: '2026-01-01T00:00:00.000Z', run_ids: [id], claim_token: 'tok', gates_mode: 'per-slice' });
  assert.match(dependencies(cfg, rec, authority).reason, /unresolved acceptance gate/, 'per-slice mode: the same gate blocks');
});

test('G3: retirement reads the mode off the finish receipt, not off any claim', async (t) => {
  const c = makeCase('g3-closure-mode');
  t.after(() => c.cleanup());
  const { cfg, rec, authority } = retireFixture(c, 'WP-E3', '20260101-000000-g3e001', { gates_mode: 'package' });
  gateRound(c, 'WP-E3', 'package');
  unconvergedRound(c, 'WP-E3', 's1');
  craftReview(c, { id: 'rv-e', wp: 'WP-E3', source_repo: c.base, finished_at: '2026-01-01T00:00:00.000Z', outcome: 'reviewed', containment: 'clean' });
  assert.equal(dependencies(cfg, rec, authority).finalized_at, '2026-01-01T00:00:00.000Z', 'the receipt says package, so the unconverged per-slice gate does not apply');
  const staleDir = path.join(c.stateRoot, 'gate-modes');
  fs.mkdirSync(staleDir, { recursive: true });
  fs.writeFileSync(path.join(staleDir, 'wp-e3.json'), JSON.stringify({ mode: 'package' }));
  closureWrite(c, 'WP-E3', { wp: 'WP-E3', state: 'finished', closed_at: '2026-01-01T00:00:00.000Z', run_ids: [rec.id], claim_token: 'tok', gates_mode: 'per-slice' });
  assert.match(dependencies(cfg, rec, authority).reason, /unresolved acceptance gate/, 'the per-slice receipt overrides the stale package mode');
});

/* ------------------------------------------------------------- H2 tests -- */
// The owner may change the gate mode only when finishing (`finish --gates --reason`); the
// finish receipt records that choice, and retirement reads the mode only from the receipt.

const receiptOf = (c, wp) => JSON.parse(fs.readFileSync(path.join(c.stateRoot, 'finishes', `${wp.toLowerCase()}.json`), 'utf8'));

test('H2: finish --gates package --reason on a per-slice claim uses package rules and records the change', async (t) => {
  const c = makeCase('h2-finish-gates-package');
  t.after(() => c.cleanup());
  assert.equal((await orch(['claim', 'WP-H', '--by', 'owner', '--json'], c.env)).code, 0); // per-slice default
  const id = craftFinishedRun(c.stateRoot, { dir: c.work, baseline: '0'.repeat(40), allow: ['a.txt'], wp: 'WP-H', slice: 's1' });
  assert.equal((await orch(['record', id, '--disposition', 'accepted', '--json'], c.env)).code, 0);
  // Package rules: the package gate + one clean review, NOT the per-slice gate for s1.
  assert.equal((await gateRecord(c, 'WP-H', 'package')).code, 0);
  craftReview(c, { id: 'rv-h', wp: 'WP-H', source_repo: c.base, finished_at: new Date().toISOString(), outcome: 'reviewed', containment: 'clean' });
  const r = await orch(['finish', 'WP-H', '--by', 'owner', '--gates', 'package', '--reason', 'x', '--json'], c.env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const out = j(r);
  assert.equal(out.state, 'finished');
  assert.deepEqual([out.gates_mode, out.gates_source, out.gates_changed_from, out.gates_reason], ['package', 'finish', 'per-slice', 'x']);
  const receipt = receiptOf(c, 'WP-H');
  assert.deepEqual([receipt.gates_mode, receipt.gates_source, receipt.gates_changed_from, receipt.gates_reason], ['package', 'finish', 'per-slice', 'x'], 'the receipt records the finish choice');
});

test('H2: finish --gates refusals: change without reason, reason without gates, bogus mode', async (t) => {
  const c = makeCase('h2-finish-refusals');
  t.after(() => c.cleanup());
  assert.equal((await orch(['claim', 'WP-R', '--by', 'owner', '--json'], c.env)).code, 0); // per-slice
  const changeNoReason = await orch(['finish', 'WP-R', '--by', 'owner', '--gates', 'package', '--json'], c.env);
  assert.equal(changeNoReason.code, 2, changeNoReason.stderr);
  assert.match(changeNoReason.stderr, /--reason/);
  const reasonNoGates = await orch(['finish', 'WP-R', '--by', 'owner', '--reason', 'x', '--json'], c.env);
  assert.equal(reasonNoGates.code, 2, reasonNoGates.stderr);
  assert.match(reasonNoGates.stderr, /--gates/);
  const bogus = await orch(['finish', 'WP-R', '--by', 'owner', '--gates', 'bogus', '--json'], c.env);
  assert.equal(bogus.code, 2, bogus.stderr);
  assert.match(bogus.stderr, /--gates must be per-slice or package/);
  assert.equal(readClaim(loadConfig(c.stateRoot), 'WP-R').value.by, 'owner', 'the refusals changed nothing');
});

test('H2: finish --gates equal to the claim mode needs no reason and records no change', async (t) => {
  const c = makeCase('h2-finish-same-mode');
  t.after(() => c.cleanup());
  assert.equal((await orch(['claim', 'WP-S', '--by', 'owner', '--json'], c.env)).code, 0); // per-slice default
  const id = craftFinishedRun(c.stateRoot, { dir: c.work, baseline: '0'.repeat(40), allow: ['a.txt'], wp: 'WP-S', slice: 's1' });
  assert.equal((await orch(['record', id, '--disposition', 'accepted', '--json'], c.env)).code, 0);
  assert.equal((await gateRecord(c, 'WP-S', 's1')).code, 0);
  craftReview(c, { id: 'rv-s', wp: 'WP-S', slice: 's1', source_repo: c.base, finished_at: new Date().toISOString(), outcome: 'reviewed', containment: 'clean' });
  const r = await orch(['finish', 'WP-S', '--by', 'owner', '--gates', 'per-slice', '--json'], c.env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const out = j(r);
  assert.equal(out.state, 'finished');
  assert.equal(out.gates_mode, 'per-slice');
  assert.equal(out.gates_source, 'default', 'unchanged mode keeps the claim source');
  assert.ok(!('gates_changed_from' in out), 'no change recorded when the mode is unchanged');
  assert.ok(!('gates_reason' in out), 'no reason recorded when the mode is unchanged');
});

test('H2: resume of an interrupted finish keeps the receipt mode and refuses a different --gates', async (t) => {
  const c = makeCase('h2-finish-resume');
  t.after(() => c.cleanup());
  assert.equal((await orch(['claim', 'WP-RS', '--by', 'owner', '--json'], c.env)).code, 0);
  const token = readClaim(loadConfig(c.stateRoot), 'WP-RS').value.token;
  // An interrupted finish: the receipt was written (mode changed to package) but the claim was not released.
  closureWrite(c, 'WP-RS', { wp: 'WP-RS', by: 'owner', claim_token: token, closed_at: new Date().toISOString(), state: 'finished', gates_mode: 'package', gates_source: 'finish', gates_changed_from: 'per-slice', gates_reason: 'x', run_ids: [], resources: [] });
  const bad = await orch(['finish', 'WP-RS', '--by', 'owner', '--gates', 'per-slice', '--json'], c.env);
  assert.equal(bad.code, 2, bad.stderr);
  assert.match(bad.stderr, /resume/);
  assert.equal(receiptOf(c, 'WP-RS').gates_mode, 'package', 'the refusal rewrote nothing');
  const r = await orch(['finish', 'WP-RS', '--by', 'owner', '--gates', 'package', '--json'], c.env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const out = j(r);
  assert.deepEqual([out.gates_mode, out.gates_source, out.gates_changed_from, out.gates_reason], ['package', 'finish', 'per-slice', 'x'], 'the resume keeps the receipt mode and reason');
  const receipt = receiptOf(c, 'WP-RS');
  assert.deepEqual([receipt.gates_mode, receipt.gates_source, receipt.gates_changed_from, receipt.gates_reason], ['package', 'finish', 'per-slice', 'x'], 'the receipt is unchanged by the resume');
});

test('H2: with no claim left, gate-mode reports the finish receipt mode (legacy receipts too)', async (t) => {
  const c = makeCase('h2-gate-mode-receipt');
  t.after(() => c.cleanup());
  const cfgFile = path.join(c.base, 'orch.config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ acceptance: { gates: 'package' } }));
  const env = { ...c.env, ORCH_CONFIG: cfgFile };
  closureWrite(c, 'WP-GM', { wp: 'WP-GM', state: 'finished', closed_at: new Date().toISOString(), gates_mode: 'package', gates_source: 'finish', gates_changed_from: 'per-slice', gates_reason: 'approved' });
  assert.deepEqual(j(await orch(['gate-mode', 'WP-GM', '--json'], env)), { wp: 'WP-GM', mode: 'package', source: 'finish' }, 'the receipt mode and source are reported');
  closureWrite(c, 'WP-GM2', { wp: 'WP-GM2', state: 'finished', closed_at: new Date().toISOString() });
  assert.deepEqual(j(await orch(['gate-mode', 'WP-GM2', '--json'], env)), { wp: 'WP-GM2', mode: 'per-slice', source: 'legacy-receipt' }, 'a legacy receipt is per-slice/legacy-receipt, never the configured package default');
});

test('H2: retention judges a legacy receipt per-slice and a foreign run-less review does not satisfy per-slice', async (t) => {
  const c = makeCase('h2-retire-legacy');
  t.after(() => c.cleanup());
  const id = '20260101-000000-h2f001';
  // A legacy closure without gates_mode is judged per-slice, whatever any claim once said.
  const { cfg, rec, authority } = retireFixture(c, 'WP-F2', id, {});
  gateRound(c, 'WP-F2', 's1');
  // A run-less review of the same slice that belongs to ANOTHER package does not satisfy per-slice.
  craftReview(c, { id: 'rv-foreign', wp: 'WP-OTHER', run_id: id, slice: 's1', source_repo: c.base, finished_at: '2026-01-01T00:00:00.000Z', outcome: 'reviewed', containment: 'clean' });
  assert.match(dependencies(cfg, rec, authority).reason, /acceptance gate or independent review/, 'a foreign run-less review does not satisfy per-slice');
  // A run-less review of the same slice from THIS package does.
  craftReview(c, { id: 'rv-local', wp: 'WP-F2', slice: 's1', source_repo: c.base, finished_at: '2026-01-01T00:00:00.000Z', outcome: 'reviewed', containment: 'clean' });
  assert.equal(dependencies(cfg, rec, authority).finalized_at, '2026-01-01T00:00:00.000Z', 'a same-package run-less review satisfies per-slice');
});

test('H2: a refused claim against a malformed holder (array, no wp_key, foreign wp_key) reports unknown', async (t) => {
  const cases = /** @type {Array<[string, (rec: any) => any]>} */ ([
    ['array', (rec) => [rec]],
    ['no-wp-key', (rec) => { delete rec.wp_key; return rec; }],
    ['foreign-wp-key', (rec) => { rec.wp_key = 'wp-somebody-else'; return rec; }],
  ]);
  for (const [name, craft] of cases) {
    const c = makeCase('h2-refused-' + name);
    t.after(() => c.cleanup());
    assert.equal((await orch(['claim', 'WP-MH', '--by', 'owner', '--gates', 'package', '--json'], c.env)).code, 0);
    const file = path.join(c.stateRoot, 'claims', 'wp-mh.json');
    fs.writeFileSync(file, JSON.stringify(craft(JSON.parse(fs.readFileSync(file, 'utf8')))));
    const refused = await orch(['claim', 'WP-MH', '--by', 'codex', '--json'], c.env);
    assert.equal(refused.code, 3, refused.stderr);
    assert.deepEqual([j(refused).gates_mode, j(refused).gates_source], [null, 'unknown'], name);
  }
});

test('H2: retirement fails closed on a damaged or foreign finish receipt', async (t) => {
  const cases = /** @type {Array<[string, any]>} */ ([
    ['bogus-mode', { gates_mode: 'packag' }],
    ['null-mode', { gates_mode: null }],
    ['number-mode', { gates_mode: 3 }],
    ['foreign-wp', { wp: 'WP-OTHER' }],
  ]);
  for (const [i, [name, extra]] of cases.entries()) {
    const c = makeCase('h2-retire-damaged-' + name);
    t.after(() => c.cleanup());
    const { cfg, rec, authority } = retireFixture(c, 'WP-DM', `20260101-000000-h2dm0${i}`, extra);
    assert.equal(dependencies(cfg, rec, authority).reason, 'finish receipt gate mode unreadable', name);
  }
});

test('H2: a legacy receipt retires per-slice even when the configured default is package', async (t) => {
  const c = makeCase('h2-retire-legacy-default');
  t.after(() => { process.env.ORCH_CONFIG = EMPTY_CONFIG; c.cleanup(); });
  const cfgFile = path.join(c.base, 'orch.config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ acceptance: { gates: 'package' } }));
  process.env.ORCH_CONFIG = cfgFile; // the in-process default is package: retirement must NOT consult it
  const { cfg, rec, authority } = retireFixture(c, 'WP-LG', '20260101-000000-h2lg01', {}); // legacy receipt: no gates_mode
  gateRound(c, 'WP-LG', 's1');
  craftReview(c, { id: 'rv-lg', wp: 'WP-LG', slice: 's1', source_repo: c.base, finished_at: '2026-01-01T00:00:00.000Z', outcome: 'reviewed', containment: 'clean' });
  assert.equal(dependencies(cfg, rec, authority).finalized_at, '2026-01-01T00:00:00.000Z', 'a legacy receipt is judged per-slice, never by the configured package default');
});

test('H2: gate-mode fails closed on a foreign or damaged finish receipt', async (t) => {
  const cases = /** @type {Array<[string, any]>} */ ([
    ['foreign', { wp: 'WP-OTHER', state: 'finished', closed_at: new Date().toISOString() }],
    ['bad-mode', { wp: 'WP-GD', state: 'finished', closed_at: new Date().toISOString(), gates_mode: 'packag' }],
  ]);
  for (const [name, receipt] of cases) {
    const c = makeCase('h2-gate-mode-damaged-' + name);
    t.after(() => c.cleanup());
    closureWrite(c, 'WP-GD', receipt);
    await assert.rejects(
      () => cmdGateMode(loadConfig(c.stateRoot), { _: ['WP-GD'], json: true }, { log() {} }),
      (e) => /** @type {any} */ (e).code === 'gate-mode-unreadable',
      name,
    );
  }
});

test('H2: resume of an interrupted finish ignores a later-invalid configured default', async (t) => {
  const c = makeCase('h2-finish-resume-badcfg');
  t.after(() => c.cleanup());
  assert.equal((await orch(['claim', 'WP-RB', '--by', 'owner', '--gates', 'package', '--json'], c.env)).code, 0);
  const token = readClaim(loadConfig(c.stateRoot), 'WP-RB').value.token;
  // An interrupted finish: the receipt was written, then the claim was released.
  closureWrite(c, 'WP-RB', { wp: 'WP-RB', by: 'owner', claim_token: token, closed_at: new Date().toISOString(), state: 'finished', gates_mode: 'package', gates_source: 'claim', run_ids: [], resources: [] });
  assert.equal((await orch(['release', 'WP-RB', '--by', 'owner', '--json'], c.env)).code, 0);
  // The configured default is now invalid; the resume path must never read it.
  const cfgFile = path.join(c.base, 'orch.config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ acceptance: { gates: 'bogus' } }));
  const env = { ...c.env, ORCH_CONFIG: cfgFile };
  const r = await orch(['finish', 'WP-RB', '--by', 'owner', '--gates', 'package', '--json'], env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(j(r).state, 'finished');
});

test('H2: a --gates change with a whitespace-only --reason is refused', async (t) => {
  const c = makeCase('h2-finish-ws-reason');
  t.after(() => c.cleanup());
  assert.equal((await orch(['claim', 'WP-WS', '--by', 'owner', '--json'], c.env)).code, 0); // per-slice
  const r = await orch(['finish', 'WP-WS', '--by', 'owner', '--gates', 'package', '--reason', '   ', '--json'], c.env);
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /non-empty --reason/);
  assert.equal(readClaim(loadConfig(c.stateRoot), 'WP-WS').value.by, 'owner', 'the refusal changed nothing');
});

test('H2: finish --gates per-slice --reason on a package claim records the reverse change', async (t) => {
  const c = makeCase('h2-finish-gates-per-slice');
  t.after(() => c.cleanup());
  assert.equal((await orch(['claim', 'WP-RV', '--by', 'owner', '--gates', 'package', '--json'], c.env)).code, 0);
  const id = craftFinishedRun(c.stateRoot, { dir: c.work, baseline: '0'.repeat(40), allow: ['a.txt'], wp: 'WP-RV', slice: 's1' });
  assert.equal((await orch(['record', id, '--disposition', 'accepted', '--json'], c.env)).code, 0);
  assert.equal((await gateRecord(c, 'WP-RV', 's1')).code, 0); // per-slice rules after the change
  craftReview(c, { id: 'rv-rv', wp: 'WP-RV', slice: 's1', source_repo: c.base, finished_at: new Date().toISOString(), outcome: 'reviewed', containment: 'clean' });
  const r = await orch(['finish', 'WP-RV', '--by', 'owner', '--gates', 'per-slice', '--reason', 'x', '--json'], c.env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const out = j(r);
  assert.equal(out.state, 'finished');
  assert.deepEqual([out.gates_mode, out.gates_source, out.gates_changed_from, out.gates_reason], ['per-slice', 'finish', 'package', 'x']);
  assert.equal(receiptOf(c, 'WP-RV').gates_changed_from, 'package', 'the receipt records the reverse change');
});

test('H2: a resumed finish whose claim carries a foreign wp_key fails closed and keeps the claim', async (t) => {
  const c = makeCase('h2-finish-resume-foreign-claim');
  t.after(() => c.cleanup());
  assert.equal((await orch(['claim', 'WP-RFC', '--by', 'owner', '--gates', 'package', '--json'], c.env)).code, 0);
  const token = readClaim(loadConfig(c.stateRoot), 'WP-RFC').value.token;
  // An interrupted finish: the receipt was written but the claim was not released.
  closureWrite(c, 'WP-RFC', { wp: 'WP-RFC', by: 'owner', claim_token: token, closed_at: new Date().toISOString(), state: 'finished', gates_mode: 'package', gates_source: 'claim', run_ids: [], resources: [] });
  // The claim record now carries another package's wp_key: it cannot authorize the resume.
  const file = path.join(c.stateRoot, 'claims', 'wp-rfc.json');
  const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
  rec.wp_key = 'wp-somebody-else';
  fs.writeFileSync(file, JSON.stringify(rec));
  const fin = await orch(['finish', 'WP-RFC', '--by', 'owner', '--json'], c.env);
  assert.notEqual(fin.code, 0, 'the resume fails closed on the foreign claim record');
  assert.match(fin.stderr, /claim record of WP-RFC does not carry this work package's own wp_key, so the finish cannot proceed/);
  assert.ok(fs.existsSync(file), 'the claim was not released');
});

test('H2: gate-mode with no claim fails closed on a receipt file that parses to null/false/0/empty', async (t) => {
  for (const [name, body] of /** @type {Array<[string, string]>} */ ([['null', 'null'], ['false', 'false'], ['zero', '0'], ['empty-string', '""']])) {
    const c = makeCase('h2-gate-mode-falsy-receipt-' + name);
    t.after(() => c.cleanup());
    fs.mkdirSync(path.join(c.stateRoot, 'finishes'), { recursive: true });
    fs.writeFileSync(path.join(c.stateRoot, 'finishes', 'wp-fr.json'), body);
    await assert.rejects(
      () => cmdGateMode(loadConfig(c.stateRoot), { _: ['WP-FR'], json: true }, { log() {} }),
      (e) => /** @type {any} */ (e).code === 'gate-mode-unreadable',
      name,
    );
  }
});

test('H2: gate-mode with no claim and no receipt file reports the configured default', async (t) => {
  const c = makeCase('h2-gate-mode-no-receipt-default');
  t.after(() => c.cleanup());
  const cfgFile = path.join(c.base, 'orch.config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ acceptance: { gates: 'package' } }));
  const env = { ...c.env, ORCH_CONFIG: cfgFile };
  assert.deepEqual(j(await orch(['gate-mode', 'WP-ND', '--json'], env)), { wp: 'WP-ND', mode: 'package', source: 'config' }, 'no claim and no receipt file: the configured default');
});

/* ---------------------------------------------------------------- H3 ---- */
// A run-less review stands in for a run's independent review only when it reviewed the same
// slice of the same package IN THE SAME REPOSITORY (the run's directory inside source_repo).

test('H3: a run-less review covers a run only from the reviewed repository (finish)', async (t) => {
  const c = makeCase('h3-finish-repo');
  t.after(() => c.cleanup());
  assert.equal((await orch(['claim', 'WP-H3F', '--by', 'owner', '--json'], c.env)).code, 0);
  const id = craftFinishedRun(c.stateRoot, { dir: c.work, baseline: '0'.repeat(40), allow: ['a.txt'], wp: 'WP-H3F', slice: 's1' });
  assert.equal((await orch(['record', id, '--disposition', 'accepted', '--json'], c.env)).code, 0);
  assert.equal((await gateRecord(c, 'WP-H3F', 's1')).code, 0);
  const clean = { wp: 'WP-H3F', slice: 's1', finished_at: new Date().toISOString(), outcome: 'reviewed', containment: 'clean' };
  const lacks = async (msg) => assert.ok(j(await orch(['finish', 'WP-H3F', '--by', 'owner', '--json'], c.env)).issues.includes(`run ${id} lacks a clean completed independent review`), msg);
  // A source_repo that does NOT contain the run's directory: does not cover.
  craftReview(c, { id: 'rv-out', ...clean, source_repo: path.join(c.base, 'elsewhere') });
  await lacks('a review of another repository does not cover the run');
  fs.rmSync(path.join(c.stateRoot, 'reviews', 'rv-out.json'));
  // A different slice: does not cover.
  craftReview(c, { id: 'rv-slice', ...clean, slice: 's2', source_repo: c.base });
  await lacks('a review of another slice does not cover the run');
  fs.rmSync(path.join(c.stateRoot, 'reviews', 'rv-slice.json'));
  craftReview(c, { id: 'rv-array', ...clean, source_repo: [c.base] });
  await lacks('an array source_repo does not cover the run');
  fs.rmSync(path.join(c.stateRoot, 'reviews', 'rv-array.json'));
  // Same wp, same slice, source_repo containing the run's directory: covers.
  craftReview(c, { id: 'rv-ok', ...clean, source_repo: c.base });
  const r = await orch(['finish', 'WP-H3F', '--by', 'owner', '--json'], c.env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(j(r).state, 'finished');
});

test('H3: a review naming the run covers it regardless of source_repo (finish)', async (t) => {
  const c = makeCase('h3-finish-named');
  t.after(() => c.cleanup());
  assert.equal((await orch(['claim', 'WP-H3N', '--by', 'owner', '--json'], c.env)).code, 0);
  const id = craftFinishedRun(c.stateRoot, { dir: c.work, baseline: '0'.repeat(40), allow: ['a.txt'], wp: 'WP-H3N', slice: 's1' });
  assert.equal((await orch(['record', id, '--disposition', 'accepted', '--json'], c.env)).code, 0);
  assert.equal((await gateRecord(c, 'WP-H3N', 's1')).code, 0);
  craftReview(c, { id: 'rv-named', wp: 'WP-H3N', implementer_run: id, source_repo: path.join(c.base, 'elsewhere'), finished_at: new Date().toISOString(), outcome: 'reviewed', containment: 'clean' });
  const r = await orch(['finish', 'WP-H3N', '--by', 'owner', '--json'], c.env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
});

test('H3: a run-less review covers a run only from the reviewed repository (retirement)', async (t) => {
  const c = makeCase('h3-retire-repo');
  t.after(() => c.cleanup());
  const id = '20260101-000000-h3r001';
  const { cfg, rec, authority } = retireFixture(c, 'WP-H3R', id, { gates_mode: 'per-slice' });
  gateRound(c, 'WP-H3R', 's1');
  const clean = { wp: 'WP-H3R', slice: 's1', finished_at: '2026-01-01T00:00:00.000Z', outcome: 'reviewed', containment: 'clean' };
  const lacks = (msg) => assert.match(dependencies(cfg, rec, authority).reason, /accepted run lacks acceptance gate or independent review/, msg);
  // A source_repo that does NOT contain the run's directory: does not cover.
  craftReview(c, { id: 'rv-out', ...clean, source_repo: path.join(c.base, 'elsewhere') });
  lacks('a review of another repository does not cover the run');
  fs.rmSync(path.join(c.stateRoot, 'reviews', 'rv-out.json'));
  // A different package (reaching the check via run_id): does not cover.
  craftReview(c, { id: 'rv-wp', wp: 'WP-OTHER', run_id: id, slice: 's1', source_repo: c.base, finished_at: '2026-01-01T00:00:00.000Z', outcome: 'reviewed', containment: 'clean' });
  lacks('a review of another package does not cover the run');
  fs.rmSync(path.join(c.stateRoot, 'reviews', 'rv-wp.json'));
  // A different slice: does not cover.
  craftReview(c, { id: 'rv-slice', ...clean, slice: 's2', source_repo: c.base });
  lacks('a review of another slice does not cover the run');
  fs.rmSync(path.join(c.stateRoot, 'reviews', 'rv-slice.json'));
  craftReview(c, { id: 'rv-array', ...clean, source_repo: [c.base] });
  lacks('an array source_repo does not cover the run');
  fs.rmSync(path.join(c.stateRoot, 'reviews', 'rv-array.json'));
  // Same wp, same slice, source_repo containing the run's directory: covers.
  craftReview(c, { id: 'rv-ok', ...clean, source_repo: c.base });
  assert.equal(dependencies(cfg, rec, authority).finalized_at, '2026-01-01T00:00:00.000Z', 'a same-repository run-less review covers the run');
  fs.rmSync(path.join(c.stateRoot, 'reviews', 'rv-ok.json'));
  // Naming the run covers it regardless of source_repo.
  craftReview(c, { id: 'rv-named', wp: 'WP-H3R', implementer_run: id, source_repo: path.join(c.base, 'elsewhere'), finished_at: '2026-01-01T00:00:00.000Z', outcome: 'reviewed', containment: 'clean' });
  assert.equal(dependencies(cfg, rec, authority).finalized_at, '2026-01-01T00:00:00.000Z', 'a review naming the run covers it regardless of source_repo');
});

test('H3: a never-launched review is not the independent review (retirement)', async (t) => {
  const c = makeCase('h3-retire-notlaunched');
  t.after(() => c.cleanup());
  const id = '20260101-000000-h3nl01';
  const { cfg, rec, authority } = retireFixture(c, 'WP-NL', id, { gates_mode: 'per-slice' });
  gateRound(c, 'WP-NL', 's1');
  const review = { wp: 'WP-NL', slice: 's1', source_repo: c.base, finished_at: '2026-01-01T00:00:00.000Z', containment: 'clean' };
  craftReview(c, { id: 'rv-nl', ...review, outcome: 'not-launched' });
  assert.match(dependencies(cfg, rec, authority).reason, /accepted run lacks acceptance gate or independent review/, 'a never-launched review is not an independent review');
  fs.rmSync(path.join(c.stateRoot, 'reviews', 'rv-nl.json'));
  craftReview(c, { id: 'rv-ok', ...review, outcome: 'reviewed' });
  assert.equal(dependencies(cfg, rec, authority).finalized_at, '2026-01-01T00:00:00.000Z', 'a completed review is the independent review');
});

test('H3: a run-less review matches the slice case-insensitively (finish)', async (t) => {
  const c = makeCase('h3-finish-slicecase');
  t.after(() => c.cleanup());
  assert.equal((await orch(['claim', 'WP-H3C', '--by', 'owner', '--json'], c.env)).code, 0);
  const id = craftFinishedRun(c.stateRoot, { dir: c.work, baseline: '0'.repeat(40), allow: ['a.txt'], wp: 'WP-H3C', slice: 's1' });
  assert.equal((await orch(['record', id, '--disposition', 'accepted', '--json'], c.env)).code, 0);
  assert.equal((await gateRecord(c, 'WP-H3C', 's1')).code, 0);
  const clean = { wp: 'WP-H3C', finished_at: new Date().toISOString(), outcome: 'reviewed', containment: 'clean' };
  const lacks = async (msg) => assert.ok(j(await orch(['finish', 'WP-H3C', '--by', 'owner', '--json'], c.env)).issues.includes(`run ${id} lacks a clean completed independent review`), msg);
  craftReview(c, { id: 'rv-other', ...clean, slice: 's2', source_repo: c.base });
  await lacks('a review of another slice does not cover the run');
  fs.rmSync(path.join(c.stateRoot, 'reviews', 'rv-other.json'));
  craftReview(c, { id: 'rv-upper', ...clean, slice: 'S1', source_repo: c.base });
  const r = await orch(['finish', 'WP-H3C', '--by', 'owner', '--json'], c.env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(j(r).state, 'finished');
});

test('H3: a run-less review matches the slice case-insensitively (retirement)', async (t) => {
  const c = makeCase('h3-retire-slicecase');
  t.after(() => c.cleanup());
  const id = '20260101-000000-h3rc01';
  const { cfg, rec, authority } = retireFixture(c, 'WP-H3RC', id, { gates_mode: 'per-slice' });
  gateRound(c, 'WP-H3RC', 's1');
  const clean = { wp: 'WP-H3RC', source_repo: c.base, finished_at: '2026-01-01T00:00:00.000Z', outcome: 'reviewed', containment: 'clean' };
  craftReview(c, { id: 'rv-other', ...clean, slice: 's2' });
  assert.match(dependencies(cfg, rec, authority).reason, /accepted run lacks acceptance gate or independent review/, 'a review of another slice does not cover the run');
  fs.rmSync(path.join(c.stateRoot, 'reviews', 'rv-other.json'));
  craftReview(c, { id: 'rv-upper', ...clean, slice: 'S1' });
  assert.equal(dependencies(cfg, rec, authority).finalized_at, '2026-01-01T00:00:00.000Z', 'a review whose slice differs only in case covers the run');
});

test('H3: a claim record carrying an invalid gates_mode fails the gate mode closed', async (t) => {
  for (const [name, value] of /** @type {Array<[string, any]>} */ ([['string', 'packag'], ['null', null], ['number', 1]])) {
    const c = makeCase('h3-claim-bad-mode-' + name);
    t.after(() => c.cleanup());
    assert.equal((await orch(['claim', 'WP-BM', '--by', 'owner', '--gates', 'package', '--json'], c.env)).code, 0);
    const file = path.join(c.stateRoot, 'claims', 'wp-bm.json');
    const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
    rec.gates_mode = value;
    fs.writeFileSync(file, JSON.stringify(rec));
    assert.throws(() => readGateMode(loadConfig(c.stateRoot), 'WP-BM'), (e) => /** @type {any} */ (e).code === 'gate-mode-unreadable' && /claim record of WP-BM carries an invalid gate mode/.test(String(/** @type {any} */ (e).message)), name);
    const gm = await orch(['gate-mode', 'WP-BM', '--json'], c.env);
    assert.notEqual(gm.code, 0, name);
    assert.match(gm.stderr, /claim record of WP-BM carries an invalid gate mode/, name);
  }
});

test('H3: a refused claim against a holder with an invalid gates_mode reports null/unknown', async (t) => {
  for (const [name, value] of /** @type {Array<[string, any]>} */ ([['string', 'packag'], ['null', null], ['number', 1]])) {
    const c = makeCase('h3-refused-bad-mode-' + name);
    t.after(() => c.cleanup());
    assert.equal((await orch(['claim', 'WP-RBM', '--by', 'owner', '--gates', 'package', '--json'], c.env)).code, 0);
    const file = path.join(c.stateRoot, 'claims', 'wp-rbm.json');
    const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
    rec.gates_mode = value;
    fs.writeFileSync(file, JSON.stringify(rec));
    const before = fs.readFileSync(file);
    const refused = await orch(['claim', 'WP-RBM', '--by', 'codex', '--json'], c.env);
    assert.equal(refused.code, 3, refused.stderr);
    assert.deepEqual([j(refused).gates_mode, j(refused).gates_source], [null, 'unknown'], name);
    assert.deepEqual(fs.readFileSync(file), before, name);
  }
});

test('H3: a claim record with no gates_mode key still reads the configured default', async (t) => {
  const c = makeCase('h3-claim-no-mode-key');
  t.after(() => c.cleanup());
  assert.equal((await orch(['claim', 'WP-NK', '--by', 'owner', '--gates', 'package', '--json'], c.env)).code, 0);
  const file = path.join(c.stateRoot, 'claims', 'wp-nk.json');
  const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete rec.gates_mode;
  delete rec.gates_source;
  fs.writeFileSync(file, JSON.stringify(rec));
  assert.deepEqual(readGateMode(loadConfig(c.stateRoot), 'WP-NK'), { mode: 'per-slice', source: 'default' }, 'no gates_mode key: the default, not a damaged-mode failure');
  const refused = await orch(['claim', 'WP-NK', '--by', 'codex', '--json'], c.env);
  assert.equal(refused.code, 3, refused.stderr);
  assert.deepEqual([j(refused).gates_mode, j(refused).gates_source], ['per-slice', 'default'], 'a no-key holder falls back to the default');
});
