// git, run in a directory a worker has been writing to.
//
// The worker shares the file system with the repository, so everything under its `.git` (the
// repository config above all) is attacker-controlled: `git status` runs a configured clean filter,
// and options such as core.fsmonitor or diff.external make git run a program. Checking the config
// first and running git afterwards leaves a window between the two, so nothing is checked: git is
// never allowed to read the worktree's config at all.
//
// Each command runs against a git directory Foreman owns and builds for the call:
//   - `config` is written by Foreman: no programs, plus a short allowlist of plain values copied
//     from the worktree's config after validation (core.filemode, core.ignorecase, ...);
//   - `HEAD` is the commit id Foreman resolved by reading the worktree's HEAD file;
//   - `objects/info/alternates` points at the real object store (data);
//   - `info/exclude` is a copy of the repository's (so ignore rules match what the worker saw);
//   - GIT_INDEX_FILE points at the worktree's real index (data), GIT_WORK_TREE at the worktree.
// With GIT_DIR set, git does not look for or read any `.git` in the worktree again, so the worker
// changing its config (or its `.git` file) while the command runs changes nothing that git reads.
// Index, object, .gitignore and .gitattributes content stay worker-controlled, but without a
// configured program they are data: no filter, textconv, external diff, hook or monitor exists to run.
// The command-line overrides below are a second layer, and the environment is the reduced one used
// for acceptance commands (no keys or tokens).
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { safeEnv } from './env.mjs';
import { IGNORED_LISTING_BUDGET, underAllowlist } from './acceptance.mjs';
import { normalizeRepoPath } from '../scope.mjs';
import { sameStamp } from '../stamp.mjs';

const NO_HOOKS = process.platform === 'win32' ? 'NUL' : '/dev/null';
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const SMALL = 1024 * 1024;
const PACKED_REFS_MAX = 64 * 1024 * 1024;

// An empty file to stand in for the global git config and attributes file (the null device is not
// usable as a config path on every platform). It lives in a private directory made for this process,
// not at a predictable path in the shared temp directory.
let emptyFile = null;
function empty() {
  if (emptyFile) return emptyFile;
  const dir = privateDir('orch-foreman-git-');
  const file = path.join(dir, 'empty-gitconfig');
  fs.writeFileSync(file, '', { flag: 'w', mode: 0o600 });
  process.once('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* a leftover empty temp directory is harmless */ } });
  emptyFile = file;
  return file;
}

function privateDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try { fs.chmodSync(dir, 0o700); } catch { /* best effort on Windows */ }
  return dir;
}

