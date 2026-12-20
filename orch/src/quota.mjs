// Opt-in subscription admission. Forecast holds are estimates, never provider usage.
import fs from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import crypto from 'node:crypto';
import { buildCompletionRequest } from './usage-completion-request.mjs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setting, loadConfig } from './config.mjs';
import { getUsage, usagePoolKey, validateUsageConfig } from './usage.mjs';
import { OrchError } from './errors.mjs';
import { canonicalId } from './models.mjs';
import { PUBLIC_ADAPTERS, getAdapter } from './adapters/index.mjs';
import { withOperationLock, resolvedPath } from './resources.mjs';
import { keeperFacts, paths, readRun, TERMINAL } from './store.mjs';
import { readArchived } from './archive.mjs';
import { readTailLines, writeFileAtomic } from './util.mjs';

export const MAX_STATE_BYTES=256*1024;
const ID=/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const UNITS=new Set(['percent','tokens','requests','seconds','credits']);
const hash=v=>crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');
function poolContract(policy,pool) {
  const byId=(a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0;
  const windows=pool.windows.map(w=>[w.id,w.unit,w.controller,w.review,w.retry,w.models.map(canonicalId).sort()]).sort(byId);
  const routes=policy.routes.filter(r=>r.pool===pool.id).map(r=>[
    r.binding,routeKey(r),Object.entries(r.costs).map(([id,c])=>[id,c.XS,c.S,c.M]).sort(byId)
  ]).sort(byId);
  return hash([windows,Object.keys(pool.ignore).sort(),pool.capReservesAtForecast,policy.forecastMode,routes]);
}
const fail=(message,code='bad-quota-policy')=>{throw new OrchError(message,code);};

/** Absent `--capability` is fine; a supplied empty or whitespace value is not. */
export function assertCapabilityOption(args, usage) {
  if (!Object.hasOwn(args, 'capability')) return;
  if (typeof args.capability !== 'string' || !args.capability.trim()) {
    fail(`--capability must be a non-empty capability group\nusage: ${usage}`, 'bad-quota-selection');
  }
}
const id=v=>{if(typeof v!=='string'||!ID.test(v))fail('Invalid quota identifier');return v;};
const finite=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0;
function number(v) {if(!finite(v))fail('Quota estimates and reserves must be finite nonnegative numbers');return v;}
function readFile(file,owned=false) {
  if(owned && path.resolve(file)!==resolvedPath(file))fail('Quota state path traverses a link','quota-state-unsafe');
  const s=owned?fs.lstatSync(file):fs.statSync(file);
  if(!s.isFile()||s.size>MAX_STATE_BYTES||(owned&&(s.isSymbolicLink()||s.nlink!==1)))fail('Quota file must be a regular bounded file','quota-state-unsafe');
  return JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
}

/** Bind an explicit capability/forecast policy to already validated subscription accounts. */
export function validateQuotaPolicy(raw,usageConfig,baseDir) {
  try {
    if(raw?.version!==1||typeof raw.usageConfig!=='string'||!raw.usageConfig||typeof raw.stateRoot!=='string'||!raw.stateRoot||!Array.isArray(raw.pools)||!raw.pools.length||raw.pools.length>8||!Array.isArray(raw.routes)||!raw.routes.length||raw.routes.length>128)fail('Invalid quota policy');
    const forecastMode=raw.forecastMode===undefined?'advisory':raw.forecastMode;
    if(!['enforce','advisory'].includes(forecastMode))fail('forecastMode must be enforce or advisory');
    const pools=raw.pools.map(p=>{
      const source=usageConfig.pools.find(x=>x.id===p.id);
      if(!source||source.billing!=='subscription'||!Array.isArray(p.windows)||!p.windows.length||p.windows.length>32)fail('Quota policy requires bound subscription windows');
      const windows=p.windows.map(w=>{
        if(!UNITS.has(w.unit))fail('Spend and credit balances cannot supply subscription quota');
        if(w.models!=null&&(!Array.isArray(w.models)||w.models.length>16||w.models.some(m=>typeof m!=='string'||!m)))fail('Invalid window model scope');
        return {id:id(w.id),unit:w.unit,controller:number(w.controller),review:number(w.review),retry:number(w.retry),warn:number(w.warn),models:w.models??[]};
      });
      if(new Set(windows.map(w=>w.id)).size!==windows.length)fail('Duplicate quota windows');
      const ignore=p.ignore??{};
      if(typeof ignore!=='object'||Array.isArray(ignore)||Object.keys(ignore).length>32)fail('Invalid ignored windows');
      for(const [key,reason] of Object.entries(ignore))if(!ID.test(key)||typeof reason!=='string'||!reason.trim()||reason.length>256||windows.some(w=>w.id===key))fail('Ignored windows need distinct IDs and explanations');
      if(p.capReservesAtForecast!==undefined&&typeof p.capReservesAtForecast!=='boolean')fail('capReservesAtForecast must be boolean');
      return {id:source.id,key:usagePoolKey(source),windows,ignore:{...ignore},capReservesAtForecast:p.capReservesAtForecast!==false};
    });
    if(new Set(pools.map(p=>p.id)).size!==pools.length||new Set(pools.map(p=>p.key)).size!==pools.length)fail('Billing aliases must share one policy pool');
    const routes=raw.routes.map(r=>{
      const binding=usageConfig.bindings.find(b=>b.id===r.binding),pool=pools.find(p=>p.id===binding?.pool);
      if(!binding||!binding.model||!pool)fail('Each quota route needs an exact model/account/role binding');
      const costs={};
      for(const w of pool.windows) {
        if(w.models.length&&!w.models.some(m=>canonicalId(m)===canonicalId(binding.model)))continue;
        const c=r.costs?.[w.id];
        if(!c||Object.keys(c).some(k=>!['XS','S','M'].includes(k)))fail('Every blocking window needs per-size forecasts');
        costs[w.id]={};
        for(const size of ['XS','S','M']) {if(number(c[size])===0)fail('Launch forecasts must be positive');costs[w.id][size]=c[size];}
      }
      if(!Object.keys(costs).length||Object.keys(r.costs??{}).some(k=>!Object.hasOwn(costs,k)))fail('Invalid route forecast windows');
      return {binding:binding.id,role:binding.role,cli:binding.harness,model:binding.model,pool:pool.id,poolKey:pool.key,capability:id(r.capability),costs};
    });
    if(new Set(routes.map(r=>JSON.stringify([r.role,r.cli,r.model]))).size!==routes.length)fail('Duplicate or ambiguous quota routes');
    if(!Array.isArray(raw.localRoutes??[])||(raw.localRoutes??[]).length>64)fail('Invalid local routes');
    const localRoutes=(raw.localRoutes??[]).map(r=>{
      if(!['worker','reviewer','controller'].includes(r.role)||getAdapter(r.cli).lane!=='local'||typeof r.model!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9_./:-]{0,119}$/.test(r.model))fail('Unmetered routes require an explicitly selected local adapter/model');
      return {cli:r.cli,model:r.model,role:r.role,capability:id(r.capability)};
    });
    if(new Set([...routes,...localRoutes].map(r=>JSON.stringify([r.role,r.cli,r.model]))).size!==routes.length+localRoutes.length)fail('Ambiguous local/subscription route');
    const managedHarnesses=raw.managedHarnesses??null;
    if(managedHarnesses!==null&&(!Array.isArray(managedHarnesses)||!managedHarnesses.length||
        new Set(managedHarnesses).size!==managedHarnesses.length||managedHarnesses.some(cli=>!PUBLIC_ADAPTERS.includes(cli))||
        routes.some(route=>!managedHarnesses.includes(route.cli))))fail('Scoped quota policy needs managed harnesses covering every subscription route');
    return {version:1,forecastMode,usageConfig:path.resolve(baseDir,raw.usageConfig),stateRoot:path.resolve(baseDir,raw.stateRoot),pools,routes,localRoutes,managedHarnesses};
  } catch(e) {if(e instanceof OrchError&&e.code==='bad-quota-policy')throw e;fail('Invalid quota policy: explicitly bind subscription pools, capabilities, windows, reserves and forecasts');}
}

