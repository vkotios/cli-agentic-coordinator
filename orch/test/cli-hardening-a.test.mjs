import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TOOLS, toArgv } from '../src/mcp.mjs';
import { parseArgs, assertCommandArgs, COMMANDS, COMMAND_SPECS, commandHelp } from '../src/cli.mjs';
import { OrchError } from '../src/errors.mjs';
import { evaluateQuota } from '../src/quota.mjs';
import { adviceShortlist } from '../src/routing.mjs';
import { cmdPick } from '../src/ledger.mjs';
import { loadConfig } from '../src/config.mjs';
import { validateQuotaPolicy } from '../src/quota.mjs';

const now = Date.parse('2026-01-10T12:00:00Z');
const iso = (n) => new Date(n).toISOString();
const orchBin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/orch.mjs');

const rawUsage = {
  version: 1,
  pools: ['a', 'b'].map((id) => ({
    id, provider: id, account: 'personal', workspace: 'default', billing: 'subscription',
    collector: { kind: 'json', command: process.execPath, args: [], version: '1', source: 'json', accountFingerprint: id.repeat(64) },
  })),
  bindings: ['a', 'b'].flatMap((pool) => ['controller', 'worker', 'reviewer'].map((role) => ({
    id: pool + role, role, harness: pool === 'a' ? 'codex' : 'vibe', model: pool + '-model', pool,
  }))),
};

function rawPolicy() {
  return {
    version: 1, usageConfig: 'usage.json', stateRoot: 'shared',
    pools: ['a', 'b'].map((id) => ({ id, windows: [{ id: 'session', unit: 'percent', controller: 5, review: 10, retry: 5, warn: 25 }] })),
    routes: ['a', 'b'].flatMap((pool) => ['controller', 'worker', 'reviewer'].map((role) => ({
      binding: pool + role, capability: 'coding', costs: { session: { XS: 5, S: 10, M: 20 } },
    }))),
  };
}

function policy(extra = {}) {
  const raw = { ...rawPolicy(), ...extra };
  return validateQuotaPolicy(raw, rawUsage, process.cwd());
}

function usage(remaining = [80, 80], elapsed = [0.9, 0.1]) {
  return {
    enabled: true, checkedAt: iso(now), bindings: rawUsage.bindings,
    pools: ['a', 'b'].map((id, i) => ({
      id, billing: 'subscription', freshness: 'fresh', error: null,
      observation: {
        bindingVerified: true, observedAt: iso(now),
        windows: [{
          id: 'session', kind: 'quota', unit: 'percent', used: 100 - remaining[i], remaining: remaining[i],
          limit: 100, durationMinutes: 100, resetsAt: iso(now + (1 - elapsed[i]) * 6000000), models: [], freshness: 'fresh',
        }],
      },
    })),
  };
}

test('metered subscription beats ordinary unmanaged even when the unmanaged candidate has a null pacing field', () => {
  const p = policy({ managedHarnesses: ['codex', 'vibe'] });
  const candidates = [
    { cli: 'opencode', model: 'local-model', same_family: false },
    { cli: 'codex', model: 'a-model', same_family: false },
  ];
  const d = evaluateQuota({
    policy: p, usage: usage(), leases: [], candidates, role: 'worker', size: 'S',
    capability: 'coding', purpose: 'normal', now, allowUnmanaged: true,
  });
  assert.equal(d.pick.cli, 'codex');
  assert.equal(d.allocationMode, 'reset-cycle');
  assert.equal(d.routes.find((r) => r.cli === 'opencode').ordinaryKind, 'unmanaged');
  assert.equal(d.routes.find((r) => r.cli === 'codex').ordinaryKind, null);
});

test('ordinary local fallback wins only when preferred-family metered routes are absent', () => {
  const p = policy();
  p.localRoutes = [{ cli: 'opencode', model: 'local-model', role: 'worker', capability: 'coding' }];
  const u = usage();
  u.pools.forEach((pool) => { pool.error = { code: 'collector-exit' }; });
  const d = evaluateQuota({
    policy: p, usage: u, leases: [],
    candidates: [{ cli: 'codex', model: 'a-model', same_family: false }, { cli: 'opencode', model: 'local-model', same_family: false }],
    role: 'worker', size: 'S', capability: 'coding', purpose: 'normal', now,
  });
  assert.equal(d.pick.cli, 'opencode');
  assert.equal(d.allocationMode, 'ordinary-fallback');
  assert.match(d.reason, /ordinary local/);
});

