import {test, mock} from 'node:test';
import childProcess from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {EventEmitter} from 'node:events';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {makeCase} from './helpers.mjs';
import {makeRepo} from './wf-helpers.mjs';
import {startSetup,answerSetup} from '../src/setup.mjs';
import {previewSetup,applySetup} from '../src/setup-apply.mjs';
import {rolePrompt} from '../src/role-packet.mjs';
import {resourceFile} from '../src/resources.mjs';
import {aliasFor} from '../src/adapters/vibe.mjs';
import {parseArgs,runCommand} from '../src/cli.mjs';
import {setupHealth} from '../src/setup-health.mjs';
import {nativeControllerIdentity} from '../src/controller-native.mjs';
import {OrchError} from '../src/errors.mjs';
/** @type {any} */ const guard=await import('../src/controller-guard.mjs').catch(()=>({}));
/** @type {any} */ const api=await import('../src/setup-controller.mjs').catch(()=>({}));
const hash=x=>crypto.createHash('sha256').update(x).digest('hex');
const binding=h=>({harness:h,exe:process.execPath,sha256:hash(fs.readFileSync(process.execPath))});
async function fixture(t,name){const c=makeCase('p07e-'+name);t.after(()=>c.cleanup());const repo=path.join(c.base,'repo');makeRepo(repo,{'AGENTS.md':'Keep owner instructions\n'});const session=path.join(c.base,'session'),config=path.join(c.base,'private.json');let s=await startSetup({repo,harness:'claude',session,catalog:undefined,roster:undefined});const route=(h,model)=>({harness:h,model,billing:'subscription',permission:'ask'});for(const answer of [{controller:route('claude','claude-sonnet-5'),workers:[route('codex','example-worker')],reviewers:[route('vibe','example-reviewer')]},{mode:'deterministic'},{enabled:false},{stateRoot:c.stateRoot,reviewRoot:path.join(c.base,'packages'),cleanup:'retain-unmerged'},{enabled:false}])s=await answerSetup(session,{expectedRevision:s.revision,questionId:s.nextQuestion.id,answer});const p=await previewSetup(session,{configFile:config,adopt:false,update:false});await applySetup(session,{previewHash:p.previewHash,approve:true});return {...c,repo,session,config};}
const offer=c=>api.offerController(c.session,{configFile:c.config,worker:0,reviewer:0,maxAgeSeconds:3600},{binding});
test('P07e: native command guard permits only exact owned steps and rejects arbitrary Node/shell commands',()=>{assert.equal(typeof guard.controllerCommandDecision,'function');const command='node "kit/orch.mjs" setup controller-step --session "session" --request "request-claim.json" --json',policy={commands:[command]};assert.equal(guard.controllerCommandDecision({tool_name:'Bash',tool_input:{command}},policy).hookSpecificOutput.permissionDecision,'allow');for(const bad of ['node -e "process.exit()"',command+' && node other.js',command+'; echo changed','node anything.js','powershell.exe -Command Get-Date',command+'\n'])assert.equal(guard.controllerCommandDecision({tool_name:'Bash',tool_input:{command:bad}},policy).hookSpecificOutput.permissionDecision,'deny');assert.equal(guard.controllerCommandDecision({tool_name:'Write',tool_input:{}},policy).hookSpecificOutput.permissionDecision,'deny');assert.equal(guard.controllerCommandDecision({},null).hookSpecificOutput.permissionDecision,'deny');});
test('P07e: controller preparation binds the exact-command policy and scoped native settings',async t=>{const c=await fixture(t,'guard-policy'),o=await offer(c),p=await api.prepareController(c.session,{offerHash:o.offerHash,approve:true},{binding}),dir=path.dirname(p.instructions),policy=JSON.parse(fs.readFileSync(path.join(dir,'command-policy.json'),'utf8')),settings=JSON.parse(fs.readFileSync(path.join(dir,'native-settings.json'),'utf8'));assert.equal(policy.commands.length,8);assert.equal(settings.hooks.PreToolUse[0].matcher,'*');assert.equal(p.profile.commandPolicy,'exact-owned-steps');fs.appendFileSync(path.join(dir,'command-policy.json'),' ');await assert.rejects(api.prepareController(c.session,{offerHash:o.offerHash,approve:true},{binding}));});