function quotaFile(policyFile) {
  return policyFile===undefined?setting('ORCH_QUOTA_POLICY','quotaPolicy',null,{isPath:true}):policyFile;
}
export function loadQuotaPolicy(policyFile=undefined) {
  const file=quotaFile(policyFile);
  if(!file)return null;
  try {
    const raw=readFile(path.resolve(file)),base=path.dirname(path.resolve(file));
    const usageFile=path.resolve(base,raw.usageConfig);
    const usageConfig=validateUsageConfig(readFile(usageFile),path.dirname(usageFile));
    return validateQuotaPolicy(raw,usageConfig,base);
  } catch(e) {if(e instanceof OrchError&&e.code==='bad-quota-policy')throw e;fail('Cannot load the explicit quota policy and bound usage configuration');}
}

const applies=(models,model)=>!models?.length||models.some(m=>canonicalId(m)===canonicalId(model));

// Bind observations to the subscription identity, not a reusable policy alias.
const routeKey=r=>hash([r.poolKey,r.binding,r.cli,r.capability,r.model,r.role]);
export const seriesKey=(route,size,window,unit)=>hash([routeKey(route),size,window,unit]);
const HISTORY=8;
export const MAX_GAP_MS=10*60*1000;

function measuredCost(values) {
  const sorted=[...values].sort((a,b)=>a-b);
  return sorted[Math.ceil(sorted.length*0.8)-1]*1.25;
}

function roundCost(estimate,unit) {
  const scale=unit==='percent'?100:unit==='credits'?1000000:1;
  return Math.ceil(estimate*scale)/scale;
}

export function forecastFor(measurements,route,size,rule,mode='enforce') {
  const configuredForecast=route.costs[rule.id]?.[size];
  const key=seriesKey(route,size,rule.id,rule.unit);
  const values=measurements?.[key]??[];
  if(!values.length)return {forecast:configuredForecast,configuredForecast,forecastSource:'configured',sampleCount:0};
  // Nearest-rank P80 plus a margin. Discrete allowances need whole units.
  const raw=measuredCost(values);
  // Early observations may precede billing or include unrelated account use.
  // Retain a quarter of the largest recent charge against delayed billing,
  // bounded by the cold-start floor so one spike cannot raise that floor.
  const floor=mode==='advisory'&&values.length>=3
    ?Math.min(configuredForecast,Math.max(...values))/4:configuredForecast/4;
  const estimate=Math.min(configuredForecast*2,Math.max(floor,raw));
  const forecast=roundCost(estimate,rule.unit);
  return {forecast,configuredForecast,forecastSource:'measured',sampleCount:values.length};
}

// Client names are hints for budgeting only. Never use them for ownership,
// account verification, credentials or permission to launch.
const caller=new AsyncLocalStorage();
const clients=new Map([
    ['codex','codex'],['codex-cli','codex'],['codex-mcp-client','codex'],['codex_desktop','codex'],
    ['codex_cli_rs','codex'],['codex_app_server','codex'],['codex-app-server','codex'],
    ['claude','claude'],['claude-code','claude'],['claude code','claude'],
    ['vibe','vibe'],['mistral-vibe','vibe'],['muse','muse'],['agy','agy'],
    ['antigravity','agy'],['copilot','copilot'],['github copilot','copilot'],['opencode','opencode']
]);
export function withQuotaCaller(name,fn) {
  const label=typeof name==='string'?name.trim().toLowerCase():'';
  return caller.run(clients.get(label)??null,fn);
}

