import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import copilot from '../src/adapters/copilot.mjs';
import { loadConfig } from '../src/config.mjs';
import { paths } from '../src/store.mjs';
import { cmdResume, resumeText, assertNoScopeExpand, reconcileUnstarted, validateBinding, withReviewLocks, applySessionVerification, evaluateResumable, adapterModelUnresolved, sessionKey, evidenceExists } from '../src/resume.mjs';
import { makeCase, waitForStatus, readRunRecord, orch } from './helpers.mjs';
import { craftFinishedRun, makeRepo, contendEach } from './wf-helpers.mjs';
import claude from '../src/adapters/claude.mjs';
import muse from '../src/adapters/muse.mjs';
import agy, { parseAgyJsonResult, agyLastConversationsPath } from '../src/adapters/agy.mjs';

const orchBin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/orch.mjs');

test('Claude and Muse worker builds no longer discard the session', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-resume-flags-'));
  const prompt = path.join(dir, 'p.md');
  fs.writeFileSync(prompt, 'hi');
  // Stub the executables so the argv assertions always run, installed or not.
  const saved = {};
  for (const key of ['ORCH_CLAUDE_EXE', 'ORCH_MUSE_EXE']) { saved[key] = process.env[key]; process.env[key] = process.execPath; }
  try {
    const c = claude.build({ model: 'claude-opus-4-5', dir, promptPath: prompt, role: 'implement', flags: [], effort: null, maxTurns: null, maxPrice: null, agent: null, runDir: dir });
    assert.ok(!c.args.includes('--no-session-persistence'));
    assert.ok(c.args.includes('--output-format'));
    const m = muse.build({ model: 'muse-model', dir, promptPath: prompt, role: 'implement', flags: [], effort: 'medium', maxTurns: null, maxPrice: null, agent: null, runDir: dir });
    assert.ok(!m.args.includes('--no-session-log'));
    assert.ok(m.args.includes('--json'));
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('null postExit on a continuation leaves session_observed null and session_verified false', () => {
  const rec = {
    continued_from: 'parent',
    session_expected: { provider: 'claude', id: 'abc', cwd: '/x', evidence: null },
    session_identity: { provider: 'claude', id: 'abc' },
    model_actual: 'claude-opus-4-5',
    model_mismatch: false,
    dir: '/x',
  };
  applySessionVerification(rec, { actual_model: 'claude-opus-4-5', model_mismatch: false, session_identity: null });
  assert.equal(rec.session_observed, null);
  assert.equal(rec.session_verified, false);
  assert.equal(rec.resume_block, 'session-unverified');
});

test('matching session id with model mismatch leaves model_verified false', () => {
  const rec = {
    continued_from: 'parent',
    session_expected: { provider: 'codex', id: '00000000-0000-7000-8000-000000000011', cwd: '/x', evidence: null, model: 'a-model' },
    model_actual: 'other-model',
    model_mismatch: true,
    dir: '/x',
  };
  applySessionVerification(rec, {
    actual_model: 'other-model',
    model_mismatch: true,
    session_identity: { provider: 'codex', id: '00000000-0000-7000-8000-000000000011', cwd: '/x', evidence: null },
  });
  assert.equal(rec.session_verified, true);
  assert.equal(rec.model_verified, false);
  assert.equal(rec.resume_block, 'model-unresolved');
});

test('Aider and OpenCode are model-unresolved even with a hand-written model_actual', () => {
  assert.equal(adapterModelUnresolved('aider'), true);
  assert.equal(adapterModelUnresolved('opencode'), true);
  const cfg = { stateRoot: os.tmpdir() };
  for (const cli of ['aider', 'opencode']) {
    const r = evaluateResumable(cfg, {
      cli, status: 'completed', session_verified: true, model_actual: 'injected', model_mismatch: false,
      session_observed: { provider: cli, id: 'x', cwd: os.tmpdir(), evidence: null },
      dir: os.tmpdir(), dir_real: os.tmpdir(),
    });
    assert.equal(r.resumable, false);
    assert.equal(r.resume_block, 'model-unresolved');
  }
});

test('Copilot Auto is non-resumable', () => {
  const r = evaluateResumable({ stateRoot: os.tmpdir() }, {
    cli: 'copilot', model_requested: 'auto', status: 'completed', session_verified: true,
    model_actual: 'some-model', model_mismatch: false,
    session_observed: { provider: 'copilot', id: 'u', cwd: os.tmpdir(), evidence: path.join(os.tmpdir(), 'e.jsonl') },
    dir: os.tmpdir(),
  });
  assert.equal(r.resumable, false);
  assert.equal(r.resume_block, 'model-unresolved');
});

test('session_key is provider plus id', () => {
  assert.equal(sessionKey({ provider: 'claude', id: 'abc' }), 'claude\nabc');
});

test('evidenceExists requires on-disk proof for create-on-miss providers', () => {
  const missing = path.join(os.tmpdir(), `orch-missing-${process.pid}.jsonl`);
  assert.equal(evidenceExists({ provider: 'muse', id: 'x', evidence: missing }), false);
  assert.equal(evidenceExists({ provider: 'claude', id: 'x', evidence: null }), true);
  assert.equal(evidenceExists({ provider: 'opencode', id: 'x', evidence: null }), false);
});

test('orch resume --help is layered; unknown options refused', () => {
  const help = spawnSync(process.execPath, [orchBin, 'resume', '--help'], {
    encoding: 'utf8', windowsHide: true, env: { ...process.env, NODE_NO_WARNINGS: '1' },
  });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /orch resume <run-id> --handoff/);
  assert.match(help.stdout, /Examples:/);
  assert.match(help.stdout, /Do not pass --cli/);
  assert.doesNotMatch(help.stdout, /^ {2}--cli /m);

  const bad = spawnSync(process.execPath, [orchBin, 'resume', 'r1', '--cli', 'codex'], {
    encoding: 'utf8', windowsHide: true, env: { ...process.env, NODE_NO_WARNINGS: '1' },
  });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /unexpected option --cli|unknown option/);
});

