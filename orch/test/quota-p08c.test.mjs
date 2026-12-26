import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {digest,evidencePath,stamp} from '../src/archive.mjs';
import {keeperFacts} from '../src/store.mjs';
import {collectUntil,waitForCompletion} from '../src/usage-completion.mjs';
import {getUsage} from '../src/usage.mjs';
import {cmdReview} from '../src/review.mjs';
import {makeCase,orch,waitFor,waitForStatus} from './helpers.mjs';
import {makeRepo,craftFinishedRun} from './wf-helpers.mjs';
import {loadConfig} from '../src/config.mjs';
import {callTool,handleMessage} from '../src/mcp.mjs';
import {cmdRun} from '../src/commands.mjs';
import {cmdPick} from '../src/ledger.mjs';
/** @type {any} */
const quota = await import('../src/quota.mjs').catch(() => ({}));
const clock = Date.now;
const now = clock()-120000;
const iso = n => new Date(n).toISOString();
const rawUsage = {version:1,pools:['a','b'].map(id=>({id,provider:id,account:'personal',workspace:'default',billing:'subscription',collector:{kind:'json',command:process.execPath,args:[],version:'1',source:'json',accountFingerprint:id.repeat(64)}})),bindings:['a','b'].flatMap(pool=>['controller','worker','reviewer'].map(role=>({id:pool+role,role,harness:pool==='a'?'codex':'vibe',model:pool+'-model',pool})))};
function rawPolicy() {
  return {version:1,forecastMode:'enforce',usageConfig:'usage.json',stateRoot:'shared',pools:['a','b'].map(id=>({id,capReservesAtForecast:false,windows:[{id:'session',unit:'percent',controller:5,review:10,retry:5,warn:25}]})),routes:['a','b'].flatMap(pool=>['controller','worker','reviewer'].map(role=>({binding:pool+role,capability:'coding',costs:{session:{XS:5,S:10,M:20}}})))};
}
function history(p,spend=8,windows=['session']) {
  return Object.fromEntries(p.routes.filter(r=>r.role==='worker').flatMap(r=>windows.map(w=>[quota.seriesKey(r,'S',w,'percent'),[spend]])));
}
function policy() { return quota.validateQuotaPolicy(rawPolicy(),rawUsage,process.cwd()); }
function usage(remaining=[80,80], elapsed=[0.9,0.1]) {
  return {enabled:true,checkedAt:iso(now),bindings:rawUsage.bindings,pools:['a','b'].map((id,i)=>({id,billing:'subscription',freshness:'fresh',error:null,observation:{bindingVerified:true,observedAt:iso(now),windows:[{id:'session',kind:'quota',unit:'percent',used:100-remaining[i],remaining:remaining[i],limit:100,durationMinutes:100,resetsAt:iso(now+(1-elapsed[i])*6000000),models:[],freshness:'fresh'}]}}))};
}
const candidates = [{cli:'codex',model:'a-model',same_family:false},{cli:'vibe',model:'b-model',same_family:false}];
function decide(extra={}) { return quota.evaluateQuota({measurements:{},policy:policy(),usage:usage(),leases:[],candidates,role:'worker',size:'S',capability:'coding',purpose:'normal',now,...extra}); }

test('P08c ranks equal-capability useful work by reset-cycle deficit before rotation',()=>{
  assert.equal(typeof quota.evaluateQuota,'function');
  const d=decide({candidates:[...candidates].reverse()});
  assert.equal(d.pick.cli,'codex');
  assert.ok(d.routes.find(r=>r.cli==='codex').windows[0].pacingDeficit>0.6);
  assert.equal(d.estimates,true);
});
test('capability membership is explicit; an unqualified alternative never fills an exhausted pool',()=>{
  const p=policy();p.routes.find(r=>r.binding==='bworker').capability='other';
  const d=decide({policy:p,usage:usage([0,90])});
  assert.equal(d.pick,null);assert.equal(d.deferred,true);
});
test('refusal names each route and distinguishes qualification, telemetry and capacity',()=>{
  const p=policy(),u=usage([0,80]);
  p.routes=p.routes.filter(r=>r.binding!=='breviewer');
  const d=decide({policy:p,usage:u,role:'reviewer'});
  assert.match(d.reason,/codex\/a-model: a\/session: subscription quota exhausted/);
  assert.match(d.reason,/vibe\/b-model: no registered reviewer route for coding/);
  u.pools[1].observation.windows[0].remaining=null;
  assert.match(decide({usage:u}).reason,/b\/session: quota unreadable/);
});
test('minimal policies need no forecasts, reserve settings or warning thresholds',()=>{
  const p=quota.validateQuotaPolicy({version:1,usageConfig:'usage.json',stateRoot:'shared',
    pools:[{id:'a',windows:[{id:'session',unit:'percent'}]}],
    routes:[{binding:'aworker',capability:'coding'}]},rawUsage,process.cwd());
  const d=decide({policy:p,usage:usage([0.01,0])});
  assert.equal(d.pick.cli,'codex');
  const [w]=d.routes[0].windows;
  assert.deepEqual([w.forecast,w.forecastSource,w.reserve,w.sampleCount],[null,'unknown',0,0]);
});
test('review family preference and existing candidate order break pacing ties',()=>{
  const u=usage([80,80],[0.5,0.5]);
  assert.equal(decide({usage:u,candidates:[...candidates].reverse()}).pick.cli,'vibe');
  assert.equal(decide({usage:usage(),candidates:[{...candidates[0],same_family:true},candidates[1]]}).pick.cli,'vibe');
});
test('measured shortfalls warn and rank, but cannot block either launch',()=>{
  const p=policy(),measurements=history(p,16);
  const d=decide({policy:p,usage:usage([24,80]),measurements});
  assert.equal(d.pick.cli,'vibe');
  assert.match(d.routes[0].warnings.join(' '),/Launch allowed/);
  assert.ok(decide({policy:p,usage:usage([1,1]),measurements}).pick);
});
test('unknown, stale, reset-stale, collector errors and unbound observations do not admit',()=>{
  for(const mutate of [p=>p.freshness='unknown',p=>p.freshness='stale',p=>p.error={code:'collector-exit'},p=>p.observation.bindingVerified=false,p=>p.observation.windows[0].freshness='reset-stale',p=>p.observation.windows[0].remaining=null]) {
    const u=usage();u.pools.forEach(mutate);assert.equal(decide({usage:u}).pick,null);
  }
});
test('weekly bottleneck controls admission, never just the generous short window',()=>{
  const p=policy(),u=usage();
  for(const pool of p.pools)pool.windows.push({...pool.windows[0],id:'weekly'});
  for(const pool of u.pools)pool.observation.windows.push({...pool.observation.windows[0],id:'weekly',remaining:0,used:100});
  assert.equal(decide({policy:p,usage:u}).pick,null);
});
test('spend and balance are not included subscription capacity; native-unit mismatches defer',()=>{
  for(const mutate of [w=>w.kind='credits',w=>w.kind='spend',w=>w.unit='tokens']) {
    const u=usage();u.pools.forEach(p=>mutate(p.observation.windows[0]));assert.equal(decide({usage:u}).pick,null);
  }
});
test('every applicable quota window needs an explicit policy rule or ignored-window reason',()=>{
  const u=usage();for(const p of u.pools)p.observation.windows.push({...p.observation.windows[0],id:'extra'});
  assert.equal(decide({usage:u}).pick,null);
  const p=policy();p.pools.forEach(x=>x.ignore={extra:'duplicate display of session allowance'});
  assert.ok(decide({policy:p,usage:u}).pick);
});
test('prototype property names cannot silently ignore an undeclared quota window',()=>{
  const u=usage();for(const p of u.pools)p.observation.windows.push({...p.observation.windows[0],id:'constructor',remaining:0});
  assert.equal(decide({usage:u}).pick,null);
});
test('model-scoped windows do not debit unrelated models',()=>{
  const u=usage();u.pools.forEach(p=>p.observation.windows.push({...p.observation.windows[0],id:'other',models:['other-model'],remaining:0}));
  assert.ok(decide({usage:u}).pick);
});
test('reported credit quota without denominator admits by native forecast but has unknown pacing',()=>{
  const p=policy(),u=usage();
  p.pools.forEach(x=>x.windows[0].unit='credits');u.pools.forEach(x=>Object.assign(x.observation.windows[0],{unit:'credits',limit:null,durationMinutes:null,resetsAt:null}));
  const d=decide({policy:p,usage:u});assert.ok(d.pick);assert.equal(d.routes[0].windows[0].pacingDeficit,null);
});
test('a subscription with known headroom but unknown cycle is not starved by paced pools',()=>{
  const u=usage();u.pools[1].observation.windows[0].durationMinutes=null;
  const d=decide({usage:u,candidates:[...candidates].reverse()});assert.equal(d.pick.cli,'vibe');assert.equal(d.allocationMode,'rotation-unknown-cycle');
});
test('same subscription aliases debit one pool and pending holds survive reset',()=>{
  const p=policy(),lease={poolKey:p.pools[0].key,costs:{session:{unit:'percent',amount:91}}};
  assert.equal(decide({policy:p,leases:[lease]}).pick.cli,'vibe');
  assert.equal(decide({policy:p,leases:[lease],usage:usage([90,90],[0,0])}).pick.cli,'vibe');
});
test('changed reservation units block that pool instead of inventing headroom',()=>{
  const p=policy();assert.equal(decide({policy:p,leases:[{poolKey:p.pools[0].key,costs:{session:{unit:'tokens',amount:1}}}]}).pick.cli,'vibe');
});
test('another controller cannot silently change the shared pool rules while a hold exists',async t=>{
  const s=setup(t,80);await reserve(s,'existing');
  const raw=rawPolicy();raw.pools[0].windows[0].unit='tokens';const other=path.join(s.root,'other-policy.json');fs.writeFileSync(other,JSON.stringify(raw));
  await assert.rejects(quota.withQuotaAdmission({args:{...s.args,'quota-policy':other},cfg:s.cfg,cli:'codex',model:'a-model',role:'implement',id:'conflict'},async()=>{}),{code:'quota-deferred'});
  assert.equal(quota.readQuotaState(s.policy).leases.length,1);
});
test('policy rejects duplicate routes, API pools, unbound roles and incompatible units',()=>{
  for(const mutate of [p=>p.routes.push(p.routes[0]),p=>p.routes[0].binding='missing',p=>p.pools[0].windows[0].unit='currency',p=>p.stateRoot='']) {
    const raw=rawPolicy();mutate(raw);assert.throws(()=>quota.validateQuotaPolicy(raw,rawUsage,process.cwd()),{code:'bad-quota-policy'});
  }
});
test('disabled quota policy is read-only and does not launch collectors or create shared state',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'orch-quota-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const result=await quota.quotaSnapshot({policyFile:null});assert.equal(result.enabled,false);assert.equal(fs.readdirSync(root).length,0);
});

