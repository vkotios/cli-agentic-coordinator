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
import { readClaim, readGateMode } from '../src/claims.mjs';
import { closureFile } from '../src/resources.mjs';
import { dependencies } from '../src/retention.mjs';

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
  assert.match(closed.stderr, /already decided "converged"/);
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
const modeFile = (c, wp) => path.join(c.stateRoot, 'gate-modes', `${wp.toLowerCase()}.json`);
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
  const docA = JSON.parse(fs.readFileSync(modeFile(c, 'WP-A'), 'utf8'));
  assert.deepEqual([docA.wp, docA.mode, docA.source, docA.history], ['wp-a', 'per-slice', 'default', []], 'a default claim fixes the mode at claim time');
  const refused = await orch(['claim', 'WP-A', '--by', 'codex', '--gates', 'package', '--json'], c.env);
  assert.equal(refused.code, 3, refused.stderr);
  assert.equal(j(refused).claim, 'refused');
  const docA2 = JSON.parse(fs.readFileSync(modeFile(c, 'WP-A'), 'utf8'));
  assert.deepEqual([docA2.mode, docA2.source, docA2.history], ['per-slice', 'default', []], 'a refused claim writes nothing');
  const r = await orch(['claim', 'WP-B', '--by', 'owner', '--gates', 'package', '--json'], c.env);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual([j(r).gates_mode, j(r).gates_source], ['package', 'claim']);
  const doc = JSON.parse(fs.readFileSync(modeFile(c, 'WP-B'), 'utf8'));
  assert.deepEqual([doc.wp, doc.mode, doc.source, doc.set_by, doc.history], ['wp-b', 'package', 'claim', 'owner', []]);
  const recB = readClaim(loadConfig(c.stateRoot), 'WP-B').value;
  assert.deepEqual([recB.gates_mode, recB.gates_source], ['package', 'claim'], 'the claim record carries the mode (one atomic publish)');
  assert.equal(doc.claim_token, recB.token, 'the mode file is bound to the claim token');
  const text = await orch(['claim', 'WP-C', '--by', 'owner', '--gates', 'package'], c.env);
  assert.ok(text.stdout.includes('gates: package (claim)'), text.stdout);
  // The config key acceptance.gates is the default when no claim file exists; a bad value is bad-config.
  const cfgFile = path.join(c.base, 'orch.config.json');
  const env = { ...c.env, ORCH_CONFIG: cfgFile };
  fs.writeFileSync(cfgFile, JSON.stringify({ acceptance: { gates: 'package' } }));
  const rc = await orch(['claim', 'WP-E', '--by', 'owner', '--json'], env);
  assert.equal(rc.code, 0, rc.stderr);
  assert.deepEqual([j(rc).gates_mode, j(rc).gates_source], ['package', 'config']);
  const docE = JSON.parse(fs.readFileSync(path.join(c.stateRoot, 'gate-modes', 'wp-e.json'), 'utf8'));
  assert.deepEqual([docE.mode, docE.source], ['package', 'config'], 'the configured default is fixed at claim time');
  fs.writeFileSync(cfgFile, JSON.stringify({ acceptance: { gates: 'bogus' } }));
  const badCfg = await orch(['gate-mode', 'WP-E2', '--json'], env); // WP-E2 has no mode record: the config is consulted
  assert.equal(badCfg.code, 2);
  assert.match(badCfg.stderr, /acceptance\.gates/);
  const badClaim = await orch(['claim', 'WP-F', '--by', 'owner', '--json'], env);
  assert.equal(badClaim.code, 2);
  assert.match(badClaim.stderr, /acceptance\.gates/);
});

