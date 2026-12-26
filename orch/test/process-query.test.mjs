import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readProcessTable,verifyIdentity} from '../src/procs.mjs';
import fs from 'node:fs';
import vm from 'node:vm';
import {execFile,spawn} from 'node:child_process';

// Exercise the keeper's real narrow function without executing its admission loop.
const keeperSource=fs.readFileSync(new URL('../src/keeper.mjs',import.meta.url),'utf8');
const captureSource=keeperSource.slice(keeperSource.indexOf('function captureWorkerIdentity('),keeperSource.indexOf('\nfunction closeFds('));
async function captureIdentity({stdout='',error=null,exited=false,pid=42,parent=43,native=false,nativeDelayMs=0,spawnFailure=false}={}){
  const events=[],timers=[];let command,calls=0,context;
  await /** @type {Promise<void>} */ (new Promise(resolve=>{
    // setTimeout only records the keeper's bounded retry; retryAll() below runs them.
    context=vm.createContext({process:{platform:'win32',pid:parent},workerExited:exited,F:{keeper:'keeper.ndjson'},nowIso:()=>new Date().toISOString(),
      setTimeout:(fn,ms)=>{timers.push({fn,ms});return {unref(){}};},
      append:(_file,event)=>events.push(event),execFile:(exe,args,options,callback)=>{
        calls++;command=args.at(-1);
        assert.equal(options.timeout,15000,'the one-shot identity read must stay bounded at fifteen seconds');
        if(spawnFailure){queueMicrotask(()=>resolve());throw Error('spawn unavailable');}
        if(native)return execFile(exe,[...args.slice(0,-1),`Start-Sleep -Milliseconds ${nativeDelayMs}; `+command],options,(err,out)=>{callback(err,out);resolve();});
        queueMicrotask(()=>{callback(error,stdout);resolve();});return {on(){}};
      }});
    vm.runInContext(captureSource+'\ncaptureWorkerIdentity('+pid+');',context);
  }));
  const retryAll=async({exitAfter=Infinity}={})=>{
    for(let n=0;timers.length;n++){
      if(n>=exitAfter)context.workerExited=true;
      timers.shift().fn();await new Promise(r=>setImmediate(r));
    }
  };
  return {events:events.filter(event=>event.event==='worker-identity'),diagnostics:events.filter(event=>event.event!=='worker-identity'),command,timers,retryAll,calls:()=>calls,allEvents:()=>events};
}

const row=(pid,parent,ms)=>JSON.stringify({ProcessId:pid,ParentProcessId:parent,CreationDate:`/Date(${ms})/`});

test('keeper captures its live child from one CIM row',async()=>{
  const result=await captureIdentity({stdout:row(42,43,1700000000123)});
  assert.match(result.command,/Get-CimInstance Win32_Process -Filter "ProcessId=42"/);
  assert.doesNotMatch(result.command,/Add-Type/);
  assert.equal(result.events[0]?.worker_created_at,'ms:1700000000123');
  assert.equal(result.events[0]?.worker_pid,42);
});

test('keeper never records foreign, malformed, failed or exited-child identity evidence',async()=>{
  for(const value of [row(99,43,1700000000123),row(42,99,1700000000123),JSON.stringify({ProcessId:42,ParentProcessId:43}),'not evidence','']){
    assert.equal((await captureIdentity({stdout:value})).events.length,0,value);
  }
  for(const [error,reason] of [[Object.assign(Error('timeout'),{killed:true}),'query-timeout'],[Error('query failed'),'query-error']]){
    const result=await captureIdentity({stdout:row(42,43,1700000000123),error});
    assert.equal(result.events.length,0);
    assert.deepEqual(result.diagnostics.map(d=>[d.event,d.reason]),[['worker-identity-unavailable',reason]]);
  }
  assert.equal((await captureIdentity({stdout:row(42,43,1700000000123),exited:true})).events.length,0);
  assert.equal((await captureIdentity({spawnFailure:true})).events.length,0);
});