function setup(t,remaining=40,parent=os.tmpdir()) {
  const root=fs.realpathSync.native(fs.mkdtempSync(path.join(parent,'orch-quota-state-')));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const values=path.join(root,'value.json'),usageFile=path.join(root,'usage.json'),policyFile=path.join(root,'quota.json'),runRoot=path.join(root,'runs-state');
  fs.writeFileSync(values,JSON.stringify({remaining}));
  const u=structuredClone(rawUsage);u.pools.forEach(p=>p.collector.args=[path.resolve('test/fixtures/quota-helper.mjs'),values]);
  fs.writeFileSync(usageFile,JSON.stringify(u));fs.writeFileSync(policyFile,JSON.stringify(rawPolicy()));
  return {root,policyFile,runRoot,values,policy:quota.loadQuotaPolicy(policyFile),args:{'quota-policy':policyFile,capability:'coding',size:'S'},cfg:loadConfig(runRoot)};
}
/** @param {ReturnType<typeof setup>} s @param {string} id @param {(quota:any,mark:()=>void)=>Promise<any>} [launch] */
const reserve=(s,id,launch=async()=>{})=>quota.withQuotaAdmission({args:s.args,cfg:s.cfg,cli:'codex',model:'a-model',role:'implement',id},launch);

test('scoped quota limits managed harnesses and preserves ordinary OpenCode launches',async t=>{
  const s=setup(t,80);
  const raw=JSON.parse(fs.readFileSync(s.policyFile,'utf8'));
  raw.managedHarnesses=['codex','vibe'];
  fs.writeFileSync(s.policyFile,JSON.stringify(raw));
  const args={'quota-policy':s.policyFile};
  const local=await quota.withQuotaAdmission({args,cfg:s.cfg,cli:'opencode',model:'local-model',role:'implement',id:'local'},async q=>q);
  assert.equal(local,null);
  assert.equal(fs.existsSync(path.join(s.policy.stateRoot,'quota')),false);
  await assert.rejects(quota.withQuotaAdmission({args,cfg:s.cfg,cli:'codex',model:'a-model',role:'implement',id:'missing-size'},async()=>{}),{code:'bad-quota-selection'});
  await assert.rejects(quota.withQuotaAdmission({args:s.args,cfg:s.cfg,cli:'codex',model:'unbound',role:'implement',id:'unbound'},async()=>{}),{code:'quota-deferred'});
});

test('scoped policy can preserve an independently task-qualified unmanaged route',()=>{
  const raw=rawPolicy();
  raw.managedHarnesses=['codex','vibe'];
  const scoped=quota.validateQuotaPolicy(raw,rawUsage,process.cwd());
  const local=[{cli:'opencode',model:'local-model'}];
  assert.equal(decide({policy:scoped,candidates:local}).pick,null);
  assert.equal(decide({policy:scoped,candidates:local,allowUnmanaged:true}).pick?.cli,'opencode');
  raw.managedHarnesses=['codex'];
  assert.throws(()=>quota.validateQuotaPolicy(raw,rawUsage,process.cwd()),{code:'bad-quota-policy'});
});

test('owned quota fixture resolves a temporary-directory alias before protected storage',async t=>{
  const c=makeCase('quota-temp-alias');t.after(()=>c.cleanup());
  const target=path.join(c.base,'actual-temp'),alias=path.join(c.base,'temp-alias');fs.mkdirSync(target);fs.symlinkSync(target,alias,'junction');
  const s=setup(t,80,alias);assert.equal(s.root,fs.realpathSync.native(s.root));await reserve(s,'canonical-fixture');assert.equal(quota.readQuotaState(s.policy).leases.length,1);
});
test('durable holds serialize same-pool launches across controllers and allow a different subscription',async t=>{
  const s=setup(t,34);
  await reserve(s,'first');
  await reserve(s,'second');
  await quota.withQuotaAdmission({args:s.args,cfg:loadConfig(path.join(s.root,'other-controller')),cli:'vibe',model:'b-model',role:'implement',id:'other'},async()=>{});
  assert.deepEqual(quota.readQuotaState(s.policy).leases.map(l=>!!l.baseline),[false,false,true]);
});
test('overlapping jobs in one pool invalidate both measurement baselines',async t=>{
  const s=setup(t,80);
  await reserve(s,'first');await reserve(s,'second');
  assert.ok(quota.readQuotaState(s.policy).leases.every(l=>!l.baseline));
});
test('concurrent launches both record durable holds without speculative refusals',async t=>{
  const s=setup(t,34);await quota.quotaSnapshot({policyFile:s.policyFile,refresh:true});
  const child=id=>new Promise((resolve,reject)=>{
    const p=spawn(process.execPath,[path.resolve('test/fixtures/quota-contender.mjs'),s.policyFile,path.join(s.root,id),id],{windowsHide:true,shell:false,stdio:['ignore','pipe','pipe']});
    let out='',err='';p.stdout.on('data',d=>out+=d);p.stderr.on('data',d=>err+=d);p.on('error',reject);p.on('close',code=>resolve({code,out,err}));
  });
  const results=await Promise.all([child('one'),child('two')]);
  assert.deepEqual(results.map(r=>r.code).sort(),[0,0],JSON.stringify(results));
  assert.equal(quota.readQuotaState(s.policy).leases.length,2);
});
test('known pre-launch errors release the hold; an attempted or crashed launch remains reserved',async t=>{
  const s=setup(t,80);
  await assert.rejects(reserve(s,'pre',async()=>{throw new Error('preflight');}),/preflight/);
  assert.equal(quota.readQuotaState(s.policy).leases.length,0);
  await assert.rejects(reserve(s,'uncertain',async(q,mark)=>{assert.equal(q.estimates,true);mark();throw new Error('unknown spawn');}),/unknown spawn/);
  assert.equal(quota.readQuotaState(s.policy).leases.length,1);
});
async function completedRun(t) {
  const s=setup(t,80);await reserve(s,'done');
  const dir=path.join(s.cfg.runsDir,'done');fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,'run.json'),JSON.stringify({status:'completed',ended_at:iso(now)}));
  let state=quota.readQuotaState(s.policy),u=usage();

  const events=[{event:'spawned',at:iso(now-5000)},{event:'worker-exit',at:iso(now+1000),code:0},{event:'streams-closed',at:iso(now+1000)},{event:'keeper-exit',at:iso(now+1000),write_failures:0}];
  fs.writeFileSync(path.join(dir,'keeper.ndjson'),events.map(e=>JSON.stringify(e)).join('\n')+'\n');

  u.pools[0].observation.observedAt=iso(now+2000);

  const start=state.leases[0].baseline,window=u.pools[0].observation.windows[0];
  const record={status:'completed',model_actual:'a-model',model_verified:true,role:'implement',cli:'codex',quota:{reservation:'done',size:'S'}};
  const save=changes=>fs.writeFileSync(path.join(dir,'run.json'),JSON.stringify({...record,...changes}));
  save({});
  start.at=iso(now-6000);
  start.windows.session.reset=window.resetsAt;
  window.remaining=79.5;
  return {s,dir,state,u,window,start,save,record,events};
}

