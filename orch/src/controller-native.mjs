// One ephemeral, approved native controller process. No scheduler, retry or tree kill.
import fs from 'node:fs';
import path from 'node:path';
import {spawn,spawnSync,execFileSync,execFile} from 'node:child_process';
import {controllerExecutionSpec} from './setup-controller.mjs';
import {subscriptionEnvironment} from './setup-qualification.mjs';
import {ownChildCreationTime,creationTimesOf,IDENTITY_QUERY_MS} from './procs.mjs';
import {creationPoint} from './process-time.mjs';
import {fileURLToPath} from 'node:url';
import {controllerWorkdir,controllerLocalEnvironment} from './controller-profiles.mjs';
import {aliasFor} from './adapters/vibe.mjs';
import os from 'node:os';
import {subscriptionControllerSpec} from './controller-subscriptions.mjs';
import {validateMuseSubscription} from './adapters/muse.mjs';
import {readBounded} from './adapters/subscription-cli.mjs';

export async function nativeControllerIdentity(){
  if(process.platform!=='win32'){const observed=await creationTimesOf([process.pid]);return observed.times[process.pid]??null;}
  // This Node process stays alive while awaiting its own birth time, so its PID cannot
  // be reused. Read the OS process directly; do not depend on the CIM provider here.
  // A cold PowerShell launch can exhaust one attempt. Retry only the identity
  // query after a timeout, before the controller is launched.
  const timeoutMs = 2 * IDENTITY_QUERY_MS;
  const script=["$ErrorActionPreference='Stop'",
    `$p=[Diagnostics.Process]::GetProcessById(${process.pid})`,
    "try { $at=([DateTimeOffset]$p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds(); [pscustomobject]@{pid=$p.Id;createdAt=('ms:'+$at)} | ConvertTo-Json -Compress } finally { $p.Dispose() }"].join('; ');
  /** @returns {Promise<{createdAt: string|null, timedOut: boolean}>} */
  const query = () => new Promise(resolve => {
    let settled = false;
    let timer, child;
    const finish = (createdAt, timedOut = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ createdAt, timedOut });
    };
    try {
      child = execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
        { encoding: 'utf8', windowsHide: true, timeout: timeoutMs, maxBuffer: 4096 }, (error, stdout) => {
          if (error) {
            finish(null, error.killed === true && error.signal === 'SIGTERM');
            return;
          }
          try {
            const row = JSON.parse(stdout);
            const point = creationPoint(row?.createdAt);
            finish(row?.pid === process.pid && point?.kind === 'wall' && point.value >= 0 ? row.createdAt : null);
          } catch {
            finish(null);
          }
        });
    } catch {
      finish(null);
      return;
    }
    if (settled) return;
    timer = setTimeout(() => {
      finish(null, true);
      try { child.kill(); } catch { /* best effort */ }
    }, timeoutMs + 250);
    timer.unref?.();
  });
  const first = await query();
  return first.timedOut ? (await query()).createdAt : first.createdAt;
}
export function controllerFailureState(stage){const attempted=['spawn','controller-identity','completion','native-export'].includes(stage);return {state:attempted?'uncertain':'preflight-refused',controllerLaunchAttempted:attempted};}
async function main(){
const [session,id]=process.argv.slice(2);
let directory,stage='approval';
const write=(name,value)=>fs.writeFileSync(path.join(directory,name),JSON.stringify(value,null,2)+'\n',{flag:'wx',mode:0o600});
try{
  const spec=controllerExecutionSpec(session,id),p=spec.plan,f=spec.files;directory=f.dir;const workdir=controllerWorkdir(p,directory);
  let env=subscriptionEnvironment();env.ORCH_CONFIG=p.smoke.configFile;
  for(const b of [...p.smoke.bindings,p.binding])env[`ORCH_${b.harness.toUpperCase()}_EXE`]=b.exe;
  if(p.smoke.roster.sha256)env.ORCH_ROSTER=p.smoke.roster.file;
  stage='subscription-auth';let authSource,args,stdinFile=f.instructions;
  if(p.controller.harness==='claude'){
    const auth=JSON.parse(execFileSync(p.binding.exe,['auth','status','--json'],{env,cwd:p.smoke.workdir,encoding:'utf8',windowsHide:true,timeout:30000,maxBuffer:65536}));
    if(!auth.loggedIn||auth.authMethod!=='claude.ai'||auth.apiKeySource)throw Error('subscription-auth-refused');authSource='claude.ai';
    env.ORCH_CONTROLLER_COMMAND_POLICY=path.join(directory,'command-policy.json');env.ORCH_CONTROLLER_COMMAND_POLICY_SHA=JSON.parse(fs.readFileSync(f.prepared,'utf8')).policyHash;env.ORCH_CONTROLLER_OFFER_HASH=id;
    args=['-p','--model',p.controller.model,'--effort','medium','--output-format','stream-json','--verbose','--tools','Bash','--permission-mode','default','--settings',path.join(directory,'native-settings.json'),'--setting-sources','','--strict-mcp-config','--mcp-config','{"mcpServers":{}}','--max-turns','80'];
  }else if(p.controller.harness==='codex'){
    const result=spawnSync(p.binding.exe,['login','status'],{env,cwd:p.smoke.workdir,encoding:'utf8',windowsHide:true,timeout:30000,maxBuffer:65536,stdio:['ignore','pipe','pipe']});
    if(result.status!==0||!/(?:^|\r?\n)Logged in using ChatGPT(?:\r?\n|$)/.test((result.stderr??'')+(result.stdout??'')))throw Error('subscription-auth-refused');authSource='ChatGPT';
    args=['exec','-m',p.controller.model,'-c','model_reasoning_effort=medium','-c','model_provider="openai"','-c','sandbox_workspace_write.writable_roots='+JSON.stringify([p.smoke.trialRoot]),'--sandbox','workspace-write','--json','--cd',p.smoke.workdir,'-'];
  }else if(['copilot','muse'].includes(p.controller.harness)){
    const subscriptionSpec=subscriptionControllerSpec(p.controller,{dir:directory,workdir,instructions:f.instructions},env);
    if(p.controller.harness==='muse')validateMuseSubscription(JSON.parse(readBounded(subscriptionSpec.authFile,1048576).replace(/^\uFEFF/,'')));
    // MCP child bindings come from the sealed profile file, not inherited process env.
    env=subscriptionSpec.env;args=subscriptionSpec.args;authSource=subscriptionSpec.authSource;stdinFile=subscriptionSpec.stdinFile;
  }else{
    for(const key of Object.keys(env))if(key.startsWith('VIBE_')&&key!=='VIBE_HOME'||key.startsWith('OPENCODE_'))delete env[key];
    env.ORCH_CONTROLLER_COMMAND_POLICY=path.join(directory,'command-policy.json');env.ORCH_CONTROLLER_COMMAND_POLICY_SHA=JSON.parse(fs.readFileSync(f.prepared,'utf8')).policyHash;env.ORCH_CONTROLLER_OFFER_HASH=id;
    if(p.controller.harness==='vibe'){
      const home=env.VIBE_HOME||path.join(os.homedir(),'.vibe'),dot=path.join(home,'.env');if(fs.existsSync(dot)&&/^\s*MISTRAL_API_KEY\s*=\s*[^\r\n]+/im.test(fs.readFileSync(dot,'utf8')))throw Error('subscription-auth-refused');if(fs.existsSync(path.join(home,'hooks.toml')))throw Error('inherited-hooks-unqualified');
      authSource='vibe-api-overrides-cleared';env.PWD=workdir;env.PYTHONIOENCODING='utf-8';env.PYTHONUTF8='1';env.VIBE_ACTIVE_MODEL=aliasFor(p.controller.model);
      args=['-p','--workdir',workdir,'--agent','orch-controller','--enabled-tools','orch_controller_step','--trust','--max-turns','80','--output','streaming'];
    }else{
      stage='local-authentication';env=controllerLocalEnvironment(p,env);
      authSource='explicit-local-provider';for(const key of ['CONFIG','DATA','STATE','CACHE']){const folder=path.join(directory,'xdg-'+key.toLowerCase());fs.mkdirSync(folder,{mode:0o700});env['XDG_'+key+'_HOME']=folder;}
      env.OPENCODE_CONFIG=path.join(directory,'native-opencode.json');env.OPENCODE_DISABLE_PROJECT_CONFIG='true';env.PWD=workdir;
      args=['run','--model',p.controller.model,'--agent','orch-controller','--dir',workdir,'--format','json','--print-logs'];
    }
  }
  stage='runner-identity';const runnerCreatedAt=await nativeControllerIdentity();if(!runnerCreatedAt)throw Error('native-runner-identity-unknown');
  const handles=[fs.openSync(stdinFile,'r'),fs.openSync(path.join(directory,'stdout.jsonl'),'wx'),fs.openSync(path.join(directory,'stderr.txt'),'wx')];
  stage='spawn';const startedAt=new Date().toISOString(),child=spawn(p.binding.exe,args,{cwd:workdir,env,windowsHide:true,shell:false,stdio:handles});handles.forEach(fd=>fs.closeSync(fd));
  const closed=new Promise(resolve=>{child.once('close',(code,signal)=>resolve({code,signal}));child.once('error',()=>resolve({code:null,signal:null}));});
  stage='controller-identity';const createdAt=await ownChildCreationTime(child.pid);
  write('launch.json',{offerHash:id,exe:p.binding.exe,pid:child.pid,createdAt,runnerPid:process.pid,runnerCreatedAt,profile:p.profile,workdir,instructionsHash:spec.instructionsHash,authSource,apiOverridesRemoved:true,intervened:false,startedAt});
  stage='completion';const outcome=await closed;write('exit.json',{...outcome,endedAt:new Date().toISOString()});
  if(p.controller.harness==='opencode'&&outcome.code===0){stage='native-export';const events=fs.readFileSync(path.join(directory,'stdout.jsonl'),'utf8').trim().split(/\r?\n/).map(x=>JSON.parse(x)),ids=[...new Set(events.map(e=>e.sessionID).filter(Boolean))];if(ids.length!==1||typeof ids[0]!=='string')throw Error('unbound-session');const output=execFileSync(p.binding.exe,['export',ids[0]],{env,cwd:workdir,encoding:'utf8',windowsHide:true,timeout:30000,maxBuffer:16777216});fs.writeFileSync(path.join(directory,'native-export.json'),output,{flag:'wx',mode:0o600});}
}catch{
  if(directory){try{write('runner-error.json',{...controllerFailureState(stage),stage,reason:'native-launch-or-authentication-unverified',at:new Date().toISOString(),automaticRetries:0});}catch{/* best effort */}}
  process.exitCode=1;
}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))await main();
