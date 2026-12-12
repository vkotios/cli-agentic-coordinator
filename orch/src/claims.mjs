// Work-package claims (slice 2, ORCHESTRATOR §1: one orchestrator per WP).
//
// A claim is an EXPLICIT record, released explicitly. It is never "reclaimed" because
// its owner looks dead: there is no liveness guess anywhere in this file. A stale claim
// is SHOWN (holder, age) by `orch claims`, and only an explicit `--force` by the
// operator removes it - and that is recorded.
//
// Files (all under <state-root>/claims/):
//   <wp-key>.json           the live claim; created by `orch claim` via publishExclusive
//                           (hard link: exclusive AND never half-written)
//   released/<...>.json     a released claim, moved aside by `orch release` (atomic rename)
//   claims-log.ndjson       append-only history: claim / release / force-release
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { OrchError } from './errors.mjs';
import { nowIso, readJson, writeJsonAtomic } from './util.mjs';
import { publishExclusive, readRecord } from './exclusive.mjs';
import { setting } from './config.mjs';
import { withWpOperation, assertPackageOpen } from './resources.mjs';

export const CLAIMANTS = ['claude-code', 'codex', 'opencode', 'vibe', 'copilot', 'muse', 'owner', 'foreman'];

/** A WP name is also a file name: restrict it, and fold case (NTFS is case-insensitive). */
export function wpKey(wp) {
  const s = String(wp ?? '');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(s)) {
    throw new OrchError(`invalid work-package name "${s}" (letters, digits, . _ - ; max 80; must start with a letter or digit)`, 'bad-wp');
  }
  return s.toLowerCase();
}

export function assertClaimant(by) {
  if (!CLAIMANTS.includes(String(by))) {
    throw new OrchError(`--by must be one of ${CLAIMANTS.join(', ')} (got "${by ?? ''}")`, 'bad-by');
  }
  return String(by);
}

const claimsDir = (cfg) => path.join(cfg.stateRoot, 'claims');
const claimFile = (cfg, wp) => path.join(claimsDir(cfg), `${wpKey(wp)}.json`);
const logFile = (cfg) => path.join(claimsDir(cfg), 'claims-log.ndjson');

/* ------------------------------------------------- acceptance gate mode -- */
// The owner picks the acceptance-gate granularity at claim time: `per-slice` or `package`.
// Record: <state-root>/gate-modes/<wp-key>.json, written with writeJsonAtomic.
export const GATE_MODES = ['per-slice', 'package'];

const gateModeFile = (cfg, wp) => path.join(cfg.stateRoot, 'gate-modes', `${wpKey(wp)}.json`);

/** The configured default mode (`acceptance.gates`, else per-slice); never reads a mode file. */
function configuredGateMode() {
  const configured = setting(null, 'acceptance.gates', null);
  if (configured == null) return { mode: 'per-slice', source: 'default' };
  if (!GATE_MODES.includes(configured)) throw new OrchError(`the orch config file: "acceptance.gates" must be "per-slice" or "package" (got ${JSON.stringify(configured)})`, 'bad-config');
  return { mode: configured, source: 'config' };
}

const gateModeSource = (doc) => (doc.source === 'config' || doc.source === 'default' ? doc.source : 'claim');

/**
 * The on-disk record, validated. A MISSING file is null; a PRESENT but unreadable or
 * invalid one fails closed with 'gate-mode-unreadable' - never a silent default.
 */
function readGateModeDoc(cfg, wp) {
  const key = wpKey(wp);
  const file = gateModeFile(cfg, key);
  if (!fs.existsSync(file)) return null;
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new OrchError(`the gate-mode record for ${wp} is unreadable or invalid`, 'gate-mode-unreadable');
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || doc.wp !== key || !GATE_MODES.includes(doc.mode) || typeof doc.set_by !== 'string' || !doc.set_by || typeof doc.set_at !== 'string' || !doc.set_at || typeof doc.reason !== 'string' || !Array.isArray(doc.history)) {
    throw new OrchError(`the gate-mode record for ${wp} is unreadable or invalid`, 'gate-mode-unreadable');
  }
  return doc;
}