test('G1: gate-mode read, set, history and refusals', async (t) => {
  const c = makeCase('g1-gate-mode');
  t.after(() => c.cleanup());
  const cfg = loadConfig(c.stateRoot);
  assert.deepEqual(j(await orch(['gate-mode', 'WP-G', '--json'], c.env)), { wp: 'WP-G', mode: 'per-slice', source: 'default' }); // read needs no claim
  const noClaim = await orch(['gate-mode', 'WP-G', '--set', 'package', '--reason', 'one gate', '--by', 'owner', '--json'], c.env);
  assert.equal(noClaim.code, 2);
  assert.match(noClaim.stderr, /not claimed/);
  assert.equal((await orch(['claim', 'WP-G', '--by', 'owner', '--json'], c.env)).code, 0);
  const refusals = /** @type {Array<[string[], RegExp]>} */ ([
    [['--set', 'package', '--by', 'owner'], /--reason/],
    [['--set', 'bogus', '--reason', 'x', '--by', 'owner'], /--set must be/],
    [['--set', 'package', '--reason', 'x', '--by', 'codex'], /held by owner/],
  ]);
  for (const [args, re] of refusals) {
    const r = await orch(['gate-mode', 'WP-G', ...args, '--json'], c.env);
    assert.equal(r.code, 2, JSON.stringify(args));
    assert.match(r.stderr, re, JSON.stringify(args));
  }
  const docG = JSON.parse(fs.readFileSync(modeFile(c, 'WP-G'), 'utf8'));
  assert.deepEqual([docG.mode, docG.source, docG.history], ['per-slice', 'default', []], 'the claim fixed the default mode; the refusals changed nothing');
  const set1 = await orch(['gate-mode', 'WP-G', '--set', 'package', '--reason', 'one converged gate for the package', '--by', 'owner', '--json'], c.env);
  assert.equal(set1.code, 0, set1.stderr);
  const s1 = j(set1);
  assert.deepEqual([s1.mode, s1.source, s1.history.length], ['package', 'claim', 1]);
  assert.deepEqual([s1.history[0].from, s1.history[0].to, s1.history[0].by, s1.history[0].reason], ['per-slice', 'package', 'owner', 'one converged gate for the package']);
  assert.equal(JSON.parse(fs.readFileSync(modeFile(c, 'WP-G'), 'utf8')).mode, 'package');
  assert.equal(JSON.parse(fs.readFileSync(modeFile(c, 'WP-G'), 'utf8')).claim_token, readClaim(cfg, 'WP-G').value.token, 'a --set rewrite stays bound to the current claim');
  const s2 = j(await orch(['gate-mode', 'WP-G', '--set', 'per-slice', '--reason', 'back', '--by', 'owner', '--json'], c.env));
  assert.deepEqual([s2.history.length, s2.history[1].from, s2.history[1].to], [2, 'package', 'per-slice']);
  const file = closureFile(cfg, 'WP-G');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ wp: 'WP-G', by: 'owner', claim_token: readClaim(cfg, 'WP-G').value.token, closed_at: '2026-09-23T13:00:00Z', state: 'finished', run_ids: [] }));
  const closed = await orch(['gate-mode', 'WP-G', '--set', 'package', '--reason', 'reopen?', '--by', 'owner', '--json'], c.env);
  assert.equal(closed.code, 2);
  assert.match(closed.stderr, /logically closed/);
  assert.equal(JSON.parse(fs.readFileSync(modeFile(c, 'WP-G'), 'utf8')).history.length, 2, 'a refused set changes nothing');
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
  craftReview(c, { id: 'rv-a', wp: 'WP-F', finished_at: new Date().toISOString(), outcome: 'reviewed', containment: 'clean' });
  r = await orch(['finish', 'WP-F', '--by', 'owner', '--json'], c.env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  out = j(r);
  assert.equal(out.state, 'finished');
  assert.equal(out.gates_mode, 'package');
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
  craftReview(c, { id: 'rv-x', wp: 'WP-P', slice: 's1', finished_at: new Date().toISOString(), outcome: 'reviewed', containment: 'clean' });
  r = await orch(['finish', 'WP-P', '--by', 'owner', '--json'], c.env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  out = j(r);
  assert.equal(out.state, 'finished');
  assert.equal(out.gates_mode, 'per-slice');
});