// The per-command overrides; built on first use so importing this module creates nothing.
// `core.useReplaceRefs=false` makes every object read literal: a `refs/replace/` entry can
// never make a commit look like a different one (the parent check must see the commit that
// `update-ref` actually writes). `core.autocrlf` is intentionally NOT overridden here:
// `gitSafe()` copies the user's global line-ending settings so worker CRLF checkouts are
// not falsely flagged as modified. Managed checkouts pin `core.autocrlf=false` via
// `hardenedGitPrefix()` instead.
export const hardening = () => ['-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${NO_HOOKS}`, '-c', 'core.pager=cat', '-c', 'diff.external=', '-c', 'core.untrackedCache=false', '-c', 'submodule.recurse=false', '-c', `core.attributesFile=${empty()}`, '-c', 'core.useReplaceRefs=false'];

/**
 * The filters a checkout of `baseline` would run, as command-line config that clears
 * each one. A worktree add checks out files, and an attribute-selected filter runs the
 * program the repository config names for it -- a worker-writable config can point that
 * at anything. The hardening flags cannot neutralise it (they only replace the
 * info/attributes file; the tracked .gitattributes still selects the filter), so the
 * worktree add clears every filter the baseline tree names. Clearing a filter leaves the
 * raw bytes in place (git treats an undefined, non-required filter as a no-op on
 * checkout), so the checkout succeeds with intact content. The one exception is
 * canonical git-lfs: when filter.lfs is the standard `git-lfs` program (the smudge/clean
 * pair, or the long-running process filter), the approved commands are PINNED on the
 * command line, so the checkout runs exactly those and nothing the mutable config names
 * in the meantime; LFS files then check out as real content instead of pointers.
 * The attributes are resolved from the baseline commit's tree (`--source`), never from
 * the current checkout: a worker's uncommitted .gitattributes change must not decide
 * what the checkout of an older commit runs. Returns null when a filter name cannot be
 * expressed as a command-line config key, or when the enumeration itself fails (fail
 * closed: the worktree add is refused rather than running a filter that cannot be
 * cleared or that was never listed); returns [] only when the baseline tree is empty
 * or names no filters. The names come from the immutable baseline tree, and
 * command-line config overrides whatever program the (mutable) repository config names
 * at add time, so there is no check-then-run window here. `ls-tree`, `check-attr` and
 * `config --get` only read; none of them executes an attribute-selected program.
 * `--source` first shipped in Git 2.40; the project already requires 2.40+ (merge-tree).
 * Enumeration runs with `hardening()` (`core.useReplaceRefs=false`) so it inspects the
 * literal baseline commit/tree matching `worktree add`.
 * @param {string} repo the project's main checkout
 * @param {string} baseline a commit id
 * @param {(key: string) => string|null} [readConfig] a `git config --get` reader, injectable for tests
 * @param {() => boolean} [hasCustomLfs] checks whether custom/standalone LFS transfer agents are set, injectable for tests
 * @returns {string[]|null}
 */
export function checkoutFilterFlags(
  repo,
  baseline,
  readConfig = (key) => readGitConfig(repo, key),
  hasCustomLfs = () => hasCustomLfsTransfer(repo)
) {
  const flags = [];
  try {
    const baseFlags = hardening();
    const ls = spawnSync('git', [...baseFlags, 'ls-tree', '-r', '-z', '--name-only', baseline], { cwd: repo, encoding: 'utf8', windowsHide: true, timeout: 30000, maxBuffer: 64 * 1024 * 1024, env: safeEnv() });
    if (ls.status !== 0) return null;
    const paths = (ls.stdout || '').split('\0').filter(Boolean);
    if (!paths.length) return flags;
    const attr = spawnSync('git', [...baseFlags, 'check-attr', '--stdin', '-z', '--source', baseline, 'filter'], { cwd: repo, input: `${paths.join('\0')}\0`, encoding: 'utf8', windowsHide: true, timeout: 30000, maxBuffer: 64 * 1024 * 1024, env: safeEnv() });
    if (attr.status !== 0 || !attr.stdout) return null;
    const names = new Set();
    const parts = attr.stdout.split('\0');
    for (let i = 0; i + 2 < parts.length; i += 3) {
      const value = parts[i + 2];
      if (value && value !== 'unspecified' && value !== 'unset') names.add(value);
    }
    for (const name of names) {
      if (!/^[A-Za-z0-9._-]+$/.test(name)) return null; // cannot be cleared by -c: refuse
    }
    if (names.has('lfs')) {
      const lfs = canonicalLfsConfig(readConfig);
      if (lfs) {
        if (hasCustomLfs()) return null; // refuse rather than run a worker-chosen LFS transfer agent
        // Pin the approved commands and clear the other form, so the checkout runs
        // exactly the standard git-lfs program even if the config changes first. A
        // process filter takes precedence over smudge/clean, so the smudge/clean form
        // must clear it, and the process form must clear smudge/clean.
        if (lfs.kind === 'process') flags.push('-c', 'filter.lfs.process=git-lfs filter-process', '-c', 'filter.lfs.smudge=', '-c', 'filter.lfs.clean=', '-c', 'lfs.standalonetransferagent=');
        else flags.push('-c', 'filter.lfs.smudge=git-lfs smudge -- %f', '-c', 'filter.lfs.clean=git-lfs clean -- %f', '-c', 'filter.lfs.process=', '-c', 'lfs.standalonetransferagent=');
        names.delete('lfs');
      }
    }
    for (const name of [...names].sort()) {
      flags.push('-c', `filter.${name}.smudge=`, '-c', `filter.${name}.clean=`, '-c', `filter.${name}.process=`, '-c', `filter.${name}.required=false`);
    }
  } catch { return null; /* enumeration failed: refuse rather than guess */ }
  return flags;
}

/**
 * The command-line prefix for a git call that must not run any program the
 * worker-writable repository config selects: the hardening flags plus the filter
 * clearing/pinning for a checkout of `baseline`. One helper for the worktree create
 * checkout and for every `git status` in the removal path, so the two cannot diverge.
 * `worktreeCreate` adds `core.autocrlf=false` on the checkout itself; status inspection
 * leaves line-ending config alone so CRLF review worktrees remain clean.
 * Returns null when the filter enumeration fails: the caller must refuse rather than
 * run an unhardened call.
 * @param {string} repo the project's main checkout
 * @param {string} baseline a commit id the call checks out or inspects
 * @param {(key: string) => string|null} [readConfig]
 * @returns {string[]|null}
 */
export function hardenedGitPrefix(repo, baseline, readConfig) {
  const filterFlags = checkoutFilterFlags(repo, baseline, readConfig);
  if (filterFlags === null) return null;
  return [...hardening(), ...filterFlags];
}

/** The reduced environment for a hardened git call: no daemon credentials, no prompts. */
export function hardenedGitEnv() {
  return { ...safeEnv(), GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true' };
}

/** One `git config --get` read, or null when the key is unset or unreadable. */
function readGitConfig(repo, key) {
  try {
    const r = spawnSync('git', ['config', '--get', key], { cwd: repo, encoding: 'utf8', windowsHide: true, timeout: 10000, env: safeEnv() });
    return r.status === 0 ? r.stdout.trim() : null;
  } catch { return null; }
}

/**
 * True when any `lfs.standalonetransferagent` or `lfs.customtransfer.*` setting is present,
 * or when checking config fails (fail closed: status 1 is the only "none set" answer).
 */
function hasCustomLfsTransfer(repo) {
  try {
    const r = spawnSync('git', ['config', '--get-regexp', '^lfs\\.(standalonetransferagent|customtransfer\\.)'], { cwd: repo, encoding: 'utf8', windowsHide: true, timeout: 10000, env: safeEnv() });
    return r.status !== 1;
  } catch { return true; }
}

/**
 * The canonical git-lfs setup, if filter.lfs is the standard git-lfs program and not a
 * worker-chosen script: either the long-running process filter (`git-lfs
 * filter-process`, the modern standard, which takes precedence over smudge/clean) or
 * the smudge/clean pair with no process filter. Anything else is not canonical, so the
 * caller clears all three and the files check out as pointers rather than running a
 * program Foreman did not approve.
 * @param {(key: string) => string|null} readConfig
 * @returns {{kind: 'process'|'smudge-clean'}|null}
 */
export function canonicalLfsConfig(readConfig) {
  const smudge = readConfig('filter.lfs.smudge');
  const clean = readConfig('filter.lfs.clean');
  const process = readConfig('filter.lfs.process');
  if (process === 'git-lfs filter-process') return { kind: 'process' };
  if (smudge === 'git-lfs smudge -- %f' && clean === 'git-lfs clean -- %f' && process === null) return { kind: 'smudge-clean' };
  return null;
}

function readSmall(file, max = SMALL) {
  const st = fs.statSync(file);
  if (!st.isFile() || st.size > max) throw new Error(`${path.basename(file)} is not a regular file of a sensible size`);
  return fs.readFileSync(file, 'utf8');
}

/** Where the worktree's git directory and the shared (common) one are. Reads files only. */
function locate(dir) {
  const dot = path.join(dir, '.git');
  let gitdir;
  if (fs.statSync(dot).isDirectory()) gitdir = dot;
  else {
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(readSmall(dot));
    if (!m) throw new Error('.git is neither a directory nor a gitdir pointer');
    gitdir = path.resolve(dir, m[1]);
  }
  let common = gitdir;
  const pointer = path.join(gitdir, 'commondir');
  if (fs.existsSync(pointer)) common = path.resolve(gitdir, readSmall(pointer).trim());
  return { gitdir, common };
}

/** The commit HEAD names, found by reading the files (nothing is run). */
function resolveHead({ gitdir, common }) {
  const head = readSmall(path.join(gitdir, 'HEAD')).trim();
  if (SHA.test(head)) return head;
  const m = /^ref:\s*(refs\/\S+)$/.exec(head);
  if (!m || m[1].split('/').includes('..')) throw new Error('HEAD is not a commit id or a branch reference');
  const ref = m[1];
  for (const base of [gitdir, common]) {
    try {
      const value = readSmall(path.join(base, ref)).trim();
      if (SHA.test(value)) return value;
    } catch { /* not a loose ref here; try the next place, then packed-refs */ }
  }
  try {
    for (const line of readSmall(path.join(common, 'packed-refs'), PACKED_REFS_MAX).split(/\r?\n/)) {
      const parts = line.split(' ');
      if (parts.length === 2 && parts[1] === ref && SHA.test(parts[0])) return parts[0];
    }
  } catch { /* no packed-refs */ }
  throw new Error(`${ref} does not resolve to a commit`);
}

const BOOL = { true: 'true', yes: 'true', on: 'true', 1: 'true', false: 'false', no: 'false', off: 'false', 0: 'false' };
// Plain values that change how git reads files, not what it runs. Each is validated, then written
// into Foreman's own config; nothing else is taken from the worktree's.
const COPIED = {
  'core.filemode': (v) => BOOL[v.toLowerCase()],
  'core.ignorecase': (v) => BOOL[v.toLowerCase()],
  'core.symlinks': (v) => BOOL[v.toLowerCase()],
  'core.precomposeunicode': (v) => BOOL[v.toLowerCase()],
  'core.autocrlf': (v) => (BOOL[v.toLowerCase()] ?? (v.toLowerCase() === 'input' ? 'input' : undefined)),
  'core.eol': (v) => (['lf', 'crlf', 'native'].includes(v.toLowerCase()) ? v.toLowerCase() : undefined),
};

/**
 * The plain settings git would use for a checkout, from the layers git reads in this order: the system config, the user's
 * global config, then the repository's. The worktree was checked out under those settings (on Windows `core.autocrlf` is
 * usually set globally), so without them every CRLF file would look modified. Only the whitelisted values above are
 * taken, each validated; any other key in any layer, a program or not, is ignored. The global config is writable by the
 * worker too, which is why it is treated exactly like the repository's: as data to pick plain values from.
 */
function copiedConfig(configFile, cwd) {
  const out = new Map();
  const layerEnv = { ...safeEnv() };
  for (const name of ['GIT_CONFIG_SYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) if (process.env[name] !== undefined) layerEnv[name] = process.env[name];
  const noSystem = /^(1|true|yes|on)$/i.test(String(process.env.GIT_CONFIG_NOSYSTEM || '')); // git's own switch, honoured as git honours it
  const layers = [
    ...(noSystem ? [] : [['config', '--system', '--list', '-z']]),
    ['config', '--global', '--list', '-z'],
    ['config', '--file', configFile, '--list', '-z'],
  ];
  for (const args of layers) {
    let r;
    try { r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 15000, maxBuffer: SMALL, env: layerEnv }); } catch { continue; }
    if (r.status !== 0) continue; // a layer that does not exist
    for (const entry of r.stdout.split('\0').filter(Boolean)) {
      const at = entry.indexOf('\n');
      const key = (at < 0 ? entry : entry.slice(0, at)).toLowerCase();
      const value = at < 0 ? '' : entry.slice(at + 1);
      if (Object.hasOwn(COPIED, key)) {
        const clean = COPIED[key](value);
        if (clean) out.set(key, clean); // a later layer, and a later line, wins, as in git
      }
    }
  }
  return out;
}

/**
 * A git directory owned by Foreman for one inspection of `dir`.
 * @param {string} dir the worktree
 * @returns {{ok: true, run: (args: string[], options?: {timeout?: number, maxBuffer?: number, env?: Record<string, string>}) => import('node:child_process').SpawnSyncReturns<string>, root: string, common: string, admin: string, close: () => void} | {ok: false, error: string}}
 */
export function openInspection(dir) {
  let root = null;
  try {
    const located = locate(dir);
    const head = resolveHead(located);
    root = privateDir('orch-foreman-gd-');
    const gitdir = path.join(root, 'git');
    fs.mkdirSync(path.join(gitdir, 'objects', 'info'), { recursive: true });
    fs.mkdirSync(path.join(gitdir, 'refs'), { recursive: true });
    fs.mkdirSync(path.join(gitdir, 'info'), { recursive: true });
    fs.writeFileSync(path.join(gitdir, 'HEAD'), `${head}\n`);
    fs.writeFileSync(path.join(gitdir, 'objects', 'info', 'alternates'), `${path.join(located.common, 'objects')}\n`);
    try { fs.writeFileSync(path.join(gitdir, 'info', 'exclude'), readSmall(path.join(located.common, 'info', 'exclude'))); } catch { /* no exclude file */ }
    const sha256 = head.length === 64;
    const lines = ['[core]', `\trepositoryformatversion = ${sha256 ? 1 : 0}`, '\tbare = false'];
    for (const [key, value] of copiedConfig(path.join(located.common, 'config'), root)) lines.push(`\t${key.slice('core.'.length)} = ${value}`);
    if (sha256) lines.push('[extensions]', '\tobjectformat = sha256');
    fs.writeFileSync(path.join(gitdir, 'config'), `${lines.join('\n')}\n`);
    const env = {
      ...safeEnv(),
      GIT_DIR: gitdir,
      GIT_WORK_TREE: dir,
      GIT_INDEX_FILE: path.join(located.gitdir, 'index'),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: empty(),
      GIT_ATTR_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_OPTIONAL_LOCKS: '0',
    };
    return {
      ok: true,
      root, common: located.common, admin: located.gitdir,
      run: (args, { timeout = 20000, maxBuffer = 4 * 1024 * 1024, env: extra = {} } = {}) => {
        const allowed = new Set(['GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL']);
        const additions = Object.fromEntries(Object.entries(extra).filter(([key]) => allowed.has(key)));
        return spawnSync('git', [...hardening(), ...args], { cwd: dir, encoding: 'utf8', windowsHide: true, timeout, maxBuffer, env: { ...env, ...additions } });
      },
      close: () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* a leftover temp directory is harmless */ } },
    };
  } catch (error) {
    if (root) { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* nothing to do */ } }
    return { ok: false, error: `the worktree could not be set up for inspection (${error.message})` };
  }
}

