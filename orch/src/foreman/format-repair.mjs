// One durable, identity-bound format repair. A pending launch is never repeated:
// a crash after recording intent may have started the original session's next turn.
// Continuations go through the public `orch resume` path (Change B), not a Codex-only resumeRun.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readRun } from '../store.mjs';
import { evaluateResumable } from '../resume.mjs';

const fingerprint = text => crypto.createHash('sha256').update(text).digest('hex');
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const keyFor = identity => `format-repair:${identity.kind}:${identity.runRowId}:${identity.reviewId ?? 'worker'}:${fingerprint(identity.run)}`;

/** @param {any} store @param {any} identity @param {string[]} fields @param {string} original */
export function prepareFormatRepair(store, identity, fields, original) {
  if (!identity || !['worker', 'reviewer'].includes(identity.kind) || !Number.isSafeInteger(identity.runRowId) ||
      !Number.isSafeInteger(identity.attempt) || typeof identity.run !== 'string' || !identity.run ||
      typeof identity.snapshot !== 'string' || !identity.snapshot || typeof identity.session !== 'string' || !identity.session ||
      (identity.kind === 'reviewer' && (!Number.isSafeInteger(identity.reviewId) || !Number.isSafeInteger(identity.round))) ||
      !Array.isArray(fields) || !fields.length || fields.some(f => typeof f !== 'string' || !f.trim()) ||
      new Set(fields).size !== fields.length || typeof original !== 'string') throw new Error('Invalid format repair identity');
  return store.tx(() => {
    const key = keyFor(identity), old = store.kvGet(key);
    if (old) {
      let saved; try { saved = JSON.parse(old); } catch { return { status: 'unavailable' }; }
      return same(saved.identity, identity) && same(saved.fields, fields) && saved.originalFingerprint === fingerprint(original)
        ? { status: saved.state, record: saved } : { status: 'stale' };
    }
    const record = { version: 1, state: 'prepared', identity, fields, originalFingerprint: fingerprint(original) };
    store.kvSet(key, JSON.stringify(record));
    return { status: 'prepared', record };
  });
}

/** Mark before invoking the provider; only a prepared intent may be launched. */
export function markFormatRepairStarted(store, identity) {
  return store.tx(() => {
    const key = keyFor(identity); let record;
    try { record = JSON.parse(store.kvGet(key) || 'null'); } catch { return false; }
    if (!record || record.state !== 'prepared' || !same(record.identity, identity)) return false;
    store.kvSet(key, JSON.stringify({ ...record, state: 'started' }));
    return true;
  });
}

export function attachFormatRepairRun(store, identity, run) {
  return store.tx(() => {
    const key = keyFor(identity); let record;
    try { record = JSON.parse(store.kvGet(key) || 'null'); } catch { return false; }
    if (!record || record.state !== 'started' || !same(record.identity, identity) || typeof run !== 'string' || !run) return false;
    store.kvSet(key, JSON.stringify({ ...record, state: 'running', repairRun: run }));
    return true;
  });
}

/** @param {any} store @param {any} identity @param {any} receipt */
export function finishFormatRepair(store, identity, receipt) {
  return store.tx(() => {
    const key = keyFor(identity); let record;
    try { record = JSON.parse(store.kvGet(key) || 'null'); } catch { return { status: 'stale' }; }
    if (!record || record.state !== 'running' || !same(record.identity, identity) || receipt?.run !== record.repairRun ||
        !receipt || receipt.session !== identity.session || receipt.originalRun !== identity.run ||
        typeof receipt.run !== 'string' || !receipt.run || typeof receipt.message !== 'string' || Buffer.byteLength(receipt.message, 'utf8') > 65536) return { status: 'stale' };
    const resultFingerprint = fingerprint(receipt.message);
    const state = resultFingerprint === record.originalFingerprint ? 'unchanged' : 'completed';
    store.kvSet(key, JSON.stringify({ ...record, state, receipt: { run: receipt.run, session: receipt.session, originalRun: receipt.originalRun, fingerprint: resultFingerprint, message: receipt.message } }));
    return { status: state };
  });
}

