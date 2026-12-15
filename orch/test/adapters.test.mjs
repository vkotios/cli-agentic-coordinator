// Slice 2, gate S7: the codex and agy adapters. argv exactly as specified, prompt
// delivery, and model-used extraction from recorded fixtures of REAL codex and agy output
// (copied from the orchestrator's review runs; see the report). No real codex or agy is
// ever launched here: node.exe stands in where a process is needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { KIT, makeCase, orch, idFrom, waitFor, waitForStatus, readRunRecord, readRunFile, hostileHandoff } from './helpers.mjs';
import codex, { extractCodexModel } from '../src/adapters/codex.mjs';
import agy, { extractAgyModel, MAX_PROMPT_CHARS } from '../src/adapters/agy.mjs';
import vibe, { ALLOWED_EFFORTS as VIBE_ALLOWED_EFFORTS, mergeVibeConfig } from '../src/adapters/vibe.mjs';
import { BEGIN } from '../src/managed-toml.mjs';
import { deriveStatus } from '../src/statusrules.mjs';

const FIX = path.join(KIT, 'test', 'fixtures');
const ECHO = path.join(FIX, 'echo-args.mjs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-adapters-'));
test.after?.(() => fs.rmSync(TMP, { recursive: true, force: true }));

function withEnv(vars, fn) {
  const old = {};
  for (const [k, v] of Object.entries(vars)) {
    old[k] = process.env[k];
    process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function runDirWith(prompt) {
  const d = fs.mkdtempSync(path.join(TMP, 'run-'));
  fs.writeFileSync(path.join(d, 'prompt.txt'), prompt);
  return d;
}

/* -------------------------------------------------------------- codex ----- */

test('Codex continuation uses the exact session UUID with reviewer restrictions', () => {
  const rd = runDirWith('repair');
  const session = '00000000-0000-7000-8000-000000000003';
  const base = { model: 'gpt-5.6-terra', dir: TMP, flags: [], promptPath: path.join(rd, 'prompt.txt'), runDir: rd, role: 'review', listMcpServers: () => '[]' };
  withEnv({ ORCH_CODEX_EXE: 'C:\\fake\\codex.exe' }, () => {
    const built = codex.build({ ...base, resumeSession: session });
    assert.deepEqual(built.args.slice(-3), ['resume', session, '-']);
    assert.equal(built.args[built.args.indexOf('--sandbox') + 1], 'read-only');
    assert.throws(() => codex.build({ ...base, resumeSession: '--last' }), /exact recorded session UUID/);
  });
});

test('S7 codex: argv exactly as specified (implement and review), model required, effort explicit', () => {
  const rd = runDirWith('hello');
  const wt = 'C:\\work\\sandbox\\wt with space';
  const calls = [];
  const base = { model: 'gpt-5.6-terra', dir: wt, flags: [], promptPath: path.join(rd, 'prompt.txt'), runDir: rd, listMcpServers: (exe, dir, args) => { calls.push({ exe, dir, args }); return JSON.stringify([{ name: 'igm' }, { name: 'orch' }]); } };
  const controls = ['--disable', 'apps', '--disable', 'plugins', '--disable', 'hooks', '--disable', 'browser_use', '--disable', 'computer_use', '--disable', 'remote_plugin', '-c', 'notify=[]'];
  const isolation = [...controls, '-c', 'mcp_servers.igm.enabled=false', '-c', 'mcp_servers.orch.enabled=false'];
  withEnv({ ORCH_CODEX_EXE: 'C:\\fake\\codex.exe' }, () => {
    const impl = codex.build({ ...base, role: 'implement' });
    assert.equal(impl.file, 'C:\\fake\\codex.exe');
    assert.deepEqual(impl.args, ['exec', '--cd', wt, '--sandbox', 'workspace-write', '--json', '--color', 'never', '-m', 'gpt-5.6-terra', '-c', 'model_reasoning_effort=medium', ...isolation, '--output-last-message', path.join(rd, 'last-message.txt'), '-']);
    assert.ok(impl.notes.some(n => n.includes('igm, orch')));
    assert.equal(impl.stdinFile, undefined, 'codex reads the prompt FILE on fd 0');
    assert.deepEqual(impl.envSet, { PWD: wt });
    const rev = codex.build({ ...base, role: 'review', effort: 'high', flags: ['--skip-git-repo-check'] });
    assert.deepEqual(rev.args, ['exec', '--cd', wt, '--sandbox', 'read-only', '--json', '--color', 'never', '-m', 'gpt-5.6-terra', '-c', 'model_reasoning_effort=high', ...isolation, '--output-last-message', path.join(rd, 'last-message.txt'), '--skip-git-repo-check', '-']);
    assert.equal(rev.args[rev.args.length - 1], '-', 'the prompt is never on argv');
    assert.ok(!rev.args.includes('hello'));
    assert.deepEqual(calls, [impl, rev].map(() => ({ exe: 'C:\\fake\\codex.exe', dir: wt, args: ['mcp', 'list', '--json', ...controls] })));
    for (const f of ['--sandbox', '-m', '--model=x', '--dangerously-bypass-approvals-and-sandbox', '-c', '--json', '--enable', '--enable=apps', '--disable', '--disable=apps', ...['c', 'p', 's', 'm', 'C', 'o'].flatMap(flag => [`-${flag}value`, `-${flag}=value`]), ...['config', 'profile', 'sandbox', 'model', 'cd', 'output-last-message'].flatMap(flag => [`--${flag}`, `--${flag}=value`])]) {
      assert.throws(() => codex.build({ ...base, flags: [f] }), /may not be overridden/, f);
    }
    assert.throws(() => codex.build({ ...base, effort: 'ludicrous' }), /effort/);
    for (const listMcpServers of [() => { throw new Error('failed'); }, () => 'not json', () => '{}', () => '[{}]']) {
      assert.throws(() => codex.build({ ...base, listMcpServers }), e => /** @type {any} */ (e).code === 'codex-tools-unknown');
    }
    for (const name of ['a.b', 'a=b', 'a b', '"igm"', '', 'a/b', 'a\nb']) {
      assert.throws(() => codex.build({ ...base, listMcpServers: () => JSON.stringify([{ name }]) }), e => /** @type {any} */ (e).code === 'codex-tools-unknown', name);
    }
  });
  assert.equal(codex.needsModel, true);
  assert.throws(() => codex.preLaunch({ model: '' }), /needs --model/);
  assert.throws(() => codex.preLaunch({ model: 'gpt-6-astra' }), /owner's permission/);
  assert.doesNotThrow(() => codex.preLaunch({ model: 'openai/GPT-6-astra', ownerApprovedModel: true }));
  assert.equal(codex.canonicalModel('openai/GPT-5.6-Terra'), 'gpt-5.6-terra');
});

test('S7 codex: discovery subprocess filters the control key and preserves its environment', () => {
  const rd = runDirWith('hello');
  const home = path.join(rd, 'codex-home');
  const expectedDir = process.platform === 'win32' && /^[a-z]:/i.test(rd)
    ? (rd[0] === rd[0].toUpperCase() ? rd[0].toLowerCase() : rd[0].toUpperCase()) + rd.slice(1)
    : rd;
  fs.writeFileSync(path.join(rd, 'mcp'), [
    "import('node:fs').then(({default: fs}) => {",
    "  const canonical = dir => { const resolved = fs.realpathSync.native(dir); return process.platform === 'win32' ? resolved.toLowerCase() : resolved; };",
    "  const sameDirectory = () => { try { return canonical(process.cwd()) === canonical(process.env.ORCH_TEST_DIR); } catch { return false; } };",
    "  const checks = { control_key_filtered: !Object.keys(process.env).some(k => k.toUpperCase() === 'IGM_CONTROL_KEY'), config_home_preserved: process.env.CODEX_HOME === process.env.ORCH_TEST_HOME, sentinel_preserved: process.env.ORCH_TEST_SENTINEL === 'safe-value', directory_preserved: sameDirectory() };",
    "  process.stdout.write(JSON.stringify(Object.entries(checks).map(([name, ok]) => ({name: `${name}_${ok ? 'pass' : 'fail'}`}))));",
    "});",
  ].join('\n'));
  withEnv({ ORCH_CODEX_EXE: process.execPath, Igm_Control_Key: 'test-control-sentinel', CODEX_HOME: home, ORCH_TEST_HOME: home, ORCH_TEST_DIR: expectedDir, ORCH_TEST_SENTINEL: 'safe-value' }, () => {
    const build = codex.build({ model: 'test', dir: rd, promptPath: path.join(rd, 'prompt.txt'), flags: [] });
    for (const name of ['control_key_filtered', 'config_home_preserved', 'sentinel_preserved', 'directory_preserved']) {
      assert.ok(build.args.includes(`mcp_servers.${name}_pass.enabled=false`), `${name} failed`);
    }
  });
});

test('S7 codex: model used from the RECORDED header of a real codex run; absent header = unknown', () => {
  const stderr = fs.readFileSync(path.join(FIX, 'codex-review-astra.stderr.txt'), 'utf8');
  const got = extractCodexModel(stderr, []);
  assert.deepEqual([got.model, got.source, got.effort, got.sandbox], ['gpt-6-astra', 'stderr-header', 'medium', 'read-only']);
  // The real --json quota run (spike q8) printed NOTHING on stderr: no header at all.
  const q8 = fs.readFileSync(path.join(FIX, 'codex-quota-q8.stdout.jsonl'), 'utf8');
  const events = codex.parseProtocol(q8);
  assert.equal(events.length, 4);
  const none = extractCodexModel('', events);
  assert.equal(none.model, null, 'no header and no model field -> UNKNOWN, never the requested model');
  // a model field in an event is used when there is no header
  assert.equal(extractCodexModel('', [{ type: 'session.configured', model: 'gpt-5.6-sol' }]).model, 'gpt-5.6-sol');
  // postExit wires it: a mismatch is flagged, unknown is warned
  const rd = runDirWith('x');
  fs.writeFileSync(path.join(rd, 'stderr.log'), stderr);
  fs.writeFileSync(path.join(rd, 'stdout.log'), '');
  const post = codex.postExit({ stderrPath: path.join(rd, 'stderr.log'), stdoutPath: path.join(rd, 'stdout.log'), requestedCanonical: 'gpt-5.6-terra' });
  assert.equal(post.actual_model, 'gpt-6-astra');
  assert.equal(post.model_mismatch, true);
  assert.ok(post.warnings.some((w) => /MODEL MISMATCH/.test(w)));
  fs.writeFileSync(path.join(rd, 'stderr.log'), '');
  const post2 = codex.postExit({ stderrPath: path.join(rd, 'stderr.log'), stdoutPath: path.join(rd, 'stdout.log'), requestedCanonical: 'gpt-5.6-terra' });
  assert.equal(post2.actual_model, null);
  assert.ok(post2.warnings.some((w) => /UNKNOWN/.test(w)));
});

test('S7 codex: the recorded quota run classifies as blocked-quota (exit + protocol error records only)', () => {
  const q8 = fs.readFileSync(path.join(FIX, 'codex-quota-q8.stdout.jsonl'), 'utf8');
  const o = { cancelRequested: false, workerConfirmedGone: true, blocked: null, workerExitSeen: true, keeperVerdict: 'gone', exitCode: 1, signal: null, stdout: q8, stderr: '', events: codex.parseProtocol(q8), dirEvidence: 'none', directoryRelevant: false };
  assert.equal(deriveStatus(codex.statusRules, o).status, 'blocked-quota');
  // the same words as free text of an agent message never reclassify an exit-0 run
  const ok = { ...o, exitCode: 0, events: [{ type: 'item.completed', item: { type: 'agent_message', text: "You've hit your usage limit." } }] };
  assert.equal(deriveStatus(codex.statusRules, ok).status, 'completed');
  assert.equal(codex.extractFinalMessage('{"type":"item.completed","item":{"type":"agent_message","text":"FINAL"}}\n{"type":"turn.completed"}\n'), 'FINAL');
});

test('S7 codex end to end: prompt delivered on stdin BYTE-EXACT via "-", model read from the header, through orch run', { timeout: 120000 }, async (t) => {
  const handoff = hostileHandoff({ nonAscii: true });
  const c = makeCase('s7-codex', { handoff });
  t.after(() => c.cleanup());
  fs.writeFileSync(path.join(c.work, 'mcp'), "process.stdout.write('[]');\n");
  // node.exe stands in for codex.exe: `node exec <args>` runs the file `exec` in the
  // worktree. It prints a codex-shaped header on stderr and JSONL on stdout.
  fs.writeFileSync(
    path.join(c.work, 'exec'),
    [
      "import('node:crypto').then(async (crypto) => {",
      '  const chunks = [];',
      '  for await (const ch of process.stdin) chunks.push(ch);',
      '  const buf = Buffer.concat(chunks);',
      "  const sha = crypto.createHash('sha256').update(buf).digest('hex');",
      "  if (process.env.FAKE_CODEX_NO_HEADER !== '1') process.stderr.write('OpenAI Codex v0.154.0 (stand-in)\\n--------\\nworkdir: x\\nmodel: gpt-5.6-terra\\nprovider: openai\\nsandbox: workspace-write\\nreasoning effort: high\\n--------\\n');",
      "  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 't1' }) + '\\n');",
      "  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'ARGV ' + JSON.stringify(process.argv.slice(2)) + ' SHA ' + sha + ' BYTES ' + buf.length } }) + '\\n');",
      "  process.stdout.write(JSON.stringify({ type: 'turn.completed' }) + '\\n');",
      '});',
      '',
    ].join('\n'),
  );
  // A real adapter may not run in an overridden test lane; codex is cloud (non-exclusive),
  // so the real cloud lane binds nothing.
  const env = { ...c.env, ORCH_CODEX_EXE: process.execPath };
  delete env.ORCH_LANE_ID;
  const r = await orch(['run', '--cli', 'codex', '--model', 'gpt-5.6-terra', '--effort', 'high', '--dir', c.work, '--handoff', c.handoffPath, '--no-window'], env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const id = idFrom(r.stdout);
  const rec = await waitForStatus(c.stateRoot, id, ['completed', 'failed', 'blocked'], { timeoutMs: 60000 });
  assert.equal(rec.status, 'completed', JSON.stringify(rec));
  const res = JSON.parse((await orch(['result', id, '--json'], env)).stdout);
  const delivered = fs.readFileSync(path.join(c.stateRoot, 'runs', id, 'prompt.txt'));
  const sha = crypto.createHash('sha256').update(delivered).digest('hex');
  assert.deepEqual(delivered.subarray(delivered.length - Buffer.byteLength(handoff)), Buffer.from(handoff));
  assert.equal(fs.readFileSync(c.handoffPath, 'utf8'), handoff);
  assert.match(res.final_message, new RegExp(`SHA ${sha} BYTES ${delivered.length}`), 'the materialized prompt reached codex byte-exact on stdin');
  const argv = JSON.parse(/ARGV (\[.*?\]) SHA/.exec(res.final_message)[1]);
  assert.deepEqual(argv.slice(-1), ['-']);
  assert.ok(argv.includes('-m') && argv[argv.indexOf('-m') + 1] === 'gpt-5.6-terra');
  assert.equal(rec.model_actual, 'gpt-5.6-terra');
  assert.equal(rec.model_actual_source, 'stderr-header');
  assert.equal(rec.codex_effort_reported, 'high');
  assert.equal(rec.model_mismatch, false);
  // No header -> unknown, with a warning; never the requested model.
  const r2 = await orch(['run', '--cli', 'codex', '--model', 'gpt-5.6-terra', '--dir', c.work, '--handoff', c.handoffPath, '--no-window'], { ...env, FAKE_CODEX_NO_HEADER: '1' });
  const id2 = idFrom(r2.stdout);
  const rec2 = await waitForStatus(c.stateRoot, id2, ['completed', 'failed'], { timeoutMs: 60000 });
  assert.equal(rec2.model_actual, null);
  assert.ok(rec2.post_exit_warnings.some((w) => /UNKNOWN/.test(w)));
});

/* ---------------------------------------------------------------- agy ----- */

test('S7 agy: argv exactly as specified; never --sandbox; stdin empty; too-long prompt refused', () => {
  const prompt = 'Review C:\\work\\x.\nLine 2 "quoted" %VAR%\n';
  const rd = runDirWith(prompt);
  const wt = 'C:\\work\\sandbox\\reviews\\rv-1';
  withEnv({ ORCH_AGY_EXE: 'C:\\fake\\agy.exe' }, () => {
    const b = agy.build({ model: 'gemini-3.8-flash-high', dir: wt, flags: [], promptPath: path.join(rd, 'prompt.txt'), runDir: rd, role: 'review' });
    assert.equal(b.file, 'C:\\fake\\agy.exe');
    assert.deepEqual(b.args, ['--model', 'gemini-3.8-flash-high', '--mode', 'plan', '--dangerously-skip-permissions', '--print-timeout', '45m', '--log-file', path.join(rd, 'agy.log'), '--output-format', 'json', '-p', prompt]);
    assert.ok(!b.args.some((a) => /^--sandbox/.test(a)), 'never --sandbox');
    assert.equal(b.stdinFile, path.join(rd, 'stdin-empty.txt'));
    assert.equal(fs.readFileSync(b.stdinFile, 'utf8'), '', 'stdin is empty: the prompt is not delivered twice');
    const b2 = agy.build({ model: 'gemini-4-neon-high', dir: wt, flags: ['--effort', 'high'], promptPath: path.join(rd, 'prompt.txt'), runDir: rd, printTimeout: '10m', role: 'implement' });
    assert.deepEqual(b2.args.slice(0, 4), ['--model', 'gemini-4-neon-high', '--mode', 'accept-edits']);
    assert.deepEqual(b2.args.slice(5, 7), ['--print-timeout', '10m']);
    assert.deepEqual(b2.args.slice(-4), ['--effort', 'high', '-p', prompt]);
    for (const f of ['--sandbox', '--sandbox=true', '--mode', '-p', '--log-file']) {
      assert.throws(() => agy.build({ model: 'm', dir: wt, flags: [f], promptPath: path.join(rd, 'prompt.txt'), runDir: rd }), /forbidden or set by orch/, f);
    }
    const big = runDirWith('x'.repeat(MAX_PROMPT_CHARS + 1));
    assert.throws(() => agy.build({ model: 'm', dir: wt, flags: [], promptPath: path.join(big, 'prompt.txt'), runDir: big }), /32 767/);
  });
  assert.equal(agy.needsModel, true);
  assert.equal(agy.lane, 'cloud');
});

test('S7 agy: the prompt survives argv BYTE-EXACT to a real exe (node.exe + echo-args), incl. non-ASCII and quotes', { timeout: 60000 }, async () => {
  for (const nonAscii of [false, true]) {
    const prompt = hostileHandoff({ nonAscii }) + 'ends with a backslash \\\\\n"trailing quote"\\';
    const rd = runDirWith(prompt);
    const b = withEnv({ ORCH_AGY_EXE: process.execPath }, () => agy.build({ model: 'gemini-3.8-flash-high', dir: TMP, flags: [], promptPath: path.join(rd, 'prompt.txt'), runDir: rd }));
    const out = path.join(rd, 'echo.json');
    await new Promise((resolve, reject) =>
      execFile(process.execPath, [ECHO, ...b.args], { env: { ...process.env, ORCH_ECHO_OUT: out }, windowsHide: true, timeout: 30000 }, (err) => (err ? reject(err) : resolve(null))),
    );
    const got = JSON.parse(fs.readFileSync(out, 'utf8')).argv;
    assert.deepEqual(got, b.args, `argv mangled on the way (nonAscii=${nonAscii})`);
    assert.equal(got[got.length - 1], prompt);
  }
});

test('S7 agy: model used from the RECORDED per-run log of a real agy run; no log = unknown', () => {
  const log = fs.readFileSync(path.join(FIX, 'agy-review-gemini.log.txt'), 'utf8');
  const got = extractAgyModel(log);
  // Fix round F2: this recorded log says the model was "not in local config, defaulting",
  // so the model used is UNKNOWN; the id agy echoed is kept as `claimed` only.
  assert.equal(got.model, null);
  assert.equal(got.claimed, 'gemini-3.8-flash-high');
  assert.equal(got.resolvedVia, 'default');
  assert.equal(got.label, 'Gemini 3.8 Flash (High)');
  assert.equal(got.source, 'unknown:resolved-via-default');
  assert.ok(got.evidence.some((l) => /Model resolved via default/.test(l)));
  const rd = runDirWith('x');
  fs.writeFileSync(path.join(rd, 'agy.log'), log);
  const post = agy.postExit({ runDir: rd, requestedCanonical: 'gemini-3.8-flash-high' });
  assert.equal(post.actual_model, null);
  assert.equal(post.model_mismatch, undefined);
  const post2 = agy.postExit({ runDir: runDirWith('y'), requestedCanonical: 'gemini-3.8-flash-high' });
  assert.equal(post2.actual_model, null);
  assert.ok(post2.warnings.some((w) => /UNKNOWN/.test(w)));
  // keepalives are not activity (card): model-list pings, token refresh, quota manager
  const lines = log.split(/\r?\n/).filter(Boolean);
  const keep = lines.filter((l) => agy.isKeepalive(l));
  assert.ok(keep.some((l) => /http_helpers/.test(l)) && keep.some((l) => /browser\.go/.test(l)) && keep.some((l) => /quota_manager/.test(l)));
  assert.ok(!agy.isKeepalive(lines.find((l) => /Resolving model/.test(l))));
  assert.equal(agy.heartbeatFile('C:\\r'), path.join('C:\\r', 'agy.log'));
});

test('S7 agy: exit 0 with EMPTY output is failed, never completed', () => {
  const o = { cancelRequested: false, workerConfirmedGone: true, blocked: null, workerExitSeen: true, keeperVerdict: 'gone', exitCode: 0, signal: null, stdout: '  \n', stderr: '', events: [], dirEvidence: 'none', directoryRelevant: false };
  const d = deriveStatus(agy.statusRules, o);
  assert.deepEqual([d.status, d.reason], ['failed', 'empty-output']);
});

test('S7: a per-run heartbeat LOG counts as activity through the monitor; keepalive lines do not', { timeout: 120000 }, async (t) => {
  const c = makeCase('s7-heartbeat');
  t.after(() => c.cleanup());
  const env = { ...c.env, ORCH_FAKE_HEARTBEAT: '1' };
  const release = path.join(c.base, 'release-worker');
  const r = await orch(['run', '--cli', 'fake', '--dir', c.work, '--handoff', c.handoffPath, '--no-window', '--flag', '--silent', '--flag', '--wait-for-file', '--flag', release], env);
  const id = idFrom(r.stdout);
  const hb = path.join(c.stateRoot, 'runs', id, 'fake-heartbeat.log');
  try {
    await waitForStatus(c.stateRoot, id, ['running'], { timeoutMs: 30000 });
    fs.appendFileSync(hb, 'I0923 http KEEPALIVE ping\n');
    // The first write may finish a poll already in flight when we appended.
    // The second guarantees a full poll with the keepalive present.
    let previous = readRunRecord(c.stateRoot, id).updated_at;
    for (let i = 0; i < 2; i++) {
      const quiet = await waitFor(() => {
        const rec = readRunRecord(c.stateRoot, id);
        return rec?.updated_at && rec.updated_at !== previous ? rec : null;
      }, { timeoutMs: 15000, what: 'monitor poll after keepalive' });
      assert.notEqual(quiet.last_activity_signal, 'cli-log', 'a keepalive line is not activity');
      previous = quiet.updated_at;
    }
    fs.appendFileSync(hb, 'I0923 model_resolver.go Resolving model x\n');
    const rec = await waitFor(() => {
      const current = readRunRecord(c.stateRoot, id);
      return current?.last_activity_signal === 'cli-log' ? current : null;
    }, { timeoutMs: 30000, what: 'model activity in the heartbeat log' });
    assert.equal(rec.last_activity_signal, 'cli-log');
  } finally {
    fs.writeFileSync(release, '');
  }
  await waitForStatus(c.stateRoot, id, ['completed', 'failed'], { timeoutMs: 60000 });
  assert.equal(readRunFile(c.stateRoot, id, 'stdout.log').trim(), '', 'the worker itself stayed silent');
});

test('vibe: child env forces UTF-8 stdio (a cp1252 console crashed vibe on U+2192)', () => {
  // A fake exe path: build() never spawns, and no real vibe install is needed.
  const wt = path.join(TMP, 'vibe-wt');
  const prev = process.env.ORCH_VIBE_EXE;
  process.env.ORCH_VIBE_EXE = path.join(TMP, 'fake-bin', 'vibe.exe');
  try {
    const b = vibe.build({ model: 'zai-glm-5-3', dir: wt, flags: [] });
    assert.deepEqual(b.envSet, { PWD: wt, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' });
  } finally {
    if (prev === undefined) delete process.env.ORCH_VIBE_EXE; else process.env.ORCH_VIBE_EXE = prev;
  }
});

test('vibe: effort maps to config.toml thinking level without duplicating or clobbering existing keys', () => {
  assert.deepEqual(VIBE_ALLOWED_EFFORTS, ['off', 'low', 'medium', 'high', 'max']);
  for (const effort of VIBE_ALLOWED_EFFORTS) {
    assert.doesNotThrow(() => vibe.validateRequest({ model: 'mistral-large-latest', effort }));
  }
  assert.throws(() => vibe.validateRequest({ model: 'mistral-large-latest', effort: 'xhigh' }), /Invalid reasoning effort for Vibe/);

  const initial = mergeVibeConfig('', { alias: 'mistrallargelatest', name: 'mistral-large-latest', provider: 'mistral', thinking: 'high' });
  assert.match(initial, /^active_model = "mistrallargelatest"/m);
  assert.match(initial, /^thinking = "high"/m);

  // Explicit thinking replaces prior thinking (including quoted TOML keys) while preserving unrelated keys like temperature.
  const quoted = mergeVibeConfig('active_model = "old"\n\n[[models]]\n"name" = "mistral-large-latest"\n\'provider\' = "mistral"\n"alias" = "mistrallargelatest"\n"thinking" = "low"\ntemperature = 0.2\n', {
    alias: 'mistrallargelatest',
    name: 'mistral-large-latest',
    provider: 'mistral',
    thinking: 'high',
  });
  assert.equal((quoted.match(/(?:thinking|"thinking"|'thinking')\s*=/g) || []).length, 1);
  assert.match(quoted, /^thinking = "high"/m);
  assert.match(quoted, /^temperature = 0\.2/m);

  // Omitting thinking preserves an owner's manually configured thinking level.
  const preserved = mergeVibeConfig(quoted.replace('thinking = "high"', 'thinking = "low"'), { alias: 'mistrallargelatest', name: 'mistral-large-latest', provider: 'mistral' });
  assert.equal((preserved.match(/^thinking\s*=/gm) || []).length, 1);
  assert.match(preserved, /^thinking = "low"/m);

  // Escaped double-quoted keys (e.g. "think\u0069ng") must resolve cleanly without leaving duplicates,
  // and unmanaged multiline strings containing `thinking = ...` must be preserved intact.
  const escapedAndMultiline = mergeVibeConfig(
    [
      'active_model = "old"',
      '',
      '[[models]]',
      'name = "mistral-large-latest"',
      'provider = "mistral"',
      'alias = "mistrallargelatest"',
      '"think\\u0069ng" = "low"',
      'description = """',
      'thinking = "low"',
      '"""',
      '',
    ].join('\n'),
    {
      alias: 'mistrallargelatest',
      name: 'mistral-large-latest',
      provider: 'mistral',
      thinking: 'high',
    },
  );
  assert.doesNotMatch(escapedAndMultiline, /"think\\u0069ng"/);
  assert.match(escapedAndMultiline, /^thinking = "high"$/m);
  assert.match(escapedAndMultiline, /^description = """\r?\nthinking = "low"\r?\n"""$/m);

  // Managed multiline thinking value is replaced cleanly.
  const managedMultiline = mergeVibeConfig(
    [
      '[[models]]',
      'name = "mistral-large-latest"',
      'provider = "mistral"',
      'alias = "mistrallargelatest"',
      'thinking = """',
      'low',
      '"""',
      'temperature = 0.3',
    ].join('\n'),
    {
      alias: 'mistrallargelatest',
      name: 'mistral-large-latest',
      provider: 'mistral',
      thinking: 'max',
    },
  );
  assert.equal((managedMultiline.match(/thinking\s*=/g) || []).length, 1);
  assert.match(managedMultiline, /^thinking = "max"$/m);
  assert.doesNotMatch(managedMultiline, /^low$/m);
  assert.match(managedMultiline, /^temperature = 0\.3$/m);

  const dir = fs.mkdtempSync(path.join(TMP, 'vibe-prelaunch-'));
  const pre = vibe.preLaunch({ model: 'mistral-large-latest', effort: 'high', dir, promptBuffer: Buffer.from('pure ascii handoff\n') });
  assert.equal(pre.extra.vibe_thinking, 'high');
  const toml = fs.readFileSync(path.join(dir, '.vibe', 'config.toml'), 'utf8');
  assert.match(toml, /^thinking = "high"/m);
  assert.ok(pre.notes.some((n) => n.includes('thinking="high"')));

  assert.throws(
    () => vibe.preLaunch({ model: 'mistral-large-latest', effort: 'xhigh', dir, promptBuffer: Buffer.from('pure ascii\n') }),
    /Invalid reasoning effort for Vibe/,
  );
  const prevExe = process.env.ORCH_VIBE_EXE;
  process.env.ORCH_VIBE_EXE = path.join(TMP, 'fake-bin', 'vibe.exe');
  try {
    assert.throws(
      () => vibe.build({ model: 'mistral-large-latest', effort: 'xhigh', dir, flags: [] }),
      /Invalid reasoning effort for Vibe/,
    );
  } finally {
    if (prevExe === undefined) delete process.env.ORCH_VIBE_EXE; else process.env.ORCH_VIBE_EXE = prevExe;
  }
});

test('vibe merge: a managed marker or section line inside a multiline notes value stays in its block', () => {
  const existing = [
    'active_model = "mymodel"',
    '',
    '[[models]]',
    'alias = "mymodel"',
    'name = "mymodel-name"',
    'notes = """',
    'line one',
    BEGIN,
    'still notes',
    '"""',
    'temperature = 0.2',
    '',
  ].join('\n');
  const merged = mergeVibeConfig(existing, { alias: 'mymodel', name: 'mymodel-name', provider: 'mistral' });
  const block = merged.split('[[models]]').pop();
  const notesOpens = (block.match(/"""/g) || []).length;
  assert.equal(notesOpens % 2, 0, 'the multiline string is closed inside the model block');
  assert.match(block, /notes = """[\s\S]*"""[\s\S]*temperature = 0\.2/, 'the whole notes value moved with the model');
});

test('vibe merge: a quoted key opens a multiline value too, so a section line inside it stays put', () => {
  for (const key of ['"notes"', "'notes'"]) {
    const existing = ['[[models]]', 'name = "mymodel-name"', 'provider = "mistral"', 'alias = "mymodel"', `${key} = """`, 'first', '[[models]]', 'second', '"""', '', '[other]', 'x = 1', ''].join('\n');
    const merged = mergeVibeConfig(existing, { alias: 'mymodel', name: 'mymodel-name', provider: 'mistral' });
    assert.ok(merged.includes('first\n[[models]]\nsecond\n"""'), `the ${key} value stays whole`);
    assert.equal(merged.split('\n').filter((l) => l === '[[models]]').length, 2, 'one real model block plus the line inside the string');
  }
});

test('vibe merge: an alias inside a multiline notes value never matches the merged model', () => {
  const existing = [
    '[[models]]',
    'name = "other-name"',
    'provider = "mistral"',
    'alias = "other"',
    'notes = """',
    '[example]',
    'alias = "mymodel"',
    '"""',
    '',
  ].join('\n');
  const merged = mergeVibeConfig(existing, { alias: 'mymodel', name: 'mymodel-name', provider: 'mistral' });
  const blocks = merged.split('[[models]]');
  assert.equal(blocks.length - 1, 2, 'the other model is preserved and the merged model appended');
  assert.match(blocks[1], /alias = "other"/, 'the real other model stays');
  assert.match(blocks[1], /\[example\]/, 'the multiline notes value stays inside the other block');
  assert.match(blocks[2], /alias = "mymodel"/, 'the merged model is the appended block');
});
