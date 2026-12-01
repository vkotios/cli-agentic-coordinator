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

for (const role of ['implement', 'review']) test(`same-session ${role} repair survives a dispatcher restart`, async t => {
  const c = makeCase('format-repair'); t.after(() => c.cleanup());
  let store = Store.open(c.stateRoot);
  const session = '00000000-0000-7000-8000-000000000003';
  const original = craftFinishedRun(c.stateRoot, { dir: c.work, baseline: 'a'.repeat(40), allow: ['out.txt'], wp: 'WP-R', slice: 's1',
    extra: { cli: 'codex', model_requested: 'model', role, review_id: role === 'review' ? 'rv-1' : null, continuation_policy: { flags: [] }, session_identity: { provider: 'codex', id: session } } });
  const repaired = craftFinishedRun(c.stateRoot, { dir: c.work, baseline: 'a'.repeat(40), allow: ['out.txt'], wp: 'WP-R', slice: 's1',
    extra: { cli: 'codex', model_requested: 'model', role, continued_from: original, session_identity: { provider: 'codex', id: session } } });
  const item = { id: 'WP-R', wp: 'WP-R', size: 'S', spec: { allowlist: ['out.txt'] } };
  const input = { item, run: { id: 3, attempt: 1 }, originalRun: original, review: role === 'review' ? { id: 8, round: 2 } : null,
    snapshot: 'b'.repeat(40), claimToken: 'claim', fields: role === 'review' ? ['rubric:2'] : ['F1'], message: 'malformed', settings: { actor: 'foreman' } };
  let launches = 0;
  const call = async (argv, options) => {
    if (argv[0] === 'run') { launches++; assert.equal(options.resumeRun, original); assert.equal(options.expectedClaimToken, 'claim'); return { ok: true, out: { admission: 'acquired', id: repaired } }; }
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

test('Codex continuation launches the recorded session through the real run machinery using a stand-in', { timeout: 120000 }, async t => {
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
  const initial = await call(['run', '--cli', 'codex', '--model', 'gpt-5.6-terra', '--dir', wt.out.path, '--handoff', c.handoffPath, '--wp', 'WP-R', '--slice', 's1', '--by', 'foreman', '--size', 'S', '--allow', 'README.md', '--no-window'], { expectedClaimToken: token });
  assert.equal(initial.out?.admission, 'acquired', initial.error || initial.text);
  const original = await waitForStatus(c.stateRoot, initial.out.id, ['completed', 'failed', 'blocked'], { timeoutMs: 60000 });
  assert.equal(original.status, 'completed', fs.readFileSync(path.join(c.stateRoot, 'runs', initial.out.id, 'stderr.log'), 'utf8')); assert.equal(original.session_identity?.id, session);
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
  const c = makeCase('format-derived-terminal'); t.after(() => c.cleanup());
  const store = Store.open(c.stateRoot); t.after(() => store.close());
  const session = '00000000-0000-7000-8000-000000000003';
  const original = craftFinishedRun(c.stateRoot, { dir: c.work, baseline: 'a'.repeat(40), allow: ['out.txt'], wp: 'WP-R', slice: 's1',
    extra: { cli: 'codex', model_requested: 'model', role: 'review', review_id: 'rv-1', continuation_policy: { flags: [] }, session_identity: { provider: 'codex', id: session } } });
  const deadRepair = craftFinishedRun(c.stateRoot, { dir: c.work, baseline: 'a'.repeat(40), allow: ['out.txt'], wp: 'WP-R', slice: 's1',
    extra: { cli: 'codex', model_requested: 'model', role: 'review', status: 'running', continued_from: original, session_identity: { provider: 'codex', id: session } } });
  const call = async (argv) => {
    if (argv[0] === 'run') return { ok: true, out: { admission: 'acquired', id: deadRepair } };
    if (argv[0] === 'status') return { ok: true, out: { runs: [{ id: deadRepair, status: 'interrupted (derived, not written)', derived_status: 'interrupted' }] } };
    throw new Error(`unexpected ${argv[0]}`);
  };
  const d = { store, cfg: loadConfig(c.stateRoot), dir: path.join(c.stateRoot, 'foreman'), call };
  const input = { item: { id: 'WP-R', wp: 'WP-R', size: 'S', spec: { allowlist: ['out.txt'] } }, run: { id: 9, attempt: 1 }, originalRun: original,
    review: { id: 4, round: 1 }, snapshot: 'b'.repeat(40), claimToken: 'claim', fields: ['rubric:1'], message: 'malformed', settings: { actor: 'foreman' } };
  assert.equal((await runFormatRepair(d, input)).status, 'running');
  assert.equal((await runFormatRepair(d, input)).status, 'unavailable');
});
