// Slice 3, gate T3: `orch mcp` spawned as a process and driven over stdio JSON-RPC.
// Every tool is called at least once against fake workers and temp git repos; every call
// is timed against its bound; read-only answers are compared with the CLI's for the same state.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { makeCase, orch, ORCH_BIN, waitForStatus, readRunRecord } from './helpers.mjs';
import { makeRepo, commitAll } from './wf-helpers.mjs';
import { fixtureTask } from './foreman-fixtures.mjs';
import { toArgv, TOOLS, WAIT_LANE_DEFAULT_S, WAIT_LANE_MAX_S, callTool, waitLaneSeconds } from '../src/mcp.mjs';
import { Store } from '../src/foreman/store.mjs';

const TOOL_NAMES = [
  'run', 'status', 'result', 'log_tail', 'cancel', 'wait_lane', 'claim', 'release', 'claims', 'session_brief', 'worktree_create', 'worktree_list',
  'scope', 'review', 'review_finish', 'gate_record', 'gate_status', 'gate_mode', 'record', 'pick', 'cleanup', 'finish', 'maintain', 'usage', 'quota',
  'modelrouter_catalog', 'modelrouter_update',
  'modelrouter_history','modelrouter_rollback','modelrouter_recover',
  'setup_start','setup_status','setup_answer','setup_proposal',
  'setup_preview','setup_apply','setup_receipt','setup_health',
  'setup_smoke','setup_probe','setup_qualify','setup_qualification',
  'setup_controller_smoke','setup_controller_start','setup_controller_step','setup_controller_qualify','setup_controller_qualification',
  'setup_controller_run',
  'setup_repository_smoke','setup_repository_start','setup_repository_run','setup_repository_qualify','setup_repository_qualification','setup_repository_close',
  'setup_task_smoke','setup_task_start','setup_task_step','setup_task_qualify','setup_task_qualification','setup_task_close',
  'enqueue','foreman_status','foreman_items','foreman_checks','foreman_verdict','foreman_accept','foreman_plan_submit',
  'foreman_plan_list','foreman_plan_show','foreman_plan_review','foreman_plan_abandon','foreman_plan_fix_item',
  'foreman_review_show',
  'foreman_review_start','foreman_review_validate','foreman_review_skip_advice','foreman_review_diff',
  'foreman_review_override_pass','foreman_review_override_changes','foreman_superseded_list','foreman_superseded_cleanup',
  'foreman_learning_add','foreman_learning_list','foreman_learning_promote','foreman_settings',
];

async function setupConversation(dir,repo,call){
  const session=path.join(dir,'onboarding-session'),answersFile=path.join(dir,'onboarding-answer.json');
  let response=await call('setup_start',{repo,harness:'codex',session});
  assert.equal(response.isError,false);let s=response.structuredContent.output;
  assert.equal((await call('setup_status',{session})).structuredContent.output.revision,0);
  const route={harness:'codex',model:'example-model',billing:'subscription',permission:'ask'};
  const choices=[{controller:route,workers:[route],reviewers:[route]},{mode:'deterministic'},{enabled:false},{stateRoot:path.join(dir,'setup-state'),reviewRoot:path.join(dir,'setup-reviews'),cleanup:'retain-unmerged'},{enabled:false}];
  for(const answer of choices){fs.writeFileSync(answersFile,JSON.stringify({expectedRevision:s.revision,questionId:s.nextQuestion.id,answer}));response=await call('setup_answer',{session,answers:answersFile});assert.equal(response.isError,false);s=response.structuredContent.output;}
  const proposal=await call('setup_proposal',{session});assert.equal(proposal.isError,false);assert.equal(proposal.structuredContent.output.intentOnly,true);
  const config=path.join(dir,'setup-config.json'),approval=path.join(dir,'setup-approval.json');
  response=await call('setup_preview',{session,config});assert.equal(response.isError,false);const preview=response.structuredContent.output;
  fs.writeFileSync(approval,JSON.stringify({previewHash:preview.previewHash,approve:true}));response=await call('setup_apply',{session,approval});assert.equal(response.isError,false);assert.equal(response.structuredContent.output.status,'applied');
  response=await call('setup_receipt',{session,preview:preview.previewHash});assert.equal(response.isError,false);assert.equal(response.structuredContent.output.status,'applied');
  response=await call('setup_health',{session,config});assert.equal(response.isError,false);assert.equal(response.structuredContent.output.readOnly,true);assert.equal(response.structuredContent.output.providerCalls,0);
  response=await call('setup_qualification',{session,config});assert.equal(response.isError,false);assert.equal(response.structuredContent.output.providerCalls,0);
  response=await call('setup_repository_qualification',{session,config});assert.equal(response.isError,false);assert.equal(response.structuredContent.output.providerCalls,0);
  for(const tool of ['setup_repository_smoke','setup_repository_start','setup_repository_run','setup_repository_qualify','setup_repository_close']){fs.writeFileSync(approval,JSON.stringify({offerHash:'a'.repeat(64),approve:false}));assert.equal((await call(tool,{session,...(tool==='setup_repository_smoke'?{config}:{}),request:approval})).isError,true);}
  response=await call('setup_controller_qualification',{session,config});assert.equal(response.isError,false);assert.equal(response.structuredContent.output.providerCalls,0);
  response=await call('setup_task_qualification',{session,config});assert.equal(response.isError,false);assert.equal(response.structuredContent.output.providerCalls,0);
  fs.writeFileSync(approval,JSON.stringify({worker:0,reviewer:0,caseId:'numeric-summary-v1',maxAgeSeconds:3600}));assert.equal((await call('setup_task_smoke',{session,config,request:approval})).isError,true);
  for(const tool of ['setup_task_start','setup_task_step','setup_task_qualify','setup_task_close']){fs.writeFileSync(approval,JSON.stringify({offerHash:'a'.repeat(64),approve:false,step:'claim'}));assert.equal((await call(tool,{session,request:approval})).isError,true);}
  fs.writeFileSync(approval,JSON.stringify({worker:0,reviewer:0,maxAgeSeconds:3600}));response=await call('setup_controller_smoke',{session,config,request:approval});assert.equal(response.isError,true);
  for(const tool of ['setup_controller_start','setup_controller_run','setup_controller_step','setup_controller_qualify']){fs.writeFileSync(approval,JSON.stringify({offerHash:'a'.repeat(64),approve:false,step:'claim'}));assert.equal((await call(tool,{session,request:approval})).isError,true);}
  fs.writeFileSync(approval,JSON.stringify({worker:0,reviewer:0,maxAgeSeconds:3600}));response=await call('setup_smoke',{session,config,request:approval});assert.equal(response.isError,true,'identical reviewer/worker model refused before any call');
  fs.writeFileSync(approval,JSON.stringify({offerHash:'a'.repeat(64),approve:false,role:'worker'}));response=await call('setup_probe',{session,request:approval});assert.equal(response.isError,true);
  fs.writeFileSync(approval,JSON.stringify({offerHash:'a'.repeat(64)}));response=await call('setup_qualify',{session,request:approval});assert.equal(response.isError,true);
  return {session,proposal};
}