test('status alone and readings predating exit cannot release a hold',async t=>{
  const {s,state,u,dir}=await completedRun(t);
  u.pools[0].observation.observedAt=iso(now);
  assert.equal(quota.reconcileQuota(s.policy,state,u).leases.length,1);
  fs.writeFileSync(path.join(dir,'keeper.ndjson'),'');
  u.pools[0].observation.observedAt=iso(now+2000);
  assert.equal(quota.reconcileQuota(s.policy,state,u).leases.length,1);
});

test('model, role, reservation and size must match to learn',async t=>{
  const {s,state,u,save}=await completedRun(t);
  for(const change of [{status:'failed'},{model_actual:'fallback'},{model_verified:false},{role:'review'},{cli:'vibe'},{model_mismatch:true},{quota:{reservation:'other',size:'S'}},{quota:{reservation:'done',size:'M'}}]) {
    save(change);
    const skipped=quota.reconcileQuota(s.policy,state,u);
    assert.equal(skipped.samples.length,0);
    assert.equal(skipped.leases.length,0);
  }
});

test('frozen ending survives late verification, another launch and a collector outage',async t=>{
  const {s,state,u,window,save}=await completedRun(t);
  save({status:'running'});
  const waiting=quota.reconcileQuota(s.policy,state,u);
  assert.equal(waiting.leases.length,1);
  const statePath=path.join(s.policy.stateRoot,'quota','reservations.json');
  fs.writeFileSync(statePath,JSON.stringify(waiting));
  await reserve(s,'subsequent');
  const sequential=quota.readQuotaState(s.policy);
  assert.equal(sequential.leases.length,2);
  assert.ok(sequential.leases.every(l=>l.baseline));
  assert.equal(sequential.leases[0].ending.windows[0].remaining,79.5);
  assert.equal(quota.reconcileQuota(s.policy,state,u,now+600000).leases.length,0);
  save({});
  window.remaining=75;
  assert.equal(quota.reconcileQuota(s.policy,sequential,u).samples[0].after,79.5);
  const settled=quota.reconcileQuota(s.policy,waiting,{pools:[]});
  assert.equal(settled.leases.length,0);
  assert.equal(settled.samples[0].after,79.5);
});

test('failed exits, gaps, reset boundaries and increases cannot produce positive samples',async t=>{
  const {s,state,u,window,start,dir}=await completedRun(t);
  window.remaining=81;
  assert.equal(quota.reconcileQuota(s.policy,state,u).samples.length,0);
  window.remaining=80;
  assert.equal(quota.reconcileQuota(s.policy,state,u).samples[0].after,80);
  window.remaining=79.5;
  start.at=iso(now-606000);
  assert.equal(quota.reconcileQuota(s.policy,state,u).samples.length,0);
  start.at=iso(now-6000);
  const exitFile=path.join(dir,'keeper.ndjson');
  const original=fs.readFileSync(exitFile,'utf8');
  fs.writeFileSync(exitFile,original.replace('"code":0','"code":1'));
  const failed=quota.reconcileQuota(s.policy,state,u);
  assert.equal(failed.leases.length,0);
  assert.equal(failed.samples.length,0);
  fs.writeFileSync(exitFile,original);
  u.pools[0].observation.observedAt=iso(now+602000);
  assert.equal(quota.reconcileQuota(s.policy,state,u).samples.length,0);
  u.pools[0].observation.observedAt=iso(now+2000);
  start.windows.session.reset=iso(now+60000);
  assert.equal(quota.reconcileQuota(s.policy,state,u).samples.length,0);
  u.pools[0].observation.windows[0].freshness='reset-stale';assert.equal(quota.reconcileQuota(s.policy,state,u).leases.length,1);

});