/**
 * Run git against `dir` without letting it read the worktree's git config (see the top of the file).
 * Setup failures come back as a failed result (status -1), never as an empty success.
 * @param {string} cwd
 * @param {string[]} args
 * @param {{timeout?: number, maxBuffer?: number}} [options]
 */
export function gitSafe(cwd, args, options = {}) {
  const inspection = openInspection(cwd);
  if ('error' in inspection) return { status: -1, stdout: '', stderr: inspection.error, error: new Error(inspection.error) };
  try {
    return inspection.run(args, options);
  } finally {
    inspection.close();
  }
}

/** Restore a recorded review snapshot into a confirmed fresh worktree. */
export function carryReviewTree(dir, baseline, snapshot, tree, allowlist, resource) {
  const inspection = openInspection(dir);
  if ('error' in inspection) return { ok: false, error: inspection.error };
  let started = false;
  try {
    const real = (p) => fs.realpathSync.native(p);
    const eq = (a, b) => process.platform === 'win32' ? real(a).toLowerCase() === real(b).toLowerCase() : real(a) === real(b);
    const stamp = (p) => { const s = fs.statSync(p, { bigint: true }); return `${s.dev}:${s.ino}:${s.birthtimeNs}`; };
    if (!resource || resource.state !== 'present' || !resource.confirmed_at || !resource.identity ||
        !eq(dir, resource.path) || !eq(inspection.admin, resource.identity.admin_dir) || !eq(inspection.common, resource.common_dir) ||
        !sameStamp(resource.identity.path, stamp(dir)).ok || !sameStamp(resource.identity.admin, stamp(inspection.admin)).ok ||
        !sameStamp(resource.common_identity, stamp(resource.common_dir)).ok) throw new Error('confirmed worktree repository identity required');
    if (![baseline, snapshot, tree].every((s) => typeof s === 'string' && SHA.test(s)) ||
        baseline.length !== snapshot.length || baseline.length !== tree.length) throw new Error('full object ids required');
    if (resolveHead(locate(dir)) !== baseline) throw new Error('worktree HEAD differs from baseline');
    const run = (args) => {
      const r = inspection.run(args, IGNORED_LISTING_BUDGET);
      if (r.status !== 0) throw new Error(r.error?.message || r.stderr || `git ${args[0]} failed`);
      return r.stdout;
    };
    const commit = run(['cat-file', '-p', snapshot]).split('\n');
    if (run(['cat-file', '-t', snapshot]).trim() !== 'commit' || commit[0] !== `tree ${tree}` ||
        commit[1] !== `parent ${baseline}` || commit[2]?.startsWith('parent ')) throw new Error('snapshot identity or baseline mismatch');
    if (run(['cat-file', '-t', baseline]).trim() !== 'commit' || run(['cat-file', '-t', tree]).trim() !== 'tree') throw new Error('invalid object type');
    const entries = run(['ls-tree', '-r', '-z', tree]);
    if (/(?:^|\0)160000 /.test(entries)) throw new Error('gitlink in carry tree');
    const paths = run(['diff', '--name-only', '-z', '--no-renames', baseline, snapshot, '--']).split('\0').filter(Boolean);
    const caseSetting = inspection.run(['config', '--bool', 'core.ignorecase']);
    if (caseSetting.status !== 0 && caseSetting.status !== 1) throw new Error('cannot determine path case sensitivity');
    const norm = (p) => normalizeRepoPath(p, caseSetting.stdout.trim() === 'true');
    const allowed = new Set(allowlist.map(norm));
    if (paths.some((p) => !allowed.has(norm(p)))) throw new Error('carry contains paths outside allowlist');
    const indexFlags = run(['ls-files', '-v', '-z']).split('\0').filter(Boolean);
    if (indexFlags.some((entry) => !entry.startsWith('H ')) ||
        run(['diff', '--cached', '--name-only', '-z', baseline, '--']) || run(['diff', '--name-only', '-z', '--'])) throw new Error('tracked worktree or index is modified');
    const tracked = new Set(run(['ls-tree', '-r', '--name-only', '-z', baseline]).split('\0').filter(Boolean).map(norm));
    for (const file of paths) {
      if (tracked.has(norm(file))) continue;
      const parts = file.split('/');
      for (let i = 1; i <= parts.length; i++) {
        const candidate = path.join(dir, ...parts.slice(0, i));
        let stat;
        try { stat = fs.lstatSync(candidate); } catch (e) { if (e.code === 'ENOENT') break; throw e; }
        if (i === parts.length || !stat.isDirectory()) throw new Error(`carry would overwrite existing output: ${file}`);
      }
    }
    started = true;
    run(['read-tree', '-m', '-u', baseline, snapshot]);
    run(['reset', '--mixed', baseline]);
    if (resolveHead(locate(dir)) !== baseline) throw new Error('worktree HEAD changed during carry');
    return { ok: true };
  } catch (error) {
    return { ok: false, partial: started, error: `${started ? 'carry may be partially applied; retain worktree: ' : ''}${String(error.message || error)}` };
  } finally { inspection.close(); }
}