function catalogFixtures(dir){
  const catalog=path.join(dir,'catalog.json'),proposal=path.join(dir,'catalog-update.json');
  const baseline={version:1,sourcePolicyVersion:1,catalogVersion:'fixture-1',asOf:'2026-10-10T00:00:00.000Z',sources:[],models:[]};
  fs.writeFileSync(catalog,JSON.stringify(baseline));fs.writeFileSync(proposal,JSON.stringify({...baseline,baseCatalogVersion:'fixture-1',catalogVersion:'fixture-2'}));
  return {catalog,proposal};
}

/** A minimal JSON-RPC client over the server's stdio. */
function startServer(env) {
  const child = spawn(process.execPath, [ORCH_BIN, 'mcp'], { env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  const stray = [];
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      stray.push(line); // stdout must carry protocol messages only
      return;
    }
    const p = pending.get(msg.id);
    if (p) {
      pending.delete(msg.id);
      p(msg);
    } else stray.push(line);
  });
  let next = 1;
  const timings = [];
  return {
    child,
    stray,
    timings,
    get stderr() {
      return stderr;
    },
    send(obj) {
      child.stdin.write(JSON.stringify(obj) + '\n');
    },
    request(method, params, { boundMs = 130000, label = method } = {}) {
      const id = next++;
      const t0 = Date.now();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`${label}: no answer within ${boundMs} ms`));
        }, boundMs);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          const ms = Date.now() - t0;
          timings.push({ label, ms, boundMs });
          resolve({ ...msg, ms });
        });
        this.send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
      });
    },
    async call(name, args = {}, opts = {}) {
      const bound = opts.boundMs || (name === 'run' ? 60000 : name === 'wait_lane' ? (WAIT_LANE_DEFAULT_S + 15) * 1000 : 120000);
      const r = await this.request('tools/call', { name, arguments: args }, { boundMs: bound + 5000, label: `tools/call ${name}` });
      assert.ok(!r.error, `${name}: protocol error ${JSON.stringify(r.error)}`);
      assert.ok(r.ms <= bound, `${name}: answered in ${r.ms} ms, bound ${bound} ms`);
      return { ...r.result, ms: r.ms };
    },
    close() {
      return new Promise((resolve) => {
        if (child.exitCode !== null) return resolve(child.exitCode);
        child.once('exit', (code) => resolve(code));
        child.stdin.end();
      });
    },
  };
}

const text = (res) => res.content.map((c) => c.text).join('\n');

/** Remove values that legitimately change between two reads of the same state. */
function stable(v) {
  if (Array.isArray(v)) return v.map(stable);
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, x] of Object.entries(v)) {
      if (/^(age|age_s|quiet_seconds|last_activity_at|waited_ms|monitor|lane_state|keeper_identity|worker_identity|undetermined|checked_at|checkedAt|finished_at|recorded_at)$/.test(k)) continue;
      o[k] = stable(x);
    }
    return o;
  }
  return v;
}

async function cliJson(args, env) {
  const r = await orch([...args, '--json'], env);
  try {
    return { code: r.code, out: JSON.parse(r.stdout) };
  } catch {
    throw new Error(`CLI not JSON (exit ${r.code}): ${r.stdout}\n${r.stderr}`);
  }
}