/**
 * The mode in force for a WP: `{ mode, source }`, source 'claim' | 'config' | 'default'.
 * The claim record is authoritative: the mode file only counts when it was written for
 * the CURRENT claim (its `claim_token` matches), so a kill between the two publishes
 * cannot leave a stale mode behind. A claim record without `gates_mode` (written before
 * this feature) falls back to the configured default.
 */
export function readGateMode(cfg, wp) {
  const claim = readClaim(cfg, wp);
  if (claim.state === 'unreadable') {
    throw new OrchError(`the claim record of ${wp} is unreadable, so its gate mode cannot be established`, 'gate-mode-unreadable');
  }
  const doc = readGateModeDoc(cfg, wp);
  if (claim.state === 'ok') {
    if (doc !== null && doc.claim_token === claim.value.token) return { mode: doc.mode, source: gateModeSource(doc) };
    const rec = claim.value;
    if (GATE_MODES.includes(rec.gates_mode)) return { mode: rec.gates_mode, source: gateModeSource({ source: rec.gates_source }) };
    return configuredGateMode();
  }
  if (doc !== null) return { mode: doc.mode, source: gateModeSource(doc) };
  return configuredGateMode();
}

/** Write (atomically) the gate-mode record of a WP. `claimToken` binds the record to a claim. */
export function writeGateMode(cfg, wp, { mode, by, reason, history = [], source = 'claim', claimToken = undefined }) {
  if (!GATE_MODES.includes(mode)) throw new OrchError(`gate mode must be one of ${GATE_MODES.join(', ')} (got "${mode}")`, 'bad-gates');
  const key = wpKey(wp);
  const doc = { wp: key, mode, source, set_by: by, set_at: nowIso(), reason, history, ...(claimToken === undefined ? {} : { claim_token: claimToken }) };
  writeJsonAtomic(gateModeFile(cfg, key), doc);
  return doc;
}

function appendLog(cfg, obj) {
  fs.mkdirSync(claimsDir(cfg), { recursive: true });
  // One write per line through an O_APPEND handle (FILE_APPEND_DATA on Windows).
  fs.appendFileSync(logFile(cfg), JSON.stringify({ at: nowIso(), ...obj }) + '\n');
}

export function ageText(fromIso, nowMs = Date.now()) {
  const t = Date.parse(fromIso);
  if (!Number.isFinite(t)) return 'unknown';
  let s = Math.max(0, Math.round((nowMs - t) / 1000));
  const d = Math.floor(s / 86400);
  s -= d * 86400;
  const h = Math.floor(s / 3600);
  s -= h * 3600;
  const m = Math.floor(s / 60);
  s -= m * 60;
  if (d) return `${d}d${h}h`;
  if (h) return `${h}h${m}m`;
  if (m) return `${m}m${s}s`;
  return `${s}s`;
}

function holderText(c) {
  return `${c.by}${c.session ? ` (${c.session})` : ''} since ${c.claimed_at} (age ${ageText(c.claimed_at)})`;
}

/** The current claim on a WP: `{state:'absent'|'ok'|'unreadable', value?}`. */
export function readClaim(cfg, wp) {
  return readRecord(claimFile(cfg, wp));
}

/**
 * Refuse unless `by` holds the claim on `wp`. Used by `orch run --wp`, `orch worktree
 * create` and `orch review`. An unreadable claim is NOT a pass.
 */