/** Build the worktree tree in a private index. A review snapshot persists its objects and ref. */
export function reviewTree(dir, baseline, written = [], ref = null, allowlist = [], beforeStatusRecheck = () => {}, resource = null, verifyScope = !!ref) {
  const inspection = openInspection(dir);
  if ('error' in inspection) return { ok: false, error: inspection.error };
  try {
    if (ref) {
      const real = (p) => fs.realpathSync.native(p);
      const eq = (a, b) => process.platform === 'win32' ? real(a).toLowerCase() === real(b).toLowerCase() : real(a) === real(b);
      const stamp = (p) => { const s = fs.statSync(p, { bigint: true }); return `${s.dev}:${s.ino}:${s.birthtimeNs}`; };
      if (!resource || resource.state !== 'present' || !resource.confirmed_at || !resource.identity ||
          !eq(dir, resource.path) || !eq(inspection.admin, resource.identity.admin_dir) || !eq(inspection.common, resource.common_dir) ||
          !sameStamp(resource.identity.path, stamp(dir)).ok || !sameStamp(resource.identity.admin, stamp(inspection.admin)).ok ||
          !sameStamp(resource.common_identity, stamp(resource.common_dir)).ok) throw new Error('confirmed worktree repository identity required');
    }
    const status = () => inspection.run(['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    const before = status();
    if (before.status !== 0) throw new Error(before.stderr || 'status failed');
    const env = { GIT_INDEX_FILE: path.join(inspection.root, 'index'), ...(ref ? { GIT_OBJECT_DIRECTORY: path.join(resource.common_dir, 'objects') } : {}) };
    const run = (args) => {
      const r = inspection.run(args, { env });
      if (r.status !== 0) throw new Error(r.stderr || `git ${args[0]} failed`);
      return r.stdout.trim();
    };
    run(['read-tree', baseline]);
    const added = inspection.run(['add', '-A', '--', '.'], { env });
    if (added.status !== 0) {
      if (/does not have a commit checked out/i.test(added.stderr)) return { ok: false, scope: true, error: added.stderr };
      throw new Error(added.stderr || 'git add failed');
    }
    let ignored = [];
    if (allowlist.length) {
      const listing = inspection.run(['ls-files', '--others', '--ignored', '--exclude-standard', '-z'], { ...IGNORED_LISTING_BUDGET, env });
      if (listing.status !== 0) throw new Error(listing.error?.message || listing.stderr || 'git ls-files failed');
      ignored = listing.stdout.split('\0').filter((f) => f && underAllowlist(f, allowlist));
      for (let i = 0; i < ignored.length; i += 50) {
        const forced = inspection.run(['add', '-f', '--', ...ignored.slice(i, i + 50).map((file) => `:(literal)${file}`)], { env });
        if (forced.status !== 0) {
          if (/does not have a commit checked out/i.test(forced.stderr)) return { ok: false, scope: true, error: forced.stderr };
          throw new Error(forced.stderr || 'git add failed');
        }
      }
    }
    for (const entry of written) {
      if (!entry.path || !entry.sha256) continue;
      const file = path.resolve(dir, entry.path);
      if (!file.startsWith(path.resolve(dir) + path.sep)) continue;
      let digest;
      try { digest = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); } catch { continue; }
      if (digest === entry.sha256) run(['reset', '-q', baseline, '--', `:(literal)${entry.path}`]);
    }
    const entries = inspection.run(['ls-files', '--stage', '-z'], { ...IGNORED_LISTING_BUDGET, env });
    if (entries.status !== 0) throw new Error(entries.stderr || 'index listing failed');
    if (/(?:^|\0)160000 /.test(entries.stdout)) return { ok: false, scope: true, error: 'gitlink in review tree' };
    const changed = inspection.run(['diff', '--cached', '--name-only', '-z', '--no-renames', baseline, '--'], { ...IGNORED_LISTING_BUDGET, env });
    if (changed.status !== 0) throw new Error(changed.stderr || 'snapshot diff failed');
    const caseSetting = inspection.run(['config', '--bool', 'core.ignorecase']);
    if (caseSetting.status !== 0 && caseSetting.status !== 1) throw new Error('cannot determine path case sensitivity');
    const norm = (p) => normalizeRepoPath(p, caseSetting.stdout.trim() === 'true');
    const allowed = new Set(allowlist.map(norm));
    const selectedIgnored = new Set(ignored.map(norm));
    const offending = changed.stdout.split('\0').filter((p) => p && !allowed.has(norm(p)) && !selectedIgnored.has(norm(p)));
    if (verifyScope && offending.length) return { ok: false, scope: true, error: `outside allowlist: ${offending.slice(0, 5).join(', ')}` };
    const tree = run(['write-tree']);
    let sha = null;
    beforeStatusRecheck();
    const after = status();
    if (after.status !== 0 || after.stdout !== before.stdout) throw new Error('worktree status changed during snapshot');
    if (ref) {
      const current = reviewTree(dir, baseline, written, null, allowlist, undefined, null, true);
      if (!current.ok || current.tree !== tree) throw new Error('worktree content changed during snapshot');
    }
    if (ref) {
      const identity = { ...env, GIT_AUTHOR_NAME: 'Orch Foreman', GIT_AUTHOR_EMAIL: 'foreman@orch.invalid', GIT_COMMITTER_NAME: 'Orch Foreman', GIT_COMMITTER_EMAIL: 'foreman@orch.invalid' };
      const commit = inspection.run(['commit-tree', tree, '-p', baseline, '-m', 'Foreman review snapshot'], { env: identity });
      if (commit.status !== 0) throw new Error(commit.stderr || 'commit-tree failed');
      sha = commit.stdout.trim();
      const refs = path.join(inspection.root, 'git', 'refs');
      fs.rmSync(refs, { recursive: true });
      fs.symlinkSync(path.join(resource.common_dir, 'refs'), refs, process.platform === 'win32' ? 'junction' : 'dir');
      run(['update-ref', ref, sha]);
    }
    return { ok: true, tree, sha };
  } catch (error) {
    return { ok: false, error: String(error.message || error) };
  } finally { inspection.close(); }
}

// ---- integration assembly (L3a) ---------------------------------------------------------
//
// assembleSnapshot builds the object that would become the next plan-branch tip, without
// moving any ref. Reads and writes run through the hardened openInspection below; new
// objects are written straight into the real object store (GIT_OBJECT_DIRECTORY, exactly
// as reviewTree persists its snapshot) so they survive the private directory's removal.

/** Assembly inputs are lower-case 40-hex ids only. */
const HEX40 = /^[0-9a-f]{40}$/;

const FOREMAN_NAME = 'Orch Foreman';
const FOREMAN_EMAIL = 'foreman@orch.invalid';

/**
 * The tree and parent list of the commit `sha`, or `{ok: false, error}` when `sha`
 * is not a well-formed id or not a commit in `repo`. Hardened: `cat-file` only.
 * @param {string} repo the project's main checkout
 * @param {string} sha a lower-case 40-hex id
 * @returns {{ok: true, tree: string, parents: string[]} | {ok: false, setup?: true, error: string}}
 */
export function readCommitFacts(repo, sha) {
  if (typeof sha !== 'string' || !HEX40.test(sha)) return { ok: false, error: 'refused: sha must be a lower-case 40-hex id' };
  return withRealRefs(repo, (run) => {
    const type = run(['cat-file', '-t', sha]);
    if (type.status === -1) return { ok: false, setup: true, error: (type.stderr || 'the worktree could not be set up for inspection').split(/\r?\n/)[0] };
    if (type.status !== 0 || type.stdout.trim() !== 'commit') return { ok: false, error: `refused: ${sha} is not a commit in the repository` };
    const body = run(['cat-file', '-p', sha]);
    if (body.status !== 0) return { ok: false, error: (body.stderr || 'git cat-file failed').split(/\r?\n/)[0] };
    const lines = body.stdout.split('\n');
    const tree = /^tree ([0-9a-f]{40}(?:[0-9a-f]{24})?)$/.exec(lines[0] || '');
    if (!tree) return { ok: false, error: `refused: ${sha} has no tree line` };
    const parents = [];
    for (const line of lines.slice(1)) {
      const parent = /^parent ([0-9a-f]{40}(?:[0-9a-f]{24})?)$/.exec(line);
      if (!parent) break;
      parents.push(parent[1]);
    }
    return { ok: true, tree: tree[1], parents };
  });
}

/** The minimum git version the merge path of `assembleSnapshot` needs: `merge-tree --merge-base` arrived in git 2.40. */
const MERGE_TREE_MIN = [2, 40];

/** `git version X.Y[.Z]...` output into `{major, minor, raw}`, or null when it does not parse. */
function parseGitVersion(text) {
  const m = /git version (\d+\.\d+(?:\.\d+)?)/.exec(String(text ?? ''));
  if (!m) return null;
  const [major, minor] = m[1].split('.').map(Number);
  return { major, minor, raw: m[1] };
}

/**
 * Assemble the commit that would become the next plan tip: parent is `tip`, content is
 * the item's change from the snapshot. Fast-forward when `tip === baseline`, otherwise
 * a real merge of the snapshot onto the tip. Creates objects only: no ref is created,
 * updated or deleted, and the worktree and index are untouched. The merge path needs
 * git 2.40 (`merge-tree --merge-base`); on an older git it is refused with an actionable
 * message instead of surfacing merge-tree's own usage error. `options.version` injects a
 * `git version ...` string for tests; by default the real git is asked.
 * @param {string} repo the project's main checkout
 * @param {{tip: string, baseline: string, snapshot: string, message: string}} ids
 * @param {{version?: string}} [options]
 * @returns {{ok: true, commit: string, tree: string, mode: 'fast-forward'|'merge'} | {ok: false, conflict: true, files: string[]} | {ok: false, error: string}}
 */
export function assembleSnapshot(repo, { tip, baseline, snapshot, message }, options = {}) {
  for (const [name, sha] of [['tip', tip], ['baseline', baseline], ['snapshot', snapshot]]) {
    if (typeof sha !== 'string' || !HEX40.test(sha)) return { ok: false, error: `refused: ${name} must be a lower-case 40-hex commit id` };
  }
  if (typeof message !== 'string' || message.length < 1 || message.length > 500 || message.includes('\0')) {
    return { ok: false, error: 'refused: message must be a non-empty string of at most 500 characters without NUL' };
  }
  const inspection = openInspection(repo);
  if ('error' in inspection) return { ok: false, error: inspection.error };
  try {
    const store = { GIT_OBJECT_DIRECTORY: path.join(inspection.common, 'objects') };
    const at = (args, env = store, options = {}) => inspection.run(args, { ...options, env });
    const failure = (result, what) => (((result.error && result.error.message) || result.stderr || `git ${what} failed`).split(/\r?\n/)[0] || `git ${what} failed`);
    for (const [name, sha] of [['tip', tip], ['baseline', baseline], ['snapshot', snapshot]]) {
      const type = at(['cat-file', '-t', sha]);
      if (type.status !== 0 || type.stdout.trim() !== 'commit') return { ok: false, error: `refused: ${name} is not a commit in the repository` };
    }
    /** @type {string} */
    let tree = '';
    /** @type {'fast-forward'|'merge'} */
    let mode = 'fast-forward';
    if (tip === baseline) {
      const parsed = at(['rev-parse', '--verify', '--quiet', '--end-of-options', `${snapshot}^{tree}`]);
      tree = parsed.stdout.trim();
      if (parsed.status !== 0 || !SHA.test(tree)) return { ok: false, error: 'the snapshot tree could not be resolved' };
      mode = 'fast-forward';
    } else {
      // The merge path calls `merge-tree --merge-base`, which needs git 2.40: refuse clearly
      // on an older git rather than surfacing merge-tree's own usage error.
      const found = typeof options.version === 'string' ? parseGitVersion(options.version) : parseGitVersion(at(['--version']).stdout);
      if (found && (found.major < MERGE_TREE_MIN[0] || (found.major === MERGE_TREE_MIN[0] && found.minor < MERGE_TREE_MIN[1]))) {
        return { ok: false, error: `refused: merging onto a moved tip needs git ${MERGE_TREE_MIN[0]}.${MERGE_TREE_MIN[1]} or later (merge-tree --merge-base), this git reports ${found.raw}; upgrade git to integrate onto a moved tip` };
      }
      const merged = at(['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', `--merge-base=${baseline}`, tip, snapshot], store, { maxBuffer: 64 * 1024 * 1024 });
      const parts = merged.stdout.split('\0');
      const first = parts[0];
      if (!first || !SHA.test(first)) return { ok: false, error: failure(merged, 'merge-tree') };
      if (merged.status === 1) {
        const files = parts.slice(1).filter((p) => p !== '');
        return { ok: false, conflict: true, files };
      }
      if (merged.status !== 0) return { ok: false, error: failure(merged, 'merge-tree') };
      if (parts.slice(1).some((p) => p !== '')) return { ok: false, error: 'the merge result carries unexpected paths' };
      const kind = at(['cat-file', '-t', first]);
      if (kind.status !== 0 || kind.stdout.trim() !== 'tree') return { ok: false, error: 'the merge result is not a tree in the repository' };
      tree = first;
      mode = 'merge';
    }
    const identity = { ...store, GIT_AUTHOR_NAME: FOREMAN_NAME, GIT_AUTHOR_EMAIL: FOREMAN_EMAIL, GIT_COMMITTER_NAME: FOREMAN_NAME, GIT_COMMITTER_EMAIL: FOREMAN_EMAIL };
    const made = at(['commit-tree', tree, '-p', tip, '-m', message], identity);
    const commit = made.stdout.trim();
    if (made.status !== 0 || !SHA.test(commit)) return { ok: false, error: failure(made, 'commit-tree') };
    return { ok: true, commit, tree, mode };
  } finally {
    inspection.close();
  }
}

// ---- plan-branch ref helpers (L2) -----------------------------------------------------
//
// These read and create refs in the project's main checkout, so they run through the same
// hardened inspection as everything else, with one addition: the private git directory's
// empty `refs` folder is replaced by a link to the real repository's `refs` (a junction on
// Windows, exactly as `reviewTree` does) and `packed-refs` is copied in, so git sees the
// repository's real refs. `inspection.close()` only removes Foreman's private directory:
// it unlinks the link, it never follows it into the real repository.

/** The only ref shape Foreman ever creates: refs/heads/orch/plan/<plan id>. */
const PLAN_REF = /^refs\/heads\/orch\/plan\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ZERO_SHA = '0000000000000000000000000000000000000000';

/**
 * Run `fn` with a git runner that sees the real repository's refs. The private git
 * directory's `refs` is a link to `<common>/refs` and `packed-refs` is copied in when it
 * is a regular file of at most PACKED_REFS_MAX bytes. Closing never touches the real
 * repository: the link is unlinked, not followed.
 *
 * With `write: true` (the ref-writing helpers), a `packed-refs` file that exists but could
 * not be copied makes the whole call refuse instead of running: without the packed record
 * the inspection cannot see packed refs, and a loose write through the linked `refs`
 * directory would silently override an existing packed ref. A missing `packed-refs` file
 * stays fine: loose refs still resolve, and repositories without packed refs can still
 * create branches.
 *
 * With `packedRefsRequired: true` (a read that must see packed refs, currently only
 * refAbsent), the same uncopyable `packed-refs` makes every run fail instead: the caller
 * reports unknown, never absence, for a name it could not see in the packed file. Other
 * readers keep their behaviour: they see the loose refs and miss the packed ones.
 * @param {string} repo the project's main checkout
 * @param {(run: (args: string[], options?: {timeout?: number, maxBuffer?: number, env?: Record<string, string>}) => import('node:child_process').SpawnSyncReturns<string>, packed?: {packed: string|null, packedPath: string}) => any} fn
 * @param {{write?: boolean, packedRefsRequired?: boolean}} [options]
 */
function withRealRefs(repo, fn, { write = false, packedRefsRequired = false } = {}) {
  const failedRun = (message) => /** @type {any} */ (() => ({ status: -1, stdout: '', stderr: message, error: new Error(message) }));
  const inspection = openInspection(repo);
  if ('error' in inspection) {
    // A git setup failure behaves like a failed git run, never like an empty success.
    return fn(failedRun(inspection.error));
  }
  try {
    const refs = path.join(inspection.root, 'git', 'refs');
    fs.rmSync(refs, { recursive: true });
    fs.symlinkSync(path.join(inspection.common, 'refs'), refs, process.platform === 'win32' ? 'junction' : 'dir');
    const packedPath = path.join(inspection.common, 'packed-refs');
    let packed = null;
    let packedCopied = false;
    try {
      packed = readSmall(packedPath, PACKED_REFS_MAX);
      fs.writeFileSync(path.join(inspection.root, 'git', 'packed-refs'), packed);
      packedCopied = true;
    } catch { /* handled below: missing, or present but not a regular file of a sensible size */ }
    if (write && !packedCopied && fs.existsSync(packedPath)) {
      return { ok: false, error: 'refused: packed-refs exists but could not be copied into the inspection, so packed refs are invisible; refusing a ref write that could override one' };
    }
    if (packedRefsRequired && !packedCopied && fs.existsSync(packedPath)) {
      return fn(failedRun('refused: packed-refs exists but could not be copied into the inspection, so packed refs are invisible'));
    }
    // The exact packed-refs bytes the inspection saw (null when the file is missing), so a
    // ref-writing call can hash them before and after its update and notice a concurrent
    // pack. Other callers ignore the second argument.
    return fn(inspection.run, { packed: packedCopied ? packed : null, packedPath });
  } finally {
    inspection.close();
  }
}

/**
 * The commit `ref` names, as a lower-case hex id, or null: unknown ref, not a commit,
 * empty, longer than 256 characters, starting with `-`, or a git setup failure.
 * @param {string} repo the project's main checkout
 * @param {string} ref a branch name, a full ref, or a sha
 * @returns {string|null}
 */
export function resolveCommit(repo, ref) {
  if (typeof ref !== 'string' || !ref || ref.length > 256 || ref.startsWith('-')) return null;
  return withRealRefs(repo, (run) => {
    const r = run(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]);
    if (r.status !== 0) return null;
    const sha = r.stdout.trim().toLowerCase();
    return SHA.test(sha) ? sha : null;
  });
}

