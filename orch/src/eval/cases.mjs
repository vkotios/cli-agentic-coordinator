// Pre-registered evaluation cases (Phase 4).
//
// A case is a directory `orch/eval/cases/<id>/` holding a `case.json` and any
// fixture files it needs. Cases are PRE-REGISTERED: the harness only runs a case
// that exists on disk and passes validation, and every run record carries the
// case's canonical SHA-256 hash (`caseHash`), so a result can always be traced
// back to the exact case text that produced it.
//
// The handoff the worker sees NEVER contains the hidden checks: `validateCase`
// refuses a case whose handoff mentions a hidden-check id, a seeded-defect id
// or marker, or a hidden-check description. The owner writes the case; the
// harness only enforces the separation.
//
// Kinds:
//   'implement'       - the worker implements the handoff in a throwaway
//                       worktree; acceptance + hidden checks decide pass/fail,
//                       and the diff is compared with `referenceDiff`.
//   'reviewer-canary' - known defects are seeded into the worktree and a
//                       reviewer is run through `orch review`; the score is
//                       seeded defects found vs false alarms.
//
// There is deliberately NO tier re-ranking or ladder selection here: the owner
// sets the ladder (the `--route` the caller passes in).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { OrchError } from '../errors.mjs';
import { isAscii } from '../util.mjs';

export const CASE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const CHECK_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

/** Default case root: `orch/eval/cases` next to this module. */
export function defaultCasesRoot() {
  return path.resolve(fileURLToPath(new URL('../../eval/cases', import.meta.url)));
}

export function caseDir(id, casesRoot) {
  return path.join(path.resolve(casesRoot || defaultCasesRoot()), String(id));
}

export function caseFile(id, casesRoot) {
  return path.join(caseDir(id, casesRoot), 'case.json');
}

/** Deterministic JSON: object keys sorted recursively, no whitespace. */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

/** Canonical SHA-256 hash of a case object (the `caseHash` stored per run).
 * A `caseHash` property, when present (e.g. on a loaded case), is ignored, so
 * hashing a loaded case reproduces the hash it was stored with. */
export function caseHashOf(caseObj) {
  const { caseHash, ...rest } = caseObj || {};
  return crypto.createHash('sha256').update(canonicalJson(rest), 'utf8').digest('hex');
}

/** A repo-relative path: no absolute path, no `..`, no backslash, no empty part.
 * A single trailing `/` is allowed (an allowlist entry naming a directory). */
function isSafeRelPath(p) {
  if (typeof p !== 'string' || !p || p.startsWith('/') || p.includes('\\')) return false;
  const trimmed = p.endsWith('/') ? p.slice(0, -1) : p;
  if (!trimmed) return false;
  return trimmed.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

/** True when repo path `p` is covered by an allowlist entry (exact file or dir prefix). */
export function allowlistCovers(allowlist, p) {
  return allowlist.some((entry) => {
    if (entry.endsWith('/')) return p.startsWith(entry);
    return p === entry || p.startsWith(`${entry}/`);
  });
}

function fail(message) {
  throw new OrchError(`invalid eval case: ${message}`, 'bad-eval-case');
}

function checkFields(raw, id) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('case.json must hold a JSON object');
  if (Object.hasOwn(raw, 'caseHash')) fail('`caseHash` is computed by the harness, not declared in the case');
  if (typeof raw.id !== 'string' || !CASE_ID_RE.test(raw.id)) fail('`id` must be a lowercase slug (letters, digits, . _ -; max 64)');
  if (raw.id !== id) fail(`\`id\` "${raw.id}" does not match its directory "${id}"`);
  if (typeof raw.version !== 'string' || !raw.version.trim()) fail('`version` must be a non-empty string');
  if (raw.kind !== 'implement' && raw.kind !== 'reviewer-canary') fail('`kind` must be "implement" or "reviewer-canary"');
  if (typeof raw.base !== 'string' || !raw.base.trim()) fail('`base` must be a non-empty git ref or commit');
  if (typeof raw.handoff !== 'string' || !raw.handoff.trim()) fail('`handoff` must be a non-empty string');
  if (!isAscii(raw.handoff)) fail('`handoff` must be pure ASCII');
  if (!Array.isArray(raw.allowlist) || !raw.allowlist.length) fail('`allowlist` must be a non-empty array of repo-relative paths');
  for (const entry of raw.allowlist) {
    if (!isSafeRelPath(entry)) fail(`allowlist entry "${entry}" is not a safe repo-relative path`);
  }
}