export function requireClaim(cfg, wp, by, expectedToken = undefined) {
  assertClaimant(by);
  const r = readClaim(cfg, wp);
  if (r.state === 'absent') {
    throw new OrchError(`work package ${wp} is not claimed. Run \`orch claim ${wp} --by ${by}\` first.`, 'not-claimed');
  }
  if (r.state !== 'ok') {
    throw new OrchError(`the claim on ${wp} is unreadable (${r.error}); refusing rather than guessing who holds it`, 'claim-unreadable');
  }
  if (r.value.by !== by) {
    throw new OrchError(`work package ${wp} is held by ${holderText(r.value)}, not by ${by}`, 'claim-held-by-other');
  }
  if (expectedToken !== undefined && (typeof expectedToken !== 'string' || !expectedToken || r.value.token !== expectedToken)) {
    throw new OrchError(`the claim on ${wp} changed; refusing the operation`, 'claim-changed');
  }
  return r.value;
}

export async function cmdClaim(cfg, args, io) {
  const wp = (args._ || [])[0];
  if (!wp) throw new OrchError('usage: orch claim <WP> --by <claude-code|codex|opencode|vibe|copilot|muse|owner|foreman> [--session <label>] [--note <text>] [--gates per-slice|package]', 'missing-arg');
  const key = wpKey(wp);
  const by = assertClaimant(args.by);
  const gates = args.gates === undefined ? null : String(args.gates);
  // Validate --gates and read any existing mode record BEFORE the claim is published:
  // a damaged record fails the claim closed, and the configured default is validated now.
  if (gates !== null && !GATE_MODES.includes(gates)) throw new OrchError(`--gates must be per-slice or package (got "${gates}")`, 'bad-gates');
  const priorDoc = readGateModeDoc(cfg, wp);
  const gm = priorDoc ? { mode: priorDoc.mode, source: gateModeSource(priorDoc) } : configuredGateMode();
  // The mode in force is fixed at claim time: --gates, else the configured default
  // (computed without reading an existing mode file). It is published IN the claim
  // record, so the claim and its mode are one atomic publish.
  const inForce = gates !== null ? { mode: gates, source: 'claim' } : configuredGateMode();
  const rec = {
    wp,
    wp_key: key,
    by,
    session: args.session || null,
    note: args.note || null,
    token: crypto.randomBytes(8).toString('hex'),
    claimed_at: nowIso(),
    claimed_by_pid: process.pid,
    host: os.hostname(),
    gates_mode: inForce.mode,
    gates_source: inForce.source,
  };
  const res = publishExclusive(claimFile(cfg, wp), JSON.stringify(rec, null, 2) + '\n');
  if (res.created) {
    appendLog(cfg, { event: 'claim', wp, by, session: rec.session, token: rec.token });
    // The mode file is still written after the claim (it carries history/audit) and is
    // bound to this claim by its token; a prior record's history is kept.
    const history = priorDoc && Array.isArray(priorDoc.history) ? [...priorDoc.history] : [];
    if (priorDoc) history.push({ from: priorDoc.mode, to: inForce.mode, by, at: nowIso(), reason: 'new claim' });
    try {
      writeGateMode(cfg, wp, { mode: inForce.mode, by, reason: args.note || (gates !== null ? `orch claim --gates ${gates}` : 'orch claim'), history, source: inForce.source, claimToken: rec.token });
    } catch (e) {
      // A claim never exists without its mode record: undo the publication and rethrow.
      try { fs.unlinkSync(claimFile(cfg, wp)); } catch { /* the write error is the one to report */ }
      throw e;
    }
    const out = { wp, claim: 'acquired', by, token: rec.token, claimed_at: rec.claimed_at, gates_mode: inForce.mode, gates_source: inForce.source };
    emit(args, io, out, `claimed ${wp} for ${by}\ngates: ${inForce.mode} (${inForce.source})`);
    return { ...out, exitCode: 0 };
  }
  // Refused: name the current holder. A hard-linked record is complete when visible; the
  // `wx` fallback can be caught mid-write, so re-read briefly before saying `unknown`.
  let cur = readClaim(cfg, wp);
  for (let i = 0; i < 10 && cur.state === 'unreadable'; i++) {
    await new Promise((r) => setTimeout(r, 30));
    cur = readClaim(cfg, wp);
  }
  const holder = cur.state === 'ok' ? cur.value : null;
  const out = {
    wp,
    claim: 'refused',
    holder: holder ? { by: holder.by, session: holder.session, claimed_at: holder.claimed_at, age: ageText(holder.claimed_at), token: holder.token } : null,
    holder_state: cur.state,
    gates_mode: gm.mode,
    gates_source: gm.source,
  };
  emit(args, io, out, `claim refused: ${wp} is held by ${holder ? holderText(holder) : `an unreadable claim (${cur.state})`}\ngates: ${gm.mode} (${gm.source})`);
  return { ...out, exitCode: 3 };
}