test('qualified observations drive subsequent admission and stay isolated by account',async t=>{
  const {s,state,u}=await completedRun(t);
  const next=quota.reconcileQuota(s.policy,state,u);
  assert.equal(next.samples.length,1);
  assert.equal(next.samples[0].before-next.samples[0].after,0.5);
  assert.equal(next.samples[0].binding,'aworker');
  const file=path.join(s.policy.stateRoot,'quota','reservations.json');
  fs.writeFileSync(file,JSON.stringify({...next,samples:[...next.samples,...next.samples]}));
  const logs=[];
  await quota.cmdQuota({_ : [],json:true,refresh:true,'quota-policy':s.policyFile},{log:l=>logs.push(l)});
  const output=JSON.parse(logs[0]);
  assert.equal(output.accountDeltas.length,1);
  const [delta]=output.accountDeltas;
  assert.deepEqual([delta.forecast,delta.current.forecast,delta.current.sampleCount,delta.accountDelta],[null,0.63,1,0.5]);
  const snapshot=await quota.quotaSnapshot({policyFile:s.policyFile});
  const check=(opts={})=>decide({policy:snapshot.policy,measurements:snapshot.measurements,usage:usage([23,23]),...opts});
  const d=check(),learned=d.routes[0].windows[0];
  assert.equal(d.pick.cli,'codex');
  assert.equal(learned.forecast,0.63);
  assert.ok(!Object.hasOwn(learned,'configuredForecast'));
  assert.equal(learned.sampleCount,1);
  assert.equal(learned.forecastSource,'measured');
  assert.equal(d.routes[1].windows[0].forecastSource,'unknown');
  assert.equal(d.routes[1].windows[0].forecast,null);
  assert.equal(check({role:'reviewer'}).routes[0].windows[0].forecast,null);
  assert.equal(check({size:'M'}).routes[0].windows[0].forecast,null);
  const q=await reserve(s,'learned',async quota=>quota);
  assert.equal(q.windows[0].forecast,learned.forecast);
  assert.equal(quota.readQuotaState(s.policy).leases[0].costs.session.amount,learned.forecast);

  const samples=[20,1,1,1,1,1,1,2,10,0].map((delta,i)=>({...next.samples[0],id:'sample'+i,after:80-delta}));
  fs.writeFileSync(file,JSON.stringify({...next,samples}));
  const updated=await quota.quotaSnapshot({policyFile:s.policyFile});
  const estimate=check({policy:updated.policy,measurements:updated.measurements}).routes[0].windows[0];
  assert.equal(estimate.forecast,2.5);
  assert.equal(estimate.sampleCount,8);
  const other=updated.policy.routes.find(r=>r.binding==='aworker');
  other.poolKey='different-account';
  assert.equal(check({policy:updated.policy,measurements:updated.measurements}).routes[0].windows[0].forecast,null);
});
for(const trigger of ['admission','completion'])test(`${trigger} learns both review windows independently of worker costs`,async t=>{
  const s=setup(t),raw=rawPolicy();
  raw.pools[0].windows.push({...raw.pools[0].windows[0],id:'weekly'});
  for(const r of raw.routes.filter(r=>r.binding.startsWith('a')))Object.assign(r.costs,{weekly:r.costs.session});
  fs.writeFileSync(s.policyFile,JSON.stringify(raw));
  const reset=iso(clock()+3600000);
  const reading=(session,weekly)=>fs.writeFileSync(s.values,JSON.stringify({windows:
    [session,weekly].map((remaining,i)=>({id:i?'weekly':'session',kind:'quota',unit:'percent',
      used:100-remaining,remaining,limit:100,resetsAt:i?reset:null,durationMinutes:i?10080:300}))}));
  const review=id=>quota.withQuotaAdmission({args:{...s.args,size:'M'},cfg:s.cfg,cli:'codex',model:'a-model',role:'review',id},async q=>q);
  reading(31,31);
  const first=await review('review1');
  assert.deepEqual(first.windows.map(w=>w.forecast),[null,null]);
  const dir=path.join(s.cfg.runsDir,'review1');
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'run.json'),JSON.stringify({status:'completed',model_actual:'a-model',
    model_verified:true,role:'review',cli:'codex',quota:first}));
  const at=iso(clock());
  const events=['spawned','worker-exit','streams-closed','keeper-exit'].map(event=>({event,at,code:0,write_failures:0}));
  fs.writeFileSync(path.join(dir,'keeper.ndjson'),events.map(e=>JSON.stringify(e)).join('\n')+'\n');
  for(const file of fs.readdirSync(path.join(s.policy.stateRoot,'usage')).filter(f=>f.endsWith('.json'))) {
    const target=path.join(s.policy.stateRoot,'usage',file),cache=JSON.parse(fs.readFileSync(target,'utf8'));
    cache.lastAttemptAt=iso(clock()-120000);
    fs.writeFileSync(target,JSON.stringify(cache));
  }
  reading(26,30);
  if(trigger==='completion') {
    const [lease]=quota.readQuotaState(s.policy).leases;
    const request={file:s.policyFile,id:lease.id,createdAt:lease.createdAt,keeperPid:process.pid,keeperCreatedAt:null,monitored:true};
    const check=(changes={})=>new Promise((resolve,reject)=>{
      const child=spawn(process.execPath,[path.resolve('src/usage-completion.mjs'),JSON.stringify({...request,...changes})],
        {windowsHide:true,stdio:'ignore'});
      child.once('error',reject);
      child.once('exit',resolve);
    });
    assert.equal(await check({createdAt:iso(now)}),0);
    const keeper=path.join(dir,'keeper.ndjson');
    const good=fs.readFileSync(keeper,'utf8');
    for(const invalid of [good.replaceAll('"write_failures":0','"write_failures":1'),good.replace('streams-closed','streams-close-timeout'),good.replace('worker-exit','missing')]) {
      fs.writeFileSync(keeper,invalid);
      assert.equal(await check(),0);
      assert.equal(quota.readQuotaState(s.policy).leases.length,1);
    }
    fs.writeFileSync(keeper,good);
    // The collector should snapshot usage even before monitor verification.
    const record=path.join(dir,'run.json'),verified=fs.readFileSync(record,'utf8');
    fs.writeFileSync(record,JSON.stringify({status:'running'}));
    const collecting=check();
    try {
      await waitFor(()=>quota.readQuotaState(s.policy).leases[0]?.ending,
        {timeoutMs:5000,what:'ending quota captured before model verification'});
    } finally {
      fs.writeFileSync(record,verified);
      assert.equal(await collecting,0);
    }
    const completed=quota.readQuotaState(s.policy);
    assert.equal(completed.leases.length,0);
    assert.deepEqual(completed.samples.map(s=>s.before-s.after),[5,1]);
    assert.equal(await check(),0);
    assert.deepEqual(quota.readQuotaState(s.policy),completed);
  }
  const second=await review('review2');
  assert.deepEqual(second.windows.map(w=>w.forecast),[6.25,1.25]);
  const snap=await quota.quotaSnapshot({policyFile:s.policyFile});
  assert.deepEqual(snap.accountDeltas.map(d=>d.current.forecast),[6.25,1.25]);
  assert.deepEqual(snap.leases.map(l=>l.id),['review2']);
  const worker=decide({policy:snap.policy,measurements:snap.measurements,usage:snap.usage,size:'M'});
  assert.deepEqual(worker.routes[0].windows.map(w=>w.forecast),[null,null]);
});
test('corrupt shared state refuses admission and remains byte-identical',async t=>{
  const s=setup(t);const file=path.join(s.policy.stateRoot,'quota','reservations.json');fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,'{broken');
  await assert.rejects(reserve(s,'new'),{code:'quota-state-unsafe'});assert.equal(fs.readFileSync(file,'utf8'),'{broken');
});
test('quota CLI and MCP share cached warnings and do not mutate observations or holds',async t=>{
  const s=setup(t,0);await quota.quotaSnapshot({policyFile:s.policyFile,refresh:true});
  const files=fs.readdirSync(path.join(s.policy.stateRoot,'usage')).map(f=>path.join(s.policy.stateRoot,'usage',f));const before=files.map(f=>fs.readFileSync(f,'utf8'));
  const lines=[];const cli=await quota.cmdQuota({_ : [],json:true,'quota-policy':s.policyFile},{log:l=>lines.push(l)});
  const mcp=await callTool('quota',{'quota-policy':s.policyFile});assert.equal(mcp.isError,false);
  mcp.structuredContent.output.usage.checkedAt=cli.usage.checkedAt;assert.deepEqual(mcp.structuredContent.output,cli);
  assert.ok(cli.warnings.length);assert.deepEqual(files.map(f=>fs.readFileSync(f,'utf8')),before);
  assert.ok(!fs.existsSync(path.join(s.policy.stateRoot,'quota')));
});
test('pick retains roster permission/workload/reviewer eligibility before quota routing',async t=>{
  const s=setup(t,80);await quota.quotaSnapshot({policyFile:s.policyFile,refresh:true});
  const roster=path.join(s.root,'roster.json');fs.writeFileSync(roster,JSON.stringify({models:[{cli:'codex',model:'a-model',lane:'cloud',workloads:['implement','review'],family:'a',requires_permission:true},{cli:'vibe',model:'b-model',lane:'cloud',workloads:['implement','review'],family:'b'}]}));
  const r=await cmdPick(s.cfg,{...s.args,roster,workload:'implement',json:true},{log:()=>{}});
  assert.equal(r.pick.cli,'vibe');assert.ok(r.excluded.some(e=>e.why.includes('permission')));
  fs.mkdirSync(path.join(s.cfg.runsDir,'impl'),{recursive:true});fs.writeFileSync(path.join(s.cfg.runsDir,'impl','run.json'),JSON.stringify({id:'impl',model_requested:'b-model'}));
  const review=await cmdPick(s.cfg,{...s.args,roster,workload:'review','for-run':'impl',json:true},{log:()=>{}});assert.equal(review.pick,null);
  assert.match(review.reason,/no suited model/);
});
test('explicit qualified unmetered local routes stay usable when subscription telemetry fails',()=>{
  const p=policy();p.localRoutes=[{cli:'opencode',model:'local-model',role:'worker',capability:'coding'}];
  const u=usage();u.pools.forEach(p=>p.error={code:'collector-exit'});
  const d=decide({policy:p,usage:u,candidates:[...candidates,{cli:'opencode',model:'local-model'}]});assert.equal(d.pick.cli,'opencode');assert.equal(d.pick.pool,null);
  assert.equal(decide({usage:u,candidates:[{cli:'opencode',model:'local-model'}]}).pick,null,'unqualified locals are not a silent downgrade');
});
test('unmetered route declarations cannot bypass subscription accounting for a cloud adapter',()=>{
  const p=rawPolicy();p.localRoutes=[{cli:'codex',model:'a-model',role:'worker',capability:'coding'}];assert.throws(()=>quota.validateQuotaPolicy(p,rawUsage,process.cwd()),{code:'bad-quota-policy'});
});
test('explicit local admission does not contact collectors or depend on a corrupt cloud store',async t=>{
  const s=setup(t),p=rawPolicy();p.localRoutes=[{cli:'opencode',model:'local-model',role:'worker',capability:'coding'}];fs.writeFileSync(s.policyFile,JSON.stringify(p));
  fs.unlinkSync(s.values);const file=path.join(s.policy.stateRoot,'quota','reservations.json');fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,'{broken');
  const result=await quota.withQuotaAdmission({args:s.args,cfg:s.cfg,cli:'opencode',model:'local-model',role:'implement',id:'local'},async q=>q);
  assert.equal(result.billing,'local');assert.equal(result.reserved,false);assert.ok(!fs.existsSync(path.join(s.policy.stateRoot,'usage')));assert.equal(fs.readFileSync(file,'utf8'),'{broken');
  const snapshot=await quota.quotaSnapshot({policyFile:s.policyFile});assert.equal(snapshot.stateError,'quota-state-unsafe');
  const d=decide({policy:snapshot.policy,usage:snapshot.usage,leases:snapshot.leases,stateError:snapshot.stateError,candidates:[...candidates,{cli:'opencode',model:'local-model'}]});assert.equal(d.pick.cli,'opencode');
});
test('direct quota refusal occurs before adapter config, run records or worker launch',async t=>{
  const s=setup(t,0),dir=path.join(s.root,'target'),handoff=path.join(s.root,'handoff.md');fs.mkdirSync(dir);fs.writeFileSync(handoff,'Implement this small task.');
  await assert.rejects(cmdRun({_ : [],...s.args,'state-root':s.runRoot,cli:'codex',model:'a-model',dir,handoff,json:true},{log:()=>{}}),{code:'quota-deferred'});
  assert.deepEqual(fs.readdirSync(dir),[]);assert.deepEqual(fs.readdirSync(s.cfg.runsDir),[]);
});
for(const monitored of [true,false])test('completion refreshes only the charged subscription after cooldown, monitored='+monitored,async t=>{
  const c=makeCase('quota-admitted-'+monitored);t.after(()=>c.cleanup());
  const s=setup(t,1),raw=JSON.parse(fs.readFileSync(path.join(s.root,'usage.json'),'utf8'));
  fs.writeFileSync(s.policyFile,JSON.stringify({...rawPolicy(),forecastMode:'advisory'}));
  raw.minRefreshSeconds=10;
  raw.bindings.find(b=>b.id==='aworker').harness='fake';fs.writeFileSync(path.join(s.root,'usage.json'),JSON.stringify(raw));s.policy=quota.loadQuotaPolicy(s.policyFile);
  const run=await orch(['run',...(monitored?[]:['--no-monitor']),'--cli','fake','--model','a-model','--dir',c.work,'--handoff',c.handoffPath,'--no-window','--quota-policy',s.policyFile,'--capability','coding','--size','S',...(monitored?['--json']:[])],c.env);
  assert.equal(run.code,0,run.stderr);
  const r=monitored?JSON.parse(run.stdout):JSON.parse(fs.readFileSync(path.join(c.stateRoot,'runs',run.stdout.match(/job (\S+)/)[1],'run.json'),'utf8'));
  assert.match(r.quota.warnings.join(' '),/Launch allowed/);
  if(!monitored)for(const warning of r.quota.warnings)assert.equal(run.stdout.split('  WARNING: '+warning).length,2);
  assert.equal(r.quota.pool,'a');assert.equal(r.quota.estimates,true);
  const rec=JSON.parse(fs.readFileSync(path.join(c.stateRoot,'runs',r.id,'run.json'),'utf8'));assert.deepEqual(rec.quota,r.quota);
  const cached=i=>JSON.parse(fs.readFileSync(path.join(s.policy.stateRoot,'usage',s.policy.pools[i].key+'.json'),'utf8'));
  const before=cached(0),other=cached(1);
  fs.writeFileSync(s.values,JSON.stringify({remaining:79}));
  if(monitored)await waitForStatus(c.stateRoot,r.id,['completed','failed'],{timeoutMs:30000});
  await waitFor(()=>!quota.readQuotaState(s.policy).leases.length,{timeoutMs:30000,what:'automatic quota reconciliation'});
  assert.equal(cached(0).observation.windows[0].remaining,79);
  assert.ok(Date.parse(cached(0).lastAttemptAt)-Date.parse(before.lastAttemptAt)>=10000);
  assert.deepEqual(cached(1),other);
  assert.equal(quota.readQuotaState(s.policy).samples.length,0);
});
test('quota-deferred reviewer preserves its decision and never creates a review worktree',async t=>{
  const c=makeCase('quota-review-deferred');t.after(()=>c.cleanup());const s=setup(t,0);
  const raw=JSON.parse(fs.readFileSync(path.join(s.root,'usage.json'),'utf8'));raw.bindings.find(b=>b.id==='areviewer').harness='fake';fs.writeFileSync(path.join(s.root,'usage.json'),JSON.stringify(raw));
  const repo=path.join(c.base,'repo'),head=makeRepo(repo,{'a.txt':'fixture\n'});
  const impl=craftFinishedRun(c.stateRoot,{dir:repo,baseline:head,allow:['a.txt'],extra:{model_requested:'b-model',model_canonical:'b-model',size:'S'}});
  const result=await orch(['review','--run',impl,'--ref',head,'--reviewer','fake','--model','a-model','--prompt',c.handoffPath,'--by','codex','--review-root',path.join(c.base,'reviews'),'--no-window','--quota-policy',s.policyFile,'--capability','coding','--size','S','--json'],c.env);
  assert.ok(result.stdout,result.stderr);const r=JSON.parse(result.stdout);assert.equal(r.run_id,null);assert.match(r.launch_error,/deferred: fake\/a-model: .*quota exhausted/);assert.equal(r.worktree_removed,true);assert.ok(!fs.existsSync(r.worktree));
  assert.equal(r.containment,'clean');assert.equal(r.worktree_created,false);assert.ok(!fs.existsSync(path.dirname(r.worktree)));
  assert.equal(r.evidence.source_check,'quota refused before launch');
  const file=path.join(c.stateRoot,'reviews',r.id+'.json');
  assert.equal(JSON.parse(fs.readFileSync(file,'utf8')).worktree_removed,true);
  for(const change of [{run_id:impl},{status:'running'},{continuation_ids:[impl]},{latest_run_id:impl},{admission:'launch-error'}]) {
    fs.writeFileSync(file,JSON.stringify({...r,finished_at:null,status:'not-launched',worktree_created:false,...change}));
    const inspected=await cmdReview({finish:r.id,'state-root':c.stateRoot,by:'codex',json:true},{...console,log:()=>{}},{inspectOnly:true});
    assert.equal(inspected.containment,'unknown');
    assert.ok(inspected.unknown.includes('no source snapshot was taken before the launch'));
  }
});

