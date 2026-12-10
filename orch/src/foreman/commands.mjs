// `orch enqueue` and `orch foreman ...`: thin wrappers over api.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { OrchError } from '../errors.mjs';
import { openStore, addProject, setProjectSetup, enqueue, submitPlan, approvePlan, abandonPlan, showPlan, reviewPlan, addPlanFixItem, resolvePlanFeedback, closeGoal, parkItem, requeueItem, archiveItem, acceptItem, summary, answerCheck, requestCheckNow, showOperatorReview, startOperatorReview, validateOperatorReview, skipOperatorAdvice, readOperatorReviewDiff, publicForemanEvent, overrideOperatorReviewPass, overrideOperatorReviewChanges, addProjectLearning, listProjectLearnings, promoteProjectLearning, listSupersededAttempts, cleanupSupersededAttempt } from './api.mjs';
import { runForeman } from './daemon.mjs';
import { foremanHolder } from './lock.mjs';
import { readSettings, saveSettings, stripUrlUserinfo, redactDeliverySettings, preserveRedactedDeliveryUrls } from './settings.mjs';
import { loadConfig } from '../config.mjs';
import { operatorRouteResolver } from './operator-route.mjs';
import { compileSafePattern } from './task-routing.mjs';
import { deriveAttention, formatAttentionText } from './attention.mjs';
import { buildDigest, formatDigestText } from './digest.mjs';
import { DRILL_SOURCE_HASH, runLoopDrills } from './drill.mjs';
import { runAcceptanceCanary } from './canary.mjs';

function actorOf(args) {
  const by = args.by;
  return typeof by === 'string' && by.trim() ? by.trim().slice(0, 60) : 'cli';
}

function out(args, io, obj, text) {
  io.log(args.json ? JSON.stringify(obj, null, 2) : text);
  return obj;
}

function readItem(args) {
  let text;
  if (typeof args.item === 'string') text = args.item;
  else if (typeof args.file === 'string') {
    const file = path.resolve(args.file);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new OrchError(`--file does not exist: ${file}`, 'foreman-bad-item');
    text = fs.readFileSync(file, 'utf8');
  } else throw new OrchError('usage: orch enqueue --file <item.json> | --item <json>', 'missing-arg');
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new OrchError(`the item is not valid JSON (${error.message})`, 'foreman-bad-item');
  }
}

/** `--plan` takes a path to a plan JSON file, or the plan JSON itself. */
function readPlan(args) {
  const value = args.plan;
  if (typeof value !== 'string' || !value.trim()) throw new OrchError('usage: orch enqueue --plan <plan.json> | --item <json>', 'missing-arg');
  let text = value;
  if (!value.trimStart().startsWith('{')) {
    const file = path.resolve(value);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new OrchError(`--plan does not exist: ${file}`, 'foreman-bad-plan');
    text = fs.readFileSync(file, 'utf8');
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new OrchError(`the plan is not valid JSON (${error.message})`, 'foreman-bad-plan');
  }
}

export async function cmdEnqueue(args, io = console) {
  const store = openStore(args['state-root']);
  try {
    if (args.plan !== undefined) {
      try {
        const result = submitPlan(store, readPlan(args), actorOf(args));
        const view = { plan: result.plan, goal: result.goal, mapping: result.mapping, sha256: result.sha256 };
        out(args, io, view, `plan ${result.plan.id} submitted (${result.plan.state}) sha256 ${result.sha256}; ${Object.keys(result.mapping).length} item(s) enqueued; approve it with: orch foreman plan approve ${result.plan.id} --sha ${result.sha256}`);
        return { ...view, exitCode: 0 };
      } catch (error) {
        if (error.code === 'foreman-bad-plan') {
          const errors = /** @type {any} */ (error).details || [error.message];
          io.log(args.json ? JSON.stringify({ refused: true, errors }, null, 2) : error.message);
          return { refused: true, errors, exitCode: 2 };
        }
        throw error;
      }
    }
    const item = enqueue(store, readItem(args), actorOf(args));
    const view = { id: item.id, state: item.state, project: item.project, priority: item.priority, depends_on: item.depends_on, goal_ref: item.goal_ref };
    const note = item.goal_ref ? '' : ' (no goal_ref: it will not run until it is given an approved goal)';
    out(args, io, view, `enqueued ${item.id} (${item.state})${note}`);
    return { ...view, exitCode: 0 };
  } catch (error) {
    if (error.code === 'foreman-bad-item') {
      const errors = /** @type {any} */ (error).details || [error.message];
      io.log(args.json ? JSON.stringify({ refused: true, errors }, null, 2) : error.message);
      return { refused: true, errors, exitCode: 2 };
    }
    throw error;
  } finally {
    store.close();
  }
}