export function shellCaller(env) {
  const codex=!!(env.CODEX_THREAD_ID||env.CODEX_SESSION_ID);
  const claude=env.CLAUDECODE==='1'||!!env.CLAUDE_CODE_SESSION_ID;
  return codex===claude?null:codex?'codex':'claude';
}

function controllerFor(usage) {
  const client=caller.getStore();
  const harness=client===undefined?shellCaller(process.env):client;
  if(!harness)return null;
  const matches=(usage.bindings??[]).filter(b=>b.harness===harness);
  const controllers=matches.filter(b=>b.role==='controller');
  const bindings=controllers.length?controllers:matches;
  if(new Set(bindings.map(b=>b.pool)).size!==1)return null;
  return {harness,pool:bindings[0].pool,models:controllers.map(b=>b.model).filter(Boolean)};
}

function controllerBudget(policy,measurements,controller,pool,rule,size) {
  if(!controller||controller.pool!==pool.id||!rule.controller)return 0;
  const direct=[],proxy=[];
  for(const r of policy.routes) {
    if(r.pool!==pool.id||r.cli!==controller.harness||!['controller','worker'].includes(r.role))continue;
    if(controller.models.length&&!applies(controller.models,r.model))continue;
    if(!applies(rule.models,r.model)||!Object.hasOwn(r.costs,rule.id))continue;
    const values=measurements[seriesKey(r,size,rule.id,rule.unit)];
    if(!values?.length)continue;
    (r.role==='controller'?direct:proxy).push(measuredCost(values));
  }
  const estimates=direct.length?direct:proxy;
  return estimates.length?Math.min(rule.controller,roundCost(Math.max(...estimates),rule.unit)):0;
}

function reviewBudget(policy,measurements,pool,rule,size) {
  if(!pool.capReservesAtForecast||!rule.review)return rule.review;
  const costs=policy.routes.filter(r=>r.pool===pool.id&&r.role==='reviewer'&&applies(rule.models,r.model)&&Object.hasOwn(r.costs,rule.id))
    .map(r=>forecastFor(measurements,r,size,rule,policy.forecastMode).forecast);
  return costs.length?Math.min(rule.review,Math.max(...costs)):0;
}

const MAX_AGE_MS=30*86400000;
function routeForBinding(policy,binding,poolKey=undefined) {
  return policy.routes.find(r=>r.binding===binding&&(poolKey===undefined||r.poolKey===poolKey));
}

function wellFormedSample(policy,s,now) {
  const route=routeForBinding(policy,s?.binding);
  if(!route||typeof s.id!=='string'||!ID.test(s.id))return false;
  if(!Object.hasOwn(route.costs,s.window)||!['XS','S','M'].includes(s.size))return false;
  const rule=policy.pools.find(p=>p.key===route.poolKey)?.windows.find(w=>w.id===s.window);
  if(!rule||rule.unit!==s.unit||s.series!==seriesKey(route,s.size,s.window,s.unit))return false;
  if(![s.before,s.after,s.forecast].every(finite)||!s.forecast||s.before<s.after)return false;
  if(s.unit==='percent'&&s.before>100)return false;
  if(!Number.isFinite((s.before-s.after)*1.25e6))return false;
  if(typeof s.from!=='string'||typeof s.to!=='string')return false;
  const end=Date.parse(s.to);
  return Date.parse(s.from)<end&&end<=now+5000&&now-end<=MAX_AGE_MS;
}

function validSamples(policy,state,now) {
  const valid=[],seen=new Set();
  for(const s of Array.isArray(state.samples)?state.samples:[]) {
    if(!wellFormedSample(policy,s,now))continue;
    const key=s.series+':'+s.id;
    if(seen.has(key))continue;
    seen.add(key);
    const {id,series,binding,size,window,unit,forecast,before,after,from,to}=s;
    valid.push({id,series,binding,size,window,unit,forecast,before,after,from,to});
  }
  return valid.sort((a,b)=>Date.parse(a.to)-Date.parse(b.to));
}

function measurementsFrom(samples) {
  const measurements={};
  for(const s of samples) {
    if(s.before>s.after)(measurements[s.series]??=[]).push(s.before-s.after);
  }
  return measurements;
}