test('advice shortlist does not mix metered winners with ordinary peers', () => {
  const routingPolicy = {
    preference: 'rotation',
    profiles: [
      { id: 'cloud', cli: 'codex', model: 'a-model' },
      { id: 'local', cli: 'opencode', model: 'local-model' },
    ],
  };
  const decision = {
    status: 'selected', mode: 'qualified',
    profile: routingPolicy.profiles[0],
    allocationMode: 'reset-cycle',
    profiles: [
      { id: 'cloud', cli: 'codex', model: 'a-model', eligible: true, same_family: false, candidate: { runs: 0 } },
      { id: 'local', cli: 'opencode', model: 'local-model', eligible: true, same_family: false, candidate: { runs: 0 } },
    ],
    quota: {
      allocationMode: 'reset-cycle',
      routes: [
        { cli: 'codex', model: 'a-model', eligible: true, ordinaryKind: null, pacingDeficit: 0.5 },
        { cli: 'opencode', model: 'local-model', eligible: true, ordinaryKind: 'unmanaged', pacingDeficit: null },
      ],
    },
  };
  const short = adviceShortlist(decision, routingPolicy);
  assert.deepEqual(short.map((x) => x.id), ['cloud']);
});

test('plain pick names the capability requirement and lists managed exclusions', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-hardening-pick-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const values = path.join(root, 'value.json');
  const usageFile = path.join(root, 'usage.json');
  const policyFile = path.join(root, 'quota.json');
  const rosterFile = path.join(root, 'roster.json');
  const runRoot = path.join(root, 'runs-state');
  fs.writeFileSync(values, JSON.stringify({ remaining: 80 }));
  const u = structuredClone(rawUsage);
  u.pools.forEach((pool) => { pool.collector.args = [path.resolve('test/fixtures/quota-helper.mjs'), values]; });
  fs.writeFileSync(usageFile, JSON.stringify(u));
  const raw = rawPolicy();
  raw.managedHarnesses = ['codex', 'vibe'];
  fs.writeFileSync(policyFile, JSON.stringify(raw));
  fs.writeFileSync(rosterFile, JSON.stringify({
    models: [
      { cli: 'codex', model: 'a-model', lane: 'cloud', workloads: ['implement'], family: 'a' },
      { cli: 'opencode', model: 'local-model', lane: 'local', workloads: ['implement'], family: 'local' },
    ],
  }));
  const cfg = loadConfig(runRoot);
  const lines = [];
  const r = await cmdPick(cfg, {
    _: [], workload: 'implement', size: 'S', roster: rosterFile, 'quota-policy': policyFile, json: false,
  }, { log: (s) => lines.push(s) });
  assert.equal(r.pick.cli, 'opencode');
  assert.match(r.reason, /quota-managed harnesses need --capability/);
  assert.ok(r.excluded.some((e) => e.why === 'quota-managed route requires --capability' && e.model.includes('codex')));
  assert.ok(lines.some((l) => l.startsWith('excluded: codex a-model')));
});

test('empty capability is refused for pick, run and review', async () => {
  await assert.rejects(
    cmdPick(loadConfig(os.tmpdir()), { _: [], workload: 'implement', size: 'S', capability: '', json: true }, { log() {} }),
    { code: 'bad-quota-selection' },
  );
  const { cmdRun } = await import('../src/commands.mjs');
  const { cmdReview } = await import('../src/review.mjs');
  await assert.rejects(
    cmdRun({ _: [], cli: 'fake', model: 'a', dir: '.', handoff: 'x', capability: '   ', size: 'S' }, { log() {} }),
    { code: 'bad-quota-selection' },
  );
  await assert.rejects(
    cmdReview({ _: [], run: 'r1', ref: 'HEAD', reviewer: 'fake', model: 'a', prompt: 'p.md', by: 'test', capability: '', size: 'S' }, /** @type {any} */ ({ log() {} })),
    { code: 'bad-quota-selection' },
  );
});