test('learned forecasts have no static floor or ceiling and isolate harness and capability',()=>{
  const route=policy().routes.find(r=>r.binding==='aworker');
  const estimate=(values,unit='percent',candidate=route)=>{
    const key=quota.seriesKey(route,'S','session',unit);
    return quota.forecastFor({[key]:values},candidate,'S',{id:'session',unit}).forecast;
  };
  assert.equal(estimate([0.01]),0.02);
  assert.equal(estimate([]),null);
  assert.equal(estimate([90]),112.5);
  assert.equal(estimate([12,3,5,4,6]),7.5);
  assert.equal(estimate([0.01,0.01,0.01]),0.02);
  const key=quota.seriesKey(route,'S','session','percent');
  assert.equal(quota.forecastFor({[key]:[0.5,0.5,0.5]},route,'S',{id:'session',unit:'percent'},'advisory').forecast,0.63);
  assert.equal(estimate([3.1234567],'credits'),3.904321);
  for(const unit of ['requests','tokens','seconds'])assert.equal(estimate([3],unit),4);
  for(const change of [{cli:'vibe'},{capability:'other'},{binding:'other'}])
    assert.equal(estimate([3],'percent',{...route,...change}),null);
});

test('retention rejects invalid and expired samples, preserves quiet routes and never evicts leases',()=>{
  const p=policy();
  function history(binding) {
    const route=p.routes.find(r=>r.binding===binding);
    return Array.from({length:13},(_,i)=>({id:binding+i,binding,size:'S',window:'session',unit:'percent',
      series:quota.seriesKey(route,'S','session','percent'),forecast:10,before:80,after:i<11?79:80,
      from:iso(now-5000),to:iso(now+i)}));
  }
  const a=history('aworker'),b=history('bworker');
  const bad=[{unit:'credits'},{series:'wrong'},{size:'X'},{after:100},{id:'bad id'},{forecast:0},
    {from:iso(now+100)},{from:iso(now-32*86400000),to:iso(now-31*86400000)}];
  const samples=[...bad.map((change,i)=>({...a[0],id:'bad'+i,...change})),...a,...b];
  const kept=quota.reconcileQuota(p,{leases:[],samples},{pools:[]}).samples;
  assert.deepEqual(kept.filter(s=>s.binding==='aworker'),[...a.slice(3,11),a[12]]);
  assert.equal(kept.length,18);
  const leases=[{padding:'x'.repeat(261300)}];
  const trimmed=quota.retainSamples(p,{leases,samples:[b[0],...a]});
  assert.deepEqual(trimmed.map(s=>s.id),['bworker0','aworker9','aworker10']);
  assert.ok(trimmed.some(s=>s.binding==='aworker'));
  assert.ok(trimmed.every(s=>s.before>s.after));
  assert.ok(Buffer.byteLength(JSON.stringify({leases,samples:trimmed}))<=quota.MAX_STATE_BYTES);
});

test('overlap during preflight only releases the failed reservation; route changes conflict',async t=>{
  const s=setup(t,80);
  await assert.rejects(reserve(s,'first',async()=>{
    await reserve(s,'second');
    throw Error('preflight failed');
  }),/preflight failed/);
  const leases=quota.readQuotaState(s.policy).leases;
  assert.deepEqual(leases.map(l=>l.id),['second']);
  assert.equal(leases[0].baseline,undefined);
  const raw=rawPolicy();
  raw.routes[0].capability='changed';
  fs.writeFileSync(s.policyFile,JSON.stringify(raw));
  await assert.rejects(reserve(s,'third'),/contract changed/);
});

test('a changed account cannot trigger completion reads or retire the original hold',async t=>{
  const s=setup(t,80);
  await reserve(s,'original');
  const configFile=s.policy.usageConfig,raw=JSON.parse(fs.readFileSync(configFile,'utf8'));
  raw.pools[0].collector.accountFingerprint='c'.repeat(64);
  fs.writeFileSync(configFile,JSON.stringify(raw));
  for(const pool of ['a','missing'])await assert.rejects(getUsage({configFile,stateRoot:s.policy.stateRoot,
    pool,refresh:true,expectedPoolKey:s.policy.pools[0].key}),{code:'bad-usage-selection'});
  await assert.rejects(quota.reconcileCachedQuota(s.policy),{code:'bad-usage-selection'});
  await assert.rejects(quota.reconcileCachedQuota(s.policy,'a'),{code:'bad-usage-selection'});
  assert.equal(quota.readQuotaState(s.policy).leases.length,1);
});