/**
 * True only when git positively says `ref` does not exist: `show-ref --verify --quiet`
 * exits 1 exactly for a missing ref, and a follow-up `symbolic-ref -q` in the same run
 * confirms the name is not a symbolic ref either (show-ref also exits 1 for a symbolic
 * ref that exists but dangles). Every other outcome (an existing ref, a git setup
 * failure, a timeout, any other exit status) is false, because absence is never inferred
 * from an error. Refs that are empty, longer than 256 characters or start with `-` are
 * refused the way resolveCommit refuses them (false). The read also refuses, exactly like
 * a ref write, when packed-refs exists but could not be copied: a name that lives only in
 * the packed file must not be reported absent.
 * @param {string} repo the project's main checkout
 * @param {string} ref a full ref (refs/heads/...)
 * @returns {boolean}
 */
export function refAbsent(repo, ref) {
  if (typeof ref !== 'string' || !ref || ref.length > 256 || ref.startsWith('-')) return false;
  return withRealRefs(repo, (run) => {
    const r = run(['show-ref', '--verify', '--quiet', '--', ref]);
    if (r.status !== 1) return false;
    // show-ref --verify also exits 1 for a symbolic ref that exists but dangles, so ask
    // git directly: exit 0 means the name exists as a symbolic ref, exit 1 means it is
    // really absent, anything else is unknown.
    const sym = run(['symbolic-ref', '-q', '--', ref]);
    return sym.status === 1;
  }, { packedRefsRequired: true });
}

