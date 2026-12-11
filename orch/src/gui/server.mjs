// The control-plane web GUI for orch (DESIGN.md section 3.8, D10, D11).
//
// A small `node:http` server: static pages plus a JSON API under /api/. Every action calls an
// engine function (`foreman/api.mjs`, or `runCommand` through `makeCall`), never a
// re-implementation, so the safety checks of the CLI apply unchanged. Every mutation is written
// to the Foreman's audit log with the browser session that took it. Reachable on a LAN address
// only behind a password (HttpOnly cookie, CSRF token, Host and Origin checks, login rate limit).
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { StringDecoder } from 'node:string_decoder';
import { loadConfig } from '../config.mjs';
import { loadRoster } from '../models.mjs';
import { OrchError } from '../errors.mjs';
import { laneOccupancy } from '../commands.mjs';
import { paths } from '../store.mjs';
import { evidenceIdsAsync, readArchivedAsync, readDocumentAsync } from '../archive.mjs';
import { resourceFile } from '../resources.mjs';
import { hardenedGitPrefix, hardenedGitEnv } from '../foreman/git.mjs';
import { git, splitZ } from '../git.mjs';
import { Store } from '../foreman/store.mjs';
import { makeCall } from '../foreman/engine.mjs';
import { foremanHolder } from '../foreman/lock.mjs';
import { readSettings, saveSettings, stripUrlUserinfo, preserveRedactedDeliveryUrls } from '../foreman/settings.mjs';
import { IgmClient } from '../foreman/igm.mjs';
import * as fm from '../foreman/api.mjs';
import { Sessions, COOKIE, parseCookies, verifyPassword, hasPassword } from './auth.mjs';

const GUI_DIR = path.resolve(fileURLToPath(new URL('../../gui/', import.meta.url)));
const STATIC = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/favicon.svg', ['favicon.svg', 'image/svg+xml']],
]);
const MAX_BODY = 256 * 1024;
const WP = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const RUN = /^[0-9]{8}-[0-9]{6}-[0-9a-f]{6}$/;
const CLAIMANTS = new Set(['owner', 'claude-code', 'codex', 'opencode', 'vibe', 'copilot', 'muse', 'foreman']);

class HttpError extends Error {
  constructor(status, message, code = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const isLoopback = (host) => ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host);

async function mapLimit(items, concurrency, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const i = cursor++;
      out[i] = await fn(items[i], i);
    }
  }
  const n = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: n }, worker));
  return out;
}

const PREFIX_WORKER_URL = new URL('./git-prefix-worker.mjs', import.meta.url);

async function readJsonBoundedAsync(file, limit = 1024 * 1024, label = 'record') {
  let st;
  try {
    st = await fsp.stat(file);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new OrchError(`unreadable ${label} ${file}`, 'record-unreadable');
  }
  if (!st.isFile() || st.size > limit) {
    throw new OrchError(`${label} exceeds read limit`, 'record-unreadable');
  }
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch {
    throw new OrchError(`unreadable ${label} ${file}`, 'record-unreadable');
  }
}

/**
 * Stream a JSON document and return the string values of the wanted TOP-LEVEL keys.
 * Reads in 1 MiB chunks to end of file (so a record replaced while it is read cannot be
 * cut short by a stale size), tracks nesting and string state, and never matches a key of
 * the same name inside a nested object. Values are capped at 1 KiB.
 * @param {import('node:fs/promises').FileHandle} fh
 * @param {string[]} wanted
 */
async function readTopLevelStrings(fh, wanted) {
  /** @type {Record<string, string>} */
  const out = {};
  const dec = new StringDecoder('utf8');
  const buf = Buffer.alloc(1024 * 1024);
  let depth = 0, inStr = false, esc = false, phase = null, key = null, cap = null, raw = '';
  const decode = (r) => { try { return JSON.parse(`"${r}"`); } catch { return null; } };
  for (let pos = 0; ;) {
    const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
    if (!bytesRead) break;
    pos += bytesRead;
    for (const ch of dec.write(buf.subarray(0, bytesRead))) {
      if (inStr) {
        if (esc) { esc = false; if (cap && raw.length < 1024) raw += ch; continue; }
        if (ch === '\\') { esc = true; if (cap && raw.length < 1024) raw += ch; continue; }
        if (ch !== '"') { if (cap && raw.length < 1024) raw += ch; continue; }
        inStr = false;
        if (cap === 'key') { key = decode(raw); phase = 'colon'; }
        else if (cap === 'value') { const v = decode(raw); if (v !== null && key !== null) out[key] = v; phase = 'comma'; }
        else if (depth === 1 && phase === 'value') phase = 'comma';
        if (wanted.every((k) => k in out)) return out;
        continue;
      }
      if (ch === '"') {
        inStr = true; raw = '';
        cap = depth === 1 && phase === 'key' ? 'key' : depth === 1 && phase === 'value' && wanted.includes(key) ? 'value' : null;
      } else if (ch === '{' || ch === '[') {
        depth++;
        if (depth === 1) phase = 'key';
      } else if (ch === '}' || ch === ']') {
        depth--;
        if (depth === 1) phase = 'comma';
        if (depth <= 0) return out;
      } else if (depth === 1 && ch === ':' && phase === 'colon') phase = 'value';
      else if (depth === 1 && ch === ',') phase = 'key';
    }
  }
  return out;
}

/**
 * A resource record that exceeds the JSON read limit is a valid removal snapshot (one
 * sha256 + identity per removed file). Read only the summary fields the worktree table
 * needs, as top-level keys: a removed file or directory named `removed_at` inside the
 * snapshot must never be taken for the record's own timestamp.
 */
async function readResourceSummaryAsync(file) {
  let st;
  try {
    st = await fsp.stat(file);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new OrchError(`unreadable resource ${file}`, 'record-unreadable');
  }
  if (!st.isFile()) throw new OrchError(`unreadable resource ${file}`, 'record-unreadable');
  if (st.size <= 1024 * 1024) return readJsonBoundedAsync(file, 1024 * 1024, 'resource');
  const fh = await fsp.open(file, 'r');
  try {
    const top = await readTopLevelStrings(fh, ['state', 'removed_at']);
    const state = typeof top.state === 'string' && /^[A-Za-z-]+$/.test(top.state) ? top.state : null;
    return { state, removed_at: state === 'removed' ? (top.removed_at ?? null) : null };
  } finally {
    await fh.close();
  }
}

