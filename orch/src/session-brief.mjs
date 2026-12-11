// `orch session-brief [--repo <path>] [--json]` (MCP: session_brief).
//
// One read-only snapshot for a controller at session start: adoption freshness of the
// repository, open claims, recorded worktrees of the repository, the Foreman queue for the
// repository's projects, and the effective review/delivery policy. It ends with a short
// checklist split into "needs onboarding" and "needs a decision".
//
// Read-only by construction:
//  - the Foreman database is opened only when it already exists, read-only
//    (Store.openReadOnly): no directory, journal-mode change or migration; a database of
//    another schema version is reported, not read; all Foreman reads share one read
//    transaction, so they form one snapshot; any open or read failure is reported, not
//    raised. SQLite itself may create its -wal/-shm side files for a read-only reader of a
//    WAL database;
//  - claims, worktree and adoption records are read with readers that treat a missing
//    directory as empty;
//  - git calls made here are bounded by a 10 s timeout; dirty checks reuse the Foreman's
//    hardened git prefix (its own git calls are bounded at 30 s each) and stop after a
//    60 s total budget, after which the remaining worktrees are listed unchecked.
// Run from a linked worktree, the brief resolves the main repository through the git common
// directory, so Foreman projects and worktree records (which name the main checkout) match.
// Attention entries come from the Foreman's own derivation (deriveAttention), projected to
// item/plan id, reason and action: no title, GUI link or other free text.
// Claims carry no repository, so they are reported as global (every project), never as
// this repository's. Policy is an allow-list projection of settings: no URL, command,
// environment variable or other free-text field is emitted.
import fs from 'node:fs';
import path from 'node:path';
import { OrchError } from './errors.mjs';
import { loadConfig } from './config.mjs';
import { git, splitZ, samePath } from './git.mjs';
import { cmdClaims } from './claims.mjs';
import { listWorktreeRecords } from './worktrees.mjs';
import { readResource } from './resources.mjs';
import { KIT_ROOT, MANIFEST, lf, sha, renderKitText } from './adopt.mjs';
import { hardenedGitPrefix, hardenedGitEnv } from './foreman/git.mjs';
import { Store, foremanDir } from './foreman/store.mjs';
import { readSettings } from './foreman/settings.mjs';
import { foremanHolder } from './foreman/lock.mjs';
import { deriveAttention } from './foreman/attention.mjs';

const GIT_TIMEOUT_MS = 10000;
const DIRTY_BUDGET_MS = 60000;
const OWNER_PLAN_STATES = ['proposed', 'plan-review', 'pr-open'];

/** @param {unknown} v */
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** Adoption freshness of the files `orch adopt` copied (manifest `files`), without git. */
export function adoptionState(repo) {
  const manFile = path.join(repo, MANIFEST);
  if (!fs.existsSync(manFile)) return { manifest: 'absent' };
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(manFile, 'utf8')); }
  catch { return { manifest: 'unreadable' }; }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return { manifest: 'unreadable' };
  const files = manifest.files && typeof manifest.files === 'object' ? manifest.files : {};
  const out = { current: [], stale: [], edited: [], missing: [], unknown: [] };
  for (const [rel, entry] of Object.entries(files)) {
    if (!entry || typeof entry !== 'object' || typeof entry.sha256 !== 'string' || typeof entry.source !== 'string') { out.unknown.push(rel); continue; }
    const target = path.join(repo, rel);
    if (!fs.existsSync(target)) { out.missing.push(rel); continue; }
    let current;
    try { current = sha(fs.readFileSync(target, 'utf8')); } catch { out.unknown.push(rel); continue; }
    if (current !== entry.sha256) { out.edited.push(rel); continue; }
    const source = path.join(KIT_ROOT, entry.source);
    if (!fs.existsSync(source)) { out.unknown.push(rel); continue; }
    const kit = sha(lf(renderKitText(fs.readFileSync(source, 'utf8'))));
    (kit === entry.sha256 ? out.current : out.stale).push(rel);
  }
  const kitPath = typeof manifest.kit === 'string' ? manifest.kit : null;
  return {
    manifest: 'present',
    kit_moved: kitPath ? !samePath(kitPath, KIT_ROOT) : null,
    files: Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.length])),
    // Managed instruction blocks, TOML blocks and the MCP entry are not compared here.
    unchecked_managed: (isObj(manifest.blocks) ? Object.keys(manifest.blocks).length : 0)
      + (isObj(manifest.toml_blocks) ? Object.keys(manifest.toml_blocks).length : 0) + (manifest.mcp_entry ? 1 : 0),
    stale: out.stale, edited: out.edited, missing: out.missing, unknown: out.unknown,
  };
}