/** Pure decision; candidates must already pass roster/workload/permission/reviewer checks. */
export function evaluateQuota({policy,measurements,usage,leases=[],stateError=null,candidates,role,size,capability,purpose='normal',now=Date.now(),allowUnmanaged=false}) {
  if(!['controller','worker','reviewer'].includes(role)||!['XS','S','M'].includes(size)||!['normal','retry'].includes(purpose)||!ID.test(capability??''))fail('Quota selection needs role, size, capability and normal|retry purpose','bad-quota-selection');
  if(!measurements||typeof measurements!=='object'||Array.isArray(measurements))fail('Quota decision requires a measurements snapshot','bad-quota-selection');
  const session=controllerFor(usage);
  const advisory=policy.forecastMode==='advisory';
  const routes=candidates.map((candidate,index)=>{
    const r=policy.routes.find(r=>r.role===role&&r.cli===candidate.cli&&r.model===candidate.model);
    const result={...candidate,index,forecastRisk:0,pool:r?.pool??null,eligible:false,reasons:[],warnings:[],windows:[],pacingDeficit:null,ordinaryKind:null};
    const reject=why=>{result.reasons.push(why);return result;};
    const local=policy.localRoutes?.some(r=>r.role===role&&r.cli===candidate.cli&&r.model===candidate.model&&r.capability===capability);
    if(local) {
      result.eligible=true;result.ordinaryKind='local';result.warnings.push('explicit unmetered local route; existing serial lane guard applies');return result;
    }
    if(allowUnmanaged&&policy.managedHarnesses&&!policy.managedHarnesses.includes(candidate.cli)) {
      result.eligible=true;result.ordinaryKind='unmanaged';return result;
    }
    if(!r)return reject(`no registered ${role} route for ${capability}`);
    if(r.capability!==capability)return reject(`${role} route qualified for ${r.capability}, requested ${capability}`);
    if(stateError)return reject('shared quota reservations unavailable; inspect protected state');
    if(role!=='controller'&&!PUBLIC_ADAPTERS.includes(candidate.cli)&&!(candidate.cli==='fake'&&process.env.ORCH_ALLOW_FAKE==='1'))return reject('no installed orch launch adapter for this harness');
    const p=policy.pools.find(p=>p.id===r.pool),observed=usage.pools.find(p=>p.id===r.pool);
    if(leases.some(l=>l.poolKey===p.key&&l.contract&&l.contract!==poolContract(policy,p)))return reject('shared pool window/reserve contract changed while holds remain');
    if(!observed||observed.billing!=='subscription'||observed.freshness!=='fresh'||observed.error||!observed.observation?.bindingVerified)return reject(`${p.id}: quota unreadable (subscription observation missing, stale, unbound or failed)`);
    const actual=observed.observation.windows.filter(w=>w.kind==='quota'&&applies(w.models,r.model));
    for(const w of actual)if(!p.windows.some(rule=>rule.id===w.id&&applies(rule.models,r.model))&&!Object.hasOwn(p.ignore,w.id))return reject(`unaccounted quota window ${w.id}`);
    for(const rule of p.windows.filter(w=>applies(w.models,r.model))) {
      const w=actual.find(w=>w.id===rule.id);
      if(!w||!finite(w.remaining))return reject(`${p.id}/${rule.id}: quota unreadable (missing remaining allowance)`);
      if(w.unit!==rule.unit||w.freshness!=='fresh'||(w.resetsAt&&Date.parse(w.resetsAt)<=now))return reject(`${p.id}/${rule.id}: stale or incompatible quota window`);
      if(w.remaining===0)return reject(`${p.id}/${rule.id}: subscription quota exhausted (0 ${w.unit} remaining)`);
      const holds=leases.filter(l=>l.poolKey===p.key).map(l=>Object.hasOwn(l.costs,rule.id)?l.costs[rule.id]:null).filter(Boolean);
      if(holds.some(h=>h.unit!==w.unit||!finite(h.amount)))return reject(`incompatible reservations for ${rule.id}`);
      const held=holds.reduce((a,h)=>a+h.amount,0),remaining=w.remaining-held;
      const estimate=forecastFor(measurements,r,size,rule,policy.forecastMode),forecast=estimate.forecast;
      if(!finite(forecast)||forecast<=0)return reject(`missing forecast for ${rule.id}`);
      const controller=controllerBudget(policy,measurements,session,p,rule,size);
      const review=role==='reviewer'?0:reviewBudget(policy,measurements,p,rule,size);
      const retry=purpose==='retry'?0:p.capReservesAtForecast?Math.min(rule.retry,forecast):rule.retry;
      const reserve=controller+review+retry;
      let pacingDeficit=null;
      if(finite(w.limit)&&w.limit>0&&finite(w.durationMinutes)&&w.durationMinutes>0&&w.resetsAt) {
        const elapsed=1-Math.min(1,Math.max(0,(Date.parse(w.resetsAt)-now)/(w.durationMinutes*60000)));
        pacingDeficit=elapsed-(1-Math.max(0,Math.min(w.limit,remaining))/w.limit);
      }
      result.windows.push({id:w.id,unit:w.unit,reportedRemaining:w.remaining,held,remaining,reserve,controllerReserve:controller,...estimate,pacingDeficit,resetsAt:w.resetsAt,observedAt:observed.observation.observedAt});
      if(remaining<=rule.warn)result.warnings.push(`${p.id}/${w.id}: low subscription headroom; checkpoint controller work`);
      if(remaining<forecast+reserve) {
        const fmt=n=>['tokens','requests','seconds'].includes(w.unit)?String(n)+' '+w.unit:`${Number(n.toPrecision(6))}${w.unit==='percent'?'%':' '+w.unit}`;
        if(advisory) {
          // Compare the tightest window in native units. No inferred cost,
          // hold or reserve can turn a positive provider reading into zero.
          const demand=held+forecast+reserve;
          result.forecastRisk=Math.max(result.forecastRisk,1-w.remaining/demand);
          result.warnings.push(`${p.id}/${w.id}: ${fmt(w.remaining)} reported remaining, ${fmt(demand)} estimated total (${fmt(held)} held + ${fmt(forecast)} forecast + ${fmt(reserve)} reserves). Launch allowed, quota may run out.`);
        } else {
          result.reasons.push(`${p.id}/${w.id}: ${fmt(remaining)} available after ${fmt(held)} held, need ${fmt(forecast+reserve)} (${fmt(forecast)} forecast + ${fmt(reserve)} protected reserves)`);
        }
      }
    }
    if(!result.windows.length)return reject('no applicable known subscription windows');
    result.eligible=!result.reasons.length;
    // A missing cycle cannot be guessed. Existing rotation breaks unpaced ties.
    if(result.windows.every(w=>w.pacingDeficit!=null))result.pacingDeficit=Math.min(...result.windows.map(w=>w.pacingDeficit));
    else result.warnings.push('reset-cycle pacing unknown; using existing rotation within unpaced routes');
    return result;
  });
  const eligible=routes.filter(r=>r.eligible);
  const independent=eligible.some(r=>!r.same_family);
  const preferred=eligible.filter(r=>!independent||!r.same_family);
  const meteredPreferred=preferred.filter(r=>!r.ordinaryKind);
  const paced=meteredPreferred.length>0&&meteredPreferred.every(r=>r.pacingDeficit!=null);
  eligible.sort((a,b)=>{
    const family=!!a.same_family===!!b.same_family?0:a.same_family?1:-1;
    if(family)return family;
    const aOrd=!!a.ordinaryKind,bOrd=!!b.ordinaryKind;
    if(aOrd!==bOrd)return aOrd?1:-1;
    if(a.forecastRisk!==b.forecastRisk)return a.forecastRisk-b.forecastRisk;
    if(!aOrd&&paced)return (b.pacingDeficit??-1)-(a.pacingDeficit??-1)||a.index-b.index;
    return a.index-b.index;
  });
  const best=eligible[0];
  let allocationMode='rotation-unknown-cycle',reason='deferred: no candidate routes';
  if(!best&&routes.length)reason='deferred: '+routes.map(r=>`${r.cli}/${r.model}: ${r.reasons.join('; ')}`).join(' | ');
  if(best?.ordinaryKind){
    allocationMode='ordinary-fallback';
    reason=`no eligible subscription route in the preferred family band; selected an ordinary ${best.ordinaryKind} route`;
  }else if(best&&paced){
    allocationMode='reset-cycle';
    reason='equal-capability subscription allocation by limiting reset-cycle deficit and rotation';
  }else if(best){
    reason='equal-capability rotation: reset-cycle metadata incomplete; do not starve unpaced subscriptions';
  }
  if(advisory&&best&&!best.ordinaryKind) {
    if(best.forecastRisk>0)reason='Advisory quota: '+best.warnings.join(' ');
    else if(meteredPreferred.some(r=>r.forecastRisk>0))reason='Preferred a route with enough estimated headroom. '+reason;
  }
  return {enabled:true,estimates:true,forecastMode:policy.forecastMode??'enforce',capability,role,size,purpose,allocationMode,pick:best?{cli:best.cli,model:best.model,pool:best.pool}:null,deferred:!best,reason,routes};
}

