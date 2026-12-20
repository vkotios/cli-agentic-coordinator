// Detached once per admitted subscription run. Reads the keeper's existing
// evidence and never writes the run directory or participates in the lane.
import { parseCompletionRequest } from './usage-completion-request.mjs';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.mjs';
import { readProcessTable, verifyIdentity } from './procs.mjs';
import { loadQuotaPolicy, readQuotaState, reconcileCachedQuota, MAX_GAP_MS, VERIFY_GRACE_MS, HOLD_TIMEOUT_MS, completionTime, markHelperFailed } from './quota.mjs';
import { keeperFacts, paths, readRun, TERMINAL } from './store.mjs';
import { getUsage } from './usage.mjs';
import { readTailLines, sleep } from './util.mjs';

export async function waitForCompletion(lease,request,pending,{clock=Date.now,pause=sleep,processTable=readProcessTable,identity=verifyIdentity}={}) {
  const {id,keeperPid:pid,keeperCreatedAt:birth,createdAt}=request;
  const expires=Date.parse(createdAt)+HOLD_TIMEOUT_MS;
  const run=paths(loadConfig(lease.runRoot),id);
  const evidence=()=>keeperFacts(readTailLines(run.keeper,32768));
  let checkAt=clock()+60000;
  while(clock()<expires) {
    try {
      const facts=evidence();
      if(facts.keeperExit||facts.blocked) {
        const at=completionTime(facts);
        return Number.isFinite(at)?at:undefined;
      }
    } catch { /* Still check the lease and keeper identity below. */ }
    try {
      if(clock()>=checkAt) {
        if(!pending())return;
        const table=await processTable({pids:[pid]});
        const {verdict}=identity(pid,birth??null,table);
        if(['gone','mismatch'].includes(verdict)) {
          try {if(evidence().keeperExit)continue;} catch { /* keeper gone */ }
          return;
        }
        checkAt=clock()+60000;
      }
    } catch { /* A temporary read failure is not evidence of keeper exit. */ }
    await pause(Math.min(10000,1500+Math.max(0,clock()-Date.parse(createdAt))/600));
  }
}

// Wait outside the admission and usage locks. The collector enforces its
// own cooldown, including when another client refreshes during our wait.
export async function collectUntil({completed,pending,read,reconcile,clock=Date.now,pause=sleep}) {
  const deadline=completed+MAX_GAP_MS;
  let backoff=1000;
  for(;;) {
    const finalAttempt=clock()>=deadline;
    let delay=backoff;
    try {
      const lease=pending();
      if(!lease)return;
      const reading=lease.ending?null:await read();
      if(lease.ending||(!reading.error&&reading.freshness==='fresh'&&reading.observation?.bindingVerified&&
         Date.parse(reading.observation.observedAt)>=completed)) {
        await reconcile();
        if(!pending())return;
      }
      if(reading?.refreshState==='cooldown') {
        const remaining=Date.parse(reading.nextRefreshAt)-clock();
        if(!Number.isFinite(remaining)||remaining>3600000)return;
        delay=Math.max(100,remaining+50);
      }
      if(['cache-protected','cleanup-pending'].includes(reading?.refreshState))return;
    } catch(e) {
      if(!['resource-locked','usage-cache-unwritable','quota-state-unsafe','EBUSY','EPERM','EACCES'].includes(e.code))throw e;
    }
    if(finalAttempt)return;
    await pause(Math.max(0,Math.min(delay,deadline-clock())));
    backoff=Math.min(15000,backoff*2);
  }
}

async function main(request) {
  const {file,id,createdAt}=request;
  const policy=loadQuotaPolicy(file);
  const pending=()=>readQuotaState(policy).leases.find(l=>l.id===id&&l.createdAt===createdAt);
  let lease;
  for(let attempt=0;attempt<3;attempt++) {
    try {lease=pending();break;} catch {await sleep(500);}
  }
  if(!lease)return;
  const pool=policy.pools.find(p=>p.key===lease.poolKey)?.id;
  if(!pool)return;
  try {
    const completed=await waitForCompletion(lease,request,pending);
    if(!Number.isFinite(completed))return;
    const options={stateRoot:policy.stateRoot,configFile:policy.usageConfig,pool,expectedPoolKey:lease.poolKey};
    await collectUntil({completed,pending,
      read:async()=>(await getUsage({...options,refresh:true})).pools[0],
      reconcile:async()=>{
        // Freeze the account reading before waiting for model evidence. A slow
        // monitor must not widen the interval charged to this job.
        await reconcileCachedQuota(policy,pool);
        if(!request.monitored||!pending()?.ending)return;
        const cfg=loadConfig(lease.runRoot);
        while(Date.now()<completed+VERIFY_GRACE_MS) {
          try {
            if(!pending())return;
            if(TERMINAL.has(readRun(cfg,id)?.status))break;
          } catch { /* Retry while the verification grace period remains. */ }
          await sleep(1000);
        }
        await reconcileCachedQuota(policy,pool);
      }});
  } finally {
    if(pending())await markHelperFailed(policy,lease);
  }
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url) {
  main(parseCompletionRequest(process.argv[2])).catch(()=>{process.exitCode=1;});
}