export async function cmdRelease(cfg, args, io) {
  const wp = (args._ || [])[0];
  if (!wp) throw new OrchError('usage: orch release <WP> --by <claude-code|codex|opencode|vibe|copilot|muse|owner|foreman> [--force --reason <text>]', 'missing-arg');
  const key = wpKey(wp);
  const by = assertClaimant(args.by);
  const force = !!args.force;
  const file = claimFile(cfg, wp);
  const cur = readClaim(cfg, wp);
  if (cur.state === 'absent') {
    const out = { wp, release: 'not-claimed' };
    emit(args, io, out, `${wp} is not claimed; nothing released`);
    return { ...out, exitCode: 3 };
  }
  if (cur.state !== 'ok' && !force) {
    const out = { wp, release: 'refused', reason: `claim unreadable (${cur.error}); only --force can remove it` };
    emit(args, io, out, `release refused: ${out.reason}`);
    return { ...out, exitCode: 3 };
  }
  const holder = cur.state === 'ok' ? cur.value : null;
  if (holder && holder.by !== by && !force) {
    const out = { wp, release: 'refused', holder: holder.by, reason: `held by ${holderText(holder)}; only the holder, or --force, may release it` };
    emit(args, io, out, `release refused: ${wp} is held by ${holderText(holder)}, not by ${by}. Use --force (recorded) to override.`);
    return { ...out, exitCode: 3 };
  }
  if (force && !args.reason) {
    throw new OrchError('--force needs --reason <text>: a forced release is recorded with who and why', 'missing-arg');
  }

  // Take the claim atomically by renaming it aside, then prove it is the claim we judged.
  const releasedDir = path.join(claimsDir(cfg), 'released');
  fs.mkdirSync(releasedDir, { recursive: true });
  const aside = path.join(releasedDir, `${key}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.json`);
  try {
    fs.renameSync(file, aside);
  } catch (/** @type {any} */ e) {
    if (e && e.code === 'ENOENT') {
      const out = { wp, release: 'not-claimed', reason: 'released concurrently by someone else' };
      emit(args, io, out, `${wp}: the claim disappeared while releasing (released concurrently); nothing done`);
      return { ...out, exitCode: 3 };
    }
    throw e;
  }
  const taken = readJson(aside, null);
  if (holder && (!taken || taken.token !== holder.token)) {
    // A different claim replaced the one we judged between our read and our rename.
    // Put it back; if that fails, say so loudly instead of guessing.
    let restored = false;
    try {
      fs.linkSync(aside, file);
      fs.unlinkSync(aside);
      restored = true;
    } catch {
      // restored stays false: say so loudly instead of guessing.
    }
    const out = { wp, release: 'refused', reason: 'the claim changed during release', restored, aside: restored ? null : aside };
    emit(args, io, out, `release refused: the claim on ${wp} changed while releasing; ${restored ? 'it was put back untouched' : `COULD NOT RESTORE it - it is at ${aside}`}`);
    return { ...out, exitCode: 3 };
  }
  const forced = force && (!holder || holder.by !== by);
  appendLog(cfg, {
    event: forced ? 'force-release' : 'release',
    wp,
    by,
    reason: args.reason || null,
    previous: taken || { unreadable: true },
    aside,
  });
  const out = { wp, release: forced ? 'force-released' : 'released', by, previous_holder: taken ? taken.by : null, forced, reason: args.reason || null, aside };
  emit(
    args,
    io,
    out,
    forced
      ? `FORCE-released ${wp} (was held by ${taken ? holderText(taken) : 'an unreadable claim'}) by ${by}: ${args.reason}. Recorded in ${logFile(cfg)}`
      : `released ${wp} (${by})`,
  );
  return { ...out, exitCode: 0 };
}