test('G1: run retirement honors the gate mode', async (t) => {
  const c = makeCase('g1-retire');
  t.after(() => c.cleanup());
  const cfg = loadConfig(c.stateRoot);
  const id = '20260101-000000-abc123';
  const rec = { id, cli: 'fake', lane: 'cloud', status: 'completed', ended_at: '2026-01-01T00:00:00.000Z', created_at: '2026-01-01T00:00:00.000Z', dir: c.work, wp: 'WP-R', slice: 's1' };
  fs.writeFileSync(path.join(c.stateRoot, 'ledger.jsonl'), JSON.stringify({ run_id: id, disposition: 'accepted', recorded_at: '2026-01-01T00:00:00.000Z' }) + '\n');
  fs.mkdirSync(path.join(c.stateRoot, 'finishes'), { recursive: true });
  fs.writeFileSync(path.join(c.stateRoot, 'finishes', 'wp-r.json'), JSON.stringify({ wp: 'WP-R', state: 'finished', closed_at: '2026-01-01T00:00:00.000Z', run_ids: [id], claim_token: 'tok' }));
  const authority = { finalized_at: '2026-01-01T00:00:00.000Z' };
  assert.match(dependencies(cfg, rec, authority).reason, /acceptance gate or independent review/); // per-slice default: no slice gate
  gateRound(c, 'WP-R', 's1');
  craftReview(c, { id: 'rv-1', wp: 'WP-R', implementer_run: id, finished_at: '2026-01-01T00:00:00.000Z', outcome: 'reviewed', containment: 'clean' });
  assert.equal(dependencies(cfg, rec, authority).finalized_at, '2026-01-01T00:00:00.000Z');
  fs.mkdirSync(path.join(c.stateRoot, 'gate-modes'), { recursive: true });
  fs.writeFileSync(modeFile(c, 'WP-R'), JSON.stringify({ wp: 'wp-r', mode: 'package', set_by: 'owner', set_at: '2026-01-01T00:00:00.000Z', reason: 'test', history: [] }));
  fs.rmSync(path.join(c.stateRoot, 'gates', 'wp-r', 's1'), { recursive: true });
  assert.match(dependencies(cfg, rec, authority).reason, /acceptance gate or independent review/);
  gateRound(c, 'WP-R', 'package');
  assert.equal(dependencies(cfg, rec, authority).finalized_at, '2026-01-01T00:00:00.000Z', 'a clean review without an implementer run satisfies package mode');
  fs.rmSync(modeFile(c, 'WP-R'));
  fs.rmSync(path.join(c.stateRoot, 'gates', 'wp-r', 'package'), { recursive: true });
  fs.rmSync(path.join(c.stateRoot, 'reviews', 'rv-1.json'));
  craftReview(c, { id: 'rv-2', wp: 'WP-R', slice: 's1', finished_at: '2026-01-01T00:00:00.000Z', containment: 'clean' });
  gateRound(c, 'WP-R', 's1');
  assert.equal(dependencies(cfg, rec, authority).finalized_at, '2026-01-01T00:00:00.000Z', 'a run-less review of the same slice satisfies per-slice mode');
});

/* ------------------------------------------------------------- G2 tests -- */
// The mode in force is fixed at claim time, a damaged mode file fails closed, and
// package-mode run retirement only accepts this package's reviewed evidence.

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
  assert.deepEqual([gm.mode, gm.source], ['per-slice', 'default'], 'the re-claim reset the mode, not the stale package one');
  const doc = JSON.parse(fs.readFileSync(modeFile(c, 'WP-N'), 'utf8'));
  assert.equal(doc.mode, 'per-slice');
  assert.equal(doc.source, 'default');
  assert.equal(doc.history.length, 1);
  assert.deepEqual([doc.history[0].from, doc.history[0].to, doc.history[0].by, doc.history[0].reason], ['package', 'per-slice', 'owner', 'new claim']);
  assert.ok(typeof doc.history[0].at === 'string' && doc.history[0].at, 'the history entry is timestamped');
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
  const doc = JSON.parse(fs.readFileSync(modeFile(c, 'WP-CFG'), 'utf8'));
  assert.deepEqual([doc.mode, doc.source], ['package', 'config']);
  fs.writeFileSync(cfgFile, JSON.stringify({ acceptance: { gates: 'per-slice' } }));
  const gm = j(await orch(['gate-mode', 'WP-CFG', '--json'], env));
  assert.deepEqual([gm.mode, gm.source], ['package', 'config'], 'the record fixed at claim time wins over the changed config');
});