test('P07e: actual hook protocol permits an exact command, audits decisions and fails closed on drift or malformed input',async t=>{
  const c=await fixture(t,'guard-protocol'),o=await offer(c),p=await api.prepareController(c.session,{offerHash:o.offerHash,approve:true},{binding}),dir=path.dirname(p.instructions),file=path.join(dir,'command-policy.json'),policy=JSON.parse(fs.readFileSync(file,'utf8'));
  const env={...process.env,ORCH_CONTROLLER_COMMAND_POLICY:file,ORCH_CONTROLLER_COMMAND_POLICY_SHA:p.policyHash,ORCH_CONTROLLER_OFFER_HASH:o.offerHash};
  const call=raw=>{const r=spawnSync(process.execPath,[fileURLToPath(new URL('../src/controller-guard.mjs',import.meta.url))],{env,input:raw,encoding:'utf8',windowsHide:true});assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout).hookSpecificOutput.permissionDecision;};
  const request=command=>JSON.stringify({tool_name:'Bash',tool_use_id:'protocol-test',tool_input:{command}});
  assert.equal(call(request(policy.commands[0])),'allow');
  assert.equal(call(request(policy.commands[0]+' && node arbitrary.js')),'deny');
  const rows=fs.readFileSync(path.join(dir,'guard-events.ndjson'),'utf8').trim().split('\n').map(x=>JSON.parse(x));assert.deepEqual(rows.map(x=>x.decision),['allow','deny']);assert.equal(rows[0].commandHash,hash(policy.commands[0]));
  assert.equal(call('{malformed'),'deny');fs.appendFileSync(file,' ');assert.equal(call(request(policy.commands[0])),'deny');
});
test('P07e: native runner preflight obtains its own real creation time without launching a model',async()=>{const createdAt=await nativeControllerIdentity();assert.equal(typeof createdAt,'string');assert.match(createdAt,process.platform!=='win32'?/^(?:linux:[0-9a-f-]{36}:\d+:\d+|darwin:[0-9a-f-]{36}:\d+)$/:/^ms:\d+$/);});
test('P07e: Windows self identity survives PowerShell startup beyond five seconds', {skip:process.platform!=='win32',timeout:65000}, async t=>{
  const nativeExec=childProcess.execFile,queries=[];
  mock.method(childProcess,'execFile',(exe,args,options,done)=>{
    const started=Date.now();
    return nativeExec(exe,[...args.slice(0,-1),'Start-Sleep -Milliseconds 6000; '+args.at(-1)],options,(error,stdout,stderr)=>{
      queries.push({timeout:options.timeout,elapsedMs:Date.now()-started});done(error,stdout,stderr);
    });
  });
  syncBuiltinESMExports();t.after(()=>{mock.restoreAll();syncBuiltinESMExports();});
  const createdAt=await nativeControllerIdentity();
  assert.match(createdAt,/^ms:\d+$/);
  assert.ok(queries.length===1||queries.length===2);
  assert.ok(queries.every(query=>query.timeout===30000));
  assert.ok(queries.at(-1).elapsedMs>=6000);
});
function mockIdentityQuery(t, answer) {
  mock.method(childProcess, 'execFile', (exe,args,options,callback) => {
    const child=/** @type {any} */(new EventEmitter());child.kill=()=>true;
    setImmediate(()=>{answer(exe,String(args.at(-1)),options,callback);child.emit('close',0);});
    return child;
  });
  syncBuiltinESMExports();t.after(()=>{mock.restoreAll();syncBuiltinESMExports();});
}
test('P07e: Windows self identity bypasses an unavailable CIM provider', {skip:process.platform!=='win32'}, async t=>{
  const calls=[];
  mockIdentityQuery(t,(exe,script,options,done)=>{
    calls.push({exe,script,timeout:options.timeout});
    if(script.includes('Get-CimInstance')){done(Object.assign(Error('controlled CIM timeout'),{killed:true,signal:'SIGTERM'}),'','');return;}
    done(null,JSON.stringify({pid:process.pid,createdAt:'ms:1790000000123'}),'');
  });
  assert.equal(await nativeControllerIdentity(),'ms:1790000000123');
  assert.equal(calls.length,1);
  const {exe,script,timeout}=calls[0];
  assert.equal(exe,'powershell.exe');assert.equal(timeout,30000);
  assert.doesNotMatch(script,/Get-CimInstance/);
  assert.ok(script.includes('[Diagnostics.Process]::GetProcessById('+process.pid+')'));
  assert.match(script,/StartTime/);assert.match(script,/ToUnixTimeMilliseconds/);assert.match(script,/Dispose/);
});
test('P07e: Windows self identity refuses unreadable, malformed and foreign process evidence', {skip:process.platform!=='win32'}, async t=>{
  let reply='',error=null,calls=0;
  mockIdentityQuery(t,(_exe,_script,_options,done)=>{calls++;done(error,reply,'private stderr must not become identity');});
  for(const value of ['', 'invalid JSON', 'null', JSON.stringify({pid:process.pid+1,createdAt:'ms:1790000000123'}), JSON.stringify({pid:process.pid,createdAt:null}), JSON.stringify({pid:process.pid,createdAt:'ms:01790000000123'}), JSON.stringify({pid:process.pid,createdAt:'ms:999999999999999999999'}), JSON.stringify({pid:process.pid,createdAt:'ticks:12'})]){
    reply=value;assert.equal(await nativeControllerIdentity(),null);
  }
  reply=JSON.stringify({pid:process.pid,createdAt:'ms:1790000000123'});
  error=Object.assign(Error('access denied'),{code:'EACCES'});
  assert.equal(await nativeControllerIdentity(),null);
  assert.equal(calls,9,'invalid evidence or a non-timeout error must not be retried');
});
test('P07e: Windows self identity retries once after a PowerShell timeout', {skip:process.platform!=='win32'}, async t=>{
  const identity='ms:1790000000123';
  const reply=JSON.stringify({pid:process.pid,createdAt:identity});
  let calls=0;
  mockIdentityQuery(t,(_exe,_script,_options,done)=>{
    const error=++calls===1?Object.assign(Error('timeout'),{killed:true,signal:'SIGTERM'}):null;
    done(error,error?'':reply,'');
  });
  assert.equal(await nativeControllerIdentity(),identity);
  assert.equal(calls,2);
});
test('P07e: Windows self identity bounds a hung query and refuses launch failure', {skip:process.platform!=='win32',timeout:5000}, async t=>{
  let launched=0,killed=0;
  mock.method(childProcess,'execFile',()=>{
    launched++;
    return {kill(){killed++;return true;}};
  });
  syncBuiltinESMExports();t.after(()=>{mock.restoreAll();syncBuiltinESMExports();});
  t.mock.timers.enable({apis:['setTimeout']});
  const pending=nativeControllerIdentity();
  t.mock.timers.tick(15250);
  assert.equal(killed,0);
  t.mock.timers.tick(14999);
  assert.equal(killed,0);
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.equal(killed,1);
  assert.equal(launched,2);
  t.mock.timers.tick(30249);
  assert.equal(killed,1);
  t.mock.timers.tick(1);
  assert.equal(await pending,null);assert.equal(killed,2);assert.equal(launched,2);
  mock.restoreAll();mock.method(childProcess,'execFile',()=>{throw Error('spawn refused');});syncBuiltinESMExports();
  assert.equal(await nativeControllerIdentity(),null);assert.equal(killed,2);
});
test('P07e: native controller launch is exact-approved once, and never repeats an uncertain spawn',async t=>{assert.equal(typeof api.runController,'function');const c=await fixture(t,'run-once'),o=await offer(c);await api.prepareController(c.session,{offerHash:o.offerHash,approve:true},{binding});let calls=0;await assert.rejects(api.runController(c.session,{offerHash:o.offerHash,approve:false},{binding,spawn:()=>{calls++;}}));await assert.rejects(api.runController(c.session,{offerHash:o.offerHash,approve:true},{binding,spawn:()=>{calls++;throw Error('spawn failure');}}));await assert.rejects(api.runController(c.session,{offerHash:o.offerHash,approve:true},{binding,spawn:()=>{calls++;}}));assert.equal(calls,1);});
const write=(file,value)=>{fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,JSON.stringify(value));};
async function completedController(t,name){
  const c=await fixture(t,name),o=await offer(c),p=await api.prepareController(c.session,{offerHash:o.offerHash,approve:true},{binding}),dir=path.dirname(p.instructions),state=path.join(path.dirname(dir),'state'),started=new Date().toISOString();
  const seams={binding,processTable:async()=>[],command:async(plan,args)=>{
    if(args[0]==='status')return {status:'completed'};
    if(args[0]==='review'){const rvFile=path.join(state,'reviews','controller-review.json'),rv=JSON.parse(fs.readFileSync(rvFile,'utf8'));Object.assign(rv,{finished_at:new Date().toISOString(),outcome:'reviewed',containment:'clean'});write(rvFile,rv);write(resourceFile({stateRoot:state},rv.id),{id:rv.id,kind:'review',review_id:rv.id,wp:plan.wp,by:plan.by,state:'removed',removed_at:new Date().toISOString(),path:rv.worktree,root:plan.smoke.reviewRoot,repo:plan.smoke.workdir});return {outcome:'reviewed'};}
    const prior=process.env.ORCH_CONFIG;process.env.ORCH_CONFIG=path.join(path.dirname(dir),'runtime.json');try{return await runCommand(args[0],parseArgs([...args.slice(1),'--state-root',state,'--json']),{log(){}});}finally{if(prior===undefined)delete process.env.ORCH_CONFIG;else process.env.ORCH_CONFIG=prior;}
  },launch:async ctx=>{
    const role=ctx.role,id='controller-'+role+'-proof',now=new Date().toISOString(),runDir=path.join(state,'runs',id),workdir=role==='worker'?ctx.workdir:path.join(ctx.plan.reviewRoot,'controller-review');fs.mkdirSync(runDir,{recursive:true});
    write(path.join(runDir,'run.json'),{id,cli:ctx.route.harness,role:role==='worker'?'implement':'review',wp:ctx.wp,by:ctx.by,slice:'controller-smoke',model_requested:ctx.route.model,model_actual:ctx.route.model,model_actual_alias:ctx.route.harness==='vibe'?aliasFor(ctx.route.model):null,model_mismatch:false,status:'completed',exit_code:0,started_at:now,ended_at:now,dir:workdir,dir_real:workdir,...(role==='reviewer'?{review_of:ctx.workerId,review_id:'controller-review'}:{}),escaped_helpers:[],handoff_source:ctx.prompt,handoff_sha256:hash(fs.readFileSync(ctx.prompt)),launch:{exe:ctx.binding.exe},role_packet:rolePrompt(Buffer.alloc(0),role==='worker'?'implement':'review').provenance});
    fs.writeFileSync(path.join(runDir,'stdout.log'),JSON.stringify(role==='worker'?{type:'item.completed',item:{type:'agent_message',text:`ORCH_QUALIFICATION:${ctx.challenge}:worker`}}:{type:'message',role:'assistant',content:[{type:'text',text:`ORCH_QUALIFICATION:${ctx.challenge}:reviewer`} ]})+'\n');fs.writeFileSync(path.join(runDir,'stderr.log'),'');fs.writeFileSync(path.join(runDir,'keeper.ndjson'),[{event:'spawned',worker_pid:1,at:now},{event:'worker-exit',code:0,at:now},{event:'keeper-exit',write_failures:0,at:now}].map(x=>JSON.stringify(x)).join('\n')+'\n');
    if(role==='reviewer')write(path.join(state,'reviews','controller-review.json'),{id:'controller-review',run_id:id,implementer_run:ctx.workerId,wp:ctx.wp,by:ctx.by,worktree:workdir,source_repo:ctx.workdir,review_root:ctx.plan.reviewRoot,reviewer_cli:ctx.route.harness,reviewer_model:ctx.route.model});
    return {run_id:id,...(role==='reviewer'?{review_id:'controller-review'}:{})};
  }};
  const rows=[];for(const step of p.steps)rows.push(await api.controllerStep(c.session,{offerHash:o.offerHash,approve:true,step},seams));
  write(path.join(dir,'launch-attempt.json'),{offerHash:o.offerHash,approve:true,at:started,runnerHash:hash(fs.readFileSync(new URL('../src/controller-native.mjs',import.meta.url)))});write(path.join(dir,'runner-started.json'),{offerHash:o.offerHash,runnerPid:888888});write(path.join(dir,'launch.json'),{offerHash:o.offerHash,exe:process.execPath,pid:999999,createdAt:started,runnerPid:888888,runnerCreatedAt:started,profile:p.profile,instructionsHash:p.instructionsHash,authSource:'claude.ai',apiOverridesRemoved:true,intervened:false,startedAt:started});write(path.join(dir,'exit.json'),{code:0,signal:null,endedAt:new Date().toISOString()});
  const commands=JSON.parse(fs.readFileSync(path.join(dir,'command-policy.json'),'utf8')).commands,trace=[],audit=[];for(const [i,r] of rows.entries()){trace.push({type:'assistant',message:{model:'claude-sonnet-5',content:[{type:'tool_use',id:'tool-'+i,name:'Bash',input:{command:commands[i]}}]}});trace.push({type:'user',message:{content:[{type:'tool_result',tool_use_id:'tool-'+i,content:JSON.stringify(r)}]}});audit.push({at:new Date().toISOString(),toolUseId:'tool-'+i,commandHash:hash(commands[i]),decision:'allow'});}trace.push({type:'result',subtype:'success',is_error:false,modelUsage:{'claude-sonnet-5':{}}});fs.writeFileSync(path.join(dir,'guard-events.ndjson'),audit.map(x=>JSON.stringify(x)).join('\n')+'\n');fs.writeFileSync(path.join(dir,'stdout.jsonl'),trace.map(x=>JSON.stringify(x)).join('\n'));fs.writeFileSync(path.join(dir,'stderr.txt'),'');return {...c,o,p,dir,state,seams};
}
test('P07e: complete lifecycle binds native model/tool proof, real claim release and immutable receipt reuse',async t=>{const c=await completedController(t,'complete'),receipt=await api.qualifyController(c.session,{offerHash:c.o.offerHash},c.seams);assert.equal(receipt.status,'controller-observed');assert.equal(receipt.controller.observedModel,'claude-sonnet-5');assert.equal(receipt.cleanup.review,'removed');assert.equal(receipt.launchAllowed,false);assert.equal((await api.qualifyController(c.session,{offerHash:c.o.offerHash},c.seams)).replayed,true);const options={...c.seams,discover:()=>({claude:true,codex:true,vibe:true})},health=await setupHealth(c.session,{configFile:c.config},options),controller=health.roles.find(r=>r.role==='controller');assert.equal(controller.roleSmoke.status,'verified');assert.ok(!controller.missing.includes('controller-operation-not-qualified'));assert.ok(controller.missing.includes('owner-model-permission-required'));assert.ok(controller.missing.includes('controller-tool-profile-not-selected'));assert.equal(controller.launchAllowed,false);for(const role of health.roles.filter(r=>r.role!=='controller'))assert.ok(role.missing.includes('role-qualification-needed'));const config=JSON.parse(fs.readFileSync(c.config,'utf8'));write(c.config,{...config,controllerProfile:{...receipt.controller.profile,tools:['Read']}});const different=(await setupHealth(c.session,{configFile:c.config},options)).roles.find(r=>r.role==='controller');assert.ok(different.missing.includes('controller-tool-profile-mismatch'));assert.equal(different.status,'blocked');write(c.config,{...config,controllerProfile:receipt.controller.profile});const selected=(await setupHealth(c.session,{configFile:c.config},options)).roles.find(r=>r.role==='controller');assert.ok(!selected.missing.includes('controller-tool-profile-not-selected'));assert.ok(!selected.missing.includes('controller-tool-profile-mismatch'));assert.ok(selected.missing.includes('owner-model-permission-required'));});
test('P07e: native trace, closure, intervention and executable drift invalidate existing controller proof',async t=>{const c=await completedController(t,'drift');await api.qualifyController(c.session,{offerHash:c.o.offerHash},c.seams);const log=path.join(c.dir,'stdout.jsonl'),before=fs.readFileSync(log);fs.appendFileSync(log,'\n');let status=await api.controllerQualification(c.session,{configFile:c.config},c.seams);assert.equal(status.routes.length,0);assert.equal(status.invalid.length,1);fs.writeFileSync(log,before);status=await api.controllerQualification(c.session,{configFile:c.config},{...c.seams,binding:h=>({...binding(h),sha256:'f'.repeat(64)})});assert.equal(status.routes.length,0);const launch=path.join(c.dir,'launch.json'),original=fs.readFileSync(launch),l=JSON.parse(original.toString());write(launch,{...l,intervened:true});await assert.rejects(api.qualifyController(c.session,{offerHash:c.o.offerHash},c.seams));fs.writeFileSync(launch,original);const expired=await api.controllerQualification(c.session,{configFile:c.config},{...c.seams,now:Date.now()+3600001});assert.ok(expired.routes.every(r=>r.status!=='controller-observed'));});
test('P07e: absent native lifecycle evidence cannot create or reuse controller qualification',async t=>{assert.equal(typeof api.qualifyController,'function');assert.equal(typeof api.controllerQualification,'function');const c=await fixture(t,'capture-missing'),o=await offer(c);await api.prepareController(c.session,{offerHash:o.offerHash,approve:true},{binding});await assert.rejects(api.qualifyController(c.session,{offerHash:o.offerHash},{binding}));const status=await api.controllerQualification(c.session,{configFile:c.config},{binding});assert.equal(status.routes.length,0);assert.equal(status.providerCalls,0);});
test('P07e: several markers in one call or a repeated result cannot impersonate distinct lifecycle tool calls',()=>{assert.equal(typeof api.observeControllerTrace,'function');const markers=['ORCH_CONTROLLER:n:claim','ORCH_CONTROLLER:n:worker'],a={type:'assistant',message:{model:'claude-sonnet-5',content:[{type:'tool_use',id:'one',name:'Bash'}]}},u={type:'user',message:{content:[{type:'tool_result',tool_use_id:'one',content:markers.join('\n')}]}},end={type:'result',subtype:'success',is_error:false,modelUsage:{'claude-sonnet-5':{}}};assert.throws(()=>api.observeControllerTrace([a,u,end].map(x=>JSON.stringify(x)).join('\n'),{harness:'claude',model:'claude-sonnet-5',markers}));});
test('P07e: replaying a parent-completed step is not native controller operation proof',()=>{const marker='ORCH_CONTROLLER:n:claim',trace=[{type:'assistant',message:{model:'claude-sonnet-5',content:[{type:'tool_use',id:'one',name:'Bash'}]}},{type:'user',message:{content:[{type:'tool_result',tool_use_id:'one',content:JSON.stringify({mode:'setup-controller-step',step:'claim',marker,replayed:true})}]}},{type:'result',subtype:'success',is_error:false,modelUsage:{'claude-sonnet-5':{}}}];assert.throws(()=>api.observeControllerTrace(trace.map(x=>JSON.stringify(x)).join('\n'),{harness:'claude',model:'claude-sonnet-5',markers:[marker]}));});
test('P07e: step calls require prepared exact approval and cannot skip lifecycle actions',async t=>{assert.equal(typeof api.controllerStep,'function');const c=await fixture(t,'step-order'),o=await offer(c);await assert.rejects(api.controllerStep(c.session,{offerHash:o.offerHash,approve:true,step:'claim'},{binding}));await api.prepareController(c.session,{offerHash:o.offerHash,approve:true},{binding});await assert.rejects(api.controllerStep(c.session,{offerHash:o.offerHash,approve:false,step:'claim'},{binding}));await assert.rejects(api.controllerStep(c.session,{offerHash:o.offerHash,approve:true,step:'reviewer'},{binding}));const first=await api.controllerStep(c.session,{offerHash:o.offerHash,approve:true,step:'claim'},{binding});assert.equal(first.step,'claim');assert.match(first.marker,/^ORCH_CONTROLLER:/);const again=await api.controllerStep(c.session,{offerHash:o.offerHash,approve:true,step:'claim'},{binding});assert.equal(again.replayed,true);assert.equal(again.marker,first.marker);});
test('P07e: a durable uncertain step is inspectable and never relaunched',async t=>{assert.equal(typeof api.controllerStep,'function');const c=await fixture(t,'uncertain'),o=await offer(c);await api.prepareController(c.session,{offerHash:o.offerHash,approve:true},{binding});let calls=0;const seams={binding,command:async()=>{calls++;throw Error('private failure canary');}};await assert.rejects(api.controllerStep(c.session,{offerHash:o.offerHash,approve:true,step:'claim'},seams));await assert.rejects(api.controllerStep(c.session,{offerHash:o.offerHash,approve:true,step:'claim'},seams));assert.equal(calls,1);});