test('T3: protocol - legacy initialize, tools/list (every tool), ping, modern server/discover + _meta, errors; stdout carries protocol only', { timeout: 120000 }, async (t) => {
  const c = makeCase('t3-proto');
  const srv = startServer(c.env);
  t.after(async () => {
    await srv.close();
    c.cleanup();
  });
  const init = await srv.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal(init.result.serverInfo.name, 'orch');
  assert.deepEqual(init.result.capabilities, { tools: { listChanged: false } });
  srv.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const unknownVersion = await srv.request('initialize', { protocolVersion: '1999-01-01', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  assert.equal(unknownVersion.result.protocolVersion, '2025-11-25', 'an unknown legacy version gets the latest legacy one');

  const list = await srv.request('tools/list', {});
  const names = list.result.tools.map((x) => x.name);
  assert.deepEqual([...names].sort(), [...TOOL_NAMES].sort());
  assert.deepEqual(list.result.tools.find((tl) => tl.name === 'foreman_accept').inputSchema.required, ['item']);
  for (const tl of list.result.tools) {
    assert.equal(tl.inputSchema.type, 'object', tl.name);
    assert.equal(tl.inputSchema.additionalProperties, false, tl.name);
    assert.ok(tl.description.length > 20, tl.name);
    for (const r of tl.inputSchema.required) assert.ok(r in tl.inputSchema.properties, `${tl.name}: required ${r} is a property`);
  }
  assert.equal(list.result.resultType, undefined, 'legacy results carry no resultType');
  assert.deepEqual((await srv.request('ping')).result, {});

  const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 't', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} };
  const disc = await srv.request('server/discover', { _meta: meta });
  assert.equal(disc.result.resultType, 'complete');
  assert.ok(disc.result.supportedVersions.includes('2026-07-28') && disc.result.supportedVersions.includes('2025-11-25'));
  assert.equal(disc.result._meta['io.modelcontextprotocol/serverInfo'].name, 'orch');
  assert.ok(Number.isInteger(disc.result.ttlMs) && disc.result.ttlMs >= 0, 'server/discover carries ttlMs');
  assert.ok(['public', 'private'].includes(disc.result.cacheScope), 'server/discover carries cacheScope');
  assert.deepEqual(disc.result.capabilities, { tools: { listChanged: false } }, 'a server with tools declares the tools capability');
  const mlist = await srv.request('tools/list', { _meta: meta });
  assert.equal(mlist.result.resultType, 'complete');
  assert.equal(mlist.result.tools.length, TOOL_NAMES.length);
  // Claude Code's client validates modern list results: ttlMs must be a number and cacheScope public or private.
  assert.equal(typeof mlist.result.ttlMs, 'number', 'modern tools/list carries ttlMs');
  assert.ok(Number.isInteger(mlist.result.ttlMs) && mlist.result.ttlMs >= 0, 'ttlMs is a non-negative integer');
  assert.ok(['public', 'private'].includes(mlist.result.cacheScope), 'modern tools/list carries cacheScope');
  assert.equal(list.result.ttlMs, undefined, 'legacy list results carry no caching hints');
  assert.equal(list.result.cacheScope, undefined, 'legacy list results carry no caching hints');
  const mcall = await srv.request('tools/call', { _meta: meta, name: 'claims', arguments: {} });
  assert.equal(mcall.result.resultType, 'complete');
  assert.equal(mcall.result.ttlMs, undefined, 'tools/call results are not cacheable and carry no hints');
  assert.equal(mcall.result.cacheScope, undefined, 'tools/call results are not cacheable and carry no hints');
  const mlist2 = await srv.request('tools/list', { _meta: meta });
  assert.deepEqual(mlist2.result.tools.map((x) => x.name), mlist.result.tools.map((x) => x.name), 'tool order is deterministic');
  assert.equal(mlist2.result.ttlMs, mlist.result.ttlMs);
  assert.equal(mlist2.result.cacheScope, mlist.result.cacheScope);
  const bad = await srv.request('tools/list', { _meta: { ...meta, 'io.modelcontextprotocol/protocolVersion': '1900-01-01' } });
  assert.equal(bad.error.code, -32022);
  assert.equal(bad.error.data.requested, '1900-01-01');

  assert.equal((await srv.request('no/such/method')).error.code, -32601);
  assert.equal((await srv.request('tools/call', { name: 'no_such_tool', arguments: {} })).error.code, -32602);
  const invalid = await srv.call('claim', { wp: 'WP-X' }); // missing --by
  assert.equal(invalid.isError, true);
  assert.match(text(invalid), /missing required argument "by"/);
  const unknownArg = await srv.call('claims', { force: true });
  assert.equal(unknownArg.isError, true);
  const flagInjection = await srv.call('status', { id: '--all' });
  assert.equal(flagInjection.isError, true, 'a positional may not smuggle a flag');
  const orchErr = await srv.call('result', { id: 'no-such-run' });
  assert.equal(orchErr.isError, true);
  assert.match(text(orchErr), /^orch: no such run: no-such-run/m, 'the CLI error text');
  srv.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 99 } });
  srv.child.stdin.write('this is not json\n');
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(srv.stray.filter((l) => !/"code":-32700/.test(l)), [], 'every stdout line is a JSON-RPC answer to a request');
  assert.ok(srv.stray.some((l) => /"code":-32700/.test(l)), 'a parse error is answered');
  assert.equal(await srv.close(), 0, 'the server exits 0 when stdin ends');
});