function checkChecks(raw) {
  if (!raw.acceptance || typeof raw.acceptance !== 'object' || Array.isArray(raw.acceptance)) fail('`acceptance` must be an object with a `checks` array');
  if (!Array.isArray(raw.acceptance.checks) || !raw.acceptance.checks.length) fail('`acceptance.checks` must be a non-empty array');
  if (!Array.isArray(raw.hiddenChecks)) fail('`hiddenChecks` must be an array');
  const ids = new Set();
  const checkOne = (check, where) => {
    if (!check || typeof check !== 'object' || Array.isArray(check)) fail(`${where} entry must be an object`);
    if (typeof check.id !== 'string' || !CHECK_ID_RE.test(check.id)) fail(`${where} entry needs an ` + '`id` slug');
    if (ids.has(check.id)) fail(`duplicate check id "${check.id}"`);
    ids.add(check.id);
    if (!['file-exists', 'file-contains', 'file-not-contains', 'file-equals'].includes(check.type)) {
      fail(`${where} check "${check.id}" has unknown type "${check.type}"`);
    }
    if (!isSafeRelPath(check.path)) fail(`${where} check "${check.id}" has an unsafe path "${check.path}"`);
    if (!allowlistCovers(raw.allowlist, check.path)) fail(`${where} check "${check.id}" touches "${check.path}", outside the allowlist`);
    if ((check.type === 'file-contains' || check.type === 'file-not-contains') && (typeof check.text !== 'string' || !check.text)) {
      fail(`${where} check "${check.id}" needs non-empty \`text\``);
    }
    if (check.type === 'file-equals' && (typeof check.sha256 !== 'string' || !SHA256_RE.test(check.sha256))) {
      fail(`${where} check "${check.id}" needs a lowercase hex \`sha256\``);
    }
  };
  for (const check of raw.acceptance.checks) checkOne(check, 'acceptance');
  for (const check of raw.hiddenChecks) checkOne(check, 'hiddenChecks');
  if (raw.kind === 'implement' && !raw.hiddenChecks.length) fail('an `implement` case needs at least one hidden check');
}

function checkReferenceAndDefects(raw) {
  if (raw.kind === 'implement') {
    if (!raw.referenceDiff || typeof raw.referenceDiff !== 'object' || Array.isArray(raw.referenceDiff)) {
      fail('an `implement` case needs `referenceDiff` with a `files` map');
    }
    if (!raw.referenceDiff.files || typeof raw.referenceDiff.files !== 'object' || Array.isArray(raw.referenceDiff.files)) {
      fail('`referenceDiff.files` must be an object of repo-relative path to file content');
    }
    const files = Object.keys(raw.referenceDiff.files);
    if (!files.length) fail('`referenceDiff.files` must not be empty');
    for (const file of files) {
      if (!isSafeRelPath(file)) fail(`referenceDiff file "${file}" is not a safe repo-relative path`);
      if (!allowlistCovers(raw.allowlist, file)) fail(`referenceDiff file "${file}" is outside the allowlist`);
      if (typeof raw.referenceDiff.files[file] !== 'string') fail(`referenceDiff file "${file}" must hold string content`);
    }
    if (Array.isArray(raw.seededDefects) && raw.seededDefects.length) fail('an `implement` case must not seed defects');
  } else {
    if (raw.referenceDiff !== null && raw.referenceDiff !== undefined) {
      fail('a `reviewer-canary` case must not carry a `referenceDiff` (its score comes from seeded defects)');
    }
    if (!Array.isArray(raw.seededDefects) || !raw.seededDefects.length) {
      fail('a `reviewer-canary` case needs a non-empty `seededDefects` array');
    }
    const ids = new Set();
    for (const defect of raw.seededDefects) {
      if (!defect || typeof defect !== 'object' || Array.isArray(defect)) fail('seeded defect must be an object');
      if (typeof defect.id !== 'string' || !CHECK_ID_RE.test(defect.id)) fail('seeded defect needs an `id` slug');
      if (ids.has(defect.id)) fail(`duplicate seeded defect id "${defect.id}"`);
      ids.add(defect.id);
      if (!isSafeRelPath(defect.file)) fail(`seeded defect "${defect.id}" has an unsafe file "${defect.file}"`);
      if (!allowlistCovers(raw.allowlist, defect.file)) fail(`seeded defect "${defect.id}" touches "${defect.file}", outside the allowlist`);
      if (typeof defect.marker !== 'string' || !defect.marker.trim()) fail(`seeded defect "${defect.id}" needs a non-empty \`marker\``);
      if (typeof defect.description !== 'string' || !defect.description.trim()) fail(`seeded defect "${defect.id}" needs a non-empty \`description\``);
      if (defect.content !== undefined && typeof defect.content !== 'string') fail(`seeded defect "${defect.id}" \`content\` must be a string`);
      if (defect.fixture !== undefined && !isSafeRelPath(defect.fixture)) fail(`seeded defect "${defect.id}" has an unsafe \`fixture\` path`);
      if (defect.content === undefined && defect.fixture === undefined) {
        fail(`seeded defect "${defect.id}" needs \`content\` or a \`fixture\` file to apply`);
      }
    }
  }
}