export async function cmdClaims(cfg, args, io) {
  const dir = claimsDir(cfg);
  let files;
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('.'));
  } catch {
    files = [];
  }
  const rows = [];
  for (const f of files.sort()) {
    const r = readRecord(path.join(dir, f));
    if (r.state === 'ok') {
      const c = r.value;
      rows.push({ wp: c.wp, by: c.by, session: c.session || null, claimed_at: c.claimed_at, age: ageText(c.claimed_at), age_s: Math.round((Date.now() - Date.parse(c.claimed_at)) / 1000), note: c.note || null });
    } else {
      rows.push({ wp: f.replace(/\.json$/, ''), by: null, state: r.state, error: r.error || null });
    }
  }
  if (args.json) io.log(JSON.stringify({ claims: rows }, null, 2));
  else if (!rows.length) io.log('(no claims)');
  else {
    for (const r of rows) {
      if (!r.by) io.log(`${r.wp}  UNREADABLE (${r.error})`);
      else io.log(`${r.wp}  held by ${r.by}${r.session ? ` (${r.session})` : ''}  age ${r.age}  since ${r.claimed_at}${r.note ? `  - ${r.note}` : ''}`);
    }
    io.log('note: a claim is never reclaimed automatically; an old one is released by its holder or with --force (recorded).');
  }
  return { claims: rows, exitCode: 0 };
}

/** `orch gate-mode <WP>`: read the mode in force (no claim), or set it (needs the claim, an open package, appends history). */
export async function cmdGateMode(cfg, args, io) {
  const wp = (args._ || [])[0];
  if (!wp) throw new OrchError('usage: orch gate-mode <WP> [--set per-slice|package --reason <text> --by <holder>]', 'missing-arg');
  wpKey(wp);
  if (args.set === undefined) {
    if (args.reason !== undefined || args.by !== undefined) throw new OrchError('--reason and --by need --set; without --set, orch gate-mode is read-only', 'missing-arg');
    const gm = readGateMode(cfg, wp);
    const out = { wp, mode: gm.mode, source: gm.source };
    emit(args, io, out, `${wp}: gates ${gm.mode} (${gm.source})`);
    return { ...out, exitCode: 0 };
  }
  const mode = String(args.set);
  if (!GATE_MODES.includes(mode)) throw new OrchError(`--set must be per-slice or package (got "${mode}")`, 'bad-gates');
  if (args.by === undefined) throw new OrchError('--set needs --by <holder>', 'missing-arg');
  const by = assertClaimant(args.by);
  const reason = String(args.reason ?? '');
  if (!reason.trim()) throw new OrchError('--set needs a non-empty --reason <text>', 'missing-arg');
  return withWpOperation(cfg, wp, () => {
    const claim = requireClaim(cfg, wp, by);
    assertPackageOpen(cfg, wp, by);
    const existing = readGateModeDoc(cfg, wp);
    const prev = existing ? { mode: existing.mode, source: gateModeSource(existing) } : configuredGateMode();
    const history = [...(existing && Array.isArray(existing.history) ? existing.history : []), { from: prev.mode, to: mode, by, at: nowIso(), reason }];
    const doc = writeGateMode(cfg, wp, { mode, by, reason, history, claimToken: claim.token });
    const out = { wp, mode: doc.mode, source: 'claim', set_by: doc.set_by, set_at: doc.set_at, reason: doc.reason, history: doc.history };
    emit(args, io, out, `${wp}: gates set to ${mode} by ${by} (was ${prev.mode} from ${prev.source})`);
    return { ...out, exitCode: 0 };
  });
}

function emit(args, io, obj, text) {
  if (args.json) io.log(JSON.stringify(obj, null, 2));
  else io.log(text);
}