/**
 * True when `ancestor` is an ancestor of `descendant`. Both must be 40-hex ids
 * (anything else throws a TypeError); any git exit status other than 0 (true) and
 * 1 (false) throws an Error carrying the stderr.
 * @param {string} repo the project's main checkout
 * @param {string} ancestor
 * @param {string} descendant
 * @returns {boolean}
 */
export function isAncestor(repo, ancestor, descendant) {
  for (const sha of [ancestor, descendant]) {
    if (typeof sha !== 'string' || !/^[0-9a-fA-F]{40}$/.test(sha)) throw new TypeError('isAncestor needs 40-hex commit ids');
  }
  return withRealRefs(repo, (run) => {
    const r = run(['merge-base', '--is-ancestor', ancestor, descendant]);
    if (r.status === 0) return true;
    if (r.status === 1) return false;
    throw new Error(r.stderr?.trim() || `git merge-base --is-ancestor failed (exit ${r.status})`);
  });
}

/**
 * Create `ref` at `sha` and nothing else. `ref` must be the one plan-branch shape
 * (refs/heads/orch/plan/<plan id>, no `..`, not ending in `.lock` or `.`) and `sha`
 * must be a 40-hex id naming an existing commit. The all-zero old value makes git
 * refuse an existing ref, leaving it untouched; a refusal is a normal return. A
 * symbolic ref is refused before git is asked (`symbolic-ref -q`), and the update
 * itself runs with `--no-deref`, so the branch a symbolic ref points to can never be
 * created or moved through it (exactly as `advanceRef` does).
 * @param {string} repo the project's main checkout
 * @param {string} ref
 * @param {string} sha
 * @returns {{ok: boolean, error?: string}}
 */
