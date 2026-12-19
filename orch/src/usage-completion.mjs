// Detached once per admitted subscription run. Reads the keeper's existing
// evidence and never writes the run directory or participates in the lane.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import { loadConfig } from './config.mjs';
import { readProcessTable, verifyIdentity } from './procs.mjs';
import { loadQuotaPolicy, readQuotaState, reconcileCachedQuota, MAX_GAP_MS, VERIFY_GRACE_MS } from './quota.mjs';
import { keeperFacts, paths, readRun, TERMINAL } from './store.mjs';
import { getUsage } from './usage.mjs';
import { readTailLines, sleep } from './util.mjs';

function parseRequest(arg) {
  const request=JSON.parse(arg);
  const {file,id,createdAt,keeperPid,keeperCreatedAt,monitored}=request;
  if(typeof file!=='string'||!path.isAbsolute(file)||typeof id!=='string'||!id||
     typeof createdAt!=='string'||!Number.isFinite(Date.parse(createdAt))||
     !Number.isSafeInteger(keeperPid)||keeperPid<=0||typeof monitored!=='boolean'||
     !(keeperCreatedAt===null||typeof keeperCreatedAt==='string'||Number.isFinite(keeperCreatedAt)))throw Error('Invalid completion request');
  return request;
}

async function waitForCompletion(lease,request,pending) {
  const {id,keeperPid:pid,keeperCreatedAt:birth,createdAt}=request;
  const expires=Date.parse(createdAt)+24*3600000;
  const cfg=loadConfig(lease.runRoot),run=paths(cfg,id);
  let checkAt=Date.now()+60000;
  while(Date.now()<expires&&fs.existsSync(run.record)) {
    const facts=keeperFacts(readTailLines(run.keeper,32768));
    if(facts.keeperExit) {
      if(!facts.workerExit||facts.streamsClosed!=='streams-closed'||facts.keeperExit.write_failures!==0)return;
      return Date.parse(facts.keeperExit.at);
    }
    if(Date.now()>=checkAt) {
      if(!pending())return;
      const table=await readProcessTable({pids:[Number(pid)]});
      const {verdict}=verifyIdentity(Number(pid),birth||null,table);
      if(['gone','mismatch'].includes(verdict)&&!keeperFacts(readTailLines(run.keeper,32768)).keeperExit)return;
      checkAt=Date.now()+60000;
    }
    await sleep(Math.min(10000,1500+Math.max(0,Date.now()-Date.parse(createdAt))/600));
  }
}

// Wait outside the admission and usage locks. The collector enforces its
// own cooldown, including when another client refreshes during our wait.
export async function collectUntil({completed,pending,read,reconcile,clock=Date.now,pause=sleep}) {
  const deadline=completed+MAX_GAP_MS;
  let backoff=1000;
  while(clock()<deadline&&pending()) {
    let delay=backoff;
    try {
      const reading=await read();
      if(!reading.error&&reading.freshness==='fresh'&&reading.observation?.bindingVerified&&
         Date.parse(reading.observation.observedAt)>=completed) {
        await reconcile();
        if(!pending())return;
      }
      if(reading.refreshState==='cooldown') {
        const remaining=Date.parse(reading.nextRefreshAt)-clock();
        if(!Number.isFinite(remaining)||remaining>3600000)return;
        delay=Math.max(100,remaining+50);
      }
      if(['cache-protected','cleanup-pending'].includes(reading.refreshState))return;
    } catch(e) {
      if(!['resource-locked','usage-cache-unwritable'].includes(e.code))throw e;
    }
    if(clock()+delay>=deadline)return;
    await pause(delay);
    backoff=Math.min(15000,backoff*2);
  }
}

async function main(request) {
  const {file,id,createdAt}=request;
  const policy=loadQuotaPolicy(file);
  const pending=()=>readQuotaState(policy).leases.find(l=>l.id===id&&l.createdAt===createdAt);
  const lease=pending();
  if(!lease)return;
  const pool=policy.pools.find(p=>p.key===lease.poolKey)?.id;
  if(!pool)return;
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
      while(Date.now()<completed+VERIFY_GRACE_MS&&!TERMINAL.has(readRun(cfg,id)?.status)) {
        if(!pending())return;
        await sleep(1000);
      }
      await reconcileCachedQuota(policy,pool);
    }});
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url) {
  main(parseRequest(process.argv[2])).catch(()=>{process.exitCode=1;});
}