function checkNoLeak(raw) {
  const handoff = raw.handoff.toLowerCase();
  const secrets = [];
  for (const check of raw.hiddenChecks || []) {
    secrets.push({ what: `hidden check id "${check.id}"`, needle: check.id.toLowerCase() });
    if (typeof check.description === 'string' && check.description.length >= 12) {
      secrets.push({ what: `hidden check "${check.id}" description`, needle: check.description.toLowerCase() });
    }
  }
  for (const defect of raw.seededDefects || []) {
    secrets.push({ what: `seeded defect id "${defect.id}"`, needle: defect.id.toLowerCase() });
    secrets.push({ what: `seeded defect "${defect.id}" marker`, needle: defect.marker.toLowerCase() });
    if (typeof defect.description === 'string' && defect.description.length >= 12) {
      secrets.push({ what: `seeded defect "${defect.id}" description`, needle: defect.description.toLowerCase() });
    }
  }
  for (const { what, needle } of secrets) {
    if (needle && handoff.includes(needle)) {
      throw new OrchError(`invalid eval case: the handoff leaks ${what}; hidden checks and seeded defects must never reach the worker`, 'eval-handoff-leak');
    }
  }
}

/**
 * Validate a parsed case object. Returns a copy with `caseHash` attached.
 * Throws OrchError (`bad-eval-case` / `eval-handoff-leak`) on any violation.
 */
export function validateCase(raw, id) {
  checkFields(raw, id);
  checkChecks(raw);
  checkReferenceAndDefects(raw);
  checkNoLeak(raw);
  const copy = JSON.parse(JSON.stringify(raw));
  copy.caseHash = caseHashOf(raw);
  return copy;
}

/**
 * Load and validate a pre-registered case by id. Refuses a missing directory,
 * an unreadable file, invalid JSON, or any schema violation.
 * @param {string} id
 * @param {{casesRoot?: string}} [opts]
 */
export function loadCase(id, { casesRoot } = {}) {
  if (typeof id !== 'string' || !CASE_ID_RE.test(id)) {
    throw new OrchError(`invalid eval case id "${id}"`, 'bad-eval-case');
  }
  const file = caseFile(id, casesRoot);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    throw new OrchError(`no pre-registered eval case "${id}" (${file} not found)`, 'no-such-eval-case');
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new OrchError(`eval case "${id}" is not valid JSON: ${e.message}`, 'bad-eval-case');
  }
  return validateCase(raw, id);
}

/** Sorted ids of the pre-registered cases under a case root.
 * @param {{casesRoot?: string}} [opts]
 */
export function listCases({ casesRoot } = {}) {
  const root = path.resolve(casesRoot || defaultCasesRoot());
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory() && CASE_ID_RE.test(e.name) && fs.existsSync(path.join(root, e.name, 'case.json')))
    .map((e) => e.name)
    .sort();
}

/** The handoff text the worker sees: exactly the case's `handoff`, nothing else. */
export function handoffText(caseObj) {
  return String(caseObj.handoff);
}

/** Total lines across the reference files (the baseline a diff delta is measured against). */
export function referenceLineCount(caseObj) {
  if (!caseObj.referenceDiff || !caseObj.referenceDiff.files) return null;
  let n = 0;
  for (const content of Object.values(caseObj.referenceDiff.files)) {
    n += String(content).split('\n').filter((line, i, arr) => !(i === arr.length - 1 && line === '')).length;
  }
  return n;
}

/**
 * Evaluate deterministic file checks against a worktree directory.
 * Check types: `file-exists`, `file-contains`, `file-not-contains`, `file-equals`
 * (SHA-256 of the file bytes). A missing file fails every type except
 * `file-not-contains`, which passes vacuously only when the file is absent.
 * @returns {Array<{id:string, type:string, path:string, passed:boolean, detail:string}>}
 */
export function evaluateChecks(worktreeDir, checks) {
  return (checks || []).map((check) => {
    const abs = path.join(worktreeDir, check.path);
    let text = null;
    try {
      const stat = fs.statSync(abs);
      if (stat.isFile()) text = fs.readFileSync(abs, 'utf8');
    } catch {
      text = null;
    }
    let passed;
    let detail;
    if (check.type === 'file-exists') {
      passed = text !== null;
      detail = passed ? 'file exists' : 'file missing';
    } else if (check.type === 'file-contains') {
      passed = text !== null && text.includes(check.text);
      detail = text === null ? 'file missing' : passed ? 'text found' : 'text not found';
    } else if (check.type === 'file-not-contains') {
      passed = text === null || !text.includes(check.text);
      detail = text === null ? 'file missing (passes vacuously)' : passed ? 'text absent' : 'text present';
    } else if (check.type === 'file-equals') {
      const hash = text === null ? null : crypto.createHash('sha256').update(text, 'utf8').digest('hex');
      passed = hash === check.sha256;
      detail = text === null ? 'file missing' : passed ? 'sha256 matches' : 'sha256 differs';
    } else {
      passed = false;
      detail = `unknown check type "${check.type}"`;
    }
    return { id: check.id, type: check.type, path: check.path, passed, detail };
  });
}