export function createRef(repo, ref, sha) {
  if (typeof ref !== 'string' || !PLAN_REF.test(ref) || ref.includes('..') || ref.endsWith('.lock') || ref.endsWith('.')) {
    return { ok: false, error: `refused: "${String(ref)}" is not a plan branch ref (refs/heads/orch/plan/<plan id>)` };
  }
  if (typeof sha !== 'string' || !/^[0-9a-fA-F]{40}$/.test(sha)) {
    return { ok: false, error: 'refused: the target must be a 40-hex commit id' };
  }
  const target = sha.toLowerCase();
  return withRealRefs(repo, (run) => {
    const type = run(['cat-file', '-t', target]);
    if (type.status !== 0 || type.stdout.trim() !== 'commit') {
      return { ok: false, error: `refused: ${target} is not a commit in ${repo}` };
    }
    // `update-ref` follows a symbolic ref and would create the branch it points to, so a
    // symbolic ref is refused outright; `--no-deref` below is the second layer.
    const sym = run(['symbolic-ref', '-q', ref]);
    if (sym.status === 0) return { ok: false, error: `refused: ${ref} is a symbolic ref` };
    if (sym.status !== 1) {
      return { ok: false, error: (sym.stderr?.trim() || `git symbolic-ref failed for ${ref} (exit ${sym.status})`).split(/\r?\n/)[0] };
    }
    const r = run(['update-ref', '--no-deref', ref, target, ZERO_SHA]);
    if (r.status !== 0) return { ok: false, error: r.stderr?.trim() || `git update-ref refused ${ref} (exit ${r.status})` };
    return { ok: true };
  }, { write: true });
}

