import { loadConfig } from '../config.mjs';
import { readRun } from '../store.mjs';
import { validateTask } from '../routing.mjs';
import { canonicalId } from '../models.mjs';
import { readSettings } from './settings.mjs';
import { effectiveTask, selectImplementation } from './task-routing.mjs';

/** Read current policy and prepare a resolver; the transaction binds the returned identity again. */
export async function operatorRouteResolver(store, id, stateRoot) {
  try {
    const cfg = loadConfig(stateRoot), item = store.getItem(id), run = store.currentRun(id), settings = readSettings(store);
    const original = run?.run_id && readRun(cfg, run.run_id), raw = original?.routing?.task;
    if (!item || !run || !raw || !item.spec.class || !item.capability) return () => null;
    const task = validateTask(raw);
    const sameSet = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
    if (Number(task.class[1]) < Number(item.spec.class[1]) || task.size !== item.size || task.capability !== item.capability ||
        (item.spec.task && (task.type !== item.spec.task.type || task.contextTokens !== item.spec.task.contextTokens ||
          (item.spec.task.risk === 'critical' && task.risk !== 'critical') ||
          !sameSet(task.tools, item.spec.task.tools) || !sameSet(task.modalities, item.spec.task.modalities)))) return () => null;
    const selections = {};
    const rulesKey = `routing-rules:${item.project}`;
    const savedRules = store.kvGet(rulesKey);
    const effective = effectiveTask(task, item.spec.allowlist, JSON.parse(savedRules || '[]'));
    const excludedModels = store.q('SELECT route_json FROM runs WHERE item = ?').all(id).flatMap(r => { try { const model = JSON.parse(r.route_json || 'null')?.model; return model ? [model] : []; } catch { return []; } });
    for (const tier of ['T1', 'T2', 'T3']) {
      try { selections[tier] = await selectImplementation({ cfg, ...effective, cloud: true, allowed: settings.review.tiers[tier]?.implementers || [], excludedModels }); }
      catch { selections[tier] = null; }
    }
    return context => {
      const binding = (() => { try { return JSON.parse(store.kvGet(`correction-run:${run.id}`) || 'null'); } catch { return null; } })();
      const tiers = ['T0', 'T1', 'T2', 'T3'], tier = binding?.tier === 'local' ? 'T0' : binding?.tier;
      const index = tiers.indexOf(tier);
      if (index < 0) return null;
      const next = tiers[index + 1];
      const currentSettings = readSettings(store);
      const routes = currentSettings.review.tiers[next]?.implementers;
      if (!next || !Array.isArray(routes) || context.run?.id !== run.id || store.kvGet(rulesKey) !== savedRules) return null;
      const route = selections[next];
      if (!route || !routes.some(r => r.cli === route.cli && canonicalId(r.model) === canonicalId(route.model) && (r.profile == null || r.profile === route.profile))) return null;
      const confirmedIds = context.answers.filter(a => a.status === 'confirmed').map(a => a.id).sort();
      if (context.kind === 'advice') return { runId: run.id, snapshot: context.row.snapshot, tier: next, confirmedIds, route };
      if (context.kind === 'finding') return { identity: context.row, tier: next, confirmedIds, route };
      return { runId: run.id, attempt: run.attempt, snapshot: context.evidence?.source?.snapshot, tier: next, confirmedIds, route };
    };
  } catch { return () => null; }
}