const stateFile=p=>path.join(p.stateRoot,'quota','reservations.json');
export function readQuotaState(policy) {
  try {
    const state=readFile(stateFile(policy),true);
    if(state?.version!==1||!Array.isArray(state.leases)||state.leases.length>256)throw new Error();
    const ids=new Set();
    for(const l of state.leases) {
      if(!ID.test(l.id)||ids.has(l.id)||!/^[a-f0-9]{64}$/.test(l.poolKey)||!/^[a-f0-9]{64}$/.test(l.contract)||typeof l.runRoot!=='string'||!path.isAbsolute(l.runRoot)||!Number.isFinite(Date.parse(l.createdAt))||!l.costs||Array.isArray(l.costs)||typeof l.costs!=='object'||!Object.keys(l.costs).length||Object.keys(l.costs).length>32)throw new Error();
      ids.add(l.id);
      for(const [key,h] of Object.entries(l.costs))if(!ID.test(key)||!UNITS.has(h?.unit)||!finite(h.amount)||h.amount<=0)throw new Error();
    }
    return state;
  } catch(e) {if(e.code==='ENOENT')return {version:1,leases:[]};fail('Quota reservations unreadable or unsafe; admission deferred, inspect shared state','quota-state-unsafe');}
}
// Keep the newest samples per route. Under byte pressure discard zero
// readings first, then the oldest item in the most represented series.
export function retainSamples(policy,state,now=Date.now()) {
  const counts=new Map();
  const recent=validSamples(policy,state,now).reverse().filter(s=>{
    const zero=s.before===s.after,key=s.series+(zero?':zero':'');
    const count=(counts.get(key)??0)+1;
    counts.set(key,count);
    return count<=(zero?1:HISTORY);
  }).reverse();
  let bytes=Buffer.byteLength(JSON.stringify({...state,samples:recent}));
  if(bytes<=MAX_STATE_BYTES)return recent;
  counts.clear();
  for(const s of recent)if(s.before>s.after)counts.set(s.series,(counts.get(s.series)??0)+1);
  while(bytes>MAX_STATE_BYTES&&recent.length) {
    let i=recent.findIndex(s=>s.before===s.after);
    if(i<0) {
      const max=Math.max(...counts.values());
      i=recent.findIndex(s=>counts.get(s.series)===max);
      counts.set(recent[i].series,max-1);
    }
    const [removed]=recent.splice(i,1);
    bytes-=Buffer.byteLength(JSON.stringify(removed))+(recent.length?1:0);
  }
  return recent;
}

function writeState(policy,state) {
  readQuotaState(policy);
  const file=stateFile(policy);
  const output={...state,samples:retainSamples(policy,state)};
  // Use the exact representation budgeted in retainSamples. Pretty-printing
  // here can publish a file larger than readQuotaState will accept.
  const encoded=JSON.stringify(output);
  if(path.resolve(file)!==resolvedPath(file)||Buffer.byteLength(encoded)>MAX_STATE_BYTES)fail('Quota reservation storage is unsafe or full','quota-state-unsafe');
  writeFileAtomic(file,encoded);
}