test('keeper retries a failed identity query at most twice, two seconds apart, and never after the worker exited',async()=>{
  const failed=Object.assign(Error('timeout'),{killed:true});
  const result=await captureIdentity({error:failed});
  assert.deepEqual(result.timers.map(t=>t.ms),[2000],'one retry is scheduled after the first failure');
  await result.retryAll();
  assert.equal(result.calls(),3,'the first query plus at most two retries');
  assert.deepEqual(result.allEvents().map(e=>e.event),Array(3).fill('worker-identity-unavailable'),'each failed attempt is recorded; nothing is invented');
  const exiting=await captureIdentity({error:failed});
  await exiting.retryAll({exitAfter:0});
  assert.equal(exiting.calls(),1,'no retry runs once the worker has exited');
  assert.equal((await captureIdentity({error:failed,exited:true})).timers.length,0,'an exited worker schedules no retry');
});

test('keeper reads a genuine Windows child birth and parent',{skip:process.platform!=='win32',timeout:45000},async()=>{
  const child=spawn(process.execPath,['-e',"process.stdin.resume();process.stdin.on('end',()=>process.exit(0));setTimeout(()=>process.exit(1),40000).unref()"],{windowsHide:true});
  const closed=new Promise(resolve=>child.once('close',resolve));
  try{
    const result=await captureIdentity({pid:child.pid,parent:process.pid,native:true});
    assert.equal(result.events.length,1,'the live child must have a keeper-bound identity');
    const stamp=result.events[0].worker_created_at;
    assert.match(stamp,/^ms:\d+$/);
    const observed=await readProcessTable({pids:[child.pid]});
    assert.equal(verifyIdentity(child.pid,stamp,observed).verdict,'match','keeper birth must equal the independent OS table');
    assert.equal((await captureIdentity({pid:child.pid,parent:process.pid+1,native:true})).events.length,0,'a foreign parent must be refused');
  }finally{child.stdin.end();await closed;}
});

test('unreadable process queries retain bounded failure reasons without inventing liveness',async()=>{
  for(const result of [{raw:null,failure:{reason:'query-timeout',code:null,signal:'SIGTERM'}},{raw:null,failure:{reason:'query-error',code:'ENOENT',signal:null}},{raw:'not json',failure:null}]){
    const failures=[];
    const table=await readProcessTable({attempts:1,onFailure:f=>failures.push(f)},{query:async()=>result});
    assert.equal(table,null);
    assert.equal(verifyIdentity(42,'ms:1',table).verdict,'unknown');
    assert.equal(failures.length,1);
    assert.equal(failures[0].reason,result.failure?.reason??'invalid-json');
    assert.equal('raw' in failures[0],false);
    assert.equal('stderr' in failures[0],false);
  }
});

test('a failed query can recover within its existing budget and diagnostics cannot break a read',async()=>{
  let calls=0;const failures=[];
  const table=await readProcessTable({onFailure:f=>failures.push(f)},{query:async()=>++calls===1?{raw:null,failure:{reason:'query-error',code:1,signal:null}}:{raw:'{"ProcessId":42,"ParentProcessId":1,"Name":"test","CreationDate":"ms:1"}',failure:null}});
  assert.equal(calls,2);assert.equal(failures.length,1);assert.equal(verifyIdentity(42,'ms:1',table).verdict,'match');
  assert.equal(await readProcessTable({attempts:1,onFailure:()=>{throw Error('diagnostics unavailable');}},{query:async()=>({raw:null,failure:{reason:'query-timeout'}})}),null);
});

test('keeper captures a genuine child when PowerShell startup exceeds five seconds',{skip:process.platform!=='win32',timeout:35000},async()=>{
  const child=spawn(process.execPath,['-e',"process.stdin.resume();process.stdin.on('end',()=>process.exit(0));setTimeout(()=>process.exit(1),25000).unref()"],{windowsHide:true});
  const closed=new Promise(resolve=>child.once('close',resolve));
  try{
    const result=await captureIdentity({pid:child.pid,parent:process.pid,native:true,nativeDelayMs:6000});
    assert.equal(result.events.length,1,'one bounded query must allow startup beyond the observed five-second hosted deadline');
    const observed=await readProcessTable({pids:[child.pid]});
    assert.equal(verifyIdentity(child.pid,result.events[0].worker_created_at,observed).verdict,'match','delayed evidence must still equal the independent OS birth');
  }finally{child.stdin.end();await closed;}
});
