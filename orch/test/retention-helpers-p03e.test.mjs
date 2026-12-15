// Disposable fixtures only: helper reconciliation never kills or rewrites a run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { makeCase } from './helpers.mjs';
import { loadConfig } from '../src/config.mjs';
import { cmdMaintain, quiescent } from '../src/retention.mjs';
import { reconcileHelpers } from '../src/helper-reconciliation.mjs';
import { dependentRunBlock } from '../src/resources.mjs';
import { readArchived } from '../src/archive.mjs';
import { ownChildCreationTime } from '../src/procs.mjs';
import { once } from 'node:events';
import { DARWIN_FIXTURE_SCOPE, darwinFixtureSnapshot } from './fixtures/darwin-process-fixture.mjs';

const old='2026-01-01T00:00:00.000Z',pid=424242,boot='00000000-0000-4000-8000-000000000001';
const recordedBirth=process.platform==='linux'?'linux:'+boot+':123:100':process.platform==='darwin'?DARWIN_FIXTURE_SCOPE+':100':old;
const reusedMode=process.platform==='win32'?'mismatch':'gone';
function fixture(t,name){
  const c=makeCase(name,{config:{retention:{mode:'manual',successDays:0,otherDays:0,maxMs:10000,metadata:{enabled:true,successDays:0,otherDays:0}}}});t.after(()=>c.cleanup());
  const id='20260101-000000-abc123',dir=path.join(c.stateRoot,'runs',id);fs.mkdirSync(dir,{recursive:true});
  const rec={id,cli:'fake',lane:'cloud',status:'completed',exit_code:0,created_at:old,ended_at:old,dir:c.work,helper_audit:{state:'observed',checked_at:old},escaped_helpers:[{pid,created_at:recordedBirth,ancestry:'verified',state:'alive',name:'fixture-helper'}]};
  fs.writeFileSync(path.join(dir,'run.json'),JSON.stringify(rec));
  for(const [file,text] of Object.entries({'stdout.log':'fixture final answer\n','stderr.log':'','prompt.txt':'fixture handoff','events.monitor.ndjson':'{}\n','keeper.ndjson':[{event:'worker-exit',at:old,code:0},{event:'streams-closed',at:old},{event:'keeper-exit',at:old,write_failures:0}].map(v=>JSON.stringify(v)).join('\n')+'\n'}))fs.writeFileSync(path.join(dir,file),text);
  fs.writeFileSync(path.join(c.stateRoot,'ledger.jsonl'),JSON.stringify({run_id:id,disposition:'blocked',recorded_at:old})+'\n');
  return {c,id,dir,rec,cfg:loadConfig(c.stateRoot),resource:{id:'fixture-resource',path:c.work}};
}
function processFixture(t){
  const original=cp.execFile,state={mode:'gone',queries:[],unexpected:[]};
  if(process.platform==='linux'){
    const read=fs.promises.readFile.bind(fs.promises),link=fs.promises.readlink.bind(fs.promises);
    fs.promises.readlink=async(file,...args)=>String(file)==='/proc/self/ns/pid'?'pid:[123]':link(file,...args);
    fs.promises.readFile=async(file,...args)=>{
      if(String(file)==='/proc/sys/kernel/random/boot_id')return boot;
      if(String(file)!=='/proc/'+pid+'/stat')return read(file,...args);
      state.queries.push(String(file));
      if(state.mode==='gone'||state.mode==='unknown')throw Object.assign(Error('fixture procfs result'),{code:state.mode==='gone'?'ENOENT':'EACCES'});
      const ticks=state.mode==='missing-birth'?'':state.mode==='invalid-birth'?'broken':state.mode==='padded-birth'?'0100':state.mode==='mismatch'?'200':'100';
      return (state.mode==='invalid-pid'?'broken':pid)+' (fixture-helper) '+['S','1','1','1',...Array(15).fill('0'),ticks].join(' ');
    };
    t.after(()=>{fs.promises.readFile=read;fs.promises.readlink=link;});return state;
  }
  cp.execFile=/** @type {any} */((exe,args,opts,cb)=>{
    if(process.platform==='darwin'&&String(exe).endsWith('/darwin-processes')){
      state.queries.push('darwin:'+args[0]);const child=/** @type {any} */(new EventEmitter());child.kill=()=>true;
      setImmediate(()=>{cb(state.mode==='unknown'?new Error('fixture unavailable'):null,darwinFixtureSnapshot(state.mode),'');child.emit('close',0);});return child;
    }
    if(exe!=='powershell.exe'||!String(args.at(-1)).includes('Get-CimInstance Win32_Process')){state.unexpected.push(exe);return original(exe,args,opts,cb);}
    state.queries.push(String(args.at(-1)));const child=/** @type {any} */(new EventEmitter());child.kill=()=>true;
    setImmediate(()=>{const rows=state.mode==='gone'?[]:[{ProcessId:state.mode==='invalid-pid'?'broken':pid,ParentProcessId:1,CreationDate:state.mode==='mismatch'?'2026-06-01T00:00:00.000Z':state.mode==='missing-birth'?null:state.mode==='invalid-birth'?'broken':state.mode==='padded-birth'?'ms:0'+Date.parse(old):old,Name:'fixture-helper'}];cb(state.mode==='unknown'?new Error('fixture unavailable'):null,state.mode==='unknown'?'':JSON.stringify(rows),'');child.emit('close',0);});return child;
  });syncBuiltinESMExports();t.after(()=>{cp.execFile=original;syncBuiltinESMExports();});return state;
}
const maintain=(f,args)=>cmdMaintain(f.cfg,args,{log(){}});
async function enroll(f){return maintain(f,{enroll:f.id,by:'fixture-owner',reason:'disposable fixture'});}