function runQualifies(route,l,run,facts) {
  if(!route||l.baseline.identity!==routeKey(route))return false;
  if(facts.workerExit?.code!==0||run?.status!=='completed')return false;
  if(run.model_verified!==true||run.model_mismatch===true||!run.model_actual)return false;
  if(canonicalId(run.model_actual)!==canonicalId(route.model)||run.cli!==route.cli)return false;
  if(run.role!==(route.role==='reviewer'?'review':'implement'))return false;
  return run.quota?.reservation===l.id&&run.quota.size===l.baseline.size;
}

function collectSamples(policy,l,run,facts,completed,observation) {
  const start=l.baseline;
  const route=routeForBinding(policy,start.binding,l.poolKey);
  if(!runQualifies(route,l,run,facts))return [];
  const lead=Date.parse(facts.spawned)-Date.parse(start.at);
  const lag=Date.parse(observation.observedAt)-completed;
  if(!(lead>=0&&lead<=MAX_GAP_MS&&lag>=0&&lag<=MAX_GAP_MS&&Date.parse(start.at)<completed))return [];
  const samples=[];
  for(const [window,cost] of Object.entries(l.costs)) {
    const before=start.windows?.[window],after=observation.windows.find(w=>w?.id===window);
    if(!before||!after||((before.reset||after.resetsAt)&&Date.parse(before.reset)!==Date.parse(after.resetsAt)))continue;
    samples.push({id:l.id,series:seriesKey(route,start.size,window,cost.unit),binding:start.binding,
      size:start.size,window,unit:cost.unit,forecast:cost.amount,before:before.remaining,
      after:after.remaining,from:start.at,to:observation.observedAt});
  }
  return samples;
}

export const HOLD_TIMEOUT_MS=24*3600000;
export function completionTime(facts) {
  const closed=facts.workerExit&&facts.streamsClosed==='streams-closed'&&facts.keeperExit?.write_failures===0;
  return Date.parse(closed?facts.keeperExit.at:!facts.spawned?facts.blocked?.at:null);
}
export const VERIFY_GRACE_MS=8*60000;
function completionEvidence(policy,l,usage) {
  const pool=policy.pools.find(p=>p.key===l.poolKey);
  if(!pool)return null;
  const reading=usage.pools.find(o=>o.id===pool.id);
  // A frozen reading was checked while fresh. Bind it to this lease and
  // pool and recheck its window data, independent of later collector outages.
  const frozen=l.ending?.poolKey===l.poolKey&&l.ending?.reservation===l.id&&l.contract===poolContract(policy,pool);
  if(!frozen&&(!reading||reading.freshness!=='fresh'||reading.error||!reading.observation?.bindingVerified))return null;
  const observation=frozen?l.ending:reading.observation;
  const cfg=loadConfig(l.runRoot),archived=readArchived(cfg,'run',l.id);
  const facts=archived?.facts??keeperFacts(readTailLines(paths(cfg,l.id).keeper,32768));
  const completed=completionTime(facts);
  if(!Number.isFinite(completed)||!(Date.parse(observation.observedAt)>=completed))return null;
  for(const [id,cost] of Object.entries(l.costs)) {
    const w=observation.windows.find(w=>w.id===id);
    if(!w||w.kind!=='quota'||w.unit!==cost.unit||w.freshness!=='fresh'||!finite(w.remaining))return null;
  }
  return {pool,observation,cfg,archived,facts,completed,frozen};
}

export function reconcileQuota(policy,state,usage,now=Date.now()) {
  const samples=Array.isArray(state.samples)?state.samples.slice():[],leases=[];
  for(const l of state.leases) {
    let evidence;
    try { evidence=completionEvidence(policy,l,usage); } catch { /* Unknown completion stays held. */ }
    if(!evidence) {
      // Expire only the estimate. Never infer that a process exited or learn a charge.
      if(now-Date.parse(l.createdAt)<HOLD_TIMEOUT_MS)leases.push(l);
      continue;
    }
    const {pool,observation,cfg,archived,facts,completed,frozen}=evidence;
    if(!facts.spawned||!l.baseline||l.contract!==poolContract(policy,pool))continue;
    let run;
    try {run=archived?.record??readRun(cfg,l.id);} catch {continue;}
    // If another refresh beats the monitor, freeze the end reading. A later
    // launch can then start its own interval without corrupting this sample.
    if(l.baseline.monitored&&run&&!TERMINAL.has(run.status)&&now<completed+VERIFY_GRACE_MS) {
      const ending=frozen?l.ending:{poolKey:l.poolKey,reservation:l.id,observedAt:observation.observedAt,windows:observation.windows
        .filter(w=>Object.hasOwn(l.costs,w.id)).map(({id,kind,unit,freshness,remaining,resetsAt})=>({id,kind,unit,freshness,remaining,resetsAt}))};
      leases.push({...l,ending});
      continue;
    }
    samples.push(...collectSamples(policy,l,run,facts,completed,observation));
  }
  // New and persisted samples pass the same validation in retainSamples.
  const next={...state,leases,samples};
  return {...next,samples:retainSamples(policy,next,now)};
}

function quotaDeltas(policy,samples,measurements) {
  return samples.slice(-32).flatMap(s=>{
    const route=routeForBinding(policy,s.binding);
    const current=forecastFor(measurements,route,s.size,{id:s.window,unit:s.unit},policy.forecastMode);
    return [{id:s.id,pool:route.pool,model:route.model,role:route.role,size:s.size,window:s.window,unit:s.unit,current,
      forecast:s.forecast,before:s.before,after:s.after,accountDelta:s.before-s.after,from:s.from,to:s.to}];
  });
}

function policyUsage(policy,options={}) {
  const expectedPoolKeys=Object.fromEntries(policy.pools.map(p=>[p.id,p.key]));
  return getUsage({stateRoot:policy.stateRoot,configFile:policy.usageConfig,expectedPoolKeys,...options});
}