test('completion retries busy, stale, failed, repeated cooldown, lock contention and incomplete reconciliation',async()=>{
  let time=now,attempts=0,remaining=true;
  const fresh={freshness:'fresh',observation:{bindingVerified:true,observedAt:iso(now)}};
  const cooldown=()=>({refreshState:'cooldown',nextRefreshAt:iso(time+10000)});
  const reads=[()=>({refreshState:'refresh-busy'}),cooldown,()=>({error:true}),cooldown,()=>({freshness:'stale'}),()=>fresh,()=>fresh,()=>fresh];
  const options={completed:now,pending:()=>remaining,clock:()=>time,pause:async ms=>{time+=ms;},
    read:async()=>reads.shift()(),reconcile:async()=>{
      if(++attempts===1)throw Object.assign(Error('busy'),{code:'resource-locked'});
      if(attempts===3)remaining=false;
    }};
  await collectUntil(options);
  assert.equal(remaining,false);
  assert.equal(reads.length,0);
  remaining=true;
  for(const nextRefreshAt of ['invalid',iso(time+3600001)]) {
    const before=time;
    await collectUntil({...options,read:async()=>({refreshState:'cooldown',nextRefreshAt})});
    assert.equal(time,before);
  }
  await collectUntil({...options,read:async()=>({error:true})});
  assert.ok(time<=now+600000&&time>=now+585000);
});

test('reservation byte limit applies to the exact file written and read back',async t=>{
  const s=setup(t,80);
  const file=path.join(s.policy.stateRoot,'quota','reservations.json');
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const leases=Array.from({length:200},(_,i)=>({
    id:'active'+i,poolKey:'0'.repeat(64),contract:'1'.repeat(64),createdAt:iso(now),
    runRoot:s.runRoot,costs:{session:{unit:'percent',amount:1}}
  }));
  const state={version:1,leases,samples:[]};
  const extra=Math.floor((quota.MAX_STATE_BYTES-1024-Buffer.byteLength(JSON.stringify(state)))/leases.length);
  for(const l of leases)l.runRoot+='x'.repeat(extra);
  fs.writeFileSync(file,JSON.stringify(state));
  await reserve(s,'next');
  const bytes=fs.statSync(file).size;
  assert.ok(bytes<=quota.MAX_STATE_BYTES,'published '+bytes+' bytes');
  assert.equal(quota.readQuotaState(s.policy).leases.length,201);
});

test('failed preflight restores the still-active prior baseline',async t=>{
  const s=setup(t,80);
  await reserve(s,'first');
  const original=quota.readQuotaState(s.policy).leases;
  await assert.rejects(reserve(s,'refused',async()=>{throw Error('preflight');}),/preflight/);
  assert.deepEqual(quota.readQuotaState(s.policy).leases,original);
});

test('pick uses the first measured cost even below the former floor',async t=>{
  const {s,state,u}=await completedRun(t);
  fs.writeFileSync(path.join(s.policy.stateRoot,'quota','reservations.json'),JSON.stringify(quota.reconcileQuota(s.policy,state,u)));
  const roster=path.join(s.root,'roster.json');
  fs.writeFileSync(roster,JSON.stringify({models:[{cli:'codex',model:'a-model',lane:'cloud',workloads:['implement'],family:'a'}]}));
  fs.writeFileSync(s.values,JSON.stringify({remaining:23}));
  for(const file of fs.readdirSync(path.join(s.policy.stateRoot,'usage')).filter(f=>f.endsWith('.json'))) {
    const target=path.join(s.policy.stateRoot,'usage',file),cache=JSON.parse(fs.readFileSync(target,'utf8'));
    cache.lastAttemptAt=iso(clock()-120000);
    fs.writeFileSync(target,JSON.stringify(cache));
  }
  const result=await cmdPick(s.cfg,{...s.args,roster,workload:'implement',refresh:true,json:true},{log:()=>{}});
  assert.equal(result.pick.cli,'codex');
  const [w]=result.quota.routes[0].windows;
  assert.deepEqual([w.forecast,w.forecastSource,w.remaining],[0.63,'measured',23]);
});

test('corrupt run record releases a verified completed hold without learning',async t=>{
  const {s,state,u,dir}=await completedRun(t);
  fs.writeFileSync(path.join(dir,'run.json'),'{');
  const next=quota.reconcileQuota(s.policy,state,u);
  assert.deepEqual([next.leases.length,next.samples.length],[0,0]);
});

test('archived-only run supports verified quota settlement',async t=>{
  const {s,state,u,record,events}=await completedRun(t),id='retired';
  state.leases[0].id=id;
  const data={record:{...record,id,quota:{...record.quota,reservation:id}},facts:keeperFacts(events.map(e=>JSON.stringify(e))),
    quiescent:true,transcripts:{},source_files:{},control_files:{}};
  const entry={version:1,id,kind:'run',state_root:s.cfg.stateRoot,state_identity:stamp(s.cfg.stateRoot),
    original:{path:path.join(s.cfg.runsDir,id)},data,sha256:digest(JSON.stringify(data))};
  const journal={version:1,id,kind:'run',state:'complete',directory_state:'removed',files:{},controls:{},archive_sha256:digest(JSON.stringify(entry))};
  for(const [area,doc] of Object.entries({archive:entry,retired:journal})) {
    const file=evidencePath(s.cfg,area,'run',id);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,JSON.stringify(doc));
  }
  const result=quota.reconcileQuota(s.policy,state,u);
  assert.equal(result.leases.length,0);
  assert.equal(result.samples[0].id,id);
});

test('discrete advisory amounts are exact above six digits',()=>{
  const p=policy(),u=usage();
  p.pools[0].windows[0].unit='tokens';
  const route=p.routes.find(r=>r.binding==='aworker');
  const measurements={[quota.seriesKey(route,'S','session','tokens')]:[1000000]};
  Object.assign(u.pools[0].observation.windows[0],{unit:'tokens',remaining:1234566,limit:2000000});
  assert.match(quota.withQuotaCaller(null,()=>decide({policy:p,usage:u,measurements})).routes[0].warnings.join(' '),/1234566 tokens reported remaining.*2500000 tokens estimated total/);
});

test('quota warns about retained holds after account rotation and prolonged missing evidence',async t=>{
  const s=setup(t,80);
  await reserve(s,'oldjob');
  const aged=await quota.quotaSnapshot({policyFile:s.policyFile,now:clock()+86400000});
  assert.match(aged.warnings.join(' '),/oldjob.*awaiting completion/);
  const file=s.policy.usageConfig,raw=JSON.parse(fs.readFileSync(file,'utf8'));
  raw.pools[0].collector.accountFingerprint='c'.repeat(64);
  fs.writeFileSync(file,JSON.stringify(raw));
  const rotated=await quota.quotaSnapshot({policyFile:s.policyFile});
  assert.match(rotated.warnings.join(' '),/oldjob.*account no longer/);
  assert.equal(rotated.leases.length,1);
});

test('helper stops on protected or cleanup-pending caches',async()=>{
  for(const refreshState of ['cache-protected','cleanup-pending']) {
    let calls=0;
    await collectUntil({completed:now,clock:()=>now,pending:()=>true,read:async()=>{calls++;return {refreshState};},
      pause:async()=>assert.fail('unexpected retry'),reconcile:async()=>assert.fail('unexpected release')});
    assert.equal(calls,1);
  }
});

test('helper retries transient process failure and rechecks evidence on keeper disappearance',async t=>{
  const {state,dir,events}=await completedRun(t);
  const [lease]=state.leases,keeper=path.join(dir,'keeper.ndjson');
  for(const verdict of ['gone','mismatch'])for(const finalExit of [false,true]) {
    fs.writeFileSync(keeper,'');
    let time=now,attempts=0;
    const request={id:lease.id,createdAt:iso(now),keeperPid:process.pid,keeperCreatedAt:null};
    const end=await waitForCompletion(lease,request,()=>true,{
      clock:()=>time,pause:async ms=>{time+=ms;},
      processTable:async()=>{if(++attempts===1)throw Error('temporary');return [];},
      identity:()=>{if(finalExit)fs.writeFileSync(keeper,events.map(e=>JSON.stringify(e)).join('\n')+'\n');return {verdict};}
    });
    assert.equal(attempts,2);
    assert.equal(end,finalExit?now+1000:undefined);
  }
});

test('measured reserves exceed retired limits and apply only to the protected roles',()=>{
  const p=policy();
  const measurements=Object.fromEntries(p.routes.map(r=>[quota.seriesKey(r,'S','session','percent'),[16]]));
  const check=(role,purpose)=>quota.withQuotaCaller('codex',()=>decide({policy:p,role,purpose,measurements,usage:usage([0.1,0])}));
  for(const [role,purpose,expected] of [['worker','normal',60],['worker','retry',40],['reviewer','normal',40],['reviewer','retry',20]]) {
    const d=check(role,purpose);
    assert.equal(d.pick.cli,'codex');
    assert.equal(d.routes[0].windows[0].reserve,expected);
  }
});