test('G2: a damaged mode file fails closed (gate-mode, finish, claim)', async (t) => {
  const c = makeCase('g2-corrupt');
  t.after(() => c.cleanup());
  assert.equal((await orch(['claim', 'WP-X', '--by', 'owner', '--json'], c.env)).code, 0);
  fs.writeFileSync(modeFile(c, 'WP-X'), '{ this is not json');
  assert.throws(() => readGateMode(loadConfig(c.stateRoot), 'WP-X'), (e) => /** @type {any} */ (e).code === 'gate-mode-unreadable' && /unreadable or invalid/.test(String(/** @type {any} */ (e).message)));
  const gm = await orch(['gate-mode', 'WP-X', '--json'], c.env);
  assert.notEqual(gm.code, 0, 'never a silent default');
  assert.match(gm.stderr, /unreadable or invalid/);
  const fin = await orch(['finish', 'WP-X', '--by', 'owner', '--json'], c.env);
  assert.notEqual(fin.code, 0);
  assert.match(fin.stderr, /unreadable or invalid/);
  const again = await orch(['claim', 'WP-X', '--by', 'codex', '--json'], c.env);
  assert.equal(again.code, 2, 'the claim fails closed before publishing');
  assert.match(again.stderr, /unreadable or invalid/);
  assert.equal(readClaim(loadConfig(c.stateRoot), 'WP-X').value.by, 'owner', 'the failed claim did not replace the holder');
  // A parseable but invalid record fails closed too.
  fs.writeFileSync(modeFile(c, 'WP-X'), JSON.stringify({ wp: 'wp-x', mode: 'bogus', set_by: 'owner', set_at: '2026-01-01T00:00:00.000Z' }));
  const gm2 = await orch(['gate-mode', 'WP-X', '--json'], c.env);
  assert.notEqual(gm2.code, 0);
  assert.match(gm2.stderr, /unreadable or invalid/);
  fs.writeFileSync(modeFile(c, 'WP-X'), JSON.stringify({ wp: 'wp-x', mode: 'package', set_by: '', set_at: '2026-01-01T00:00:00.000Z' }));
  const gm3 = await orch(['gate-mode', 'WP-X', '--json'], c.env);
  assert.notEqual(gm3.code, 0);
  assert.match(gm3.stderr, /unreadable or invalid/);
});

test('G2: package-mode run retirement accepts only this package\'s reviewed evidence', async (t) => {
  const c = makeCase('g2-retire');
  t.after(() => c.cleanup());
  const cfg = loadConfig(c.stateRoot);
  const id = '20260101-000000-def456';
  const rec = { id, cli: 'fake', lane: 'cloud', status: 'completed', ended_at: '2026-01-01T00:00:00.000Z', created_at: '2026-01-01T00:00:00.000Z', dir: c.work, wp: 'WP-Q', slice: 's1' };
  fs.writeFileSync(path.join(c.stateRoot, 'ledger.jsonl'), JSON.stringify({ run_id: id, disposition: 'accepted', recorded_at: '2026-01-01T00:00:00.000Z' }) + '\n');
  fs.mkdirSync(path.join(c.stateRoot, 'finishes'), { recursive: true });
  fs.writeFileSync(path.join(c.stateRoot, 'finishes', 'wp-q.json'), JSON.stringify({ wp: 'WP-Q', state: 'finished', closed_at: '2026-01-01T00:00:00.000Z', run_ids: [id], claim_token: 'tok' }));
  const authority = { finalized_at: '2026-01-01T00:00:00.000Z' };
  fs.mkdirSync(path.join(c.stateRoot, 'gate-modes'), { recursive: true });
  fs.writeFileSync(modeFile(c, 'WP-Q'), JSON.stringify({ wp: 'wp-q', mode: 'package', source: 'claim', set_by: 'owner', set_at: '2026-01-01T00:00:00.000Z', reason: 'test', history: [] }));
  gateRound(c, 'WP-Q', 'package');
  // A clean reviewed run of ANOTHER package does not retire this run.
  craftReview(c, { id: 'rv-cross', wp: 'WP-OTHER', implementer_run: id, finished_at: '2026-01-01T00:00:00.000Z', outcome: 'reviewed', containment: 'clean' });
  assert.match(dependencies(cfg, rec, authority).reason, /acceptance gate or independent review/);
  // A clean finished review of this package whose outcome is not 'reviewed' does not either.
  craftReview(c, { id: 'rv-out', wp: 'WP-Q', finished_at: '2026-01-01T00:00:00.000Z', outcome: 'changes-requested', containment: 'clean' });
  assert.match(dependencies(cfg, rec, authority).reason, /acceptance gate or independent review/);
  // A reviewed, clean, finished review of this package does.
  craftReview(c, { id: 'rv-ok', wp: 'WP-Q', finished_at: '2026-01-01T00:00:00.000Z', outcome: 'reviewed', containment: 'clean' });
  assert.equal(dependencies(cfg, rec, authority).finalized_at, '2026-01-01T00:00:00.000Z');
});