const safeDecodeParam = (raw) => {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, 'invalid URL parameter encoding');
  }
};

const oneLineTextOf = (value, label, required = false) => {
  if (value === undefined || value === null) {
    if (!required) return null;
    throw new HttpError(400, `${label} is required`);
  }
  if (typeof value !== 'string' || /[\r\n]/.test(value)) {
    throw new HttpError(400, `${label} must be a single line`);
  }
  const trimmed = value.trim();
  if (required && trimmed.length === 0) throw new HttpError(400, `${label} is required`);
  if (trimmed.length > 200) throw new HttpError(400, `${label} must be at most 200 characters`);
  return trimmed || null;
};

const sanitizeDeliverySettings = (delivery) => {
  const d = delivery || {};
  const rawProjects = d.projects && typeof d.projects === 'object' && !Array.isArray(d.projects) ? d.projects : {};
  /** @type {Record<string, any>} */
  const projects = {};
  for (const [id, entry] of Object.entries(rawProjects)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    projects[id] = {
      ...entry,
      ...(Object.hasOwn(entry, 'url') ? { url: stripUrlUserinfo(entry.url) } : {}),
    };
  }
  return {
    enabled: d.enabled === true,
    remote: d.remote ?? 'origin',
    url: stripUrlUserinfo(d.url ?? null),
    draft: d.draft === true,
    provider: d.provider ?? 'github-gh',
    seniorReviewMode: d.seniorReviewMode ?? 'auto',
    seniorReviewFiles: d.seniorReviewFiles ?? 20,
    prFeedbackRounds: d.prFeedbackRounds ?? 3,
    merge: d.merge ?? 'owner',
    reviewAgents: Array.isArray(d.reviewAgents) ? d.reviewAgents : [],
    ownerLogins: Array.isArray(d.ownerLogins) ? d.ownerLogins : [],
    projects,
  };
};

/**
 * @param {{stateRoot?: string|null, host?: string, port?: number, allowedHosts?: string[], igm?: any, log?: (s: string) => void, now?: () => number, inProcessForeman?: boolean, call?: any}} options
 * @returns {Promise<{server: http.Server, port: number, host: string, close: () => Promise<void>, sessions: Sessions}>}
 */