test('a third overlapping launch prevents restoring a contaminated baseline',async t=>{
  const s=setup(t,99);
  await reserve(s,'prior');
  await assert.rejects(reserve(s,'middle',async()=>{
    await reserve(s,'last');
    throw Error('preflight');
  }),/preflight/);
  const {leases}=quota.readQuotaState(s.policy);
  assert.deepEqual(leases.map(l=>l.id),['prior','last']);
  assert.ok(leases.every(l=>!l.baseline));
});

test('advisory forecasts rank risk but positive balances survive estimated shortfalls',()=>{
  const raw={...rawPolicy(),forecastMode:'advisory'};
  const p=quota.validateQuotaPolicy(raw,rawUsage,process.cwd());
  const choose=(balances,opts={})=>decide({policy:p,measurements:history(p,12),usage:usage(balances),...opts});
  const d=choose([8.71,31]);
  assert.equal(d.pick.cli,'vibe');
  assert.equal(d.routes[0].eligible,true);
  assert.match(d.routes[0].warnings.join(' '),/8.71% reported remaining.*Launch allowed/);
  assert.equal(choose([1,8]).pick.cli,'vibe');
  const held={poolKey:p.pools[0].key,costs:{session:{unit:'percent',amount:90}}};
  const tight=choose([0.01,0],{leases:[held]});
  assert.equal(tight.pick.cli,'codex');
  assert.match(tight.reason,/90% held/);
  assert.equal(choose([0,0]).pick,null);
  assert.equal(choose([1,1],{capability:'unqualified'}).pick,null);
  assert.equal(choose([1,1],{stateError:'quota-state-unsafe'}).pick,null);
  const u=usage([1,1]);
  u.pools[0].observation.bindingVerified=false;
  u.pools[1].observation.windows[0].freshness='stale';
  assert.equal(decide({policy:p,usage:u}).pick,null);
  assert.ok(decide({usage:usage([8.71,1])}).pick);
});

test('advisory never bypasses a second exhausted or unreadable window',()=>{
  const raw={...rawPolicy(),forecastMode:'advisory'};
  raw.pools[0].windows.push({...raw.pools[0].windows[0],id:'week'});
  for(const r of raw.routes.filter(r=>r.binding.startsWith('a')))Object.assign(r.costs,{week:r.costs.session});
  const p=quota.validateQuotaPolicy(raw,rawUsage,process.cwd());
  for(const remaining of [-1,0,null,0.1]) {
    const u=usage([5,0]);
    const windows=u.pools[0].observation.windows;
    windows.push({...windows[0],id:'week',remaining});
    assert.equal(!!decide({policy:p,usage:u}).pick,remaining===0.1);
  }
});

test('advisory direct launches keep the requested route even when estimated holds exceed quota',async t=>{
  const {s,state,u}=await completedRun(t);
  u.pools[0].observation.windows[0].remaining=1;
  fs.writeFileSync(path.join(s.policy.stateRoot,'quota','reservations.json'),JSON.stringify(quota.reconcileQuota(s.policy,state,u)));
  await reserve(s,'earlier');
  const booked=await reserve(s,'requested',async q=>q);
  assert.equal(booked.pool,'a');
  assert.equal(booked.forecastMode,'advisory');
  assert.equal(booked.windows[0].held,98.75);
  assert.ok(booked.warnings.some(w=>w.includes('Launch allowed')));
  assert.equal(quota.readQuotaState(s.policy).leases.length,2);
});

test('a measured controller reserve is independent of legacy cost tables',()=>{
  const raw=rawPolicy();
  Object.assign(raw.pools[0],{capReservesAtForecast:true});
  raw.routes.find(r=>r.binding==='aworker').costs.session.S=1;
  raw.routes.find(r=>r.binding==='acontroller').costs.session.S=4;
  const p=quota.validateQuotaPolicy(raw,rawUsage,process.cwd());
  const route=p.routes.find(r=>r.binding==='acontroller');
  const measurements={[quota.seriesKey(route,'S','session','percent')]:[3.2]};
  const reserve=()=>decide({policy:p,measurements}).routes[0].windows[0].reserve;
  assert.equal(quota.withQuotaCaller('codex',reserve),4);
  assert.equal(quota.withQuotaCaller('vibe',reserve),0);
  assert.equal(quota.withQuotaCaller(null,reserve),0);
});

test('default forecasts allow positive balances without an unmeasured controller reserve',()=>{
  const raw=rawPolicy();
  Reflect.deleteProperty(raw,'forecastMode');
  for(const pool of raw.pools)Reflect.deleteProperty(pool,'capReservesAtForecast');
  for(const r of raw.routes)r.costs.session.S=1;
  const d=decide({policy:quota.validateQuotaPolicy(raw,rawUsage,process.cwd()),usage:usage([0.1,0.1]),role:'reviewer'});
  assert.equal(d.forecastMode,'advisory');
  assert.equal(d.pick.cli,'codex');
  assert.deepEqual(d.routes.map(r=>r.windows[0].reserve),[0,0]);
  const r=policy().routes[0],key=quota.seriesKey(r,'S','session','percent');
  const f=values=>quota.forecastFor({[key]:values},r,'S',{id:'session',unit:'percent'},'advisory');
  assert.equal(f([8,0.01,0.01,0.01,0.01]).forecast,2);
  assert.equal(f([4,1,3,5,9,2]).forecast,6.25);
  assert.equal(f([4,1,3,5,9,2]).sampleCount,6);
});

test('risk compares fractions in the tightest window, independent of absolute deficit',()=>{
  const p=policy(),u=usage([12.5,57]);
  p.forecastMode='advisory';
  for(const pool of p.pools)pool.windows.push({...pool.windows[0],id:'week'});
  const measurements=history(p,10,['session','week']);
  for(const pool of u.pools)pool.observation.windows.push({...pool.observation.windows[0],id:'week'});
  const leases=[{poolKey:p.pools[1].key,costs:{session:{unit:'percent',amount:70},week:{unit:'percent',amount:70}}}];
  const choose=()=>quota.withQuotaCaller(null,()=>decide({policy:p,usage:u,leases,measurements}));
  assert.deepEqual(choose().routes.map(r=>r.forecastRisk),[0.5,0.4]);
  assert.equal(choose().pick.cli,'vibe');
  u.pools[0].observation.windows[0].remaining=99;
  assert.equal(choose().pick.cli,'vibe');
});

test('nested preflight rollbacks restore the uncontaminated baseline',async t=>{
  const s=setup(t,99);
  await reserve(s,'prior');
  await assert.rejects(reserve(s,'middle',()=>reserve(s,'last',async()=>{throw Error('preflight');})),/preflight/);
  const {leases}=quota.readQuotaState(s.policy);
  assert.equal(leases.length,1);
  assert.equal(leases[0].baseline.windows.session.remaining,99);
});

test('model-specific disjoint windows keep both baselines on the same subscription',async t=>{
  const s=setup(t,99),raw=rawPolicy();
  const usageFile=path.join(s.root,'usage.json');
  const config=JSON.parse(fs.readFileSync(usageFile,'utf8'));
  config.bindings.find(b=>b.id==='areviewer').model='other';
  fs.writeFileSync(usageFile,JSON.stringify(config));
  const w=raw.pools[0].windows[0];
  Object.assign(w,{models:['a-model']});
  raw.pools[0].windows.push({...w,id:'week',models:['other']});
  const r=raw.routes.find(r=>r.binding==='areviewer');
  Object.assign(r,{costs:{week:r.costs.session}});
  fs.writeFileSync(s.policyFile,JSON.stringify(raw));
  fs.writeFileSync(s.values,JSON.stringify({windows:raw.pools[0].windows.map(({id,models})=>({id,models,kind:'quota',unit:'percent',used:1,remaining:99,limit:100}))}));
  await reserve(s,'worker');
  await quota.withQuotaAdmission({args:s.args,cfg:s.cfg,cli:'codex',model:'other',role:'review',id:'reviewer'},async()=>{});
  assert.deepEqual(quota.readQuotaState(s.policy).leases.map(l=>Object.keys(l.baseline.windows)),[['session'],['week']]);
});