test('G2: a claim whose mode write fails leaves no claim', async (t) => {
  const c = makeCase('g2-nowrite');
  t.after(() => c.cleanup());
  fs.writeFileSync(path.join(c.stateRoot, 'gate-modes'), 'a regular file, not a directory');
  const r = await orch(['claim', 'WP-W', '--by', 'owner', '--json'], c.env);
  assert.notEqual(r.code, 0, 'the claim fails when its mode record cannot be written');
  assert.equal(fs.existsSync(path.join(c.stateRoot, 'claims', 'wp-w.json')), false, 'no claim file survives without its mode record');
  const claims = j(await orch(['claims', '--json'], c.env));
  assert.equal(claims.claims.some((row) => row.wp === 'WP-W'), false, 'orch claims shows no claim for WP-W');
});

/* ------------------------------------------------------------- G3 tests -- */
// The claim record and its gate mode are one atomic publish: the mode file is bound to
// the claim by `claim_token`, a missing/stale file falls back to the claim record, and
// package-mode retirement requires only the 'package' gate to converge (like finish).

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
  return { cfg, rec, authority: { finalized_at: '2026-01-01T00:00:00.000Z' } };
};
const writeMode = (c, wp, doc) => {
  fs.mkdirSync(path.join(c.stateRoot, 'gate-modes'), { recursive: true });
  fs.writeFileSync(modeFile(c, wp), JSON.stringify(doc));
};

test('G3: the claim record alone establishes the mode when the mode file is gone', async (t) => {
  const c = makeCase('g3-claim-bound');
  t.after(() => c.cleanup());
  const r = await orch(['claim', 'WP-M1', '--by', 'owner', '--gates', 'package', '--json'], c.env);
  assert.equal(r.code, 0, r.stderr);
  const rec = readClaim(loadConfig(c.stateRoot), 'WP-M1').value;
  assert.deepEqual([rec.gates_mode, rec.gates_source], ['package', 'claim']);
  assert.equal(JSON.parse(fs.readFileSync(modeFile(c, 'WP-M1'), 'utf8')).claim_token, rec.token);
  fs.rmSync(modeFile(c, 'WP-M1'));
  const gm = j(await orch(['gate-mode', 'WP-M1', '--json'], c.env));
  assert.deepEqual([gm.mode, gm.source], ['package', 'claim'], 'a kill between the two publishes cannot lose the mode');
});

test('G3: a mode file belonging to an earlier claim is stale and ignored', async (t) => {
  const c = makeCase('g3-stale-file');
  t.after(() => c.cleanup());
  assert.equal((await orch(['claim', 'WP-M2', '--by', 'owner', '--gates', 'per-slice', '--json'], c.env)).code, 0);
  const rec = readClaim(loadConfig(c.stateRoot), 'WP-M2').value;
  const base = { wp: 'wp-m2', source: 'claim', set_by: 'owner', set_at: '2026-01-01T00:00:00.000Z', reason: 'stale', history: [] };
  writeMode(c, 'WP-M2', { ...base, mode: 'package', claim_token: '0123456789abcdef' });
  const gm = j(await orch(['gate-mode', 'WP-M2', '--json'], c.env));
  assert.deepEqual([gm.mode, gm.source], ['per-slice', 'claim'], 'the stale package file is ignored');
  writeMode(c, 'WP-M2', { ...base, mode: 'package', claim_token: rec.token });
  const gm2 = j(await orch(['gate-mode', 'WP-M2', '--json'], c.env));
  assert.deepEqual([gm2.mode, gm2.source], ['package', 'claim'], 'a file bound to the current claim is used');
});

