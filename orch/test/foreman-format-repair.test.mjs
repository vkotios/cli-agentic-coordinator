import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { makeCase, waitForStatus } from './helpers.mjs';
import { craftFinishedRun, makeRepo } from './wf-helpers.mjs';
import { Store } from '../src/foreman/store.mjs';
import { loadConfig } from '../src/config.mjs';
import { runFormatRepair } from '../src/foreman/format-repair.mjs';
import { makeCall } from '../src/foreman/engine.mjs';
import { cmdClaim } from '../src/claims.mjs';

/** Fields Change B needs so evaluateResumable / format-repair accept a crafted Codex run. */
function resumableCodexExtra(dir, session, { role = 'implement', review_id = null, continued_from = null, model = 'model', status = 'completed' } = {}) {
  const evidence = path.join(dir, `rollout-${session}.jsonl`);
  if (!fs.existsSync(evidence)) fs.writeFileSync(evidence, `${JSON.stringify({ type: 'session_meta', payload: { id: session, cwd: dir } })}\n`);
  const observed = { provider: 'codex', id: session, cwd: dir, evidence };
  return {
    cli: 'codex',
    model_requested: model,
    model_canonical: model,
    model_actual: model,
    model_mismatch: false,
    session_verified: true,
    model_verified: true,
    session_observed: observed,
    session_identity: observed,
    session_key: `codex\n${session}`,
    continuation_policy: { flags: [] },
    launch_binding: {
      argv: ['exec'], exe: process.execPath, cwd: dir, role,
      muse_sandbox: null, claude_tools: null, claude_permission_mode: null, codex_sandbox: 'workspace-write',
      scope: null, agent: null, flags: [], effort: null, max_turns: null, max_price: null, allow_non_ascii: false,
    },
    role,
    review_id,
    ...(continued_from ? { continued_from } : {}),
    ...(status ? { status } : {}),
  };
}

for (const role of ['implement', 'review']) test(`same-session ${role} repair survives a dispatcher restart`, async t => {
  const c = makeCase('format-repair'); t.after(() => c.cleanup());
  let store = Store.open(c.stateRoot);
  const session = '00000000-0000-7000-8000-000000000003';
  const original = craftFinishedRun(c.stateRoot, { dir: c.work, baseline: 'a'.repeat(40), allow: ['out.txt'], wp: 'WP-R', slice: 's1',
    extra: resumableCodexExtra(c.work, session, { role, review_id: role === 'review' ? 'rv-1' : null }) });
  const repaired = craftFinishedRun(c.stateRoot, { dir: c.work, baseline: 'a'.repeat(40), allow: ['out.txt'], wp: 'WP-R', slice: 's1',
    extra: resumableCodexExtra(c.work, session, { role, continued_from: original }) });
  const item = { id: 'WP-R', wp: 'WP-R', size: 'S', spec: { allowlist: ['out.txt'] } };
  const input = { item, run: { id: 3, attempt: 1 }, originalRun: original, review: role === 'review' ? { id: 8, round: 2 } : null,
    snapshot: 'b'.repeat(40), claimToken: 'claim', fields: role === 'review' ? ['rubric:2'] : ['F1'], message: 'malformed', settings: { actor: 'foreman' } };
  let launches = 0;
  const call = async (argv, options) => {
    if (argv[0] === 'resume') {
      launches++;
      assert.equal(argv[1], original);
      assert.ok(argv.includes('--handoff'));
      assert.equal(options.expectedClaimToken, 'claim');
      return { ok: true, out: { admission: 'acquired', id: repaired } };
    }
    if (argv[0] === 'result') return { ok: true, out: { id: repaired, status: 'completed', final_message: 'corrected' } };
    throw new Error('unexpected call');
  };
  const dispatcher = () => ({ store, cfg: loadConfig(c.stateRoot), dir: path.join(c.stateRoot, 'foreman'), call });
  assert.equal((await runFormatRepair(dispatcher(), input)).status, 'running');
  store.close(); store = Store.open(c.stateRoot);
  const result = await runFormatRepair(dispatcher(), input);
  assert.equal(result.status, 'completed'); assert.equal(result.message, 'corrected');
  assert.equal((await runFormatRepair(dispatcher(), input)).status, 'completed');
  assert.equal(launches, 1);
  store.close();
});

test('unsupported adapter never launches a fresh session', async t => {
  const c = makeCase('format-unsupported');
  const store = Store.open(c.stateRoot); t.after(() => { store.close(); c.cleanup(); });
  const original = craftFinishedRun(c.stateRoot, { dir: c.work, baseline: null, allow: [], wp: 'WP-R' });
  let launches = 0;
  const result = await runFormatRepair({ store, cfg: loadConfig(c.stateRoot), dir: path.join(c.stateRoot, 'foreman'), call: async () => { launches++; } },
    { item: { id: 'WP-R', wp: 'WP-R' }, run: { id: 1, attempt: 1 }, originalRun: original, review: null, snapshot: 'a'.repeat(40), claimToken: 'claim', fields: ['F1'], message: 'bad', settings: { actor: 'foreman' } });
  assert.equal(result.status, 'unsupported'); assert.equal(launches, 0);
});