for(const mode of [...new Set(['gone',reusedMode])])test(`P03e: ${mode} helper incarnation permits quiescence without rewriting original audit`,async t=>{
  const f=fixture(t,'p03e-'+mode),state=processFixture(t);state.mode=mode;const before=fs.readFileSync(path.join(f.dir,'run.json'));
  assert.equal(await quiescent(f.cfg,f.rec,Date.now()+4000),null);assert.ok(state.queries.length);assert.match(state.queries[0],process.platform==='linux'?new RegExp('424242/stat$'):process.platform==='darwin'?/darwin:424242/:/ProcessId=424242/);assert.deepEqual(state.unexpected,[]);assert.deepEqual(fs.readFileSync(path.join(f.dir,'run.json')),before);assert.equal(f.rec.escaped_helpers[0].state,'alive');
});
for(const mode of ['match','unknown','missing-birth','invalid-birth','invalid-pid'])test(`P03e: ${mode} helper protects transcripts and worktree cleanup`,async t=>{
  const f=fixture(t,'p03e-protect-'+mode),state=processFixture(t);state.mode=mode;
  assert.match(await quiescent(f.cfg,f.rec,Date.now()+4000),/helper.*live|helper.*uncertain/i);
  assert.match(await dependentRunBlock(f.cfg,f.resource),/helper/i);assert.deepEqual(state.unexpected,[]);assert.ok(fs.existsSync(path.join(f.dir,'stdout.log')));
});
test('P03e: a native-clock mismatch is a confirmed reuse on Linux (boot-relative ticks) but stays protected on macOS', { skip: process.platform === 'win32' },async t=>{
  const f=fixture(t,'p03e-helper-mismatch-protected'),state=processFixture(t);state.mode='mismatch';
  if (process.platform === 'linux') assert.equal(await quiescent(f.cfg,f.rec,Date.now()+4000),null,'different ticks within one boot and pid namespace prove reuse');
  else assert.match(await quiescent(f.cfg,f.rec,Date.now()+4000),/helper.*live|helper.*uncertain/i,'a darwin wall-clock mismatch without a clear margin stays protected');
});
test('P03e: unknown historical ancestry and malformed identities never become disposable from an empty table',async t=>{
  const f=fixture(t,'p03e-uncertain'),state=processFixture(t);
  const cases=[{helper_audit:{state:'unknown'}},{helper_audit:null},{helper_audit:undefined},{helper_audit:{state:'not-applicable'}},{escaped_helpers:null},{escaped_helpers:[null]},{escaped_helpers:[{...f.rec.escaped_helpers[0],pid:-1}]},{escaped_helpers:[{...f.rec.escaped_helpers[0],pid:'424242'}]},{escaped_helpers:[{...f.rec.escaped_helpers[0],created_at:null}]},{escaped_helpers:[{...f.rec.escaped_helpers[0],created_at:'not-a-date'}]},{escaped_helpers:[{...f.rec.escaped_helpers[0],ancestry:'unknown'}]},{escaped_helpers:Array.from({length:61},()=>f.rec.escaped_helpers[0])}];
  for(const change of cases){const rec={...f.rec,...change};fs.writeFileSync(path.join(f.dir,'run.json'),JSON.stringify(rec));assert.match(await quiescent(f.cfg,rec,Date.now()+4000),/helper/i,JSON.stringify(change));assert.match(await dependentRunBlock(f.cfg,f.resource),/helper/i,JSON.stringify(change));}
  assert.equal(state.queries.length,0,'incomplete historical proof must not be upgraded by a later process query');
});
test('P03e: spent maintenance budget defers helper reads',async t=>{
  const f=fixture(t,'p03e-budget'),state=processFixture(t);assert.match(await quiescent(f.cfg,f.rec,Date.now()-1),/time budget/);assert.equal(state.queries.length,0);
});
test('P03e: padded epoch strings cannot fabricate PID reuse',async t=>{
  const f=fixture(t,'p03e-padded'),state=processFixture(t);
  for(const variant of ['recorded','current']){
    const rec={...f.rec,escaped_helpers:[{...f.rec.escaped_helpers[0],created_at:variant==='recorded'?'ms:0'+Date.parse(old):recordedBirth}]};state.mode=variant==='current'?'padded-birth':'match';fs.writeFileSync(path.join(f.dir,'run.json'),JSON.stringify(rec));
    assert.match(await quiescent(f.cfg,rec,Date.now()+4000),/helper/i);assert.match(await dependentRunBlock(f.cfg,f.resource),/helper/i);
  }
});
test('P03e: legacy runs without helper candidates remain compatible',async t=>{
  const f=fixture(t,'p03e-legacy');delete f.rec.helper_audit;delete f.rec.escaped_helpers;fs.writeFileSync(path.join(f.dir,'run.json'),JSON.stringify(f.rec));processFixture(t);
  assert.equal(await quiescent(f.cfg,f.rec,Date.now()+4000),null);assert.equal(await dependentRunBlock(f.cfg,f.resource),null);
});
test('P03e: preview is read-only and apply freshly protects a helper that is live or uncertain',async t=>{
  const f=fixture(t,'p03e-preview'),state=processFixture(t);await enroll(f);
  const before=fs.readFileSync(path.join(f.dir,'run.json')),names=fs.readdirSync(f.c.stateRoot,{recursive:true}).sort();
  const preview=await maintain(f,{'dry-run':true,run:f.id});assert.equal(preview.runs[0].state,'eligible');assert.equal(preview.runs[0].helper_reconciliation.state,'quiescent');assert.equal(preview.runs[0].helper_reconciliation.identities[0].verdict,'gone');assert.deepEqual(fs.readdirSync(f.c.stateRoot,{recursive:true}).sort(),names);
  for(const mode of ['match','unknown']){state.mode=mode;const result=await maintain(f,{apply:true,run:f.id});assert.equal(result.runs[0].state,'protected');assert.ok(fs.existsSync(path.join(f.dir,'stdout.log')));}
  state.mode=reusedMode;const result=await maintain(f,{apply:true,run:f.id});assert.equal(result.runs[0].state,'collected');const receipt=JSON.parse(fs.readFileSync(path.join(f.c.stateRoot,'retention','receipts',f.id+'.json'),'utf8'));assert.deepEqual(receipt.snapshot.run,f.rec);assert.deepEqual(fs.readFileSync(path.join(f.dir,'run.json')),before);
});
test('P03e: metadata retirement preserves historical helper audit and separate current reconciliation',async t=>{
  const f=fixture(t,'p03e-archive'),state=processFixture(t);state.mode=reusedMode;await enroll(f);assert.equal((await maintain(f,{apply:true,run:f.id})).runs[0].state,'collected');
  await maintain(f,{kind:'metadata',enroll:f.id,by:'fixture-owner',reason:'disposable fixture'});assert.equal((await maintain(f,{kind:'metadata',apply:true,run:f.id})).runs[0].state,'collected');
  const archived=readArchived(f.cfg,'run',f.id);assert.deepEqual(archived.record.escaped_helpers,f.rec.escaped_helpers);assert.deepEqual(archived.record.helper_audit,f.rec.helper_audit);assert.equal(archived.helper_reconciliation.state,'quiescent');assert.equal(archived.helper_reconciliation.identities[0].verdict,reusedMode==='mismatch'?'mismatch':'gone');
  assert.equal(await dependentRunBlock(f.cfg,f.resource),null);state.mode='match';assert.match(await dependentRunBlock(f.cfg,f.resource),/helper/i);state.mode='unknown';assert.match(await dependentRunBlock(f.cfg,f.resource),/helper/i);
});
test('P03e: partial metadata retirement rechecks helpers after archive publication and on recovery',async t=>{
  const f=fixture(t,'p03e-recovery'),state=processFixture(t);await enroll(f);await maintain(f,{apply:true,run:f.id});await maintain(f,{kind:'metadata',enroll:f.id,by:'fixture-owner',reason:'disposable fixture'});
  const original=fs.linkSync,archive=path.join(f.c.stateRoot,'retention','archive','run',f.id+'.json');fs.linkSync=(a,b)=>{original(a,b);if(b===archive)state.mode='match';};
  let first;try{first=await maintain(f,{kind:'metadata',apply:true,run:f.id});}finally{fs.linkSync=original;}
  assert.equal(first.runs[0].state,'pending');assert.match(first.runs[0].reason,/helper/i);assert.ok(fs.existsSync(path.join(f.dir,'run.json')));
  state.mode='unknown';assert.equal((await maintain(f,{kind:'metadata',apply:true,run:f.id})).runs[0].state,'protected');assert.ok(fs.existsSync(path.join(f.dir,'run.json')));
  state.mode='gone';assert.equal((await maintain(f,{kind:'metadata',apply:true,run:f.id})).runs[0].state,'collected');assert.equal(fs.existsSync(f.dir),false);
});
test('P03e: transcript collection rechecks helpers between exact unlinks',async t=>{
  const f=fixture(t,'p03e-transcript-recovery'),state=processFixture(t);await enroll(f);const original=fs.unlinkSync;
  fs.unlinkSync=file=>{original(file);if(file===path.join(f.dir,'stdout.log'))state.mode='match';};
  let first;try{first=await maintain(f,{apply:true,run:f.id});}finally{fs.unlinkSync=original;}
  assert.equal(first.runs[0].state,'pending');assert.match(first.runs[0].reason,/helper/i);assert.ok(fs.existsSync(path.join(f.dir,'stderr.log')));assert.ok(fs.existsSync(path.join(f.dir,'prompt.txt')));
  state.mode='gone';assert.equal((await maintain(f,{apply:true,run:f.id})).runs[0].state,'collected');
});
test('P03e: an owned real helper stays protected until its exit is actually readable, with original bytes preserved',{timeout:30000},async t=>{
  const f=fixture(t,'p03e-native'),child=cp.spawn(process.execPath,['-e',"process.on('message',()=>process.exit(0));"],{stdio:['ignore','ignore','ignore','ipc'],windowsHide:true});
  t.after(()=>{if(child.connected)child.send('stop');});const closed=once(child,'close'),birth=await ownChildCreationTime(child.pid,{deadlineMs:5000});assert.ok(birth,'own helper birth is required');
  f.rec.escaped_helpers[0]={...f.rec.escaped_helpers[0],pid:child.pid,created_at:birth};fs.writeFileSync(path.join(f.dir,'run.json'),JSON.stringify(f.rec));const before=fs.readFileSync(path.join(f.dir,'run.json'));
  assert.match(await quiescent(f.cfg,f.rec,Date.now()+4000),/helper.*live|helper.*uncertain/);assert.match(await dependentRunBlock(f.cfg,f.resource),/helper/);
  child.send('stop');await closed;
  // An exited helper is disposable only when the bounded OS query can establish it.
  // Record the real transport result: cold CIM startup may exceed its one-second cap.
  const queries=[],original=cp.execFile,originalRead=fs.promises.readFile.bind(fs.promises);
  if(process.platform==='linux')fs.promises.readFile=async(file,...args)=>{
    if(String(file)!=='/proc/'+child.pid+'/stat')return originalRead(file,...args);
    try{const raw=await originalRead(file,...args);queries.push({unreadable:!String(raw).includes(')'),pidPresent:true});return raw;}
    catch(error){queries.push({unreadable:!['ENOENT','ESRCH'].includes(error.code),pidPresent:false});throw error;}
  };
  cp.execFile=/** @type {any} */((exe,args,opts,cb)=>original(exe,args,opts,(error,stdout,stderr)=>{
    if(process.platform==='darwin'&&String(exe).endsWith('/darwin-processes')&&args[0]===String(child.pid)){
      let rows;try{rows=JSON.parse(String(stdout)).rows;}catch{/* best effort */}
      queries.push({unreadable:!!error||!Array.isArray(rows),pidPresent:Array.isArray(rows)&&rows.some(row=>row.pid===child.pid)});
    }
    if(exe==='powershell.exe'&&String(args.at(-1)).includes(`ProcessId=${child.pid}`)){
      let rows;try{rows=JSON.parse(String(stdout||'null'));}catch{rows=undefined;}
      if(rows&&!Array.isArray(rows))rows=[rows];
      queries.push({unreadable:!!error&&!String(stdout||'').trim()||rows===undefined,pidPresent:Array.isArray(rows)&&rows.some(row=>Number(row.ProcessId)===child.pid)});
    }
    cb(error,stdout,stderr);
  }));syncBuiltinESMExports();
  t.after(()=>{cp.execFile=original;fs.promises.readFile=originalRead;syncBuiltinESMExports();});
  const result=await quiescent(f.cfg,f.rec,Date.now()+4000);
  assert.ok(queries.length,'the real helper query must execute');
  if(result===null)assert.ok(queries.some(q=>!q.unreadable&&!q.pidPresent),'quiescence requires an actual readable absent PID');
  else{
    assert.match(result,/helper.*uncertain|time budget/);
    assert.ok(queries.some(q=>q.unreadable||q.pidPresent),'protection after exit requires actual unresolved query evidence');
  }
  assert.deepEqual(fs.readFileSync(path.join(f.dir,'run.json')),before);
});
test('P03e: a run with no worktree id on either side never blocks an unrelated resource',async t=>{
  const f=fixture(t,'p03e-null-scope'),outside=fs.mkdtempSync(path.join(os.tmpdir(),'p03e-unrelated-'));
  t.after(()=>fs.rmSync(outside,{recursive:true,force:true}));
  fs.writeFileSync(path.join(f.dir,'run.json'),JSON.stringify({...f.rec,status:'running',scope:{worktree_id:null}}));
  assert.equal(await dependentRunBlock(f.cfg,{id:null,path:outside}),null);
  fs.writeFileSync(path.join(f.dir,'run.json'),JSON.stringify({...f.rec,status:'running',scope:{worktree_id:'wt-x'}}));
  assert.match(await dependentRunBlock(f.cfg,{id:'wt-x',path:outside}),/active or starting/);
});
test('P03e: a monitor holder created well after the recorded monitor is a confirmed reuse and never blocks', { skip: process.platform !== 'win32' },async t=>{
  const f=fixture(t,'p03e-monitor-reuse'),state=processFixture(t);state.mode='mismatch';
  fs.writeFileSync(path.join(f.dir,'spawned.json'),JSON.stringify({monitor_pid:pid,monitor_created_at:'ms:'+(Date.parse('2026-06-01T00:00:00.000Z')-60000)}));
  assert.equal(await dependentRunBlock(f.cfg,{id:null,path:f.c.work}),null);assert.ok(state.queries.length);
});
test('P03e: a monitor holder created only a second earlier stays an uncertain mismatch and blocks', { skip: process.platform !== 'win32' },async t=>{
  const f=fixture(t,'p03e-monitor-uncertain'),state=processFixture(t);state.mode='mismatch';
  fs.writeFileSync(path.join(f.dir,'spawned.json'),JSON.stringify({monitor_pid:pid,monitor_created_at:'ms:'+(Date.parse('2026-06-01T00:00:00.000Z')-1000)}));
  assert.match(await dependentRunBlock(f.cfg,{id:null,path:f.c.work}),/still live or uncertain/);
});
test('P03e: retention quiescence treats a monitor holder created well after the recorded monitor as confirmed reuse', { skip: process.platform !== 'win32' },async t=>{
  const f=fixture(t,'p03e-retention-monitor-reuse'),state=processFixture(t);state.mode='mismatch';
  fs.writeFileSync(path.join(f.dir,'spawned.json'),JSON.stringify({monitor_pid:pid,monitor_created_at:'ms:'+(Date.parse('2026-06-01T00:00:00.000Z')-60000)}));
  assert.equal(await quiescent(f.cfg,f.rec,Date.now()+4000),null);assert.ok(state.queries.length);
});
test('P03e: retention quiescence keeps a monitor holder created only a second earlier an uncertain mismatch', { skip: process.platform !== 'win32' },async t=>{
  const f=fixture(t,'p03e-retention-monitor-uncertain'),state=processFixture(t);state.mode='mismatch';
  fs.writeFileSync(path.join(f.dir,'spawned.json'),JSON.stringify({monitor_pid:pid,monitor_created_at:'ms:'+(Date.parse('2026-06-01T00:00:00.000Z')-1000)}));
  assert.match(await quiescent(f.cfg,f.rec,Date.now()+4000),/monitor or keeper process live or uncertain/);assert.ok(state.queries.length);
});
test('P03e: retention quiescence treats a keeper holder created well after the recorded keeper as confirmed reuse', { skip: process.platform !== 'win32' },async t=>{
  const f=fixture(t,'p03e-retention-keeper-reuse'),state=processFixture(t);state.mode='mismatch';
  fs.writeFileSync(path.join(f.dir,'keeper.ndjson'),[{event:'worker-exit',at:old,code:0},{event:'streams-closed',at:old}].map(v=>JSON.stringify(v)).join('\n')+'\n');
  fs.writeFileSync(path.join(f.dir,'spawned.json'),JSON.stringify({keeper_pid:pid,keeper_created_at:'ms:'+(Date.parse('2026-06-01T00:00:00.000Z')-60000)}));
  assert.equal(await quiescent(f.cfg,f.rec,Date.now()+4000),null);assert.ok(state.queries.length);
});
test('P03e: retention quiescence keeps a keeper holder created only a second earlier an uncertain mismatch', { skip: process.platform !== 'win32' },async t=>{
  const f=fixture(t,'p03e-retention-keeper-uncertain'),state=processFixture(t);state.mode='mismatch';
  fs.writeFileSync(path.join(f.dir,'keeper.ndjson'),[{event:'worker-exit',at:old,code:0},{event:'streams-closed',at:old}].map(v=>JSON.stringify(v)).join('\n')+'\n');
  fs.writeFileSync(path.join(f.dir,'spawned.json'),JSON.stringify({keeper_pid:pid,keeper_created_at:'ms:'+(Date.parse('2026-06-01T00:00:00.000Z')-1000)}));
  assert.match(await quiescent(f.cfg,f.rec,Date.now()+4000),/monitor or keeper process live or uncertain/);assert.ok(state.queries.length);
});
test('P03e: a stale monitor.alive with no created_at is retired once its pid is held by a later process', { skip: process.platform !== 'win32' },async t=>{
  const f=fixture(t,'p03e-monitor-alive-reuse'),state=processFixture(t);state.mode='mismatch';
  const holderMs=Date.parse('2026-06-01T00:00:00.000Z'),alive=path.join(f.dir,'monitor.alive');
  fs.writeFileSync(alive,JSON.stringify({pid,at:'2026-05-31T00:00:00.000Z'}));
  fs.utimesSync(alive,new Date(holderMs-3600000),new Date(holderMs-3600000));
  assert.equal(await quiescent(f.cfg,f.rec,Date.now()+4000),null);assert.ok(state.queries.length);
});
test('P03e: a stale monitor.alive whose pid holder predates the file stays live or uncertain', { skip: process.platform !== 'win32' },async t=>{
  const f=fixture(t,'p03e-monitor-alive-uncertain'),state=processFixture(t);state.mode='mismatch';
  const holderMs=Date.parse('2026-06-01T00:00:00.000Z'),alive=path.join(f.dir,'monitor.alive');
  fs.writeFileSync(alive,JSON.stringify({pid,at:'2026-05-31T00:00:00.000Z'}));
  fs.utimesSync(alive,new Date(holderMs+3600000),new Date(holderMs+3600000));
  assert.match(await quiescent(f.cfg,f.rec,Date.now()+4000),/monitor or keeper process live or uncertain/);assert.ok(state.queries.length);
});
test('P03e: a monitor.alive holder born after the file but before the run ended stays live or uncertain', { skip: process.platform !== 'win32' },async t=>{
  const f=fixture(t,'p03e-monitor-alive-clockstep'),state=processFixture(t);state.mode='mismatch';
  const holderMs=Date.parse('2026-06-01T00:00:00.000Z'),alive=path.join(f.dir,'monitor.alive');
  fs.writeFileSync(alive,JSON.stringify({pid,at:'2026-05-31T00:00:00.000Z'}));
  fs.utimesSync(alive,new Date(holderMs-3600000),new Date(holderMs-3600000));
  const rec={...f.rec,ended_at:new Date(holderMs+3600000).toISOString()};
  assert.match(await quiescent(f.cfg,rec,Date.now()+4000),/monitor or keeper process live or uncertain/);assert.ok(state.queries.length);
});
test('P03e: a spawned monitor with no recorded creation time is gone once its pid is held by a later-born process', { skip: process.platform !== 'win32' },async t=>{
  const f=fixture(t,'p03e-spawned-monitor-reuse'),state=processFixture(t);state.mode='mismatch';
  const holderMs=Date.parse('2026-06-01T00:00:00.000Z'),spawned=path.join(f.dir,'spawned.json');
  fs.writeFileSync(spawned,JSON.stringify({monitor_pid:pid,monitor_created_at:null}));
  fs.utimesSync(spawned,new Date(holderMs-3600000),new Date(holderMs-3600000));
  assert.equal(await dependentRunBlock(f.cfg,f.resource),null);assert.ok(state.queries.length);
  assert.equal(await quiescent(f.cfg,f.rec,Date.now()+4000),null);
});
test('P03e: a spawned monitor whose pid holder predates the run end stays live or uncertain', { skip: process.platform !== 'win32' },async t=>{
  const f=fixture(t,'p03e-spawned-monitor-clockstep'),state=processFixture(t);state.mode='mismatch';
  const holderMs=Date.parse('2026-06-01T00:00:00.000Z'),spawned=path.join(f.dir,'spawned.json');
  fs.writeFileSync(spawned,JSON.stringify({monitor_pid:pid,monitor_created_at:null}));
  fs.utimesSync(spawned,new Date(holderMs-3600000),new Date(holderMs-3600000));
  const rec={...f.rec,ended_at:new Date(holderMs+3600000).toISOString()};
  fs.writeFileSync(path.join(f.dir,'run.json'),JSON.stringify(rec));
  assert.match(await dependentRunBlock(f.cfg,f.resource),/still live or uncertain/);
  assert.match(await quiescent(f.cfg,rec,Date.now()+4000),/monitor or keeper process live or uncertain/);
});
test('P03e: a live replacement monitor in monitor.alive still blocks even when the spawned monitor pid was recycled', { skip: process.platform !== 'win32' },async t=>{
  const f=fixture(t,'p03e-replacement-monitor-live'),state=processFixture(t);state.mode='mismatch';
  const holderMs=Date.parse('2026-06-01T00:00:00.000Z'),spawned=path.join(f.dir,'spawned.json'),alive=path.join(f.dir,'monitor.alive');
  fs.writeFileSync(spawned,JSON.stringify({monitor_pid:pid,monitor_created_at:null}));
  fs.utimesSync(spawned,new Date(holderMs-3600000),new Date(holderMs-3600000));
  fs.writeFileSync(alive,JSON.stringify({pid,at:old,created_at:'ms:'+holderMs}));
  assert.match(await dependentRunBlock(f.cfg,f.resource),/still live or uncertain/);assert.ok(state.queries.length);
});
test('P03e: a recycled helper pid stays protected until the wall-clock reuse is confirmed', { skip: process.platform !== 'win32' },async t=>{
  const f=fixture(t,'p03e-helper-recycle'),state=processFixture(t);state.mode='mismatch';
  const holderMs=Date.parse('2026-06-01T00:00:00.000Z');
  const near={...f.rec,escaped_helpers:[{...f.rec.escaped_helpers[0],created_at:'ms:'+(holderMs-1000)}]};
  assert.equal((await reconcileHelpers(near,Date.now()+4000)).state,'protected');
  const far={...f.rec,escaped_helpers:[{...f.rec.escaped_helpers[0],created_at:'ms:'+(holderMs-10000)}]};
  const result=await reconcileHelpers(far,Date.now()+4000);
  assert.equal(result.state,'quiescent');assert.equal(result.identities[0].gone,true);
});
test('P03e: a worktree id dependency needs the same non-null id on both sides',async t=>{
  const f=fixture(t,'p03e-id-sides'),outside=fs.mkdtempSync(path.join(os.tmpdir(),'p03e-idsides-'));
  t.after(()=>fs.rmSync(outside,{recursive:true,force:true}));
  fs.writeFileSync(path.join(f.dir,'run.json'),JSON.stringify({...f.rec,status:'running',scope:{worktree_id:null}}));
  assert.equal(await dependentRunBlock(f.cfg,{id:'wt-other',path:outside}),null);
  fs.writeFileSync(path.join(f.dir,'run.json'),JSON.stringify({...f.rec,status:'running',scope:{worktree_id:'wt-x'}}));
  assert.equal(await dependentRunBlock(f.cfg,{id:null,path:outside}),null);
});