test('command index lists resume', () => {
  const index = spawnSync(process.execPath, [orchBin, '--help'], {
    encoding: 'utf8', windowsHide: true, env: { ...process.env, NODE_NO_WARNINGS: '1' },
  });
  assert.equal(index.status, 0);
  assert.match(index.stdout, /resume/);
  assert.match(index.stdout, /orch resume --help/);
});

test('agy postExit requires conversation_id listed in last_conversations for this workspace', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-agy-sess-'));
  const home = path.join(dir, 'home');
  const cache = path.join(home, '.gemini', 'antigravity-cli', 'cache');
  fs.mkdirSync(cache, { recursive: true });
  const wt = path.join(dir, 'wt');
  fs.mkdirSync(wt);
  const real = fs.realpathSync.native(wt);
  const conv = 'agy-conv-001';
  fs.writeFileSync(path.join(cache, 'last_conversations.json'), JSON.stringify({ [real]: conv }));
  const runDir = path.join(dir, 'run');
  fs.mkdirSync(runDir);
  fs.writeFileSync(path.join(runDir, 'agy.log'), 'I Resolving model gemini-3.8-flash-high\nI Print mode: starting (model="gemini-3.8-flash-high")\n');
  fs.writeFileSync(path.join(runDir, 'stdout.log'), JSON.stringify({ conversation_id: conv, response: 'ok' }));
  const prev = process.env.USERPROFILE;
  process.env.USERPROFILE = home;
  try {
    const post = agy.postExit({
      runDir, dir: wt, stdoutPath: path.join(runDir, 'stdout.log'),
      requestedCanonical: 'gemini-3.8-flash-high',
    });
    assert.deepEqual(post.session_identity, { provider: 'agy', id: conv, cwd: wt, evidence: agyLastConversationsPath() });
    assert.equal(evidenceExists(post.session_identity), true);
    assert.equal(parseAgyJsonResult(fs.readFileSync(path.join(runDir, 'stdout.log'), 'utf8')).conversationId, conv);

    fs.writeFileSync(path.join(cache, 'last_conversations.json'), JSON.stringify({ [real]: 'other' }));
    const bad = agy.postExit({
      runDir, dir: wt, stdoutPath: path.join(runDir, 'stdout.log'),
      requestedCanonical: 'gemini-3.8-flash-high',
    });
    assert.equal(bad.session_identity, null);
    assert.ok(bad.warnings.some((w) => /conversation_id was not listed/.test(w)));
  } finally {
    if (prev === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('agy resume pins --conversation and never --continue', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-agy-resume-'));
  const prompt = path.join(dir, 'p.md');
  fs.writeFileSync(prompt, 'hi');
  try {
    process.env.ORCH_AGY_EXE = 'C:\\fake\\agy.exe';
    const b = agy.build({
      model: 'gemini-3.8-flash-high', dir, promptPath: prompt, runDir: dir, role: 'implement',
      flags: [], resumeSession: 'conv-xyz',
    });
    assert.ok(b.args.includes('--conversation'));
    assert.equal(b.args[b.args.indexOf('--conversation') + 1], 'conv-xyz');
    assert.ok(!b.args.includes('--continue'));
    assert.ok(!b.args.includes('-c'));
  } finally {
    delete process.env.ORCH_AGY_EXE;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('two concurrent resumes of the same completed run: one admitted, one resume-in-progress', { timeout: 180000 }, async (t) => {
  const c = makeCase('resume-concurrent');
  t.after(() => c.cleanup());
  const session = '00000000-0000-7000-8000-000000000099';
  const repo = path.join(c.base, 'repo');
  const sessions = path.join(c.base, 'sessions');
  const holdScript = `import fs from 'node:fs'; import path from 'node:path'; import { setTimeout as sleep } from 'node:timers/promises';
(async () => {
  for await (const _ of process.stdin) {}
  await sleep(12000);
  const d = new Date(), p = n => String(n).padStart(2, '0');
  const dir = path.join(process.env.ORCH_CODEX_SESSIONS, String(d.getFullYear()), p(d.getMonth() + 1), p(d.getDate()));
  fs.mkdirSync(dir, { recursive: true });
  const id = '${session}';
  fs.writeFileSync(path.join(dir, 'rollout-fixture-' + id + '.jsonl'),
    [JSON.stringify({ type: 'session_meta', payload: { id, cwd: process.cwd() } }),
     JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.6-terra', cwd: process.cwd() } })].join('\\n') + '\\n');
  console.log(JSON.stringify({ type: 'thread.started', thread_id: id }));
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'continued' } }));
  console.log(JSON.stringify({ type: 'turn.completed' }));
})();`;
  makeRepo(repo, { 'README.md': 'ok\n', mcp: "process.stdout.write('[]')", exec: holdScript });
  const evidenceDir = path.join(sessions, '2026', '09', '23');
  fs.mkdirSync(evidenceDir, { recursive: true });
  const evidence = path.join(evidenceDir, `rollout-fixture-${session}.jsonl`);
  fs.writeFileSync(evidence, [
    JSON.stringify({ type: 'session_meta', payload: { id: session, cwd: repo } }),
    JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.6-terra', cwd: repo } }),
  ].join('\n') + '\n');
  const observed = { provider: 'codex', id: session, cwd: repo, evidence };
  const original = craftFinishedRun(c.stateRoot, {
    dir: repo, baseline: 'a'.repeat(40), allow: ['README.md'],
    extra: {
      cli: 'codex', model_requested: 'gpt-5.6-terra', model_canonical: 'gpt-5.6-terra',
      model_actual: 'gpt-5.6-terra', model_mismatch: false, session_verified: true, model_verified: true,
      session_observed: observed, session_identity: observed, session_key: `codex\n${session}`,
      continuation_policy: { flags: [] }, dir_real: repo,
      launch_binding: {
        argv: ['exec'], exe: process.execPath, cwd: repo, role: 'implement',
        muse_sandbox: null, claude_tools: null, claude_permission_mode: null, codex_sandbox: 'workspace-write',
        scope: { allow: ['README.md'], baseline: 'a'.repeat(40), baseline_source: null, worktree_id: null, worktree_realpath: repo, repo_top: repo },
        agent: null, flags: [], effort: 'medium', max_turns: null, max_price: null, allow_non_ascii: false,
      },
    },
  });
  const handoff = path.join(c.base, 'resume-handoff.txt');
  fs.writeFileSync(handoff, 'continue\n');
  const env = {
    ...c.env,
    ORCH_CODEX_EXE: process.execPath,
    ORCH_CODEX_SESSIONS: sessions,
    NODE_NO_WARNINGS: '1',
  };
  delete env.ORCH_LANE_ID;
  const args = ['resume', original, '--handoff', handoff, '--json'];
  const results = await contendEach([args, args], env, { leadMs: 1200 });
  const codes = results.map((r) => r.code).sort((a, b) => a - b);
  assert.deepEqual(codes, [0, 2], JSON.stringify(results.map((r) => ({ code: r.code, stderr: r.stderr, stdout: r.stdout?.slice?.(0, 200) }))));
  const loser = results.find((r) => r.code === 2);
  assert.match(String(loser.stderr || loser.stdout || ''), /resume-in-progress/);
});

test('resume of a sibling while a later continuation is live exits resume-in-progress', { timeout: 180000 }, async (t) => {
  const c = makeCase('resume-chain');
  t.after(() => c.cleanup());
  const session = '00000000-0000-7000-8000-000000000098';
  const repo = path.join(c.base, 'repo');
  const sessions = path.join(c.base, 'sessions');
  const holdScript = `import fs from 'node:fs'; import path from 'node:path'; import { setTimeout as sleep } from 'node:timers/promises';
(async () => {
  for await (const _ of process.stdin) {}
  await sleep(20000);
  const d = new Date(), p = n => String(n).padStart(2, '0');
  const dir = path.join(process.env.ORCH_CODEX_SESSIONS, String(d.getFullYear()), p(d.getMonth() + 1), p(d.getDate()));
  fs.mkdirSync(dir, { recursive: true });
  const id = '${session}';
  fs.writeFileSync(path.join(dir, 'rollout-fixture-' + id + '.jsonl'),
    [JSON.stringify({ type: 'session_meta', payload: { id, cwd: process.cwd() } }),
     JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.6-terra', cwd: process.cwd() } })].join('\\n') + '\\n');
  console.log(JSON.stringify({ type: 'thread.started', thread_id: id }));
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'turn' } }));
  console.log(JSON.stringify({ type: 'turn.completed' }));
})();`;
  makeRepo(repo, { 'README.md': 'ok\n', mcp: "process.stdout.write('[]')", exec: holdScript });
  const evidenceDir = path.join(sessions, '2026', '09', '23');
  fs.mkdirSync(evidenceDir, { recursive: true });
  const evidence = path.join(evidenceDir, `rollout-fixture-${session}.jsonl`);
  fs.writeFileSync(evidence, [
    JSON.stringify({ type: 'session_meta', payload: { id: session, cwd: repo } }),
    JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.6-terra', cwd: repo } }),
  ].join('\n') + '\n');
  const observed = { provider: 'codex', id: session, cwd: repo, evidence };
  const binding = {
    argv: ['exec'], exe: process.execPath, cwd: repo, role: 'implement',
    muse_sandbox: null, claude_tools: null, claude_permission_mode: null, codex_sandbox: 'workspace-write',
    scope: { allow: ['README.md'], baseline: 'a'.repeat(40), baseline_source: null, worktree_id: null, worktree_realpath: repo, repo_top: repo },
    agent: null, flags: [], effort: 'medium', max_turns: null, max_price: null, allow_non_ascii: false,
  };
  const common = {
    cli: 'codex', model_requested: 'gpt-5.6-terra', model_canonical: 'gpt-5.6-terra',
    model_actual: 'gpt-5.6-terra', model_mismatch: false, session_verified: true, model_verified: true,
    session_observed: observed, session_identity: observed, session_key: `codex\n${session}`,
    continuation_policy: { flags: [] }, dir_real: repo, launch_binding: binding,
  };
  const a = craftFinishedRun(c.stateRoot, { dir: repo, baseline: 'a'.repeat(40), allow: ['README.md'], extra: common });
  const b = craftFinishedRun(c.stateRoot, { dir: repo, baseline: 'a'.repeat(40), allow: ['README.md'], extra: { ...common, continued_from: a } });
  const handoff = path.join(c.base, 'resume-handoff.txt');
  fs.writeFileSync(handoff, 'continue\n');
  const env = { ...c.env, ORCH_CODEX_EXE: process.execPath, ORCH_CODEX_SESSIONS: sessions, NODE_NO_WARNINGS: '1' };
  delete env.ORCH_LANE_ID;
  const launchC = await orch(['resume', a, '--handoff', handoff, '--json'], env);
  assert.equal(launchC.code, 0, launchC.stderr);
  const cId = JSON.parse(launchC.stdout).id;
  assert.ok(cId);
  const live = readRunRecord(c.stateRoot, cId);
  assert.ok(live && !['completed', 'failed', 'blocked', 'cancelled', 'interrupted'].includes(live.status), live?.status);
  const fromB = await orch(['resume', b, '--handoff', handoff, '--json'], env);
  assert.equal(fromB.code, 2, fromB.stderr);
  assert.match(fromB.stderr, /resume-in-progress/);
  // Stop the live continuation so cleanup can remove the worktree cwd.
  await orch(['cancel', cId, '--json'], env);
  await waitForStatus(c.stateRoot, cId, ['cancelled', 'interrupted', 'failed', 'completed', 'blocked'], { timeoutMs: 60000 });
});

test('continuation handoff can repeat scope but cannot replace or expand it', () => {
  const scope = { allow: ['a','b'] };
  assertNoScopeExpand(scope, 'next turn');
  assertNoScopeExpand(scope, 'ALLOW: b\n- a');
  for (const block of ['ALLOW: a', 'ALLOW: a\n- b\n- c', 'ALLOW: a\n- a', 'ALLOW:']) {
    assert.throws(() => assertNoScopeExpand(scope, block), /scope-expand/);
  }
  assert.throws(() => assertNoScopeExpand(null, 'ALLOW: a'), /scope-expand/);
});

test('only a provably unstarted registration is released', t => {
  const c = makeCase('registered'); t.after(() => c.cleanup());
  const cfg = loadConfig(c.stateRoot);
  for (const artifact of ['keeper','admission','spawned','attempt',null]) {
    const id = craftFinishedRun(c.stateRoot, {dir:c.work,baseline:'a'.repeat(40),allow:[],extra:{status:'registered'}});
    const files = paths(cfg,id);
    fs.unlinkSync(files.keeper);
    const rec = readRunRecord(c.stateRoot,id);
    if (artifact === 'attempt') rec.launch_attempted_at = new Date().toISOString();
    else if (artifact) fs.writeFileSync(files[artifact], '');
    const next = reconcileUnstarted(cfg,rec);
    assert.equal(next.status, artifact ? 'registered' : 'blocked');
    if (!artifact) assert.equal(next.reason, 'resume-not-started');
  }
});

test('Copilot requires fresh matching evidence from the expected session', t => {
  const c = makeCase('copilot-resume'); t.after(() => c.cleanup());
  const saved = process.env.COPILOT_HOME;
  process.env.COPILOT_HOME = c.work;
  t.after(() => { if (saved === undefined) delete process.env.COPILOT_HOME; else process.env.COPILOT_HOME = saved; });
  const dir = path.join(c.work,'session-state','session1');
  fs.mkdirSync(dir,{recursive:true});
  const file = path.join(dir,'events.jsonl');
  const message = JSON.stringify({type:'assistant.message',data:{content:'done'}}) + '\n';
  fs.writeFileSync(file,message);
  const ctx = {assignedSessionId:'session1',sessionOffset:fs.statSync(file).size,dir:c.work,runDir:c.work,stdoutPath:path.join(c.work,'out')};
  fs.writeFileSync(ctx.stdoutPath,message);
  assert.equal(copilot.postExit(ctx).session_identity,null);
  fs.appendFileSync(file,message);
  assert.equal(copilot.postExit(ctx).session_identity.id,'session1');
  fs.appendFileSync(file,JSON.stringify({sessionId:'session2'})+'\n');
  assert.equal(copilot.postExit(ctx).session_identity,null);
});

test('missing recorded permissions refuse resume before live settings can be used', () => {
  const dir = fs.realpathSync.native(process.cwd());
  const binding = {role:'implement',cwd:dir,exe:'muse',argv:[],flags:[],muse_sandbox:'enabled'};
  const original = {cli:'muse',role:'implement',dir,launch_binding:binding};
  assert.equal(validateBinding(original).muse_sandbox,'enabled');
  assert.throws(() => validateBinding({...original,launch_binding:{...binding,muse_sandbox:null}}), /permission-drift/);
});

test('review locking reloads the latest turn and respects the finish lock', async t => {
  const c = makeCase('review-lock'); t.after(() => c.cleanup());
  const cfg = loadConfig(c.stateRoot);
  const rv = {id:'rv-20260923-120000-abcdef',wp:null,run_id:'20260923-120000-abcdef'};
  const file = path.join(c.stateRoot,'reviews',rv.id);
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file+'.json', JSON.stringify({...rv,finished_at:'closed'}));
  await withReviewLocks(cfg,rv,'key',current => {
    assert.equal(current.finished_at,'closed');
    assert.ok(fs.existsSync(file+'.finish.lock'));
  });
  fs.writeFileSync(file+'.finish.lock','busy');
  await assert.rejects(withReviewLocks(cfg,rv,'key',()=>assert.fail()), {code:'finish-in-progress'});
});

test('a refused or uncertain resume does not report a successful launch', () => {
  for (const admission of ['undetermined','blocked','lane-busy']) {
    const out = resumeText({}, {id:'run',admission,reason:'test'});
    assert.equal(out, admission + ': test');
  }
});

test('a work package continuation needs an explicit holder even with original.by', async t => {
  const c = makeCase('resume-holder'); t.after(() => c.cleanup());
  const id = craftFinishedRun(c.stateRoot,{dir:c.work,baseline:'a'.repeat(40),allow:[],wp:'WP-R',extra:{
    by:'codex',cli:'claude',session_observed:{provider:'claude',id:'example'},session_key:'claude\nexample',
  }});
  await assert.rejects(cmdResume({_: [id],handoff:c.handoffPath,'state-root':c.stateRoot}),/requires --by/);
});