test('parseArgs rejects unknown options and missing values; --json selects OrchError JSON mode', () => {
  assert.throws(() => parseArgs(['--bogus']), (e) => e instanceof OrchError && e.code === 'unknown-option' && !e.json);
  assert.throws(() => parseArgs(['--json', '--bogus']), (e) => e instanceof OrchError && e.code === 'unknown-option' && e.json === true);
  assert.throws(() => parseArgs(['--bogus', '--json']), (e) => e instanceof OrchError && e.code === 'unknown-option' && e.json === true);
  assert.throws(() => parseArgs(['--handoff', '--json']), (e) => e instanceof OrchError && e.code === 'missing-value' && e.json === false);
  assert.throws(() => parseArgs(['--flag', '--json', '--bogus']), (e) => e instanceof OrchError && e.code === 'unknown-option' && e.json === false);
  assert.throws(() => parseArgs(['--json', '--model']), (e) => e instanceof OrchError && e.code === 'missing-value' && e.json === true);
});

test('CLI help is layered and unknown options exit 2 with usage', () => {
  const index = spawnSync(process.execPath, [orchBin, '--help'], { encoding: 'utf8', windowsHide: true });
  assert.equal(index.status, 0);
  assert.match(index.stdout, /orch pick --help/);
  assert.doesNotMatch(index.stdout, /--handoff/);

  const pick = spawnSync(process.execPath, [orchBin, 'pick', '--help'], { encoding: 'utf8', windowsHide: true });
  assert.equal(pick.status, 0);
  assert.match(pick.stdout, /Examples:/);
  assert.match(pick.stdout, /--capability/);

  const bad = spawnSync(process.execPath, [orchBin, 'pick', '--bogus'], { encoding: 'utf8', windowsHide: true });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /unknown option --bogus/);
  assert.match(bad.stderr, /orch pick --help/);

  const jsonBad = spawnSync(process.execPath, [orchBin, 'pick', '--json', '--bogus'], {
    encoding: 'utf8', windowsHide: true, env: { ...process.env, NODE_NO_WARNINGS: '1' },
  });
  assert.equal(jsonBad.status, 2);
  const payload = JSON.parse(jsonBad.stderr.trim().split(/\r?\n/).filter(Boolean).at(-1));
  assert.equal(payload.error, true);
  assert.equal(payload.code, 'unknown-option');
});

test('all MCP and CLI command options survive parsing and validation', () => {
  for (const cmd of COMMANDS) {
    for (const name of COMMAND_SPECS[cmd].accepts) {
      assertCommandArgs(cmd, parseArgs(['--' + name + '=value']));
      assert.ok(commandHelp(cmd).includes('--' + name));
    }
  }
  for (const [name, tool] of Object.entries(TOOLS)) {
    const input = Object.fromEntries([
      ...Object.entries(tool.opts).map(([key, opt]) => [key, opt.type === 'boolean' ? true : opt.type === 'array' ? ['x'] : 'x']),
      ...(tool.pos || []).map(p => [p.key, 'x']),
    ]);
    assertCommandArgs(tool.cmd, { ...parseArgs(toArgv(name, input)), ...tool.force });
  }
  for (const [cmd, argv] of [
    ['foreman',['review','start','item','--request','{}']],
    ['foreman',['settings','--maxConcurrent','2']],
    ['gate',['record','--by','codex']], ['cleanup',['--reverify','id']],
    ['run',['--flag','--sandbox','--flag','read-only','--ledger','test']],
  ]) assertCommandArgs(cmd, parseArgs(argv));
  for (const [cmd, argv] of [['resume',['id','extra']],['pick',['extra']],['foreman',['status','extra']]]) {
    assert.throws(() => assertCommandArgs(cmd, parseArgs(argv)), {code:'unexpected-option'});
  }
});

test('JSON mode survives command validation and usage failures', () => {
  for (const [cmd, flag, code] of [['pick','--capability=','bad-quota-selection'],['resume','--model=x','unexpected-option'],
    ['review','--ref=HEAD','missing-arg'],['gate','record','missing-arg'],['worktree','create','missing-arg']]) {
    const result = spawnSync(process.execPath, [orchBin,cmd,'--json',flag], {encoding:'utf8',windowsHide:true});
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
    const error = JSON.parse(result.stderr.split('\n').find((l) => l.startsWith('{')));
    assert.equal(error.code, code);
    assert.ok(error.usage.startsWith('usage: orch ' + cmd));
  }
});