test('Codex continuation launches the recorded session through the public orch resume path using a stand-in', { timeout: 120000 }, async t => {
  const c = makeCase('format-codex');
  let store; t.after(() => { store?.close(); c.cleanup(); });
  const session = '00000000-0000-7000-8000-000000000003', repo = path.join(c.base, 'repo');
  const script = `import fs from 'node:fs'; import path from 'node:path'; (async()=>{for await(const _ of process.stdin){} const d=new Date(),p=n=>String(n).padStart(2,'0'); const dir=path.join(process.env.ORCH_CODEX_SESSIONS,String(d.getFullYear()),p(d.getMonth()+1),p(d.getDate())); fs.mkdirSync(dir,{recursive:true}); fs.writeFileSync(path.join(dir,'rollout-fixture-${session}.jsonl'),[JSON.stringify({type:'session_meta',payload:{id:'${session}',cwd:process.cwd()}}),JSON.stringify({type:'turn_context',payload:{model:'gpt-5.6-terra',cwd:process.cwd()}})].join('\\n')+'\\n'); console.log(JSON.stringify({type:'thread.started',thread_id:'${session}'})); console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:process.argv.includes('resume')?'F1: FIXED done':'malformed'}})); console.log(JSON.stringify({type:'turn.completed'})); })();`;
  makeRepo(repo, { 'README.md': 'baseline\n', mcp: "process.stdout.write('[]')", exec: script });
  const prior = { ORCH_CODEX_EXE: process.env.ORCH_CODEX_EXE, ORCH_CODEX_SESSIONS: process.env.ORCH_CODEX_SESSIONS };
  process.env.ORCH_CODEX_EXE = process.execPath;
  process.env.ORCH_CODEX_SESSIONS = path.join(c.base, 'sessions');
  t.after(() => { for (const [k, v] of Object.entries(prior)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  const cfg = loadConfig(c.stateRoot), claim = await cmdClaim(cfg, { _: ['WP-R'], by: 'foreman', json: true }, { log() {} });
  assert.ok('token' in claim);
  const call = makeCall(c.stateRoot), token = claim.token;
  const wt = await call(['worktree', 'create', '--repo', repo, '--wp', 'WP-R', '--slice', 's1', '--by', 'foreman'], { expectedClaimToken: token });
  assert.equal(wt.ok, true, wt.error);
  // Stand-in lives in the worktree as `exec` / `mcp` (node is ORCH_CODEX_EXE).
  fs.copyFileSync(path.join(repo, 'exec'), path.join(wt.out.path, 'exec'));
  fs.copyFileSync(path.join(repo, 'mcp'), path.join(wt.out.path, 'mcp'));
  const initial = await call(['run', '--cli', 'codex', '--model', 'gpt-5.6-terra', '--dir', wt.out.path, '--handoff', c.handoffPath, '--wp', 'WP-R', '--slice', 's1', '--by', 'foreman', '--size', 'S', '--allow', 'README.md', '--no-window'], { expectedClaimToken: token });
  assert.equal(initial.out?.admission, 'acquired', initial.error || initial.text);
  const original = await waitForStatus(c.stateRoot, initial.out.id, ['completed', 'failed', 'blocked'], { timeoutMs: 60000 });
  assert.equal(original.status, 'completed', fs.readFileSync(path.join(c.stateRoot, 'runs', initial.out.id, 'stderr.log'), 'utf8'));
  assert.equal(original.session_identity?.id || original.session_observed?.id, session);
  assert.equal(original.session_verified, true);
  store = Store.open(c.stateRoot);
  const dispatcher = { store, cfg, dir: path.join(c.stateRoot, 'foreman'), call };
  const input = { item: { id: 'WP-R', wp: 'WP-R', size: 'S', spec: { allowlist: ['README.md'] } }, run: { id: 4, attempt: 1 }, originalRun: original.id,
    review: null, snapshot: 'a'.repeat(40), claimToken: token, fields: ['F1'], message: 'malformed', settings: { actor: 'foreman' } };
  assert.equal((await runFormatRepair(dispatcher, input)).status, 'running');
  let result;
  for (let i = 0; i < 100; i++) { result = await runFormatRepair(dispatcher, input); if (result.status !== 'running') break; await new Promise(resolve => setTimeout(resolve, 200)); }
  assert.deepEqual(result, { status: 'completed', message: 'F1: FIXED done' });
});

test('derived-terminal format repair stops waiting instead of stalling on stale run.json', async t => {
  const c = makeCase('format-derived-terminal');
  const store = Store.open(c.stateRoot);
  t.after(() => { store.close(); c.cleanup(); });
  const session = '00000000-0000-7000-8000-000000000003';
  const original = craftFinishedRun(c.stateRoot, { dir: c.work, baseline: 'a'.repeat(40), allow: ['out.txt'], wp: 'WP-R', slice: 's1',
    extra: resumableCodexExtra(c.work, session, { role: 'review', review_id: 'rv-1' }) });
  const deadRepair = craftFinishedRun(c.stateRoot, { dir: c.work, baseline: 'a'.repeat(40), allow: ['out.txt'], wp: 'WP-R', slice: 's1',
    extra: resumableCodexExtra(c.work, session, { role: 'review', continued_from: original, status: 'running' }) });
  const call = async (argv) => {
    if (argv[0] === 'resume') return { ok: true, out: { admission: 'acquired', id: deadRepair } };
    if (argv[0] === 'status') return { ok: true, out: { runs: [{ id: deadRepair, status: 'interrupted (derived, not written)', derived_status: 'interrupted' }] } };
    throw new Error(`unexpected ${argv[0]}`);
  };
  const d = { store, cfg: loadConfig(c.stateRoot), dir: path.join(c.stateRoot, 'foreman'), call };
  const input = { item: { id: 'WP-R', wp: 'WP-R', size: 'S', spec: { allowlist: ['out.txt'] } }, run: { id: 9, attempt: 1 }, originalRun: original,
    review: { id: 4, round: 1 }, snapshot: 'b'.repeat(40), claimToken: 'claim', fields: ['rubric:1'], message: 'malformed', settings: { actor: 'foreman' } };
  assert.equal((await runFormatRepair(d, input)).status, 'running');
  assert.equal((await runFormatRepair(d, input)).status, 'unavailable');
});