/**
 * @param {any} args
 * @param {{log:(s:any)=>any}} [io]
 * @param {{drillOptions?: any, canaryOptions?: any}} [options]
 */
export async function cmdForeman(args, io = console, options = {}) {
  const [sub, a1, a2] = args._;
  const actor = actorOf(args);
  if (sub === 'start') {
    // Runs until it is stopped (`orch foreman stop`, Ctrl+C or SIGTERM). One per state root.
    const stopSignal = { stopped: false };
    const stop = () => { stopSignal.stopped = true; };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try {
      await runForeman({ stateRoot: args['state-root'] ?? null, once: !!args.once, tickSeconds: args.tick != null ? Number(args.tick) : null, log: (s) => io.log(s), stopSignal });
    } finally {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    }
    return { exitCode: 0 };
  }
  const store = openStore(args['state-root']);
  try {
    switch (sub) {
      case 'status': {
        const holder = await foremanHolder(loadConfig(args['state-root']).stateRoot);
        const s = { ...summary(store), running: holder !== null, holder, paused: readSettings(store).paused };
        out(args, io, s, `foreman ${s.running ? `running (pid ${holder.pid})` : 'not running'}${s.paused ? ', paused' : ''}\nitems: ${Object.entries(s.counts).map(([k, v]) => `${k} ${v}`).join(', ')}; projects ${s.projects.length}; goals ${s.goals.length}; pending checks ${s.pending_checks}`);
        return { ...s, exitCode: 0 };
      }
      case 'attention': {
        const cfg = loadConfig(args['state-root']);
        const entries = await deriveAttention(store, { stateRoot: cfg.stateRoot, guiUrl: args['gui-url'] });
        const view = { attention: entries, count: entries.length };
        out(args, io, view, formatAttentionText(entries));
        return { ...view, exitCode: 0 };
      }
      case 'digest': {
        const cfg = loadConfig(args['state-root']);
        const since = args.since !== undefined ? String(args.since) : '24h';
        const digest = await buildDigest(store, cfg, { since, guiUrl: args['gui-url'] });
        out(args, io, digest, formatDigestText(digest));
        return { ...digest, exitCode: 0 };
      }
      case 'drill': {
        const receipt = { ...runLoopDrills(options?.drillOptions), sourceHash: DRILL_SOURCE_HASH };
        store.kvSet('foreman:drill-receipt', JSON.stringify(receipt));
        out(args, io, receipt, `foreman drill: ${receipt.passed}/${receipt.total} passed (ok=${receipt.ok}, suiteHash=${receipt.suiteHash})`);
        return { ...receipt, exitCode: receipt.ok ? 0 : 1 };
      }
      case 'canary': {
        if (!a1) throw new OrchError('usage: orch foreman canary <project> [--target <file>] [--json]', 'missing-arg');
        const cfg = loadConfig(args['state-root']);
        const receipt = await runAcceptanceCanary(store, cfg, a1, {
          targetFile: typeof args.target === 'string' ? args.target : undefined,
          actor,
          ...(options?.canaryOptions || {}),
        });
        out(args, io, receipt, `foreman canary ${receipt.project}: ok=${receipt.ok}, target=${receipt.targetFile || 'none'}, operator=${receipt.mutationOperator || 'none'}, baseSha=${receipt.baseSha || 'none'}`);
        return { ...receipt, exitCode: receipt.ok ? 0 : 1 };
      }
      case 'pause':
      case 'resume': {
        saveSettings(store, { paused: sub === 'pause' }, actor);
        out(args, io, { paused: sub === 'pause' }, sub === 'pause' ? 'paused: running items are finished and watched; nothing new starts' : 'resumed');
        return { paused: sub === 'pause', exitCode: 0 };
      }
      case 'stop': {
        store.kvSet('stop_requested', '1');
        store.event('stop-requested', { actor });
        out(args, io, { stop_requested: true }, 'stop requested: the Foreman exits after its current tick');
        return { stop_requested: true, exitCode: 0 };
      }
      case 'settings': {
        const patch = {};
        for (const key of ['tickSeconds', 'maxConcurrent', 'acceptanceTimeoutSeconds']) if (args[key] !== undefined) patch[key] = Number(args[key]);
        if (args.igmUrl !== undefined) patch.igmUrl = args.igmUrl === 'off' ? null : String(args.igmUrl);
        if (args.progress) patch.progress = JSON.parse(args.progress);
        if (args.defaultRoute) patch.defaultRoute = JSON.parse(args.defaultRoute);
        if (args.purgeIgnored !== undefined) patch.purgeIgnored = JSON.parse(args.purgeIgnored);
        if (args.review !== undefined) patch.review = JSON.parse(args.review);
        let replaceDeliveryUrls = false;
        const replaceRaw = args['replace-delivery-urls'];
        if (replaceRaw !== undefined) {
          if (replaceRaw === true || replaceRaw === 'true') replaceDeliveryUrls = true;
          else if (replaceRaw === false || replaceRaw === 'false') replaceDeliveryUrls = false;
          else throw new OrchError('--replace-delivery-urls must be true or false', 'foreman-bad-settings');
        }
        let pendingDeliveryPatch = null;
        if (args.delivery !== undefined) {
          let rawDelivery = String(args.delivery);
          if (rawDelivery.startsWith('@')) {
            const file = path.resolve(rawDelivery.slice(1));
            if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
              throw new OrchError(`--delivery file does not exist: ${file}`, 'foreman-bad-settings');
            }
            rawDelivery = fs.readFileSync(file, 'utf8');
          }
          try {
            pendingDeliveryPatch = JSON.parse(rawDelivery);
          } catch (error) {
            throw new OrchError(`--delivery must be valid JSON (${error.message})`, 'foreman-bad-settings');
          }
        }
        const integrateRaw = args['integrate-plan-items'] !== undefined ? args['integrate-plan-items'] : args.integratePlanItems;
        if (integrateRaw !== undefined) {
          if (integrateRaw === true || integrateRaw === 'true') patch.integratePlanItems = true;
          else if (integrateRaw === false || integrateRaw === 'false') patch.integratePlanItems = false;
          else throw new OrchError('--integrate-plan-items must be true or false', 'foreman-bad-settings');
        }
        const hasConvenienceAttention =
          args['attention-toast'] !== undefined ||
          args['attention-command'] !== undefined ||
          args['quiet-hours'] !== undefined ||
          args['digest-time'] !== undefined ||
          args['gui-url'] !== undefined;
        if (args.attention !== undefined || hasConvenienceAttention) {
          let attentionPatch = {};
          if (args.attention !== undefined) {
            try {
              attentionPatch = JSON.parse(String(args.attention));
            } catch {
              throw new OrchError('--attention must be valid JSON', 'foreman-bad-settings');
            }
          }
          if (hasConvenienceAttention) {
            if (!attentionPatch || typeof attentionPatch !== 'object' || Array.isArray(attentionPatch)) {
              throw new OrchError('attention must be an object', 'foreman-bad-settings');
            }
            attentionPatch = { ...attentionPatch };
            if (args['attention-toast'] !== undefined || args['attention-command'] !== undefined) {
              if (
                Object.hasOwn(attentionPatch, 'notify') &&
                (!attentionPatch.notify || typeof attentionPatch.notify !== 'object' || Array.isArray(attentionPatch.notify))
              ) {
                throw new OrchError('attention.notify must be an object', 'foreman-bad-settings');
              }
              const notify = { ...(attentionPatch.notify || {}) };
              if (args['attention-toast'] !== undefined) {
                const rawToast = args['attention-toast'];
                notify.toast =
                  typeof rawToast === 'boolean'
                    ? rawToast
                    : rawToast === 'true'
                      ? true
                      : rawToast === 'false'
                        ? false
                        : rawToast;
              }
              if (args['attention-command'] !== undefined) {
                const rawCmd = String(args['attention-command']);
                if (rawCmd === 'off' || rawCmd === 'none' || rawCmd === 'null') {
                  notify.command = null;
                } else {
                  try {
                    notify.command = JSON.parse(rawCmd);
                  } catch {
                    throw new OrchError(
                      'attention.notify.command must be null or a JSON array of non-empty strings',
                      'foreman-bad-settings',
                    );
                  }
                }
              }
              attentionPatch.notify = notify;
            }
            if (args['quiet-hours'] !== undefined) {
              const rawQh = String(args['quiet-hours']);
              attentionPatch.quietHours = rawQh === 'off' || rawQh === 'none' || rawQh === 'null' ? null : rawQh;
            }
            if (args['digest-time'] !== undefined) {
              const rawDt = String(args['digest-time']);
              attentionPatch.digestTime = rawDt === 'off' || rawDt === 'none' || rawDt === 'null' ? null : rawDt;
            }
            if (args['gui-url'] !== undefined) {
              const rawGui = String(args['gui-url']);
              attentionPatch.guiUrl = rawGui === 'off' || rawGui === 'none' || rawGui === 'null' ? null : rawGui;
            }
          }
          patch.attention = attentionPatch;
        }
        if (Object.keys(patch).length || pendingDeliveryPatch !== null) {
          try {
            store.tx(() => {
              if (pendingDeliveryPatch !== null) {
                if (pendingDeliveryPatch && typeof pendingDeliveryPatch === 'object' && !Array.isArray(pendingDeliveryPatch) &&
                    pendingDeliveryPatch.projects && typeof pendingDeliveryPatch.projects === 'object' && !Array.isArray(pendingDeliveryPatch.projects)) {
                  for (const pid of Object.keys(pendingDeliveryPatch.projects)) {
                    if (!store.getProject(pid)) {
                      throw new OrchError(`unknown project in delivery.projects: ${pid}`, 'foreman-no-project');
                    }
                  }
                }
                patch.delivery = preserveRedactedDeliveryUrls(pendingDeliveryPatch, readSettings(store).delivery, {
                  restoreOmittedProjectUrl: false,
                  replaceUrls: replaceDeliveryUrls,
                });
              }
              saveSettings(store, patch, actor);
            });
          } catch (error) {
            if (error instanceof OrchError) throw error;
            throw new OrchError(error instanceof Error ? error.message : String(error), 'foreman-bad-settings');
          }
        }
        const now = readSettings(store);
        const safeNow = { ...now, delivery: redactDeliverySettings(now.delivery) };
        out(args, io, safeNow, Object.entries(safeNow).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join('\n'));
        return { ...safeNow, exitCode: 0 };
      }
      case 'review': {
        if (a1 === 'show' && a2) {
          const view = showOperatorReview(store, a2);
          out(args, io, view, JSON.stringify(view, null, 2));
          return { ...view, exitCode: 0 };
        }
        if (['start', 'validate', 'skip-advice', 'diff', 'override-pass', 'override-changes'].includes(a1) && a2 && typeof args.request === 'string') {
          let request;
          try { request = JSON.parse(args.request); } catch { throw new OrchError('request must be JSON', 'foreman-bad-validation'); }
          const resolver = a1 === 'validate' ? await operatorRouteResolver(store, a2, args['state-root']) : undefined;
          const result = a1 === 'start' ? await startOperatorReview(store, a2, request.version, actor, args['state-root']) : a1 === 'override-changes' ? await overrideOperatorReviewChanges(store, a2, request.version, request.reason, request.findings, actor, args['state-root']) : a1 === 'validate' ? validateOperatorReview(store, a2, request.version, request.answers, actor, resolver) : a1 === 'skip-advice' ? skipOperatorAdvice(store, a2, request.version, actor) : a1 === 'override-pass' ? overrideOperatorReviewPass(store, a2, request.version, request.reason, actor) : readOperatorReviewDiff(store, a2, request.version);
          out(args, io, result, JSON.stringify(result, null, 2));
          return { ...result, exitCode: ['stale', 'qualification-required', 'claim-unavailable', 'unavailable', 'needs-validation'].includes(result.status) ? 2 : 0 };
        }
        throw new OrchError('usage: orch foreman review show <item> | start|validate|skip-advice|diff|override-pass|override-changes <item> --request <json>', 'missing-arg');
      }
      case 'learning': {
        if (a1 === 'list' && a2) { const result = listProjectLearnings(store, a2); out(args, io, result, JSON.stringify(result, null, 2)); return { ...result, exitCode: 0 }; }
        if (['add', 'promote'].includes(a1) && a2 && typeof args.request === 'string') {
          let request; try { request = JSON.parse(args.request); } catch { throw new OrchError('request must be JSON', 'foreman-bad-learning'); }
          const result = a1 === 'add' ? addProjectLearning(store, a2, request, actor) : promoteProjectLearning(store, a2, request.id, request.guard, actor);
          out(args, io, result, JSON.stringify(result, null, 2)); return { ...result, exitCode: result.status === 'stale' ? 2 : 0 };
        }
        throw new OrchError('usage: orch foreman learning list <project> | add <item> --request <json> | promote <project> --request <json>', 'missing-arg');
      }
      case 'superseded': {
        if (a1 === 'list' && a2) { const result = listSupersededAttempts(store, a2, args['state-root']); out(args, io, result, JSON.stringify(result, null, 2)); return { ...result, exitCode: 0 }; }
        if (a1 === 'cleanup' && a2 && typeof args.request === 'string') {
          let request; try { request = JSON.parse(args.request); } catch { throw new OrchError('request must be JSON', 'foreman-bad-cleanup'); }
          const result = await cleanupSupersededAttempt(store, a2, request, actor, args['state-root']); out(args, io, result, JSON.stringify(result, null, 2)); return { ...result, exitCode: result.status === 'removed' ? 0 : 2 };
        }
        throw new OrchError('usage: orch foreman superseded list <item> | cleanup <item> --request <json>', 'missing-arg');
      }
      case 'project': {
        if (a1 === 'routing-rules' && a2) {
          if (!store.getProject(a2)) throw new OrchError('project not found', 'foreman-no-project');
          if (args.rules !== undefined) {
            let rules;
            try {
              rules = JSON.parse(args.rules);
              if (!Array.isArray(rules) || rules.length > 100) throw new Error();
              for (const r of rules) {
                if (!r || Object.keys(r).some(k => !['pattern', 'minClass', 'cloud', 'minBand'].includes(k)) || typeof r.pattern !== 'string' || r.pattern.length > 200 || !/^C[1-4]$/.test(r.minClass) || typeof r.cloud !== 'boolean' || (r.minBand != null && !['A', 'B', 'C', 'D'].includes(r.minBand))) throw new Error();
                compileSafePattern(r.pattern);
              }
            } catch { throw new OrchError('rules must be a JSON array of {pattern,minClass,cloud}', 'foreman-bad-routing-rules'); }
            store.tx(() => { store.kvSet(`routing-rules:${a2}`, JSON.stringify(rules)); store.event('routing-rules', { actor, data: { project: a2, rules } }); });
          }
          const rules = JSON.parse(store.kvGet(`routing-rules:${a2}`) || '[]');
          out(args, io, { project: a2, rules }, JSON.stringify(rules, null, 2));
          return { project: a2, rules, exitCode: 0 };
        }
        // `--setup '["npm","ci"]'` is a JSON array (an argv, never a shell string); `none` clears it.
        const setupArgv = (value) => {
          if (value === undefined) return undefined;
          if (value === 'none' || value === 'off') return null;
          try {
            return JSON.parse(value);
          } catch {
            throw new OrchError('--setup must be a JSON array of strings, for example \'["npm","ci"]\' (or none)', 'foreman-bad-setup');
          }
        };
        if (a1 === 'add') {
          const p = addProject(store, { id: args.id, repo: args.repo, defaultBranch: args.branch || 'main', setup: setupArgv(args.setup), setupTimeout: args['setup-timeout'] }, actor);
          out(args, io, p, `project ${p.id} registered (${p.repo})${p.setup ? `; setup: ${p.setup.argv.join(' ')}` : ''}`);
          return { ...p, exitCode: 0 };
        }
        if (a1 === 'update') {
          if (!a2) throw new OrchError('usage: orch foreman project update <id> --setup <json array|none> [--setup-timeout <seconds>]', 'missing-arg');
          if (args.setup === undefined) throw new OrchError('nothing to update: pass --setup <json array|none> [--setup-timeout <seconds>]', 'missing-arg');
          const p = setProjectSetup(store, a2, setupArgv(args.setup), args['setup-timeout'], actor);
          out(args, io, p, p.setup ? `project ${p.id} setup: ${p.setup.argv.join(' ')} (timeout ${p.setup.timeout_s} s)` : `project ${p.id} setup cleared`);
          return { ...p, exitCode: 0 };
        }
        if (a1 === 'list') {
          const list = store.listProjects();
          out(args, io, { projects: list }, list.map((p) => `${p.id}${p.paused ? ' (paused)' : ''}  ${p.repo}${p.setup ? `  setup: ${p.setup.argv.join(' ')}` : ''}`).join('\n') || 'no projects');
          return { projects: list, exitCode: 0 };
        }
        if (a1 === 'pause' || a1 === 'resume') {
          const p = store.setProjectPaused(a2, a1 === 'pause', actor);
          out(args, io, p, `project ${p.id} ${p.paused ? 'paused' : 'resumed'}`);
          return { ...p, exitCode: 0 };
        }
        throw new OrchError('usage: orch foreman project add --id <id> --repo <abs path> [--branch main] [--setup <json array> [--setup-timeout <s>]] | update <id> --setup <json array|none> [--setup-timeout <s>] | list | pause <id> | resume <id>', 'missing-arg');
      }
      case 'goal': {
        if (a1 === 'list') {
          const goals = store.listGoals(args.project);
          out(args, io, { goals }, goals.map((g) => `${g.id}  ${g.status}  ${g.project}  ${g.text}`).join('\n') || 'no goals');
          return { goals, exitCode: 0 };
        }
        if (a1 === 'approve' || a1 === 'retire') {
          if (!args.project) throw new OrchError('--project <id> is required (goal ids are per project)', 'missing-arg');
          const g = store.setGoalStatus(args.project, a2, a1 === 'approve' ? 'approved' : 'retired', actor, args.text);
          out(args, io, g, `goal ${g.project}/${g.id} ${g.status}`);
          return { ...g, exitCode: 0 };
        }
        if (a1 === 'close') {
          if (!args.project) throw new OrchError('--project <id> is required (goal ids are per project)', 'missing-arg');
          try {
            const receipt = closeGoal(store, args.project, a2, actor);
            out(args, io, receipt, `goal ${receipt.project}/${receipt.goal} met\n` + receipt.items.map((i) => `  ${i.id}  ${i.state}  acceptance ${i.acceptance.length} check(s)  snapshot ${i.snapshot_sha ?? 'none'}`).join('\n'));
            return { ...receipt, exitCode: 0 };
          } catch (error) {
            if (error.code === 'foreman-goal-open') {
              const errors = /** @type {any} */ (error).details || [error.message];
              io.log(args.json ? JSON.stringify({ refused: true, errors }, null, 2) : error.message);
              return { refused: true, errors, exitCode: 2 };
            }
            throw error;
          }
        }
        throw new OrchError('usage: orch foreman goal list [--project <id>] | approve <id> --project <p> [--text <t>] | retire <id> --project <p> | close <id> --project <p>', 'missing-arg');
      }
      case 'plan': {
        const cleanTerminalText = (value) => String(value ?? '').replace(/[\x00-\x1f\x7f]+/g, ' ');
        if (a1 === 'list') {
          const plans = store.listPlans({ project: args.project, goal: args.goal });
          out(args, io, { plans }, plans.map((p) => `${p.id}  ${p.state}  ${cleanTerminalText(p.project)}/${cleanTerminalText(p.goal)}  sha256 ${p.sha256}`).join('\n') || 'no plans');
          return { plans, exitCode: 0 };
        }
        if (a1 === 'show' && a2) {
          const view = showPlan(store, a2);
          const p = view.plan;
          const prUrlText = view.pr?.url ? cleanTerminalText(view.pr.url) : null;
          const lines = [
            `${p.id}  ${p.state}  ${cleanTerminalText(p.project)}/${cleanTerminalText(p.goal)}  sha256 ${p.sha256}`,
            `branch ${cleanTerminalText(p.branch ?? 'none')}  base ${cleanTerminalText(p.base ?? 'none')}  head ${p.head_sha ?? 'none'}${p.pr_number ? `  pr #${p.pr_number}` : ''}${prUrlText ? ` (${prUrlText})` : ''}`,
            `items: ${view.items.map((i) => `${i.id}:${i.state}`).join(', ') || 'none'}`,
          ];
          if (view.deliveryState?.status) lines.push(`deliveryState: ${cleanTerminalText(view.deliveryState.status)}`);
          if (view.receipt?.receiptHash) lines.push(`receipt: ${view.receipt.receiptHash} (seniorReview: ${cleanTerminalText(view.receipt.seniorReview?.verdict ?? 'unknown')})`);
          if (view.feedback?.pendingBlocking) lines.push(`pendingFeedback: round ${view.feedback.round} on ${view.feedback.lastHeadSha}`);
          out(args, io, view, lines.join('\n'));
          return { ...view, exitCode: 0 };
        }
        if (a1 === 'approve' && a2) {
          if (!args.sha) throw new OrchError('plan approval needs --sha <sha256> (the hash shown by enqueue --plan / plan list)', 'missing-arg');
          const plan = approvePlan(store, a2, String(args.sha), actor);
          out(args, io, plan, `plan ${plan.id} approved (sha256 ${plan.sha256})`);
          return { ...plan, exitCode: 0 };
        }
        if (a1 === 'review' && a2) {
          const wantsApprove = args.approve === true;
          const wantsReject = args.reject === true;
          if (wantsApprove === wantsReject) {
            throw new OrchError('usage: orch foreman plan review <plan> (--approve --receipt <sha256> | --reject --reason <r>) --head <sha>', 'missing-arg');
          }
          if (typeof args.head !== 'string' || !args.head.trim()) {
            throw new OrchError('plan review needs --head <sha>', 'missing-arg');
          }
          if (wantsApprove && (typeof args.receipt !== 'string' || !args.receipt.trim())) {
            throw new OrchError('plan review approval needs --receipt <sha256>', 'missing-arg');
          }
          if (wantsReject && (typeof args.reason !== 'string' || !args.reason.trim())) {
            throw new OrchError('plan review rejection needs --reason <r>', 'missing-arg');
          }
          const plan = reviewPlan(store, a2, {
            decision: wantsApprove ? 'approve' : 'reject',
            headSha: String(args.head).trim().toLowerCase(),
            receiptHash: args.receipt ? String(args.receipt).trim().toLowerCase() : null,
            reason: args.reason === undefined ? null : String(args.reason),
          }, actor);
          out(args, io, plan, `plan ${plan.id} senior review ${wantsApprove ? 'approved' : 'rejected'} (${plan.state})`);
          return { ...plan, exitCode: 0 };
        }
        if (a1 === 'fix-item' && a2) {
          let rawText;
          if (typeof args.item === 'string' && args.item.trim()) {
            rawText = args.item;
          } else if (typeof args.file === 'string' && args.file.trim()) {
            const file = path.resolve(args.file);
            if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
              throw new OrchError(`--file does not exist: ${file}`, 'foreman-bad-item');
            }
            rawText = fs.readFileSync(file, 'utf8');
          } else {
            throw new OrchError('usage: orch foreman plan fix-item <plan> --item <json> | --file <file>', 'missing-arg');
          }
          let parsedItem;
          try {
            parsedItem = JSON.parse(rawText);
          } catch (error) {
            throw new OrchError(`fix item is not valid JSON (${error.message})`, 'foreman-bad-item');
          }
          try {
            const res = addPlanFixItem(store, a2, parsedItem, actor);
            out(args, io, res, `fix item ${res.item.id} added to plan ${res.plan.id} (${res.plan.state})`);
            return { ...res, exitCode: 0 };
          } catch (error) {
            if (error instanceof OrchError && ['foreman-bad-item', 'foreman-plan-state', 'foreman-delivery-in-flight'].includes(error.code)) {
              const details = /** @type {any} */ (error).details || [error.message];
              const view = { refused: true, code: error.code, message: error.message, errors: details };
              io.log(args.json ? JSON.stringify(view, null, 2) : error.message);
              return { ...view, exitCode: 2 };
            }
            throw error;
          }
        }
        if (a1 === 'feedback-resolve' && a2) {
          if (typeof args.head !== 'string' || !args.head.trim()) {
            throw new OrchError('feedback-resolve needs --head <sha>', 'missing-arg');
          }
          const headSha = String(args.head).trim().toLowerCase();
          const plan = resolvePlanFeedback(store, a2, {
            headSha,
            note: args.note === undefined ? null : String(args.note),
          }, actor);
          out(args, io, plan, `plan ${plan.id} PR feedback resolved for head ${headSha}`);
          return { ...plan, exitCode: 0 };
        }
        if (a1 === 'abandon' && a2) {
          try {
            const plan = abandonPlan(store, a2, actor, args.reason === undefined ? null : String(args.reason), { force: !!args.force });
            out(args, io, plan, `plan ${plan.id} abandoned (${plan.state})`);
            return { ...plan, exitCode: 0 };
          } catch (error) {
            if (error instanceof OrchError) {
              const view = { refused: true, code: error.code, message: error.message };
              io.log(args.json ? JSON.stringify(view, null, 2) : error.message);
              return { ...view, exitCode: 2 };
            }
            throw error;
          }
        }
        throw new OrchError('usage: orch foreman plan list [--project <id>] [--goal <id>] | show <plan> | approve <plan> --sha <sha256> | review <plan> (--approve --receipt <sha256> | --reject --reason <r>) --head <sha> | fix-item <plan> --item <json> | --file <file> | feedback-resolve <plan> --head <sha> [--note <n>] | abandon <plan> [--reason <r>] [--force]', 'missing-arg');
      }
      case 'items': {
        const items = store.listItems({ project: args.project, state: args.state }).map(({ spec, ...rest }) => rest);
        out(args, io, { items }, items.map((i) => `${i.id}  ${i.state}${i.park_tag ? ':' + i.park_tag : ''}  ${i.priority}  ${i.title}`).join('\n') || 'no items');
        return { items, exitCode: 0 };
      }
      case 'item': {
        const item = store.getItem(a1);
        if (!item) throw new OrchError(`no such item: ${a1}`, 'foreman-no-item');
        const view = { ...item, events: store.events({ item: a1, limit: 50 }).map(publicForemanEvent), checks: store.listChecks({ item: a1 }) };
        out(args, io, view, `${item.id}  ${item.state}  ${item.priority}  ${item.title}`);
        return { ...view, exitCode: 0 };
      }
      case 'checks': {
        const checks = store.listChecks({ item: args.item, status: args.status, tier: args.tier ? Number(args.tier) : undefined });
        out(args, io, { checks }, checks.map((c) => `#${c.id}  ${c.status}  ${c.item}  tier ${c.tier}${c.verdict ? '  ' + c.verdict : ''}${c.packet_path ? '  ' + c.packet_path : ''}`).join('\n') || 'no checks');
        return { checks, exitCode: 0 };
      }
      case 'verdict': {
        const c = answerCheck(store, Number(a1), { verdict: args.verdict, reason: args.reason, tag: args.tag ?? null }, actor);
        out(args, io, c, `check #${c.id} answered: ${c.verdict}`);
        return { ...c, exitCode: 0 };
      }
      case 'check-now': {
        const r = requestCheckNow(store, a1, actor);
        out(args, io, r, `a progress check of ${r.item} will run on the next tick`);
        return { ...r, exitCode: 0 };
      }
      case 'park': {
        const item = parkItem(store, a1, args.reason, actor, args.tag || 'operator');
        out(args, io, item, `${item.id} parked`);
        return { ...item, exitCode: 0 };
      }
      case 'accept': {
        const item = acceptItem(store, a1, actor, args.note || 'accepted by the operator (merged outside the Foreman)', args['state-root']);
        out(args, io, item, `${item.id} accepted`);
        return { ...item, exitCode: 0 };
      }
      case 'requeue': {
        const item = requeueItem(store, a1, actor);
        out(args, io, item, `${item.id} is ready again`);
        if (!args.json && item.warning) io.log(item.warning);
        return { ...item, exitCode: 0 };
      }
      case 'archive': {
        const item = archiveItem(store, a1, actor);
        out(args, io, item, `${item.id} archived`);
        return { ...item, exitCode: 0 };
      }
      case 'edit': {
        const fields = {};
        if (args.priority) fields.priority = args.priority;
        if (args.latency) fields.latency = args.latency;
        if (args.pause !== undefined) fields.paused = args.pause !== 'false';
        const item = store.updateItem(a1, fields, actor);
        out(args, io, item, `${item.id} updated`);
        return { ...item, exitCode: 0 };
      }
      default:
        throw new OrchError('usage: orch foreman start [--once] [--tick <s>] | stop | pause | resume | settings | status | attention [--json] | digest [--since 24h] [--json] | drill [--json] | canary <project> [--target <file>] [--json] | checks | verdict <check-id> --verdict <v> --reason <r> | check-now <item> | project ... | goal ... | plan list | plan approve <plan> --sha <sha256> | plan abandon <plan> [--reason <r>] [--force] | items | item <id> | park <id> --reason <r> | accept <id> | requeue <id> | archive <id> | edit <id> --priority P1', 'missing-arg');
    }
  } finally {
    store.close();
  }
}