/** Claims from the state root. A claim records no repository: the list is global. */
async function claimsState(cfg) {
  const res = await cmdClaims(cfg, { json: false }, { log() {} });
  return { scope: 'global (a claim records no repository)', count: res.claims.length, claims: res.claims.map((c) => ({ wp: c.wp, by: c.by, age: c.age ?? null, note: c.note ?? null, unreadable: c.by ? undefined : true })) };
}

/** Recorded worktrees of this repository that are not removed, with bounded dirty checks. */
async function worktreesState(cfg, repo) {
  const rows = [];
  const deadline = Date.now() + DIRTY_BUDGET_MS;
  for (const r of listWorktreeRecords(cfg)) {
    if (!r || typeof r.repo !== 'string' || !samePath(r.repo, repo)) continue;
    let resource = null;
    try { resource = readResource(cfg, r.id); } catch { resource = null; }
    const removedAt = resource?.state === 'removed' ? resource.removed_at : r.removed_at;
    if (removedAt) continue;
    const exists = typeof r.path === 'string' && fs.existsSync(r.path);
    let dirty = null;
    let unchecked = false;
    if (exists && Date.now() > deadline) unchecked = true;
    else if (exists && typeof r.baseline === 'string' && r.baseline) {
      const prefix = hardenedGitPrefix(r.repo, r.baseline);
      if (prefix !== null) {
        const st = await git([...prefix, 'status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: r.path, env: hardenedGitEnv(), timeoutMs: GIT_TIMEOUT_MS });
        dirty = st.ok ? splitZ(st.stdout).length : null;
      }
    }
    rows.push({ id: r.id, wp: r.wp, slice: r.slice, branch: r.branch, path: r.path, exists, dirty_entries: dirty, ...(unchecked ? { dirty_check: 'skipped: time budget' } : {}), cleanup_state: resource?.state ?? null });
  }
  return rows;
}

/** Allow-list projection of Foreman settings: booleans, modes and ids only. */
export function policyProjection(settings, projectIds) {
  const d = settings?.delivery && typeof settings.delivery === 'object' ? settings.delivery : {};
  const perProject = d.projects && typeof d.projects === 'object' && !Array.isArray(d.projects) ? d.projects : {};
  const review = settings?.review && typeof settings.review === 'object' ? settings.review : {};
  const reviewProjects = Array.isArray(review.projects) ? review.projects : [];
  return {
    paused: settings?.paused === true,
    max_concurrent: Number.isFinite(settings?.maxConcurrent) ? settings.maxConcurrent : null,
    integrate_plan_items: settings?.integratePlanItems === true,
    review: { enabled: review.enabled === true },
    delivery: { enabled: d.enabled === true, draft: d.draft === true, merge: d.merge === 'auto' ? 'auto' : 'owner' },
    projects: Object.fromEntries(projectIds.map((id) => {
      const p = perProject[id] && typeof perProject[id] === 'object' ? perProject[id] : null;
      const merge = p?.merge === 'auto' || p?.merge === 'owner' ? p.merge : d.merge === 'auto' ? 'auto' : 'owner';
      return [id, {
        review: review.enabled === true && reviewProjects.includes(id),
        delivery: d.enabled === true && !!p,
        merge,
      }];
    })),
  };
}

/** @param {unknown} e */
function foremanReason(e) {
  const code = e && typeof e === 'object' && 'code' in e && typeof e.code === 'string' ? e.code : null;
  const msg = e instanceof Error ? e.message : String(e);
  return code && !msg.includes(code) ? `${code}: ${msg}` : msg;
}

/** Foreman state for this repository's projects; null database means "not set up". */
async function foremanState(cfg, repo) {
  const dbFile = path.join(foremanDir(cfg.stateRoot), 'foreman.db');
  if (!fs.existsSync(dbFile)) return { database: 'absent' };
  // A preflight must not fail on the Foreman database: any open or read failure (another
  // schema version, a busy or recovering database, a file removed meanwhile) is reported.
  let store;
  try { store = Store.openReadOnly(cfg.stateRoot); }
  catch (e) { return { database: 'present', readable: false, reason: foremanReason(e) }; }
  try {
    store.db.exec('BEGIN');
    const holder = await foremanHolder(cfg.stateRoot);
    const projects = store.listProjects().filter((p) => typeof p.repo === 'string' && samePath(p.repo, repo));
    const ids = projects.map((p) => p.id);
    const items = ids.flatMap((id) => store.listItems({ project: id, limit: 1000000 }));
    const counts = {};
    for (const it of items) counts[it.state] = (counts[it.state] || 0) + 1;
    const itemIds = new Set(items.map((it) => it.id));
    const pending = store.listChecks({ status: 'pending' }).filter((c) => itemIds.has(c.item)).length;
    const plans = ids.flatMap((id) => store.listPlans({ project: id })).filter((p) => OWNER_PLAN_STATES.includes(p.state)).map((p) => ({ id: p.id, project: p.project, goal: p.goal, state: p.state }));
    const goals = ids.flatMap((id) => store.listGoals(id)).filter((g) => g.status === 'proposed').map((g) => ({ id: g.id, project: g.project, status: g.status }));
    const settings = readSettings(store);
    const entries = await deriveAttention(store, { stateRoot: cfg.stateRoot, guiUrl: '', foremanRunning: holder !== null });
    const attention = entries
      .filter((e) => e.project === null || ids.includes(e.project))
      .map((e) => ({ item: e.item ?? null, plan: typeof e.plan === 'string' ? e.plan : null, reason: String(e.reason), action: String(e.action) }));
    return {
      database: 'present',
      running: holder !== null,
      projects: projects.map((p) => ({ id: p.id, paused: !!p.paused })),
      counts,
      attention,
      pending_checks: pending,
      plans,
      proposed_goals: goals,
      policy: policyProjection(settings, ids),
    };
  } catch (e) {
    return { database: 'present', readable: false, reason: foremanReason(e) };
  } finally {
    try { store.db.exec('COMMIT'); } catch { /* a read transaction has nothing to keep */ }
    store.close();
  }
}

/** The two checklists. */
export function checklist(brief) {
  const onboarding = [];
  const decisions = [];
  const a = brief.adoption;
  if (a.manifest === 'absent') onboarding.push('repository is not adopted: run `orch setup start --repo <repo> --harness <harness> --session <private directory>` (or `orch adopt --repo <repo> --dry-run`) with the owner');
  else if (a.manifest === 'unreadable') onboarding.push('adoption manifest is unreadable: inspect .orch-adopt.json before adopting again');
  else {
    if (a.kit_moved) onboarding.push('adoption points at another kit path: preview `orch adopt --repo <repo> --update --dry-run`');
    if (a.stale.length) onboarding.push(`${a.stale.length} adopted file(s) are older than the kit: preview \`orch adopt --repo <repo> --update --dry-run\``);
    if (a.missing.length) onboarding.push(`${a.missing.length} adopted file(s) are missing: preview \`orch adopt --repo <repo> --dry-run\``);
    if (a.edited.length) decisions.push(`${a.edited.length} adopted file(s) were edited by hand (adopt leaves them untouched): keep the edits or restore the kit copy`);
  }
  const f = brief.foreman;
  if (f.database === 'absent') onboarding.push('Foreman is not set up on this state root (needed only for queue/plan mode)');
  else if (f.readable === false) onboarding.push(`Foreman database not read: ${f.reason}`);
  else {
    if (!f.projects.length) onboarding.push('no Foreman project is registered for this repository (needed only for queue/plan mode)');
    const groups = new Map();
    for (const e of f.attention) { const k = `${e.reason} (next: ${e.action})`; groups.set(k, (groups.get(k) || 0) + 1); }
    for (const [k, n] of groups) decisions.push(`${n} Foreman attention entr${n === 1 ? 'y' : 'ies'}: ${k}`);
    if (f.pending_checks) decisions.push(`${f.pending_checks} pending Foreman progress check(s)`);
    for (const p of f.plans) decisions.push(`plan ${p.id} (${p.project}) is ${p.state}${p.state === 'proposed' ? ': owner approval (`orch foreman plan approve`)' : p.state === 'plan-review' ? ': senior review (`foreman_plan_show`, then `foreman_plan_review`)' : ': PR open; check delivery status'}`);
    for (const g of f.proposed_goals) decisions.push(`goal ${g.id} (${g.project}) is proposed: owner approval`);
  }
  const missing = brief.worktrees.filter((w) => !w.exists);
  if (missing.length) decisions.push(`${missing.length} recorded worktree(s) are missing on disk (stale records, e.g. ${missing.slice(0, 3).map((w) => w.id).join(', ')}): preview \`orch cleanup --wp <WP> --dry-run\``);
  for (const w of brief.worktrees) {
    if (!w.exists) continue;
    if (w.dirty_entries) decisions.push(`worktree ${w.id} (${w.wp}/${w.slice}) has ${w.dirty_entries} uncommitted entr${w.dirty_entries === 1 ? 'y' : 'ies'}: resume, keep or clean up`);
  }
  if (brief.claims.count) decisions.push(`${brief.claims.count} open claim(s) across all repositories: check before claiming a work package`);
  return { onboarding, decisions };
}

function formatText(b) {
  const lines = [`session brief for ${b.repo}`];
  const a = b.adoption;
  lines.push(a.manifest === 'present'
    ? `adoption (copied files): ${a.files.current} current, ${a.files.stale} stale, ${a.files.edited} edited, ${a.files.missing} missing${a.kit_moved ? ' (kit path moved)' : ''}${a.unchecked_managed ? `; ${a.unchecked_managed} managed block(s) not checked here` : ''}`
    : `adoption: manifest ${a.manifest}`);
  lines.push(`claims (global): ${b.claims.count}${b.claims.claims.map((c) => `\n  ${c.wp}  ${c.by ?? 'UNREADABLE'}${c.age ? `  age ${c.age}` : ''}${c.note ? `  - ${c.note}` : ''}`).join('')}`);
  const present = b.worktrees.filter((w) => w.exists), gone = b.worktrees.length - present.length;
  if (b.checkout !== b.repo) lines.push(`checkout: ${b.checkout} (a linked worktree of the repository above)`);
  lines.push(`worktrees (this repository, not removed): ${present.length} present${gone ? `, ${gone} missing on disk (listed in --json)` : ''}${present.map((w) => `\n  ${w.id}  ${w.wp}/${w.slice}  ${w.dirty_check ? 'not checked (time budget)' : w.dirty_entries === null ? 'status unknown' : `${w.dirty_entries} uncommitted`}`).join('')}`);
  const f = b.foreman;
  if (f.database === 'absent') lines.push('foreman: not set up (no database)');
  else if (f.readable === false) lines.push(`foreman: database not read (${f.reason})`);
  else {
    lines.push(`foreman: ${f.running ? 'running' : 'not running'}${f.policy.paused ? ', paused' : ''}; projects ${f.projects.map((p) => p.id).join(', ') || '(none for this repository)'}`);
    lines.push(`attention: ${f.attention.length} entr${f.attention.length === 1 ? 'y' : 'ies'}; pending checks ${f.pending_checks}`);
    lines.push(`policy: review ${f.policy.review.enabled ? 'on' : 'off'}, integrate plan items ${f.policy.integrate_plan_items ? 'on' : 'off'}, delivery ${f.policy.delivery.enabled ? `on (merge ${f.policy.delivery.merge})` : 'off'}`);
  }
  lines.push('needs onboarding:' + (b.checklist.onboarding.length ? b.checklist.onboarding.map((s) => `\n  - ${s}`).join('') : ' nothing'));
  lines.push('needs a decision:' + (b.checklist.decisions.length ? b.checklist.decisions.map((s) => `\n  - ${s}`).join('') : ' nothing'));
  return lines.join('\n');
}

export async function cmdSessionBrief(args, io) {
  const cfg = loadConfig(args['state-root']);
  const given = path.resolve(typeof args.repo === 'string' && args.repo ? args.repo : process.cwd());
  let isDir = false;
  try { isDir = fs.statSync(given).isDirectory(); } catch { /* reported below */ }
  if (!isDir) throw new OrchError(`--repo is not a directory: ${given}`, 'bad-repo');
  const r = await git(['rev-parse', '--show-toplevel'], { cwd: given, timeoutMs: GIT_TIMEOUT_MS });
  const top = r.ok ? r.stdout.trim() : null;
  if (!top) throw new OrchError(`--repo is not inside a git repository or worktree: ${given}`, 'bad-repo');
  const checkout = path.resolve(top);
  // A linked worktree's common directory is <main checkout>/.git: state records name the main checkout.
  let repo = checkout;
  const common = await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: given, timeoutMs: GIT_TIMEOUT_MS });
  if (common.ok) {
    const dir = path.resolve(common.stdout.trim());
    if (path.basename(dir) === '.git') repo = path.dirname(dir);
  }
  if (samePath(repo, checkout)) repo = checkout;
  const brief = {
    repo,
    checkout,
    adoption: adoptionState(checkout),
    claims: await claimsState(cfg),
    worktrees: await worktreesState(cfg, repo),
    foreman: await foremanState(cfg, repo),
  };
  const out = { ...brief, checklist: checklist(brief) };
  if (args.json) io.log(JSON.stringify(out, null, 2));
  else io.log(formatText(out));
  return { ...out, exitCode: 0 };
}