test('P07e: refused child subscription attempts preserve their diagnosis and never relaunch',async t=>{
  const c=await fixture(t,'auth-refused'),o=await offer(c);await api.prepareController(c.session,{offerHash:o.offerHash,approve:true},{binding});await api.controllerStep(c.session,{offerHash:o.offerHash,approve:true,step:'claim'},{binding});let calls=0;
  const seams={binding,launch:async()=>{calls++;throw new OrchError('private authentication detail','qualification-auth-refused');}};
  for(let i=0;i<2;i++)await assert.rejects(api.controllerStep(c.session,{offerHash:o.offerHash,approve:true,step:'worker'},seams),e=>e instanceof OrchError&&e.code==='controller-step-auth-refused'&&!e.message.includes('private authentication detail'));
  assert.equal(calls,1);
});

test('P07e: lifecycle steps keep locks and child proof in the owned trial and require hook audit for capture',async t=>{
  const c=await completedController(t,'trial-boundary');assert.ok(fs.existsSync(path.join(c.dir,'child-access.json')));
  const receipts=path.join(c.session,'qualification','receipts');assert.deepEqual(fs.existsSync(receipts)?fs.readdirSync(receipts):[],[]);
  const audit=path.join(c.dir,'guard-events.ndjson'),original=fs.readFileSync(audit);fs.writeFileSync(audit,'');await assert.rejects(api.qualifyController(c.session,{offerHash:c.o.offerHash},c.seams));fs.writeFileSync(audit,original);
  assert.equal((await api.qualifyController(c.session,{offerHash:c.o.offerHash},c.seams)).status,'controller-observed');
});