test('G3: a right-token mode file without reason, or with a non-array history, fails closed; an unreadable claim does too', async (t) => {
  const c = makeCase('g3-strict-doc');
  t.after(() => c.cleanup());
  const cfg = loadConfig(c.stateRoot);
  assert.equal((await orch(['claim', 'WP-M3', '--by', 'owner', '--gates', 'package', '--json'], c.env)).code, 0);
  const token = readClaim(cfg, 'WP-M3').value.token;
  const base = { wp: 'wp-m3', mode: 'package', source: 'claim', set_by: 'owner', set_at: '2026-01-01T00:00:00.000Z', claim_token: token, history: [] };
  writeMode(c, 'WP-M3', base); // no reason
  assert.throws(() => readGateMode(cfg, 'WP-M3'), (e) => /** @type {any} */ (e).code === 'gate-mode-unreadable');
  const r1 = await orch(['gate-mode', 'WP-M3', '--json'], c.env);
  assert.notEqual(r1.code, 0);
  assert.match(r1.stderr, /unreadable or invalid/);
  writeMode(c, 'WP-M3', { ...base, reason: 'x', history: 'nope' });
  assert.throws(() => readGateMode(cfg, 'WP-M3'), (e) => /** @type {any} */ (e).code === 'gate-mode-unreadable');
  const r2 = await orch(['gate-mode', 'WP-M3', '--json'], c.env);
  assert.notEqual(r2.code, 0);
  assert.match(r2.stderr, /unreadable or invalid/);
  // An unreadable claim record cannot establish a mode either.
  fs.writeFileSync(path.join(c.stateRoot, 'claims', 'wp-m4.json'), '{ this is not json');
  assert.throws(() => readGateMode(cfg, 'WP-M4'), (e) => /** @type {any} */ (e).code === 'gate-mode-unreadable' && /claim record of WP-M4 is unreadable/.test(String(/** @type {any} */ (e).message)));
  const r3 = await orch(['gate-mode', 'WP-M4', '--json'], c.env);
  assert.notEqual(r3.code, 0);
  assert.match(r3.stderr, /claim record of WP-M4 is unreadable/);
});

test('G3: package-mode retirement needs only the package gate to converge; per-slice still blocks on another slice', async (t) => {
  const c = makeCase('g3-retire-package');
  t.after(() => c.cleanup());
  const { cfg, rec, authority } = retireFixture(c, 'WP-D', '20260101-000000-g3d001');
  writeMode(c, 'WP-D', { wp: 'wp-d', mode: 'package', source: 'claim', set_by: 'owner', set_at: '2026-01-01T00:00:00.000Z', reason: 'test', history: [] });
  gateRound(c, 'WP-D', 'package');
  unconvergedRound(c, 'WP-D', 's1');
  craftReview(c, { id: 'rv-d', wp: 'WP-D', finished_at: '2026-01-01T00:00:00.000Z', outcome: 'reviewed', containment: 'clean' });
  assert.equal(dependencies(cfg, rec, authority).finalized_at, '2026-01-01T00:00:00.000Z', 'package mode: the unconverged s1 gate does not block retirement');
  writeMode(c, 'WP-D', { wp: 'wp-d', mode: 'per-slice', source: 'claim', set_by: 'owner', set_at: '2026-01-01T00:00:00.000Z', reason: 'test', history: [] });
  assert.match(dependencies(cfg, rec, authority).reason, /unresolved acceptance gate/, 'per-slice mode: the same gate blocks');
});

test('G3: retirement honours closure.gates_mode over the mode file', async (t) => {
  const c = makeCase('g3-closure-mode');
  t.after(() => c.cleanup());
  const { cfg, rec, authority } = retireFixture(c, 'WP-E3', '20260101-000000-g3e001', { gates_mode: 'package' });
  writeMode(c, 'WP-E3', { wp: 'wp-e3', mode: 'per-slice', source: 'claim', set_by: 'owner', set_at: '2026-01-01T00:00:00.000Z', reason: 'test', history: [] });
  gateRound(c, 'WP-E3', 'package');
  unconvergedRound(c, 'WP-E3', 's1');
  craftReview(c, { id: 'rv-e', wp: 'WP-E3', finished_at: '2026-01-01T00:00:00.000Z', outcome: 'reviewed', containment: 'clean' });
  assert.equal(dependencies(cfg, rec, authority).finalized_at, '2026-01-01T00:00:00.000Z', 'the closure receipt says package, so the per-slice file does not apply');
});
