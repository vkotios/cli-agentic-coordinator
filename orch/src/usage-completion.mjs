// Detached once per admitted subscription run. Reads the keeper's existing
// evidence and never writes the run directory or participates in the lane.
import fs from 'node:fs';
import { loadConfig } from './config.mjs';
import { readProcessTable, verifyIdentity } from './procs.mjs';
import { loadQuotaPolicy, readQuotaState, reconcileCachedQuota } from './quota.mjs';
import { keeperFacts, paths, readRun, TERMINAL } from './store.mjs';
import { getUsage } from './usage.mjs';
import { readTailLines, sleep } from './util.mjs';

const [file,id,createdAt,pid,birth,mode]=process.argv.slice(2);

async function waitForCompletion(lease) {
  const cfg=loadConfig(lease.runRoot),run=paths(cfg,id);
  let checkAt=Date.now()+60000;
  while(fs.existsSync(run.record)) {
    const facts=keeperFacts(readTailLines(run.keeper,32768));
    if(facts.keeperExit) {
      if(!facts.workerExit||facts.streamsClosed!=='streams-closed'||facts.keeperExit.write_failures!==0)return;
      // Model verification is published shortly after the keeper exits.
      const deadline=Date.now()+30000;
      while(mode==='monitored'&&Date.now()<deadline&&!TERMINAL.has(readRun(cfg,id)?.status))await sleep(250);
      return Date.parse(facts.keeperExit.at);
    }
    if(Date.now()>=checkAt) {
      const table=await readProcessTable({pids:[Number(pid)]});
      const {verdict}=verifyIdentity(Number(pid),birth||null,table);
      if(['gone','mismatch'].includes(verdict)&&!keeperFacts(readTailLines(run.keeper,32768)).keeperExit)return;
      checkAt=Date.now()+60000;
    }
    await sleep(1500);
  }
}

async function main() {
  const policy=loadQuotaPolicy(file);
  const pending=()=>readQuotaState(policy).leases.find(l=>l.id===id&&l.createdAt===createdAt);
  const lease=pending();
  if(!lease)return;
  const pool=policy.pools.find(p=>p.key===lease.poolKey)?.id;
  if(!pool)return;
  const completed=await waitForCompletion(lease);
  if(!Number.isFinite(completed))return;
  const options={stateRoot:policy.stateRoot,configFile:policy.usageConfig,pool,expectedPoolKey:lease.poolKey};
  // Another completion or admission may already have collected this reading.
  // Wait outside both locks, respecting the configured collector cooldown.
  let busyChecks=0,waited=false;
  while(pending()) {
    const [reading]=(await getUsage({...options,refresh:true})).pools;
    if(!reading.error&&reading.freshness==='fresh'&&Date.parse(reading.observation?.observedAt)>=completed) {
      await reconcileCachedQuota(policy,pool);
      return;
    }
    if(reading.refreshState==='refresh-busy'&&busyChecks++<35)await sleep(1000);
    else if(reading.refreshState==='cooldown'&&!waited) {
      waited=true;
      const delay=Date.parse(reading.nextRefreshAt)-Date.now();
      if(!Number.isFinite(delay)||delay>3600000)return;
      await sleep(Math.max(100,delay+50));
    } else return; // A failed read leaves the hold for ordinary reconciliation.
  }
}

main().catch(()=>{process.exitCode=1;});