/**
 * Hash the real packed-refs bytes an inspection saw (a private helper next to advanceRef).
 * A missing file hashes as a fixed marker, so a file that appears or disappears mid-update
 * still compares unequal to a present one.
 * @param {string|null|undefined} packed the exact bytes copied into the inspection, or null
 * @returns {string} the sha256 hex digest
 */
function hashPackedRefs(packed) {
  return crypto.createHash('sha256').update(packed === null || packed === undefined ? 'missing:packed-refs' : `present:${packed}`, 'utf8').digest('hex');
}

/**
 * Advance `ref` from `oldSha` to `newSha` as one compare-and-swap, and touch nothing else.
 * `ref` must be the one plan-branch shape (exactly as `createRef` validates it) and both ids
 * must be 40-hex in either case, lower-cased internally, and not all zeros: this function
 * never creates or deletes a ref. `newSha` must be an existing commit whose only parent is
 * `oldSha` (a linear step), so a merge commit or a commit built on another tip is refused
 * before git is asked. A symbolic ref is refused before git is asked (`symbolic-ref -q`),
 * and the update itself runs with `--no-deref`, so the branch a symbolic ref points to can
 * never be moved through it. git itself refuses the update when the ref is not at `oldSha`
 * (including a missing ref); every refusal is a normal return, never a throw. The worktree
 * and the index are never touched.
 *
 * Packed-refs race guard: `packed-refs` is copied once when the inspection opens, and its
 * real bytes are hashed then and again immediately after `update-ref` returns; when the two
 * differ (another git process packed refs between the copy and the update) the result is
 * `{ok: false, unknown: true}` and the caller must treat the outcome as unknown. This
 * narrows the stale-view window but does not close it. What stays undetected: a torn read
 * (the file is replaced while it is read), a file that appears and disappears again between
 * the two hashes (both read as missing), a file grown past the size cap (its failed read maps
 * to the missing marker), and a concurrent loose write the copy already saw.
 * The Foreman is assumed to be the only writer of its plan refs.
 *
 * The optional `options.afterUpdate` is a test-only hook: when a function, it runs after
 * `update-ref` returns and before the second hash, so a test can mutate the real
 * packed-refs file mid-update. It is not for production use.
 * @param {string} repo the project's main checkout
 * @param {string} ref
 * @param {string} newSha
 * @param {string} oldSha
 * @param {{afterUpdate?: () => void}} [options] test-only hook, run after update-ref
 * @returns {{ok: boolean, error?: string, unknown?: true}}
 */
export function advanceRef(repo, ref, newSha, oldSha, options = {}) {
  if (typeof ref !== 'string' || !PLAN_REF.test(ref) || ref.includes('..') || ref.endsWith('.lock') || ref.endsWith('.')) {
    return { ok: false, error: `refused: "${String(ref)}" is not a plan branch ref (refs/heads/orch/plan/<plan id>)` };
  }
  for (const [name, sha] of [['newSha', newSha], ['oldSha', oldSha]]) {
    if (typeof sha !== 'string' || !/^[0-9a-fA-F]{40}$/.test(sha)) {
      return { ok: false, error: `refused: ${name} must be a 40-hex commit id` };
    }
  }
  const target = newSha.toLowerCase();
  const expected = oldSha.toLowerCase();
  if (target === ZERO_SHA || expected === ZERO_SHA) {
    return { ok: false, error: 'refused: the all-zero id never creates, moves or deletes a ref' };
  }
  const afterUpdate = options ? options.afterUpdate : undefined;
  if (afterUpdate !== undefined && typeof afterUpdate !== 'function') {
    return { ok: false, error: 'refused: afterUpdate must be a function' };
  }
  return withRealRefs(repo, (run, packedInfo = null) => {
    const type = run(['cat-file', '-t', target]);
    if (type.status === -1) return { ok: false, error: (type.stderr || 'the worktree could not be set up for inspection').split(/\r?\n/)[0] };
    if (type.status !== 0 || type.stdout.trim() !== 'commit') {
      return { ok: false, error: `refused: ${target} is not a commit in ${repo}` };
    }
    const body = run(['cat-file', '-p', target]);
    if (body.status !== 0) return { ok: false, error: (body.stderr || 'git cat-file failed').split(/\r?\n/)[0] };
    const lines = body.stdout.split('\n');
    if (!/^tree [0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(lines[0] || '')) {
      return { ok: false, error: `refused: ${target} has no tree line` };
    }
    const parents = [];
    for (const line of lines.slice(1)) {
      const parent = /^parent ([0-9a-f]{40}(?:[0-9a-f]{24})?)$/.exec(line);
      if (!parent) break;
      parents.push(parent[1]);
    }
    if (parents.length !== 1 || parents[0] !== expected) {
      return { ok: false, error: `refused: ${target} is not a single-parent commit of ${expected}` };
    }
    // `update-ref` follows a symbolic ref and would move the branch it points to, so a
    // symbolic ref is refused outright; `--no-deref` below is the second layer.
    const sym = run(['symbolic-ref', '-q', ref]);
    if (sym.status === 0) return { ok: false, error: `refused: ${ref} is a symbolic ref` };
    if (sym.status !== 1) {
      return { ok: false, error: (sym.stderr?.trim() || `git symbolic-ref failed for ${ref} (exit ${sym.status})`).split(/\r?\n/)[0] };
    }
    const before = hashPackedRefs(packedInfo ? packedInfo.packed : null);
    const r = run(['update-ref', '--no-deref', ref, target, expected]);
    if (typeof afterUpdate === 'function') {
      try { afterUpdate(); } catch { /* a test-only hook failure must not mask the update result */ }
    }
    // The real packed-refs file is hashed again immediately after the update returns: a
    // concurrent pack between the copy and the update may have made the compare-and-swap
    // run against a stale packed view, so a change means the outcome is unknown.
    let after = null;
    try {
      if (packedInfo) after = readSmall(packedInfo.packedPath, PACKED_REFS_MAX);
    } catch { after = null; }
    if (hashPackedRefs(after) !== before) {
      return { ok: false, unknown: true, error: 'packed-refs changed during the ref update; the result is unknown' };
    }
    if (r.status !== 0) return { ok: false, error: (r.stderr?.trim() || `git update-ref refused ${ref} (exit ${r.status})`).split(/\r?\n/)[0] };
    return { ok: true };
  }, { write: true });
}

/**
 * Whether the repository at `repo` can be opened for inspection at all. A missing or
 * unreadable `.git` is reported here instead of masquerading as an unknown ref later;
 * no git command is run.
 * @param {string} repo the project's main checkout
 * @returns {{ok: true} | {ok: false, error: string}}
 */
export function checkRepo(repo) {
  const inspection = openInspection(repo);
  if ('error' in inspection) return { ok: false, error: inspection.error };
  inspection.close();
  return { ok: true };
}