export function reconcileCachedQuota(policy,pool=undefined,now=undefined) {
  return withOperationLock({stateRoot:policy.stateRoot},'quota-admission',async()=>{
    const expectedPoolKey=pool?policy.pools.find(p=>p.id===pool)?.key:undefined;
    const cached=pool?await getUsage({stateRoot:policy.stateRoot,configFile:policy.usageConfig,pool,expectedPoolKey,now})
      :await policyUsage(policy,{now});
    const old=readQuotaState(policy),next=reconcileQuota(policy,old,cached,now);
    if(hash(next.leases)!==hash(old.leases))writeState(policy,next);
    return next;
  },5000);
}

/** Cached snapshots never create/reconcile state. Refresh can retire confirmed holds. */
export async function quotaSnapshot({policyFile=undefined,refresh=false,now=undefined}={}) {
  const policy=loadQuotaPolicy(policyFile);
  if(!policy)return {enabled:false,policy:null,usage:null,leases:[],warnings:[]};
  const usage=await policyUsage(policy,{refresh,now});
  let state={version:1,leases:[]},stateError=null;
  try {state=readQuotaState(policy);
  if(refresh)state=await reconcileCachedQuota(policy,undefined,now);
  } catch(e) {if(!['quota-state-unsafe','resource-locked','resource-path-unsafe'].includes(e.code))throw e;stateError=e.code;}
  const warnings=[];
  if(stateError)warnings.push('shared quota reservations unknown; subscription admission deferred');
  for(const l of state.leases) {
    const age=Math.max(0,Math.floor(((now??Date.now())-Date.parse(l.createdAt))/60000));
    const pool=policy.pools.find(p=>p.key===l.poolKey);
    if(l.helperFailed)warnings.push('hold '+l.id+': automatic quota check failed, refresh to reconcile');
    if(!pool||age>=1440) {
      const reason=!pool?'subscription account no longer in policy':'still awaiting completion evidence or a usable quota reading';
      warnings.push('hold '+l.id+' ('+age+' min): '+reason+'; inspect before recovery');
    }
  }
  for(const p of policy.pools) {
    const o=usage.pools.find(o=>o.id===p.id);
    if(o?.freshness!=='fresh'||o.error)warnings.push(`${p.id}: quota unreadable or stale`);
    else for(const w of p.windows) {
      const actual=o.observation?.windows.find(x=>x.id===w.id);
      const held=state.leases.filter(l=>l.poolKey===p.key).reduce((sum,l)=>sum+(l.costs[w.id]?.amount??0),0);
      if(actual?.freshness!=='fresh'||actual.remaining==null)warnings.push(`${p.id}/${w.id}: quota unreadable or stale`);
      else if(actual.remaining-held<=w.warn)warnings.push(`${p.id}/${w.id}: low headroom; checkpoint controller work`);
    }
  }
  const samples=retainSamples(policy,state,now),measurements=measurementsFrom(samples);
  return {enabled:true,policy,measurements,usage,leases:state.leases,stateError,warnings,accountDeltas:quotaDeltas(policy,samples,measurements)};
}

// The launching CLI may already be gone at completion. Keep telemetry separate
// from the keeper, monitor and worker, including for --no-monitor launches.
export async function markHelperFailed(policy,lease) {
  try {
    await withOperationLock({stateRoot:policy.stateRoot},'quota-admission',()=>{
      const state=readQuotaState(policy);
      const held=state.leases.find(l=>l.id===lease.id&&l.createdAt===lease.createdAt);
      if(held){held.helperFailed=true;writeState(policy,state);}
    },5000);
  } catch { /* A damaged store already reports a state error. */ }
}
function scheduleCompletion(file,lease,result,policy) {
  const helper=fileURLToPath(new URL('./usage-completion.mjs',import.meta.url));
  const child=spawn(process.execPath,[helper,buildCompletionRequest(file,lease,result)],{
    cwd:path.dirname(helper),detached:true,windowsHide:true,stdio:'ignore',
  });
  child.once('error',()=>void markHelperFailed(policy,lease));
  child.unref();
}