test('P07e: Codex trace requires matching rollout attribution, ordered commands and terminal completion',()=>{
  const markers=['ORCH_CONTROLLER:n:claim','ORCH_CONTROLLER:n:worker'];
  /** @type {any[]} */
  const events=markers.map((m,i)=>({type:'item.completed',item:{id:'command-'+i,type:'command_execution',command:'node request-'+i+'.json',exit_code:0,aggregated_output:m}}));events.push({type:'turn.completed'});
  const options={harness:'codex',model:'example-controller',markers,requestFiles:['request-0.json','request-1.json'],nativeModel:'example-controller'},text=events.map(x=>JSON.stringify(x)).join('\n');
  assert.equal(api.observeControllerTrace(text,options).steps,2);assert.throws(()=>api.observeControllerTrace(text,{...options,nativeModel:null}));assert.throws(()=>api.observeControllerTrace(text,{...options,nativeModel:'other-model'}));assert.throws(()=>api.observeControllerTrace(events.slice(0,-1).map(x=>JSON.stringify(x)).join('\n'),options));
});
test('P07e: controller offers are model-free and preserve owner repository/config',async t=>{assert.equal(typeof api.offerController,'function');const c=await fixture(t,'offer'),before=fs.readFileSync(c.config),o=await offer(c);assert.equal(o.mode,'setup-controller-offer');assert.equal(o.providerCalls,0);assert.equal(o.controller.model,'claude-sonnet-5');assert.deepEqual(fs.readFileSync(c.config),before);assert.equal(fs.readFileSync(path.join(c.repo,'AGENTS.md'),'utf8'),'Keep owner instructions\n');assert.equal(fs.existsSync(o.workdir),false);});
test('P07e: preparation needs exact explicit approval and returns fixed lifecycle steps',async t=>{assert.equal(typeof api.prepareController,'function');const c=await fixture(t,'prepare'),o=await offer(c);await assert.rejects(api.prepareController(c.session,{offerHash:o.offerHash,approve:false},{binding}));const p=await api.prepareController(c.session,{offerHash:o.offerHash,approve:true},{binding});assert.deepEqual(p.steps,['claim','worker','monitor-worker','reviewer','monitor-reviewer','finalize','record','finish']);assert.equal(p.providerCalls,0);assert.equal(fs.existsSync(p.instructions),true);const again=await api.prepareController(c.session,{offerHash:o.offerHash,approve:true},{binding});assert.equal(again.replayed,true);});
test('P07e: unsupported, expired or changed controller bindings cannot prepare',async t=>{assert.equal(typeof api.prepareController,'function');const c=await fixture(t,'bindings'),o=await offer(c);await assert.rejects(api.prepareController(c.session,{offerHash:o.offerHash,approve:true},{binding,now:Date.now()+3600001}));await assert.rejects(api.prepareController(c.session,{offerHash:o.offerHash,approve:true},{binding:h=>({...binding(h),sha256:'0'.repeat(64)})}));assert.equal(fs.existsSync(o.workdir),false);});
test('P07e: native trace proof needs model attribution, real tool results and terminal success',()=>{assert.equal(typeof api.observeControllerTrace,'function');const markers=['ORCH_CONTROLLER:nonce:claim','ORCH_CONTROLLER:nonce:worker'];const trace=[{type:'assistant',message:{model:'claude-sonnet-5',content:[{type:'tool_use',id:'a',name:'Bash'}]}},{type:'user',message:{content:[{type:'tool_result',tool_use_id:'a',content:markers[0]}]}},{type:'assistant',message:{model:'claude-sonnet-5',content:[{type:'tool_use',id:'b',name:'Bash'}]}},{type:'user',message:{content:[{type:'tool_result',tool_use_id:'b',content:markers[1]}]}},{type:'result',subtype:'success',is_error:false,modelUsage:{'claude-sonnet-5':{}}}];const text=trace.map(x=>JSON.stringify(x)).join('\n');assert.equal(api.observeControllerTrace(text,{harness:'claude',model:'claude-sonnet-5',markers}).model,'claude-sonnet-5');for(const bad of [trace.slice(0,-1),trace.map(x=>x.type==='assistant'?{...x,message:{...x.message,model:'claude-opus-5'}}:x),trace.filter(x=>x.type!=='user'),trace.map(x=>x.type==='result'?{...x,is_error:true}:x)])assert.throws(()=>api.observeControllerTrace(bad.map(x=>JSON.stringify(x)).join('\n'),{harness:'claude',model:'claude-sonnet-5',markers}));});