/** Continue a proven original session through `orch resume`, or return an explicit operator outcome. */
export async function runFormatRepair(d, { item, run, originalRun, review, snapshot, claimToken, fields, message, settings }) {
  const original = readRun(d.cfg, originalRun);
  const sessionId = original?.session_observed?.id || original?.session_identity?.id;
  const provider = original?.session_observed?.provider || original?.session_identity?.provider;
  if (!original || original.status !== 'completed' || !sessionId || !provider ||
      !original.continuation_policy || original.wp !== (item.wp || item.id) || !claimToken || !snapshot) {
    return { status: 'unsupported' };
  }
  const resumable = evaluateResumable(d.cfg, original);
  if (!resumable.resumable) return { status: 'unsupported' };

  const identity = { kind: review ? 'reviewer' : 'worker', runRowId: run.id, run: originalRun, attempt: run.attempt,
    ...(review ? { reviewId: review.id, round: review.round } : {}), snapshot, session: sessionId };
  const prepared = prepareFormatRepair(d.store, identity, fields, message);
  if (['stale', 'unavailable', 'started', 'unchanged'].includes(prepared.status)) return { status: prepared.status };
  if (prepared.status === 'completed') return { status: 'completed', message: prepared.record.receipt.message };
  if (prepared.status === 'prepared') {
    const dir = path.join(d.dir, 'format-repairs');
    fs.mkdirSync(dir, { recursive: true });
    const prompt = path.join(dir, `${crypto.randomUUID()}.txt`);
    fs.writeFileSync(prompt, `Your previous final report was malformed. This is the single format repair turn; do not change any files. Correct these exact missing or invalid fields: ${JSON.stringify(fields)}. Return the complete corrected report in the required format.`, { flag: 'wx' });
    if (!markFormatRepairStarted(d.store, identity)) return { status: 'stale' };
    const argv = ['resume', originalRun, '--handoff', prompt, '--by', settings.actor, '--json'];
    if (original.continuation_policy?.quotaPurpose) argv.push('--quota-purpose', String(original.continuation_policy.quotaPurpose));
    let launched;
    try { launched = await d.call(argv, { expectedClaimToken: claimToken }); } catch { return { status: 'uncertain' }; }
    if (!launched.ok || !launched.out?.id || (launched.out.admission && launched.out.admission !== 'acquired') || !attachFormatRepairRun(d.store, identity, launched.out.id)) {
      return { status: 'uncertain' };
    }
    return { status: 'running' };
  }
  if (prepared.status !== 'running') return { status: 'unavailable' };
  const repair = readRun(d.cfg, prepared.record.repairRun);
  let view;
  try { view = (await d.call(['status', prepared.record.repairRun, '--json']))?.out?.runs?.[0] ?? null; } catch { view = null; }
  const terminalStatuses = new Set(['completed', 'failed', 'blocked', 'cancelled', 'interrupted', 'blocked-quota', 'turn-cap']);
  const effectiveStatus = terminalStatuses.has(repair?.status) ? repair.status : (view?.derived_status || view?.status || repair?.status);
  if (!repair && !view) return { status: 'unavailable' };
  if (!terminalStatuses.has(effectiveStatus)) return { status: 'running' };
  if (effectiveStatus === 'completed' && repair?.status !== 'completed') return { status: 'running' };
  if (!repair || effectiveStatus !== 'completed' || repair.status !== 'completed' || repair.continued_from !== originalRun ||
      repair.session_verified !== true || repair.model_verified !== true ||
      (repair.session_observed?.id || repair.session_identity?.id) !== identity.session || repair.model_mismatch) {
    return { status: 'unavailable' };
  }
  const result = await d.call(['result', repair.id, '--json']);
  if (!result.ok || result.out?.id !== repair.id || result.out.status !== 'completed' || result.out.final_message_truncated || typeof result.out.final_message !== 'string') return { status: 'unavailable' };
  const finished = finishFormatRepair(d.store, identity, { run: repair.id, originalRun, session: identity.session, message: result.out.final_message });
  return finished.status === 'completed' ? { status: 'completed', message: result.out.final_message } : finished;
}