/** Atomic forecast hold precedes all launch side effects. Never reroutes a direct launch. */
export async function withQuotaAdmission({args,cfg,cli,model,role,id,checkOnly=false},launch) {
  const file=quotaFile(args['quota-policy']);
  const policy=loadQuotaPolicy(file);
  // An unmanaged harness bypasses quota, but an explicit local route for it must still
  // reach the local-route branch below: skipping it would drop the `billing: 'local'`
  // result and the run-record provenance.
  const matchesLocalRoute=()=>policy?.localRoutes?.some(r=>r.role===(role==='review'?'reviewer':'worker')&&r.cli===cli&&r.model===model&&r.capability===args.capability)===true;
  if(!policy||(policy.managedHarnesses&&!policy.managedHarnesses.includes(cli)&&!matchesLocalRoute()))return launch(null,()=>{});
  if(!args.capability||!args.size)fail('Quota-managed launches require --capability and --size','bad-quota-selection');
  if(!['XS','S','M'].includes(args.size)||!['normal','retry'].includes(args['quota-purpose']??'normal'))fail('Invalid quota size or purpose','bad-quota-selection');
  if(policy.localRoutes.some(r=>r.role===(role==='review'?'reviewer':'worker')&&r.cli===cli&&r.model===model&&r.capability===args.capability))return launch({billing:'local',reserved:false,capability:args.capability,size:args.size},()=>{});
  await policyUsage(policy,{refresh:true});
  const reservation=await withOperationLock({stateRoot:policy.stateRoot},'quota-admission',async()=>{
    const usage=await policyUsage(policy);
    const old=readQuotaState(policy),state=reconcileQuota(policy,old,usage);
    if(hash(state.leases)!==hash(old.leases))writeState(policy,state);
    const decision=evaluateQuota({policy,measurements:measurementsFrom(state.samples),usage,leases:state.leases,candidates:[{cli,model}],role:role==='review'?'reviewer':'worker',size:args.size,capability:args.capability,purpose:args['quota-purpose']??'normal'});
    if(!decision.pick)fail(`${decision.reason}. Use orch pick with the same capability for equal alternatives. Running jobs continue.`, 'quota-deferred');
    if(state.leases.length>=256||state.leases.some(l=>l.id===id))fail('Quota reservation capacity exhausted or run ID already reserved','quota-deferred');
    if(checkOnly)return null;
    const route=decision.routes[0],p=policy.pools.find(p=>p.id===route.pool);
    const lease={id,poolKey:p.key,contract:poolContract(policy,p),runRoot:path.resolve(cfg.stateRoot),createdAt:new Date().toISOString(),costs:Object.fromEntries(route.windows.map(w=>[w.id,{unit:w.unit,amount:w.forecast}]))};
    // Reconciliation above releases prior jobs or freezes their ending when
    // this reading separates the intervals. Without that boundary a delta
    // spans both jobs even if their processes never ran at the same time.
    const selected=policy.routes.find(r=>r.cli===cli&&r.model===model&&r.role===decision.role);
    const windows=Object.fromEntries(route.windows.map(w=>[w.id,{remaining:w.reportedRemaining,reset:w.resetsAt}]));
    const displaced=[];
    for(const prior of state.leases) {
      if(prior.poolKey!==p.key||prior.ending)continue;
      for(const window of Object.keys(lease.costs)) {
        if(!Object.hasOwn(prior.costs,window))continue;
        delete windows[window];
        // Only failed preflights undo an overlap. Count them per window
        // so nested failures can finish in either order without restoring
        // a baseline contaminated by a third job that actually launched.
        const before=prior.baseline?.windows?.[window];
        const previous=prior.overlaps?.[window];
        if(before||previous) {
          displaced.push({id:prior.id,createdAt:prior.createdAt,window});
          const blocked=previous??{count:0,before};
          blocked.count++;
          (prior.overlaps??={})[window]=blocked;
          if(before) {
            const remaining={...prior.baseline.windows};
            delete remaining[window];
            if(Object.keys(remaining).length)prior.baseline={...prior.baseline,windows:remaining};
            else {prior.displacedBase={...prior.baseline,windows:{}};delete prior.baseline;}
          }
        }
      }
    }
    if(Object.keys(windows).length)Object.assign(lease,{baseline:{binding:selected.binding,identity:routeKey(selected),monitored:!args['no-monitor'],size:args.size,at:route.windows[0].observedAt,windows}});
    writeState(policy,{...state,leases:[...state.leases,lease]});
    return {lease,decision,displaced};
  },5000);
  if(!reservation)return;
  let attempted=false;
  try {
    const result=await launch({reservation:id,forecastMode:reservation.decision.forecastMode,pool:reservation.decision.pick.pool,capability:args.capability,size:args.size,purpose:args['quota-purpose']??'normal',estimates:true,windows:reservation.decision.routes[0].windows,warnings:reservation.decision.routes[0].warnings},()=>{attempted=true;});
    if(result?.admission==='acquired'&&result.id===id) {
      try {scheduleCompletion(file,reservation.lease,result,policy);} catch { await markHelperFailed(policy,reservation.lease); }
    }
    return result;
  }
  catch(e) {
    if(!attempted)try {await withOperationLock({stateRoot:policy.stateRoot},'quota-admission',()=>{
      // A concurrent admission can discard a baseline without changing ownership.
      const identity=lease=>hash({...lease,baseline:undefined,overlaps:undefined,displacedBase:undefined});
      const state=readQuotaState(policy);
      const leases=state.leases.filter(l=>identity(l)!==identity(reservation.lease));
      if(leases.length===state.leases.length)return;
      for(const saved of reservation.displaced) {
        const prior=leases.find(l=>l.id===saved.id&&l.createdAt===saved.createdAt);
        const blocked=prior?.overlaps?.[saved.window];
        if(!blocked||prior.ending||--blocked.count>0)continue;
        delete prior.overlaps[saved.window];
        if(!Object.keys(prior.overlaps).length)delete prior.overlaps;
        prior.baseline??=prior.displacedBase;
        delete prior.displacedBase;
        prior.baseline.windows[saved.window]=blocked.before;
      }
      writeState(policy,{...state,leases});
    },20000);}catch { /* Unknown state stays held. Never mask the launch error. */ }
    throw e;
  }
}

export async function cmdQuota(args,io) {
  if(args._.length||Object.keys(args).some(k=>!['_','json','quota-policy','refresh','state-root'].includes(k)))fail('Usage: orch quota [--quota-policy <private file>] [--refresh] [--json]','bad-quota-selection');
  const snapshot=await quotaSnapshot({policyFile:args['quota-policy'],refresh:args.refresh===true});
  const out={enabled:snapshot.enabled,forecastMode:snapshot.policy?.forecastMode??null,estimates:true,usage:snapshot.usage,stateError:snapshot.stateError??null,holds:snapshot.stateError?null:snapshot.leases.map(l=>({id:l.id,poolKey:l.poolKey,createdAt:l.createdAt,costs:l.costs})),accountDeltas:snapshot.accountDeltas??[],warnings:snapshot.warnings};
  if(args.json)io.log(JSON.stringify(out));
  else io.log(out.enabled?`${out.holds?.length??'unknown'} forecast holds; ${out.warnings.join('; ')||'no low-headroom warnings'}`:'Subscription quota policy is disabled.');
  return out;
}