test('helper failure is visible and evidence timeout expires only the hold',async t=>{
  const s=setup(t,99);
  await reserve(s,'lost');
  const [lease]=quota.readQuotaState(s.policy).leases;
  await quota.markHelperFailed(s.policy,lease);
  const snap=await quota.quotaSnapshot({policyFile:s.policyFile});
  assert.match(snap.warnings.join(' '),/lost.*automatic quota check failed/);
  const end=Date.parse(lease.createdAt)+quota.HOLD_TIMEOUT_MS;
  const settle=at=>quota.reconcileQuota(s.policy,{leases:snap.leases},{pools:[]},at);
  assert.equal(settle(end-1).leases.length,1);
  assert.deepEqual(settle(end),{leases:[],samples:[]});
});

test('retired policy switches never invalidate holds or reinstate enforced limits',async t=>{
  const s=setup(t,99);
  await reserve(s,'first');
  for(const change of [p=>p.forecastMode='advisory',p=>p.routes[0].costs.session.M++,p=>p.pools[0].windows[0].controller=99]) {
    const raw=rawPolicy();change(raw);
    fs.writeFileSync(s.policyFile,JSON.stringify(raw));
    const q=await reserve(s,'next'+quota.readQuotaState(s.policy).leases.length,async q=>q);
    assert.equal(q.forecastMode,'advisory');
    assert.equal(q.windows[0].reserve,0);
  }
});

test('helper checks keeper identity even if evidence cannot be read',async t=>{
  const {state,dir}=await completedRun(t);
  fs.unlinkSync(path.join(dir,'keeper.ndjson'));
  let time=now,checked=false;
  await waitForCompletion(state.leases[0],{id:state.leases[0].id,createdAt:iso(now),keeperPid:1},()=>true,{
    clock:()=>time,pause:async ms=>{time+=ms;},processTable:async()=>[],identity:()=>{checked=true;return {verdict:'gone'};}
  });
  assert.ok(checked&&time-now<65000);
});

test('final cooldown crossing the deadline still reconciles a readable hold',async()=>{
  let time=now+quota.MAX_GAP_MS-100,pending=true;
  await collectUntil({completed:now,pending:()=>pending,clock:()=>time,pause:async ms=>{time+=ms;},
    read:async()=>time<now+quota.MAX_GAP_MS?{refreshState:'cooldown',nextRefreshAt:iso(time+90)}:
      {freshness:'fresh',observation:{bindingVerified:true,observedAt:iso(time)}},
    reconcile:async()=>{pending=false;}});
  assert.equal(pending,false);
});

test('a first review reports missing cost history without blocking launch',async t=>{
  const c=makeCase('quota-review-warning');t.after(()=>c.cleanup());
  const s=setup(t,1);
  const raw=JSON.parse(fs.readFileSync(s.policy.usageConfig,'utf8'));
  raw.bindings.find(b=>b.id==='areviewer').harness='fake';
  fs.writeFileSync(s.policy.usageConfig,JSON.stringify(raw));
  fs.writeFileSync(s.policyFile,JSON.stringify({...rawPolicy(),forecastMode:'advisory'}));
  const repo=path.join(c.base,'repo'),head=makeRepo(repo,{'a.txt':'fixture\n'});
  const impl=craftFinishedRun(c.stateRoot,{dir:repo,baseline:head,allow:['a.txt'],extra:{model_requested:'b-model',model_canonical:'b-model',size:'S'}});
  const result=await orch(['review','--run',impl,'--ref',head,'--reviewer','fake','--model','a-model','--prompt',c.handoffPath,'--by','codex','--review-root',path.join(c.base,'reviews'),'--no-window','--quota-policy',s.policyFile,'--capability','coding','--size','S','--json'],c.env);
  assert.ok(result.stdout,result.stderr);
  const receipt=JSON.parse(result.stdout);
  assert.ok(receipt.run_id,receipt.launch_error);
  assert.equal(receipt.warnings.filter(w=>w.includes('no measured cost yet')).length,1);
});

test('outer preflight can fail before the nested one without losing the original baseline',async t=>{
  const s=setup(t,99);
  await reserve(s,'prior');
  let release=()=>{},started,last;
  const ready=new Promise(resolve=>{started=resolve;});
  const gate=new Promise(resolve=>{release=()=>resolve(true);});
  await assert.rejects(reserve(s,'middle',async()=>{
    last=reserve(s,'last',async()=>{started();await gate;throw Error('last');});
    await ready;
    throw Error('middle');
  }),/middle/);
  assert.ok(!quota.readQuotaState(s.policy).leases[0].baseline);
  release();
  await assert.rejects(last,/last/);
  assert.equal(quota.readQuotaState(s.policy).leases[0].baseline.windows.session.remaining,99);
});

test('shell detection ignores unsupported and conflicting session markers',()=>{
  assert.equal(quota.shellCaller({CODEX_THREAD_ID:'session'}),'codex');
  assert.equal(quota.shellCaller({CLAUDECODE:'1'}),'claude');
  assert.equal(quota.shellCaller({CLAUDECODE:'1',CODEX_SESSION_ID:'session'}),null);
  assert.equal(quota.shellCaller({USER:'codex'}),null);
});

test('controller reserve needs an unambiguous binding and matching measured usage',()=>{
  const p=policy(),u=structuredClone(usage());
  const worker=p.routes.find(r=>r.binding==='aworker');
  const measurements={[quota.seriesKey(worker,'S','session','percent')]:[0.4]};
  const amounts=(name,size='S')=>quota.withQuotaCaller(name,()=>decide({policy:p,usage:u,measurements,size}).routes.map(r=>r.windows[0].controllerReserve));
  assert.deepEqual(amounts('codex'),[0.5,0]);
  assert.deepEqual(amounts('codex','M'),[0,0]);
  assert.deepEqual(amounts('unknown'),[0,0]);
  assert.deepEqual(amounts('vibe'),[0,0]);
  u.bindings.push({...u.bindings[0],pool:'b'});
  assert.deepEqual(amounts('codex'),[0,0]);
  u.bindings=u.bindings.filter(b=>b.role!=='controller');
  assert.deepEqual(amounts('codex'),[0.5,0]);
  u.bindings.push({...rawUsage.bindings[0],model:'different'});
  assert.deepEqual(amounts('codex'),[0,0]);
});

test('concurrent MCP requests use their own client identity and share one quota contract',async t=>{
  const {s,state,u}=await completedRun(t);
  const settled=quota.reconcileQuota(s.policy,state,u);
  fs.writeFileSync(path.join(s.policy.stateRoot,'quota','reservations.json'),JSON.stringify(settled));
  const roster=path.join(s.root,'roster.json');
  fs.writeFileSync(roster,JSON.stringify({models:[{cli:'codex',model:'a-model',lane:'cloud',workloads:['implement'],family:'a'}]}));
  const ctx={stateRoot:s.runRoot,legacyVersion:null};
  await handleMessage({jsonrpc:'2.0',id:1,method:'initialize',params:{clientInfo:{name:'codex-mcp-client'}}},ctx);
  const pick=async name=>{
    const meta=name===null?{}:{_meta:{'io.modelcontextprotocol/protocolVersion':'2026-07-28','io.modelcontextprotocol/clientInfo':{name}}};
    const reply=await handleMessage({jsonrpc:'2.0',id:2,method:'tools/call',params:{...meta,name:'pick',arguments:{...s.args,roster,workload:'implement'}}},ctx);
    return reply.result.structuredContent.output.quota.routes[0].windows[0].controllerReserve;
  };
  assert.deepEqual(await Promise.all([pick(null),pick('vibe'),pick('codex'),pick('other')]),[0.63,0,0.63,0]);
  const first=await quota.withQuotaCaller('codex',()=>reserve(s,'first',async q=>q));
  const second=await quota.withQuotaCaller('vibe',()=>reserve(s,'second',async q=>q));
  assert.equal(first.windows[0].controllerReserve,0.63);
  assert.equal(second.windows[0].controllerReserve,0);
});

test('original unmeasured holds remain tracked without pricing or blocking new runs',async t=>{
  const s=setup(t,1);
  const pool=s.policy.pools[0];
  const contract=createHash('sha256').update(JSON.stringify([[['session','percent',5,10,5,[]]],[]])).digest('hex');
  const legacy={id:'legacy',poolKey:pool.key,contract,runRoot:s.runRoot,createdAt:iso(now),costs:{session:{unit:'percent',amount:12}}};
  const file=path.join(s.policy.stateRoot,'quota','reservations.json');
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,JSON.stringify({version:1,leases:[legacy]}));
  const snap=await quota.quotaSnapshot({policyFile:s.policyFile,refresh:true});
  assert.equal(snap.leases[0].costs.session.amount,null);
  const booked=await reserve(s,'new',async q=>q);
  assert.equal(booked.windows[0].held,0);
  assert.equal(booked.windows[0].forecast,null);
  assert.deepEqual(quota.readQuotaState(s.policy).leases[0],legacy);
  const changed={...legacy,contract:'1'.repeat(64)};
  assert.match(decide({policy:s.policy,leases:[changed]}).routes[0].reasons[0],/contract changed/);
});