export async function startGui(options = {}) {
  const cfg = loadConfig(options.stateRoot ?? null);
  const host = options.host ?? '127.0.0.1';
  const log = options.log ?? (() => {});
  const passwordSet = hasPassword(cfg.stateRoot);
  if (!isLoopback(host) && !passwordSet) {
    throw new OrchError(`refusing to listen on ${host}: set a password first (orch gui set-password); a LAN address is never served without one`, 'gui-no-password');
  }
  const store = Store.open(cfg.stateRoot);
  const call = options.call ?? makeCall(cfg.stateRoot);
  const cancelling = new Set();
  const sessions = new Sessions(options.now);
  const jobs = new Map();
  let closed = false;
  const igmCache = { at: 0, url: '', value: null, pending: null, pendingUrl: '' };
  const runsCache = { at: 0, limit: 0, value: null };
  const wtMetaCache = { at: 0, value: null, pending: null };
  const wtDirtyCache = new Map();
  const wtPrefixCache = new Map();
  const wtPrefixInflight = new Map();
  const wtDirtyInflight = new Set();
  const IGM_TTL_MS = 10000;
  const RUNS_TTL_MS = 1500;
  const WT_META_TTL_MS = 2000;
  const WT_PREFIX_TTL_MS = 300000;
  const WT_DIRTY_TTL_MS = 30000;
  const allowedHosts = new Set(['localhost', '127.0.0.1', '[::1]', host, ...(options.allowedHosts ?? [])].map((h) => String(h).toLowerCase()));

  const settingsNow = () => readSettings(store);

  function refreshIgm(s) {
    if (closed) return Promise.resolve(null);
    const url = s.igmUrl;
    if (igmCache.pending && igmCache.pendingUrl === url) return igmCache.pending;
    const client = options.igm ?? new IgmClient({ baseUrl: url, keyEnv: s.igmKeyEnv });
    const p = Promise.resolve()
      .then(() => client.status())
      .then((v) => v, (e) => ({ error: String(e?.message || e) }))
      .then((v) => {
        if (!closed && settingsNow().igmUrl === url) {
          igmCache.at = Date.now();
          igmCache.url = url;
          igmCache.value = v;
        }
        return v;
      })
      .finally(() => {
        if (igmCache.pending === p) {
          igmCache.pending = null;
          igmCache.pendingUrl = '';
        }
      });
    igmCache.pending = p;
    igmCache.pendingUrl = url;
    return p;
  }

  function igmStatus() {
    const s = settingsNow();
    if (!s.igmUrl) return Promise.resolve(null);
    const sameUrl = igmCache.url === s.igmUrl && igmCache.at > 0;
    if (sameUrl && Date.now() - igmCache.at < IGM_TTL_MS) return Promise.resolve(igmCache.value);
    const p = refreshIgm(s);
    if (sameUrl) return Promise.resolve(igmCache.value);
    let timer;
    const budget = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ pending: true }), 800);
      timer.unref?.();
    });
    return Promise.race([p, budget]).finally(() => clearTimeout(timer));
  }

  async function countActiveClaims() {
    try {
      const files = await fsp.readdir(path.join(cfg.stateRoot, 'claims'));
      return files.filter((f) => f.endsWith('.json') && !f.startsWith('.')).length;
    } catch {
      return 0;
    }
  }

  async function readWorktreeMetaList({ bypassCache = false } = {}) {
    if (!bypassCache && wtMetaCache.value && Date.now() - wtMetaCache.at < WT_META_TTL_MS) {
      return wtMetaCache.value;
    }
    if (!bypassCache && wtMetaCache.pending) return wtMetaCache.pending;
    const load = (async () => {
      const dir = path.join(cfg.stateRoot, 'worktrees');
      let files;
      try {
        files = (await fsp.readdir(dir)).filter((f) => f.endsWith('.json') && !f.startsWith('.')).sort();
      } catch (e) {
        if (e.code === 'ENOENT') return [];
        throw new OrchError(`unreadable worktrees directory ${dir}`, 'record-unreadable');
      }
      const items = await mapLimit(files, 16, async (f) => {
        const r = await readJsonBoundedAsync(path.join(dir, f), 1024 * 1024, 'worktree');
        if (!r || !r.id) return null;
        const resource = await readResourceSummaryAsync(resourceFile(cfg, r.id));
        const removedAt = (resource?.state === 'removed' ? resource.removed_at : r.removed_at) || null;
        const exists = r.path ? await fsp.access(r.path).then(() => true, () => false) : false;
        return { r, resource, removedAt, exists };
      });
      const out = items.filter(Boolean);
      if (!closed) {
        wtMetaCache.at = Date.now();
        wtMetaCache.value = out;
      }
      return out;
    })().finally(() => {
      if (wtMetaCache.pending === load) wtMetaCache.pending = null;
    });
    if (!bypassCache) wtMetaCache.pending = load;
    return load;
  }

  function cachedGitPrefixAsync(repo, baseline) {
    const key = `${repo}\0${baseline}`;
    const cached = wtPrefixCache.get(key);
    if (cached && Date.now() - cached.at < WT_PREFIX_TTL_MS) return Promise.resolve(cached.prefix);
    const inflight = wtPrefixInflight.get(key);
    if (inflight) return inflight;
    const p = new Promise((resolve) => {
      let settled = false;
      const w = new Worker(PREFIX_WORKER_URL, { workerData: { repo, baseline } });
      w.unref();
      w.once('message', (prefix) => {
        settled = true;
        if (!closed) wtPrefixCache.set(key, { prefix, at: Date.now() });
        resolve(prefix);
      });
      w.once('error', () => { if (!settled) { settled = true; resolve(null); } });
      w.once('exit', () => { if (!settled) { settled = true; resolve(null); } });
    }).finally(() => {
      if (wtPrefixInflight.get(key) === p) wtPrefixInflight.delete(key);
    });
    wtPrefixInflight.set(key, p);
    return p;
  }

  function refreshWtDirty(staleRows) {
    const batch = staleRows.filter(({ r }) => !wtDirtyInflight.has(r.id));
    if (!batch.length || closed) return;
    for (const { r } of batch) wtDirtyInflight.add(r.id);
    (async () => {
      await new Promise((resolve) => { const t = setTimeout(resolve, 25); t.unref?.(); });
      await mapLimit(batch, 2, async ({ r }) => {
        let dirty = null;
        try {
          if (!closed && typeof r.baseline === 'string' && r.baseline && r.repo && r.path) {
            const prefix = await cachedGitPrefixAsync(r.repo, r.baseline);
            if (prefix !== null && !closed) {
              const st = await git([...prefix, 'status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: r.path, env: hardenedGitEnv(), timeoutMs: 8000 });
              dirty = st.ok ? splitZ(st.stdout).length : null;
            }
          }
        } catch {
          dirty = null;
        } finally {
          wtDirtyInflight.delete(r.id);
        }
        if (!closed) wtDirtyCache.set(r.id, { dirty, checkedAt: Date.now() });
      });
    })().catch(() => {});
  }

  async function listRecentRunsFast(limit) {
    if (runsCache.value && runsCache.limit === limit && Date.now() - runsCache.at < RUNS_TTL_MS) {
      return runsCache.value;
    }
    const ids = await evidenceIdsAsync(cfg, 'run');
    const recentIds = ids.slice(-limit).reverse();
    const byRun = new Map();
    for (const row of store.q('SELECT item, run_id FROM runs WHERE run_id IS NOT NULL').all()) byRun.set(row.run_id, row.item);
    const runs = await mapLimit(recentIds, 8, async (id) => {
      try {
        const archived = await readArchivedAsync(cfg, 'run', id);
        const r = archived ? archived.record : await readDocumentAsync(paths(cfg, id).record);
        if (!r) throw new OrchError('run inventory record missing', 'archive-unreadable');
        return {
          id: r.id,
          status: r.status,
          reason: r.reason || null,
          cli: r.cli,
          lane: r.lane,
          model_canonical: r.model_canonical,
          dir: r.dir,
          metadata: archived?.metadata || { state: 'available' },
          item: byRun.get(r.id) ?? null,
        };
      } catch (e) {
        return { id, status: 'record-unreadable', reason: e.message, cli: null, lane: null, model_canonical: null, dir: null, metadata: { state: 'unknown' }, item: byRun.get(id) ?? null };
      }
    });
    const payload = { runs, total: ids.length };
    if (!closed) {
      runsCache.at = Date.now();
      runsCache.limit = limit;
      runsCache.value = payload;
    }
    return payload;
  }

  // ---- helpers ------------------------------------------------------------------------------

  function audit(session, action, target, ok, extra = {}) {
    try {
      store.event('gui-action', { item: target?.item ?? null, run: target?.run ?? null, actor: `gui:${session.id}`, data: { action, target, ok, ...extra } });
    } catch (error) {
      log(`audit write failed: ${error.message}`);
    }
  }

  const need = (cond, message, status = 400) => { if (!cond) throw new HttpError(status, message); };
  const reasonOf = (body) => {
    const r = typeof body.reason === 'string' ? body.reason.trim() : '';
    need(r.length > 0 && r.length <= 500, 'a reason is required (at most 500 characters)');
    return r;
  };
  const wpOf = (value) => { need(typeof value === 'string' && WP.test(value), 'invalid work package name'); return value; };
  const runOf = (value) => { need(typeof value === 'string' && RUN.test(value), 'invalid run id'); return value; };
  const byOf = (value) => { const by = value ?? 'owner'; need(CLAIMANTS.has(by), 'unknown claimant'); return by; };
  const fail = (result, what) => { throw new HttpError(result.exitCode === 3 ? 409 : 502, `${what}: ${result.error || result.out?.reason || result.text.slice(0, 300) || 'exit ' + result.exitCode}`, result.code); };

  function startJob(name, session, fn) {
    const id = crypto.randomBytes(6).toString('hex');
    const job = { id, name, state: 'running', started_at: new Date().toISOString(), outcome: null };
    jobs.set(id, job);
    if (jobs.size > 50) jobs.delete(jobs.keys().next().value);
    Promise.resolve().then(fn).then(
      (outcome) => { job.state = 'done'; job.outcome = outcome; audit(session, `${name}:finished`, { job: id }, true); },
      (error) => { job.state = 'failed'; job.outcome = { error: String(error.message || error) }; audit(session, `${name}:finished`, { job: id }, false, { error: job.outcome.error }); },
    );
    return job;
  }

  const itemView = ({ spec, ...rest }) => rest;

  // ---- the API --------------------------------------------------------------------------------

  /** Each route: [method, regex, handler(ctx)]. `ctx` has params, body, session, query. */
  const routes = [];
  const route = (method, pattern, handler, { mutates = method !== 'GET' } = {}) => routes.push({ method, pattern: new RegExp(`^${pattern}$`), handler, mutates });

  route('GET', '/api/overview', async () => {
    const settings = settingsNow();
    const [holder, lane, igm, claims, wtMeta] = await Promise.all([
      foremanHolder(cfg.stateRoot),
      laneOccupancy(cfg, 'local'),
      igmStatus(),
      countActiveClaims(),
      readWorktreeMetaList(),
    ]);
    const progress = store.goalProgress();
    const activeRuns = Number(store.q("SELECT COUNT(*) AS c FROM runs WHERE state IN ('preparing','running')").get().c) || 0;
    const worktreesActive = wtMeta.filter((x) => x.exists && !x.removedAt).length;
    return {
      foreman: { running: holder !== null, holder, paused: settings.paused, in_process: options.inProcessForeman === true },
      counts: store.counts(),
      lane,
      igm,
      pending_checks: store.listChecks({ status: 'pending' }).length,
      resources: { claims, worktrees_active: worktreesActive, worktrees_total: wtMeta.length, active_runs: activeRuns },
      projects: store.listProjects(),
      goals: store.listGoals().map((g) => ({
        ...g,
        progress: progress.get(`${g.project}/${g.id}`) || { done: 0, total: 0 },
      })),
      events: store.events({ after: Math.max(0, Number(store.q('SELECT COALESCE(MAX(seq),0) AS m FROM events').get().m) - 15), limit: 15 }).map(fm.publicForemanEvent).reverse(),
      settings: { tickSeconds: settings.tickSeconds, maxConcurrent: settings.maxConcurrent, igmUrl: settings.igmUrl },
    };
  });

  route('POST', '/api/foreman/(pause|resume)', async ({ params, session }) => {
    saveSettings(store, { paused: params[0] === 'pause' }, `gui:${session.id}`);
    audit(session, `foreman:${params[0]}`, {}, true);
    return { paused: params[0] === 'pause' };
  });

  route('GET', '/api/foreman/review-settings', async () => {
    let roster = [];
    try { roster = loadRoster().models.map(m => ({ cli: m.cli, model: m.model, workloads: m.workloads, cost_class: m.cost_class })); } catch { /* settings remain readable without a roster */ }
    return { review: readSettings(store).review, version: store.getSetting('foreman').version, roster, adviceQuality: fm.adviceQualityCounts(store) };
  });
  route('POST', '/api/foreman/review-settings', async ({ body, session }) => store.tx(() => {
    if (!passwordSet) throw new OrchError('review settings require an authenticated operator session', 'foreman-operator-required');
    need(Number.isInteger(body.version) && body.version === store.getSetting('foreman').version, 'settings changed; reload before saving', 409);
    try { saveSettings(store, { review: body.review }, `gui:${session.id}`); }
    catch (error) {
      if (error instanceof Error && /^(?:invalid review settings:|unknown Foreman setting:|purgeIgnored must be)/.test(error.message)) {
        throw new HttpError(400, error.message);
      }
      throw error;
    }
    audit(session, 'review-settings', {}, true);
    return { review: readSettings(store).review, version: store.getSetting('foreman').version };
  }));
  route('GET', '/api/foreman/integration', async () => store.tx(() => {
    const settings = settingsNow();
    return {
      integratePlanItems: settings.integratePlanItems === true,
      delivery: sanitizeDeliverySettings(settings.delivery),
      registeredProjects: store.listProjects().map((p) => p.id),
      version: store.getSetting('foreman').version,
    };
  }));
  route('POST', '/api/foreman/integration', async ({ body, session }) => store.tx(() => {
    if (!passwordSet) throw new OrchError('integration settings require an authenticated operator session', 'foreman-operator-required');
    need(Number.isInteger(body.version) && body.version === store.getSetting('foreman').version, 'settings changed; reload before saving', 409);
    need(body.integratePlanItems !== undefined || body.delivery !== undefined, 'nothing to update: pass integratePlanItems and/or delivery', 400);
    const patch = {};
    if (body.integratePlanItems !== undefined) {
      need(typeof body.integratePlanItems === 'boolean', 'integratePlanItems must be true or false', 400);
      patch.integratePlanItems = body.integratePlanItems;
    }
    if (body.delivery !== undefined) {
      need(body.delivery && typeof body.delivery === 'object' && !Array.isArray(body.delivery), 'delivery must be an object', 400);
      need(body.replaceDeliveryUrls === undefined || typeof body.replaceDeliveryUrls === 'boolean', 'replaceDeliveryUrls must be a boolean', 400);
      if (Object.hasOwn(body.delivery, 'projects')) {
        const projMap = body.delivery.projects;
        need(projMap && typeof projMap === 'object' && !Array.isArray(projMap), 'delivery.projects must be an object', 400);
        for (const [pid, projCfg] of Object.entries(projMap)) {
          need(store.getProject(pid), `unknown project in delivery.projects: ${pid}`, 400);
          need(projCfg && typeof projCfg === 'object' && !Array.isArray(projCfg), `delivery.projects.${pid} must be an object`, 400);
        }
      }
      patch.delivery = preserveRedactedDeliveryUrls(body.delivery, readSettings(store).delivery, {
        restoreOmittedProjectUrl: true,
        replaceUrls: body.replaceDeliveryUrls === true,
      });
    }
    try {
      saveSettings(store, patch, `gui:${session.id}`);
    } catch (error) {
      if (error instanceof Error && /^(?:delivery\.|invalid |unknown )/.test(error.message)) {
        throw new HttpError(400, error.message);
      }
      throw error;
    }
    audit(session, 'integration-setting', { integratePlanItems: patch.integratePlanItems ?? null, hasDelivery: Boolean(patch.delivery) }, true);
    const updated = readSettings(store);
    return {
      integratePlanItems: updated.integratePlanItems === true,
      delivery: sanitizeDeliverySettings(updated.delivery),
      registeredProjects: store.listProjects().map((p) => p.id),
      version: store.getSetting('foreman').version,
    };
  }));
  route('GET', '/api/items/([a-z0-9-]+-\\d{4,})/review', async ({ params }) => fm.showOperatorReview(store, params[0]));
  route('GET', '/api/items/([a-z0-9-]+-\\d{4,})/superseded', async ({ params }) => fm.listSupersededAttempts(store, params[0], cfg.stateRoot));
  route('POST', '/api/items/([a-z0-9-]+-\\d{4,})/superseded/cleanup', async ({ params, body, session }) => fm.cleanupSupersededAttempt(store, params[0], body, `gui:${session.id}`, cfg.stateRoot));
  route('GET', '/api/projects/([a-z0-9-]+)/learnings', async ({ params }) => fm.listProjectLearnings(store, params[0]));
  route('POST', '/api/items/([a-z0-9-]+-\\d{4,})/learning', async ({ params, body, session }) => fm.addProjectLearning(store, params[0], body, `gui:${session.id}`, passwordSet));
  route('POST', '/api/projects/([a-z0-9-]+)/learnings/promote', async ({ params, body, session }) => fm.promoteProjectLearning(store, params[0], body.id, body.guard, `gui:${session.id}`, passwordSet));
  route('POST', '/api/items/([a-z0-9-]+-\\d{4,})/review/start', async ({ params, body, session }) => {
    const result = await fm.startOperatorReview(store, params[0], body.version, `gui:${session.id}`, cfg.stateRoot);
    audit(session, 'review:start', { item: params[0] }, result.status === 'queued');
    return result;
  });
  route('POST', '/api/items/([a-z0-9-]+-\\d{4,})/review/diff', async ({ params, body }) => fm.readOperatorReviewDiff(store, params[0], body.version));
  route('POST', '/api/items/([a-z0-9-]+-\\d{4,})/review/skip-advice', async ({ params, body, session }) => {
    const result = fm.skipOperatorAdvice(store, params[0], body.version, `gui:${session.id}`);
    audit(session, 'review:skip-advice', { item: params[0] }, result.status === 'skipped');
    return result;
  });
  route('POST', '/api/items/([a-z0-9-]+-\\d{4,})/review/validate', async ({ params, body, session }) => {
    const { operatorRouteResolver } = await import('../foreman/operator-route.mjs');
    const resolver = await operatorRouteResolver(store, params[0], cfg.stateRoot);
    const result = fm.validateOperatorReview(store, params[0], body.version, body.answers, `gui:${session.id}`, resolver);
    audit(session, 'review:validate', { item: params[0] }, result.status === 'validated');
    return result;
  });
  route('POST', '/api/items/([a-z0-9-]+-\\d{4,})/review/override-pass', async ({ params, body, session }) => {
    const result = fm.overrideOperatorReviewPass(store, params[0], body.version, body.reason, `gui:${session.id}`);
    audit(session, 'review:override-pass', { item: params[0] }, result.status === 'overridden');
    return result;
  });
  route('POST', '/api/items/([a-z0-9-]+-\\d{4,})/review/override-changes', async ({ params, body, session }) => {
    const result = await fm.overrideOperatorReviewChanges(store, params[0], body.version, body.reason, body.findings, `gui:${session.id}`, cfg.stateRoot);
    audit(session, 'review:override-changes', { item: params[0] }, result.status === 'overridden');
    return result;
  });
  route('GET', '/api/items', async ({ query }) => ({ items: store.listItems({ project: query.get('project') || undefined, state: query.get('state') || undefined }).map(itemView) }));
  route('GET', '/api/items/([a-z0-9-]+-\\d{4,})', async ({ params }) => {
    const item = store.getItem(params[0]);
    need(item, 'no such item', 404);
    return { item, events: store.events({ item: params[0], limit: 100 }).map(fm.publicForemanEvent), checks: store.listChecks({ item: params[0] }), runs: store.runsFor(params[0]) };
  });
  route('POST', '/api/items', async ({ body, session }) => {
    const created = fm.enqueue(store, body, `gui:${session.id}`);
    audit(session, 'enqueue', { item: created.id }, true);
    return itemView(created);
  });
  route('POST', '/api/items/([a-z0-9-]+-\\d{4,})/(park|requeue|archive|accept|edit|check-now)', async ({ params, body, session }) => {
    const [id, action] = params;
    const actor = `gui:${session.id}`;
    let result;
    if (action === 'park') result = fm.parkItem(store, id, reasonOf(body), actor, body.tag || 'operator');
    else if (action === 'requeue') result = fm.requeueItem(store, id, actor, body.reason ? String(body.reason).slice(0, 200) : 'requeued from the GUI');
    else if (action === 'archive') result = fm.archiveItem(store, id, actor);
    else if (action === 'accept') result = fm.acceptItem(store, id, actor, body.note ? String(body.note).slice(0, 300) : 'accepted from the GUI (merged outside the Foreman)', cfg.stateRoot);
    else if (action === 'check-now') return (audit(session, 'check-now', { item: id }, true), fm.requestCheckNow(store, id, actor));
    else {
      const fields = {};
      for (const key of ['priority', 'latency', 'paused']) if (body[key] !== undefined) fields[key] = body[key];
      result = store.updateItem(id, fields, actor);
    }
    audit(session, action, { item: id }, true, action === 'park' ? { reason: body.reason } : {});
    return itemView(result);
  });
  route('POST', '/api/projects/([a-z0-9-]+)/(pause|resume)', async ({ params, session }) => {
    const p = store.setProjectPaused(params[0], params[1] === 'pause', `gui:${session.id}`);
    audit(session, `project:${params[1]}`, { project: params[0] }, true);
    return p;
  });
  route('POST', '/api/goals/([a-z0-9-]+)/([^/]+)/(approve|retire)', async ({ params, body, session }) => {
    const goalId = safeDecodeParam(params[1]);
    const goal = store.setGoalStatus(params[0], goalId, params[2] === 'approve' ? 'approved' : 'retired', `gui:${session.id}`, typeof body.text === 'string' ? body.text.slice(0, 300) : undefined);
    audit(session, `goal:${params[2]}`, { project: params[0], goal: params[1] }, true);
    return goal;
  });
  route('POST', '/api/goals/([a-z0-9-]+)/([^/]+)/close', async ({ params, session }) => {
    const receipt = fm.closeGoal(store, params[0], safeDecodeParam(params[1]), `gui:${session.id}`);
    audit(session, 'goal:close', { project: params[0], goal: params[1] }, true);
    return receipt;
  });
  route('GET', '/api/plans', async ({ query }) => ({ plans: store.listPlans({ project: query.get('project') || undefined, goal: query.get('goal') || undefined }) }));
  route('GET', '/api/plans/([^/]+)', async ({ params }) => fm.showPlan(store, safeDecodeParam(params[0])));
  route('POST', '/api/plans/([^/]+)/approve', async ({ params, body, session }) => {
    const id = safeDecodeParam(params[0]);
    const plan = fm.approvePlan(store, id, typeof body.sha256 === 'string' ? body.sha256 : '', `gui:${session.id}`);
    audit(session, 'plan:approve', { plan: id }, true);
    return plan;
  });
  route('POST', '/api/plans/([^/]+)/review', async ({ params, body, session }) => {
    if (!passwordSet) throw new OrchError('plan review requires an authenticated operator session', 'foreman-operator-required');
    const id = safeDecodeParam(params[0]);
    need(body.decision === 'approve' || body.decision === 'reject', 'decision must be "approve" or "reject"', 400);
    need(typeof body.headSha === 'string' && body.headSha.trim().length > 0, 'headSha is required', 400);
    const cleanReason = oneLineTextOf(body.reason, 'reason', body.decision === 'reject');
    const plan = fm.reviewPlan(store, id, {
      decision: body.decision,
      headSha: body.headSha.trim().toLowerCase(),
      receiptHash: typeof body.receiptHash === 'string' ? body.receiptHash.trim().toLowerCase() : null,
      reason: cleanReason,
    }, `gui:${session.id}`);
    audit(session, 'plan:review', { plan: id, decision: body.decision, headSha: body.headSha }, true);
    return plan;
  });
  route('POST', '/api/plans/([^/]+)/abandon', async ({ params, body, session }) => {
    if (!passwordSet) throw new OrchError('abandoning a plan requires an authenticated operator session', 'foreman-operator-required');
    const id = safeDecodeParam(params[0]);
    const reason = oneLineTextOf(body.reason, 'reason', false);
    const plan = fm.abandonPlan(store, id, `gui:${session.id}`, reason, { force: body.force === true });
    audit(session, 'plan:abandon', { plan: id, force: body.force === true }, true, reason ? { reason } : {});
    return plan;
  });
  route('POST', '/api/plans/([^/]+)/fix-item', async ({ params, body, session }) => {
    if (!passwordSet) throw new OrchError('adding a fix item requires an authenticated operator session', 'foreman-operator-required');
    const id = safeDecodeParam(params[0]);
    need(body.item && typeof body.item === 'object' && !Array.isArray(body.item), 'item must be an object', 400);
    const res = fm.addPlanFixItem(store, id, body.item, `gui:${session.id}`);
    audit(session, 'plan:fix-item', { plan: id, item: res.item.id }, true);
    return res;
  });
  route('POST', '/api/plans/([^/]+)/feedback-resolve', async ({ params, body, session }) => {
    if (!passwordSet) throw new OrchError('resolving PR feedback requires an authenticated operator session', 'foreman-operator-required');
    const id = safeDecodeParam(params[0]);
    need(typeof body.headSha === 'string' && body.headSha.trim().length > 0, 'headSha is required', 400);
    const note = oneLineTextOf(body.note, 'note', false);
    const plan = fm.resolvePlanFeedback(store, id, { headSha: body.headSha.trim().toLowerCase(), note }, `gui:${session.id}`);
    audit(session, 'plan:feedback-resolve', { plan: id, headSha: body.headSha }, true);
    return plan;
  });

  route('GET', '/api/checks', async ({ query }) => ({ checks: store.listChecks({ status: query.get('status') || undefined }) }));
  route('POST', '/api/checks/(\\d+)/verdict', async ({ params, body, session }) => {
    const c = fm.answerCheck(store, Number(params[0]), { verdict: body.verdict, reason: body.reason, tag: body.tag ?? null }, `gui:${session.id}`);
    audit(session, 'verdict', { check: c.id, item: c.item, run: c.run }, true, { verdict: c.verdict });
    return c;
  });

  route('GET', '/api/claims', async () => {
    const r = await call(['claims']);
    if (!r.ok) fail(r, 'claims');
    return { claims: Array.isArray(r.out) ? r.out : r.out?.claims ?? [] };
  });
  route('POST', '/api/claims', async ({ body, session }) => {
    const wp = wpOf(body.wp);
    const by = byOf(body.by);
    const r = await call(['claim', wp, '--by', by]);
    audit(session, 'claim', { wp, by }, r.ok, r.ok ? {} : { error: r.error || r.text });
    if (!r.ok) fail(r, 'claim');
    return r.out;
  });
  route('POST', '/api/claims/([A-Za-z0-9][A-Za-z0-9._-]{0,79})/release', async ({ params, body, session }) => {
    const by = byOf(body.by);
    const argv = ['release', params[0], '--by', by];
    if (body.force === true) argv.push('--force', '--reason', reasonOf(body));
    const r = await call(argv);
    audit(session, body.force === true ? 'release:force' : 'release', { wp: params[0], by }, r.ok, { reason: body.reason ?? null });
    if (!r.ok) fail(r, 'release');
    return r.out;
  });
  route('POST', '/api/claims/([A-Za-z0-9][A-Za-z0-9._-]{0,79})/finish', async ({ params, body, session }) => {
    const wp = params[0];
    const by = byOf(body.by);
    need(body.confirm === true, 'finish needs an explicit confirmation');
    const job = startJob('finish', session, async () => {
      const r = await call(['finish', wp, '--by', by]);
      return { exit_code: r.exitCode, out: r.out, error: r.error };
    });
    audit(session, 'finish', { wp, by, job: job.id }, true);
    return job;
  });

  route('GET', '/api/runs', async ({ query }) => {
    const limit = Math.min(200, Math.max(1, Number(query.get('limit')) || 60));
    if (!options.call) return listRecentRunsFast(limit);
    const r = await call(['list']);
    if (!r.ok && !Array.isArray(r.out)) fail(r, 'list runs');
    const all = Array.isArray(r.out) ? r.out : [];
    const runs = all.slice(-limit).reverse();
    const byRun = new Map();
    for (const row of store.q('SELECT item, run_id FROM runs WHERE run_id IS NOT NULL').all()) byRun.set(row.run_id, row.item);
    return { runs: runs.map((x) => ({ ...x, item: byRun.get(x.id) ?? null })), total: all.length };
  });
  route('GET', '/api/runs/([0-9-]+[0-9a-f]{6})', async ({ params }) => {
    const r = await call(['status', runOf(params[0])]);
    need(r.out?.runs?.[0], r.error || 'no such run', 404);
    return { run: r.out.runs[0], item: store.q('SELECT item FROM runs WHERE run_id = ?').get(params[0])?.item ?? null };
  });
  route('GET', '/api/runs/([0-9-]+[0-9a-f]{6})/log', async ({ params, query }) => {
    const stream = ['stdout', 'stderr', 'keeper'].includes(query.get('stream')) ? query.get('stream') : 'stdout';
    const tail = Math.min(400, Math.max(10, Number(query.get('tail')) || 120));
    const r = await call(['log', runOf(params[0]), '--stream', stream, '--tail', String(tail)]);
    need(r.ok || r.text, r.error || 'no log', 404);
    return { stream, lines: r.text.split(/\r?\n/).slice(-tail) };
  });
  route('GET', '/api/runs/([0-9-]+[0-9a-f]{6})/result', async ({ params }) => {
    const r = await call(['result', runOf(params[0])]);
    need(r.out || r.text, r.error || 'no result', 404);
    return { result: r.out ?? r.text };
  });
  route('POST', '/api/runs/([0-9-]+[0-9a-f]{6})/cancel', async ({ params, body, session }) => {
    const id = runOf(params[0]);
    const reason = reasonOf(body);
    need(body.confirm === true, 'cancel needs an explicit confirmation');
    if (cancelling.has(id)) throw new HttpError(409, 'cancellation already in progress; retry', 'gui-cancel-busy');
    cancelling.add(id);
    try {
      const item = store.q('SELECT item FROM runs WHERE run_id = ?').get(id)?.item ?? null;
      const key = `park-run:${id}`;
      const intent = JSON.stringify({ tag: 'operator', reason: `cancelled from the GUI: ${reason}` });
      const previous = item ? store.kvGet(key) : null;
      if (item) store.kvSet(key, intent);
      let r;
      try { r = await call(['cancel', id]); }
      finally {
        if ((!r?.ok || r.out?.cancel_state === 'already-terminal') && item && store.kvGet(key) === intent) {
          if (previous) store.kvSet(key, previous);
          else store.kvDelete(key);
        }
      }
      audit(session, 'cancel', { run: id, item }, r.ok, { reason });
      runsCache.at = 0;
      if (!r.ok) fail(r, 'cancel');
      return r.out;
    } finally { cancelling.delete(id); }
  });

  route('GET', '/api/worktrees', async ({ query }) => {
    if (options.call) {
      const r = await call(['worktree', 'list']);
      if (!r.ok) fail(r, 'worktree list');
      return { worktrees: Array.isArray(r.out) ? r.out : r.out?.worktrees ?? r.out ?? [] };
    }
    const scope = query.get('scope') === 'active' ? 'active' : 'all';
    const refresh = query.get('refresh') === '1';
    const meta = await readWorktreeMetaList({ bypassCache: refresh });
    let activeCount = 0; let missingCount = 0; let removedCount = 0;
    for (const m of meta) {
      if (m.removedAt) removedCount++;
      else if (m.exists) activeCount++;
      else missingCount++;
    }
    const filtered = scope === 'active' ? meta.filter((m) => m.exists && !m.removedAt) : meta;
    const now = Date.now();
    const stale = [];
    let pending = false;
    const worktrees = filtered.map((m) => {
      const { r, resource, removedAt, exists } = m;
      const isActive = exists && !removedAt;
      let dirty = null;
      if (isActive) {
        const cached = wtDirtyCache.get(r.id);
        const fresh = cached && (now - cached.checkedAt) < WT_DIRTY_TTL_MS && !refresh;
        if (cached) dirty = cached.dirty;
        if (!fresh) {
          stale.push(m);
          pending = true;
        }
      }
      return {
        id: r.id,
        wp: r.wp,
        slice: r.slice,
        path: r.path,
        branch: r.branch,
        baseline: r.baseline,
        created_at: r.created_at,
        removed_at: removedAt,
        cleanup_state: resource?.state || null,
        exists,
        dirty_entries: dirty,
      };
    });
    if (stale.length) refreshWtDirty(stale);
    return {
      worktrees,
      counts: { active: activeCount, missing: missingCount, removed: removedCount, total: meta.length },
      status_pending: pending,
    };
  });
  route('POST', '/api/cleanup/preview', async ({ body, session }) => {
    const wp = wpOf(body.wp);
    const r = await call(['cleanup', '--wp', wp, '--dry-run']);
    audit(session, 'cleanup:preview', { wp }, r.ok);
    if (!r.out) fail(r, 'cleanup preview');
    return { wp, exit_code: r.exitCode, preview: r.out };
  });
  route('POST', '/api/cleanup/apply', async ({ body, session }) => {
    const wp = wpOf(body.wp);
    const by = byOf(body.by);
    need(body.confirm === true, 'cleanup needs an explicit confirmation of the previewed list');
    const job = startJob('cleanup', session, async () => {
      try {
        const r = await call(['cleanup', '--wp', wp, '--apply', '--by', by]);
        return { exit_code: r.exitCode, out: r.out, error: r.error };
      } finally {
        wtDirtyCache.clear();
        wtMetaCache.at = 0;
        wtMetaCache.value = null;
      }
    });
    audit(session, 'cleanup:apply', { wp, by, job: job.id }, true);
    return job;
  });
  route('GET', '/api/jobs/([0-9a-f]+)', async ({ params }) => {
    const job = jobs.get(params[0]);
    need(job, 'no such job', 404);
    return job;
  });
  route('GET', '/api/audit', async ({ query }) => {
    const rows = store.q("SELECT seq FROM events WHERE kind = 'gui-action' ORDER BY seq DESC LIMIT ?").all(Math.min(200, Number(query.get('limit')) || 50)).map((r) => r.seq);
    return { actions: rows.length ? store.events({ after: Math.min(...rows) - 1, limit: 500 }).filter((e) => e.kind === 'gui-action').reverse() : [] };
  });

  // ---- request handling -----------------------------------------------------------------------

  function send(res, status, body, headers = {}) {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': typeof body === 'string' ? headers['Content-Type'] || 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'",
      ...headers,
    });
    res.end(text);
  }

  async function readBody(req) {
    const chunks = [];
    let size = 0;
    const timer = setTimeout(() => req.destroy(new Error('body timeout')), 15000);
    try {
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BODY) throw new HttpError(413, 'body too large');
        chunks.push(chunk);
      }
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(408, 'the request body did not arrive in time');
    } finally {
      clearTimeout(timer);
    }
    if (!size) return {};
    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      need(parsed && typeof parsed === 'object' && !Array.isArray(parsed), 'the body must be a JSON object');
      return parsed;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(400, 'the body is not valid JSON');
    }
  }

  const sessionCookie = (token, maxAge) => `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}`;

  async function handle(req, res) {
    const url = new URL(req.url || '/', 'http://x');
    // DNS rebinding and wrong-address defence: only known host names are served.
    const hostHeader = String(req.headers.host || '').toLowerCase();
    const hostName = hostHeader.startsWith('[') ? hostHeader.slice(0, hostHeader.indexOf(']') + 1) : hostHeader.split(':')[0];
    if (!allowedHosts.has(hostName)) return send(res, 403, { error: 'Host not allowed' });

    if (req.method === 'GET' && STATIC.has(url.pathname)) {
      const [file, type] = STATIC.get(url.pathname);
      try {
        return send(res, 200, fs.readFileSync(path.join(GUI_DIR, file), 'utf8'), { 'Content-Type': type });
      } catch {
        return send(res, 404, { error: 'not found' });
      }
    }
    if (!url.pathname.startsWith('/api/')) return send(res, 404, { error: 'not found' });

    const cookies = parseCookies(req.headers.cookie);
    const ip = req.socket.remoteAddress || '?';

    // ---- sign in, out and the session probe (no session needed for the first two) ----
    if (url.pathname === '/api/auth/config' && req.method === 'GET') return send(res, 200, { password: passwordSet || !isLoopback(host), loopback_only: isLoopback(host) });
    if (url.pathname === '/api/auth/login' && req.method === 'POST') {
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') return send(res, 415, { error: 'JSON required' });
      const wait = sessions.blocked(ip);
      if (wait) return send(res, 429, { error: `too many attempts; try again in ${wait} s` }, { 'Retry-After': String(wait) });
      const origin = req.headers.origin;
      if (origin && origin !== `http://${req.headers.host}`) return send(res, 403, { error: 'Cross-origin sign-in refused' });
      // Read the body first (size cap and a time limit), so a slow client never holds a slot.
      const body = await readBody(req);
      // The hash takes tens of milliseconds, so a burst could pass the lockout check before any failure is
      // counted: one hash per address at a time, and a global cap, closes that. The slot covers the hash only.
      if (!sessions.beginLogin(ip)) return send(res, 429, { error: 'another sign-in attempt is in progress; try again in a moment' }, { 'Retry-After': '1' });
      // A lockout that began while the body was arriving still applies.
      const waitNow = sessions.blocked(ip);
      if (waitNow) { sessions.endLogin(ip); return send(res, 429, { error: `too many attempts; try again in ${waitNow} s` }, { 'Retry-After': String(waitNow) }); }
      let good = false;
      try {
        good = await verifyPassword(cfg.stateRoot, body.password);
      } finally {
        sessions.endLogin(ip);
      }
      if (!good) {
        sessions.failed(ip);
        return send(res, 401, { error: 'Invalid password' });
      }
      sessions.succeeded(ip);
      const { token, session } = sessions.create(ip);
      return send(res, 200, { authenticated: true, csrf_token: session.csrf, session_id: session.id }, { 'Set-Cookie': sessionCookie(token, 12 * 3600) });
    }
    const session = sessions.get(cookies[COOKIE]);
    if (!session) {
      // A loopback server with no password configured is open to this machine only.
      if (!(isLoopback(host) && !passwordSet && isLoopback(String(req.socket.remoteAddress || '').replace('::ffff:', '')))) return send(res, 401, { error: 'Sign in required' });
    }
    const effective = session || (() => { const s = sessions.create(ip); return s.session; })();
    if (url.pathname === '/api/auth/session' && req.method === 'GET') return send(res, 200, { authenticated: true, csrf_token: effective.csrf, session_id: effective.id });
    if (url.pathname === '/api/auth/logout' && req.method === 'POST') {
      if (req.headers['x-csrf-token'] !== effective.csrf) return send(res, 403, { error: 'CSRF token missing or wrong' });
      sessions.destroy(cookies[COOKIE]);
      return send(res, 200, { authenticated: false }, { 'Set-Cookie': sessionCookie('', 0) });
    }

    const found = routes.map((r) => ({ r, m: r.pattern.exec(url.pathname) })).find((x) => x.m && x.r.method === req.method);
    if (!found) return send(res, 404, { error: 'not found' });
    if (found.r.mutates) {
      const origin = req.headers.origin;
      if (origin && origin !== `http://${req.headers.host}`) return send(res, 403, { error: 'Cross-origin request refused' });
      if (req.headers['x-csrf-token'] !== effective.csrf) return send(res, 403, { error: 'CSRF token missing or wrong' });
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') return send(res, 415, { error: 'JSON required' });
    }
    try {
      const body = found.r.mutates ? await readBody(req) : {};
      const result = await found.r.handler({ params: found.m.slice(1), body, session: effective, query: url.searchParams });
      return send(res, 200, result);
    } catch (error) {
      if (error instanceof HttpError) return send(res, error.status, { error: error.message, code: error.code });
      if (error instanceof OrchError) {
        const status = error.code === 'foreman-bad-item' ? 422
          : (error.code === 'foreman-no-plan' || error.code === 'foreman-no-item') ? 404
            : 409;
        return send(res, status, { error: error.message, code: error.code, details: /** @type {any} */ (error).details ?? null });
      }
      log(`unexpected error on ${req.method} ${url.pathname}: ${error && error.stack ? error.stack : error}`);
      return send(res, 500, { error: 'unexpected error (see the server log)' });
    }
  }

  const server = http.createServer((req, res) => { handle(req, res).catch((error) => { log(`handler failed: ${error && error.message}`); try { send(res, 500, { error: 'unexpected error' }); } catch { /* connection gone */ } }); });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(options.port ?? 7842, host, () => resolve(undefined)); });
  const address = /** @type {any} */ (server.address());
  return {
    server,
    sessions,
    host,
    port: address.port,
    close: () => {
      closed = true;
      wtDirtyCache.clear();
      wtPrefixCache.clear();
      wtPrefixInflight.clear();
      wtMetaCache.at = 0;
      wtMetaCache.value = null;
      wtMetaCache.pending = null;
      return new Promise((resolve) => { server.close(() => { store.close(); resolve(); }); server.closeAllConnections?.(); });
    },
  };
}