test('T3: every tool against fake workers and a temp git repo; each within its bound; read-only answers equal the CLI\'s', { timeout: 900000 }, async (t) => {
  const c = makeCase('t3-tools');
  const srv = startServer(c.env);
  t.after(async () => {
    await srv.close();
    c.cleanup();
  });
  await srv.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't3', version: '1' } });
  srv.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const repo = path.join(c.base, 'repo');
  makeRepo(repo, { 'src/a.js': '1\n', 'README.md': 'r\n' });
  const equalCli = async (name, mcpRes, cliArgs) => {
    const cli = await cliJson(cliArgs, c.env);
    assert.deepEqual(stable(mcpRes.structuredContent.output), stable(cli.out), `${name}: MCP == CLI`);
    assert.equal(mcpRes.structuredContent.exit_code, cli.code, `${name}: same exit code`);
  };

  const onboarding=await setupConversation(c.base,repo,(name,args)=>srv.call(name,args));
  await equalCli('setup_status',await srv.call('setup_status',{session:onboarding.session}),['setup','status','--session',onboarding.session]);
  await equalCli('setup_proposal',onboarding.proposal,['setup','proposal','--session',onboarding.session]);

  const catalogueFiles=catalogFixtures(c.base),catalogueBytes=fs.readFileSync(catalogueFiles.catalog);
  const catalogue=await srv.call('modelrouter_catalog',{catalog:catalogueFiles.catalog});
  assert.equal(catalogue.isError,false,text(catalogue));
  await equalCli('modelrouter_catalog',catalogue,['modelrouter','catalog','--catalog',catalogueFiles.catalog]);
  const update=await srv.call('modelrouter_update',{...catalogueFiles,'dry-run':true});
  assert.equal(update.isError,false,text(update));
  await equalCli('modelrouter_update',update,['modelrouter','update','--catalog',catalogueFiles.catalog,'--proposal',catalogueFiles.proposal,'--dry-run']);
  assert.deepEqual(fs.readFileSync(catalogueFiles.catalog),catalogueBytes);
  const catalogueApplied=await srv.call('modelrouter_update',{...catalogueFiles,apply:true,approval:update.structuredContent.output.approvalHash});
  assert.equal(catalogueApplied.isError,false,text(catalogueApplied));const catalogueSnapshot=catalogueApplied.structuredContent.output.snapshot;
  await equalCli('modelrouter_history',await srv.call('modelrouter_history',{catalog:catalogueFiles.catalog}),['modelrouter','history','--catalog',catalogueFiles.catalog]);
  await equalCli('modelrouter_rollback',await srv.call('modelrouter_rollback',{catalog:catalogueFiles.catalog,snapshot:catalogueSnapshot}),['modelrouter','rollback','--catalog',catalogueFiles.catalog,'--snapshot',catalogueSnapshot]);
  await equalCli('modelrouter_recover',await srv.call('modelrouter_recover',{catalog:catalogueFiles.catalog,snapshot:catalogueSnapshot}),['modelrouter','recover','--catalog',catalogueFiles.catalog,'--snapshot',catalogueSnapshot]);

  // The same opted-in cached telemetry view is reachable through the real MCP server.
  const usageConfig=path.join(c.base,'usage.json');
  fs.writeFileSync(usageConfig,JSON.stringify({version:1,pools:[],bindings:[]}));
  const usage=await srv.call('usage',{config:usageConfig});
  assert.equal(usage.isError,false,text(usage));
  assert.equal(usage.structuredContent.output.enabled,true);
  await equalCli('usage',usage,['usage','--config',usageConfig]);
  const quota=await srv.call('quota',{});
  assert.equal(quota.isError,false,text(quota));
  assert.equal(quota.structuredContent.output.enabled,false);
  await equalCli('quota',quota,['quota']);

  // claim / claims / pick
  const claim = await srv.call('claim', { wp: 'WP-M', by: 'claude-code', note: 't3' });
  assert.equal(claim.isError, false, text(claim));
  assert.equal(claim.structuredContent.exit_code, 0);
  const claimAgain = await srv.call('claim', { wp: 'WP-M', by: 'codex' });
  assert.equal(claimAgain.structuredContent.exit_code, 3, 'held by claude-code');
  await equalCli('claims', await srv.call('claims'), ['claims']);
  const pick = await srv.call('pick', { workload: 'implement', size: 'XS' });
  await equalCli('pick', pick, ['pick', '--workload', 'implement', '--size', 'XS']);

  // Foreman: register a project, add an item through the tool, read the queue back.
  const fmProject = await cliJson(['foreman', 'project', 'add', '--id', 'alpha', '--repo', repo], c.env);
  assert.equal(fmProject.code, 0, JSON.stringify(fmProject));
  const enq = await srv.call('enqueue', {
    item: JSON.stringify({ project: 'alpha', title: 'tool item', goal_ref: 'g1', handoff: 'TASK: x', allowlist: ['src/a.js'], task: fixtureTask(), acceptance: [{ kind: 'command', argv: ['node', '--version'] }] }),
    by: 'claude-code',
  });
  assert.equal(enq.isError, false, text(enq));
  assert.equal(enq.structuredContent.output.id, 'alpha-0001');
  const planSub = await srv.call('foreman_plan_submit', {
    plan: JSON.stringify({
      project: 'alpha',
      goal: { id: 'g-plan', text: 'Plan batch goal' },
      items: [{ id: 's1', title: 'plan batch item', handoff: 'TASK: plan step', allowlist: ['src/b.js'], task: fixtureTask(), acceptance: [{ kind: 'command', argv: ['node', '--version'] }] }],
    }),
    by: 'claude-code',
  });
  assert.equal(planSub.isError, false, text(planSub));
  assert.equal(planSub.structuredContent.output.mapping.s1, 'alpha-0002');
  const planId = planSub.structuredContent.output.plan.id;
  const planSha = planSub.structuredContent.output.sha256;
  await equalCli('foreman_plan_list', await srv.call('foreman_plan_list', { project: 'alpha' }), ['foreman', 'plan', 'list', '--project', 'alpha']);
  await equalCli('foreman_plan_show', await srv.call('foreman_plan_show', { plan: planId }), ['foreman', 'plan', 'show', planId]);
  const planRevErr = await srv.call('foreman_plan_review', { plan: planId, approve: true, head: 'a'.repeat(40), receipt: 'b'.repeat(64) });
  assert.equal(planRevErr.isError, true);
  const planFixErr = await srv.call('foreman_plan_fix_item', { plan: planId, item: '{}' });
  assert.equal(planFixErr.structuredContent.exit_code, 2);
  await cliJson(['foreman', 'goal', 'approve', 'g-plan', '--project', 'alpha'], c.env);
  await cliJson(['foreman', 'plan', 'approve', planId, '--sha', planSha], c.env);
  const planAbd = await srv.call('foreman_plan_abandon', { plan: planId, reason: 'mcp test cleanup', by: 'claude-code' });
  assert.equal(planAbd.isError, false, text(planAbd));
  assert.equal(planAbd.structuredContent.output?.state, 'failed', text(planAbd));
  await equalCli('foreman_status', await srv.call('foreman_status'), ['foreman', 'status']);
  await equalCli('foreman_items', await srv.call('foreman_items'), ['foreman', 'items']);
  await equalCli('foreman_checks', await srv.call('foreman_checks'), ['foreman', 'checks']);
  const noCheck = await srv.call('foreman_verdict', { check: '99', verdict: 'looping', reason: 'x' });
  assert.equal(noCheck.isError, true, 'an unknown check is refused');
  assert.equal(noCheck.structuredContent.error, 'foreman-no-check');
  const fmStore = Store.open(c.stateRoot);
  try {
    for (const state of ['running', 'verifying', 'needs-review']) fmStore.transition('alpha-0001', state, { actor: 'fixture' });
  } finally { fmStore.close(); }
  const accepted = await srv.call('foreman_accept', { item: 'alpha-0001', note: 'verified and merged', by: 'claude-code' });
  assert.equal(accepted.isError, false, text(accepted));
  assert.equal(accepted.structuredContent.output.state, 'done');

  const item = 'alpha-0001', project = 'alpha', snapshot = 'a'.repeat(40);
  const reviewVersion = { round: 1, snapshot };
  const request = (version, extra = {}) => ({ item, request: JSON.stringify({ version, ...extra }) });
  await equalCli('foreman_review_show', await srv.call('foreman_review_show', { item }), ['foreman', 'review', 'show', item]);
  await equalCli('foreman_settings', await srv.call('foreman_settings'), ['foreman', 'settings']);
  await equalCli('foreman_learning_list', await srv.call('foreman_learning_list', { project }), ['foreman', 'learning', 'list', project]);
  await equalCli('foreman_superseded_list', await srv.call('foreman_superseded_list', { item }), ['foreman', 'superseded', 'list', item]);
  const rejectedActions = [
    ['foreman_review_start', request({ attempt: 1, snapshot }), 'qualification-required'],
    ['foreman_review_validate', request(reviewVersion, { answers: [] }), 'stale'],
    ['foreman_review_skip_advice', request(reviewVersion), 'stale'],
    ['foreman_review_diff', request(reviewVersion), 'stale'],
    ['foreman_review_override_pass', request(reviewVersion, { reason: 'stale review' }), 'stale'],
    ['foreman_review_override_changes', request(reviewVersion, { reason: 'stale review', findings: [{ kind: 'defect' }] }), 'stale'],
    ['foreman_superseded_cleanup', { item, request: JSON.stringify({ currentRunId: 2, runId: 1, resourceId: 'wt-stale', confirm: true }) }, 'stale'],
  ];
  for (const [name, args, status] of rejectedActions) {
    const response = await srv.call(name, args);
    assert.equal(response.structuredContent.output?.status, status, text(response));
    assert.equal(response.structuredContent.exit_code, 2, text(response));
  }
  for (const [name, args] of [
    ['foreman_learning_add', { item, request: JSON.stringify({ trigger: 'test', lesson: 'test', guard: 'none-yet' }) }],
    ['foreman_learning_promote', { project, request: JSON.stringify({ id: 1, guard: 'test' }) }],
  ]) {
    const response = await srv.call(name, args);
    assert.equal(response.structuredContent.error, 'foreman-operator-required', text(response));
  }

  // worktree + run (fake implementer)
  const wtc = await srv.call('worktree_create', { repo, wp: 'WP-M', slice: 's1', by: 'claude-code' });
  assert.equal(wtc.isError, false, text(wtc));
  const wtPath = wtc.structuredContent.output.path;
  assert.ok(fs.existsSync(wtPath));
  await equalCli('worktree_list', await srv.call('worktree_list'), ['worktree', 'list']);
  await equalCli('session_brief', await srv.call('session_brief', { repo }), ['session-brief', '--repo', repo]);
  const run = await srv.call('run', { cli: 'fake', model: 'localai/qwen3-coder-30b', dir: wtPath, handoff: c.handoffPath, wp: 'WP-M', slice: 's1', by: 'claude-code', allow: ['src/a.js'], size: 'XS', 'no-window': true, flag: ['--write-file', 'src/a.js'] });
  assert.equal(run.isError, false, text(run));
  assert.equal(run.structuredContent.output.admission, 'acquired');
  const id = run.structuredContent.output.id;
  const st = await srv.call('status', { id });
  assert.equal(st.structuredContent.output.runs[0].id, id);
  await waitForStatus(c.stateRoot, id, ['completed', 'failed'], { timeoutMs: 90000 });
  await equalCli('status', await srv.call('status', { id }), ['status', id]);
  await equalCli('result', await srv.call('result', { id }), ['result', id]);
  const logMcp = await srv.call('log_tail', { id, tail: 20, stream: 'stdout' });
  const logCli = await orch(['log', id, '--tail', '20', '--stream', 'stdout'], c.env);
  assert.equal(text(logMcp), logCli.stdout.replace(/\n$/, ''), 'log_tail == orch log');
  const scope = await srv.call('scope', { run_id: id });
  await equalCli('scope', scope, ['scope', id]);
  assert.equal(scope.structuredContent.output.result, 'pass', text(scope));

  // review (no-wait) + review_finish
  const commit = commitAll(wtPath, 'implementation');
  const prompt = path.join(c.base, 'review-prompt.txt');
  fs.writeFileSync(prompt, 'Review {{WORKTREE}} read-only.\n');
  const rv = await srv.call('review', { run: id, ref: commit, reviewer: 'fake', model: 'gemini-3.8-flash-high', prompt, by: 'claude-code', 'review-root': path.join(c.base, 'reviews'), 'no-window': true });
  assert.equal(rv.isError, false, text(rv));
  const rvOut = rv.structuredContent.output;
  assert.ok(rv.ms < 60000, `review returned at launch (${rv.ms} ms)`);
  await waitForStatus(c.stateRoot, rvOut.run_id, ['completed', 'failed'], { timeoutMs: 90000 });
  const fin = await srv.call('review_finish', { review_id: rvOut.review_id, by: 'claude-code' });
  assert.equal(fin.isError, false, text(fin));
  assert.equal(fin.structuredContent.output.containment, 'clean', text(fin));
  await equalCli('review_finish (again)', await srv.call('review_finish', { review_id: rvOut.review_id, by: 'claude-code' }), ['review', '--finish', rvOut.review_id, '--by', 'claude-code']);
  const sameModel = await srv.call('review', { run: id, ref: commit, reviewer: 'fake', model: 'qwen3-coder-30b', prompt, by: 'claude-code', 'review-root': path.join(c.base, 'reviews'), 'no-window': true });
  assert.equal(sameModel.isError, true, 'the implementer\'s model is refused through MCP too');
  assert.match(text(sameModel), /is the implementer's model/);

  // gate
  const findings = path.join(c.base, 'findings.json');
  fs.writeFileSync(findings, '[]');
  const gr = await srv.call('gate_record', { wp: 'WP-M', slice: 's1', round: 1, findings, verification: 'pass', 'scope-run': id, by: 'claude-code' });
  assert.equal(gr.isError, false, text(gr));
  assert.equal(gr.structuredContent.output.gate.decision, 'converged', text(gr));
  await equalCli('gate_status', await srv.call('gate_status', { wp: 'WP-M', slice: 's1' }), ['gate', 'status', '--wp', 'WP-M', '--slice', 's1']);
  await equalCli('gate_mode', await srv.call('gate_mode', { wp: 'WP-M' }), ['gate-mode', 'WP-M']);

  // record
  const rec = await srv.call('record', { run_id: id, disposition: 'accepted', attempt: 1, notes: 't3 via mcp' });
  assert.equal(rec.isError, false, text(rec));
  const ledger = fs.readFileSync(path.join(c.stateRoot, 'ledger.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].run_id, id);
  assert.equal(ledger[0].notes, 't3 via mcp');
  const recAgain = await srv.call('record', { run_id: id, disposition: 'accepted' });
  const recCli = await orch(['record', id, '--disposition', 'accepted', '--json'], c.env);
  assert.equal(recAgain.structuredContent.exit_code === 0, recCli.code === 0, 'a second record behaves the same through MCP and CLI');

  // wait_lane + cancel against a long run holding the (test) local lane
  const hold = await srv.call('run', { cli: 'fake', dir: c.work, handoff: c.handoffPath, lane: 'local', 'no-window': true, flag: ['--hold', '60'] });
  assert.equal(hold.structuredContent.output.admission, 'acquired', text(hold));
  const holdId = hold.structuredContent.output.id;
  await waitForStatus(c.stateRoot, holdId, ['running'], { timeoutMs: 30000 });
  const wl = await srv.call('wait_lane', { lane: 'local', timeout: 2 });
  assert.equal(wl.structuredContent.exit_code, 3, text(wl));
  assert.ok(wl.ms < 8000, `wait_lane timeout 2 answered in ${wl.ms} ms`);
  const wlDefault = await srv.call('wait_lane', { lane: 'local' });
  assert.equal(wlDefault.structuredContent.exit_code, 3);
  assert.ok(wlDefault.ms >= (WAIT_LANE_DEFAULT_S - 1) * 1000 && wlDefault.ms < (WAIT_LANE_DEFAULT_S + 10) * 1000, `default bound ${WAIT_LANE_DEFAULT_S}s: answered in ${wlDefault.ms} ms`);
  const busy = await srv.call('run', { cli: 'fake', dir: c.work, handoff: c.handoffPath, lane: 'local', 'no-window': true });
  assert.equal(busy.structuredContent.exit_code, 3, 'lane-busy through MCP');
  const cancel = await srv.call('cancel', { id: holdId });
  assert.equal(cancel.isError, false, text(cancel));
  assert.equal(cancel.structuredContent.exit_code, 0, text(cancel));
  assert.equal(cancel.structuredContent.output.cancel_state, 'cancelled', text(cancel));
  await waitForStatus(c.stateRoot, holdId, ['cancelled'], { timeoutMs: 60000 });
  const free = await srv.call('wait_lane', { lane: 'local', timeout: 20 });
  assert.equal(free.structuredContent.exit_code, 0, text(free));
  await equalCli('wait_lane (free)', free, ['wait-lane', '--lane', 'local', '--timeout', '20']);

  // cleanup preview is read-only; finish refuses the unrecorded reviewer run.
  await equalCli('cleanup', await srv.call('cleanup', { wp: 'WP-M', 'dry-run': true }), ['cleanup', '--wp', 'WP-M', '--dry-run']);
  await equalCli('maintain', await srv.call('maintain', { 'dry-run': true }), ['maintain', '--dry-run']);
  const claimFile = path.join(c.stateRoot, 'claims', 'wp-m.json');
  const claimBefore = fs.readFileSync(claimFile);
  for (const key of ['reason', 'gates']) {
    for (const bad of [true, null]) { // an explicit JSON null is not an omitted option
      const invalidFinish = await srv.call('finish', { wp: 'WP-M', by: 'claude-code', [key]: bad });
      assert.equal(invalidFinish.isError, true, JSON.stringify(bad));
      assert.equal(invalidFinish.structuredContent.error, 'invalid-arguments');
      assert.match(text(invalidFinish), new RegExp(`${key} must be a string`));
      assert.deepEqual(fs.readFileSync(claimFile), claimBefore);
      assert.equal(fs.existsSync(path.join(c.stateRoot, 'finishes', 'wp-m.json')), false);
    }
  }
  const nullGatesClaim = await srv.call('claim', { wp: 'WP-NG', by: 'claude-code', gates: null });
  assert.equal(nullGatesClaim.isError, true);
  assert.match(text(nullGatesClaim), /gates must be a string/);
  const stringFinish = await srv.call('finish', { wp: 'WP-M', by: 'claude-code', gates: 'per-slice', reason: 'same mode' });
  assert.equal(stringFinish.structuredContent.output.state, 'incomplete', text(stringFinish));
  const incomplete = await srv.call('finish', { wp: 'WP-M', by: 'claude-code' });
  assert.equal(incomplete.structuredContent.exit_code, 3, text(incomplete));
  assert.equal(incomplete.structuredContent.output.state, 'incomplete');
  assert.ok(fs.existsSync(wtPath), 'incomplete package closure preserves the implementation worktree');

  // release
  const rel = await srv.call('release', { wp: 'WP-M', by: 'claude-code' });
  assert.equal(rel.structuredContent.exit_code, 0, text(rel));
  await equalCli('claims (after release)', await srv.call('claims'), ['claims']);
  assert.equal(readRunRecord(c.stateRoot, id).status, 'completed');

  const called = new Set(srv.timings.filter((x) => x.label.startsWith('tools/call ')).map((x) => x.label.slice(11)));
  assert.deepEqual([...called].sort(), [...TOOL_NAMES].sort(), 'every tool was called at least once');
  console.log('T3 timings (ms, bound):');
  for (const x of srv.timings) console.log(`  ${x.label.padEnd(28)} ${String(x.ms).padStart(6)}  (${x.boundMs - 5000})`);
  assert.deepEqual(srv.stray, [], 'nothing but answers on stdout');
});

test('T3 (unit): tool input -> the CLI argv; wait_lane is capped; review is always --no-wait', async () => {
  assert.deepEqual(toArgv('run', { cli: 'fake', dir: 'C:\\w', handoff: 'h', allow: ['a', 'b'], 'no-window': true, 'max-turns': 5 }), [
    '--cli', 'fake', '--dir', 'C:\\w', '--handoff', 'h', '--allow', 'a', '--allow', 'b', '--max-turns', '5', '--no-window',
  ]);
  assert.deepEqual(toArgv('gate_status', { wp: 'W', slice: 's' }), ['status', '--wp', 'W', '--slice', 's']);
  assert.deepEqual(toArgv('review_finish', { review_id: 'rv-1' }), ['--finish', 'rv-1']);
  assert.equal(TOOLS.foreman_accept.cmd, 'foreman');
  assert.deepEqual(toArgv('foreman_accept', { item: 'alpha-0001' }), ['accept', 'alpha-0001']);
  assert.deepEqual(toArgv('foreman_accept', { item: 'alpha-0001', note: 'merged', by: 'reviewer' }), ['accept', 'alpha-0001', '--note', 'merged', '--by', 'reviewer']);
  assert.deepEqual(toArgv('log_tail', { id: 'x' }), ['x', '--tail', '200']);
  assert.throws(() => toArgv('claim', { wp: '-x', by: 'owner' }), /may not start with/);
  assert.deepEqual(TOOLS.review.force, { 'no-wait': true });
  assert.deepEqual(toArgv('review', {
    dir: 'd', wp: 'WP-R', size: 'S', 'author-model': ['m1', 'm2'], slice: 'r1',
    ref: 'HEAD', reviewer: 'codex', model: 'm', prompt: 'p', by: 'x',
  }), [
    '--dir', 'd', '--wp', 'WP-R', '--slice', 'r1', '--author-model', 'm1', '--author-model', 'm2',
    '--ref', 'HEAD', '--reviewer', 'codex', '--model', 'm', '--prompt', 'p', '--by', 'x', '--size', 'S',
  ]);
  assert.deepEqual(toArgv('review', {
    dir: 'd', wp: 'WP-R', size: 'S', author: 'unknown', ref: 'HEAD', reviewer: 'codex', model: 'm', prompt: 'p', by: 'x',
  }), ['--dir', 'd', '--wp', 'WP-R', '--author', 'unknown', '--ref', 'HEAD', '--reviewer', 'codex', '--model', 'm', '--prompt', 'p', '--by', 'x', '--size', 'S']);
  assert.ok(!TOOLS.review.required.includes('run'), 'run must not be required: a directory review is valid without it');
  assert.equal(waitLaneSeconds(undefined), WAIT_LANE_DEFAULT_S);
  assert.equal(waitLaneSeconds('7'), 7);
  assert.equal(waitLaneSeconds(100000), WAIT_LANE_MAX_S);
  assert.equal(waitLaneSeconds('abc'), null);
  assert.equal(waitLaneSeconds(-1), null);
  assert.ok(WAIT_LANE_MAX_S < 60);
  const bad = await callTool('wait_lane', { timeout: 'abc' });
  assert.equal(bad.isError, true);
});

test('T3 interop: the official @modelcontextprotocol/sdk Client connects over stdio, lists and calls tools', { timeout: 120000 }, async (t) => {
  const c = makeCase('t3-sdk');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const transport = new StdioClientTransport({ command: process.execPath, args: [ORCH_BIN, 'mcp'], env: c.env, stderr: 'pipe' });
  const client = new Client({ name: 'orch-t3-interop', version: '1.0.0' });
  t.after(async () => {
    await client.close().catch(() => {});
    c.cleanup();
  });
  await client.connect(transport);
  assert.equal(client.getServerVersion().name, 'orch');
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((x) => x.name).sort(), [...TOOL_NAMES].sort());
  const onboardingRepo=path.join(c.base,'onboarding-repo');makeRepo(onboardingRepo,{'README.md':'fixture\n'});
  await setupConversation(c.base,onboardingRepo,(name,args)=>client.callTool({name,arguments:args}));
  const catalogueFiles=catalogFixtures(c.base);
  const catalogue=/** @type {any} */ (await client.callTool({name:'modelrouter_catalog',arguments:{catalog:catalogueFiles.catalog}}));
  assert.equal(catalogue.isError,false);assert.equal(catalogue.structuredContent.output.catalog.catalogVersion,'fixture-1');
  const update=/** @type {any} */ (await client.callTool({name:'modelrouter_update',arguments:{...catalogueFiles,'dry-run':true}}));
  assert.equal(update.isError,false);assert.equal(update.structuredContent.output.mode,'preview');assert.equal(update.structuredContent.output.changes.length,0);
  const applied=/** @type {any} */ (await client.callTool({name:'modelrouter_update',arguments:{...catalogueFiles,apply:true,approval:update.structuredContent.output.approvalHash}}));assert.equal(applied.isError,false);
  const history=/** @type {any} */ (await client.callTool({name:'modelrouter_history',arguments:{catalog:catalogueFiles.catalog}}));assert.equal(history.isError,false);assert.equal(history.structuredContent.output.entries[0].status,'committed');
  const restored=/** @type {any} */ (await client.callTool({name:'modelrouter_rollback',arguments:{catalog:catalogueFiles.catalog,snapshot:applied.structuredContent.output.snapshot}}));assert.equal(restored.isError,false);assert.equal(restored.structuredContent.output.mode,'rollback-preview');
  const recovered=/** @type {any} */ (await client.callTool({name:'modelrouter_recover',arguments:{catalog:catalogueFiles.catalog,snapshot:applied.structuredContent.output.snapshot}}));assert.equal(recovered.isError,false);assert.equal(recovered.structuredContent.output.alreadyResolved,true);
  const claim = await client.callTool({ name: 'claim', arguments: { wp: 'WP-SDK', by: 'owner' } });
  assert.equal(claim.isError, false);
  const claims = /** @type {any} */ (await client.callTool({ name: 'claims', arguments: {} }));
  assert.equal(claims.structuredContent.output.claims[0].wp, 'WP-SDK');
  const cli = await cliJson(['claims'], c.env);
  assert.deepEqual(stable(claims.structuredContent.output), stable(cli.out));
  const preview = /** @type {any} */ (await client.callTool({ name: 'cleanup', arguments: { wp: 'WP-SDK', 'dry-run': true } }));
  assert.equal(preview.isError, false);
  assert.equal(preview.structuredContent.output.dry_run, true);
  assert.equal(preview.structuredContent.output.resources.length, 0);
  const finish = /** @type {any} */ (await client.callTool({ name: 'finish', arguments: { wp: 'WP-SDK', by: 'owner' } }));
  assert.equal(finish.isError, false);
  assert.equal(finish.structuredContent.output.state, 'finished');
  const after = /** @type {any} */ (await client.callTool({ name: 'claims', arguments: {} }));
  assert.equal(after.structuredContent.output.claims.length, 0, 'MCP finish releases the claim only after its closure receipt');
  const err = await client.callTool({ name: 'result', arguments: { id: 'nope' } });
  assert.equal(err.isError, true);
  console.log(`T3 interop: SDK client connected (server ${JSON.stringify(client.getServerVersion())}), ${tools.length} tools, claim/claims/cleanup/finish/result called`);
});
