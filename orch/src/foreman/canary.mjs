// Acceptance canary and qualification seam (`docs/SPEC-EVIDENCE-AND-EVAL.md` section 3).
// Proves each project's acceptance check passes on clean base, passes in a fresh
// throwaway worktree at baseSha (catching FU-1), and fails on a seeded defect.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OrchError } from '../errors.mjs';
import { git, isInside, samePath } from '../git.mjs';
import { runCheck } from './acceptance.mjs';
import { DRILL_SOURCE_HASH } from './drill.mjs';
import { safeEnv, setupEnv } from './env.mjs';
import { gitSafe, hardening } from './git.mjs';
import { applyFirstMutation, isMutationCandidate } from './mutations.mjs';
import { isProjectId } from './schema.mjs';

const SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const MAX_TARGET_BYTES = 1024 * 1024;

function parseJsonSafe(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Resolve HEAD SHA of a git work tree without executing any repo hooks/config.
 * @param {string} repo
 * @returns {string | null}
 */
function resolveRepoHead(repo) {
  if (!repo || typeof repo !== 'string') return null;
  try {
    if (!fs.existsSync(repo) || !fs.statSync(repo).isDirectory()) return null;
  } catch {
    return null;
  }
  const top = gitSafe(repo, ['rev-parse', '--show-toplevel']);
  if (top.status !== 0) return null;
  const head = gitSafe(repo, ['rev-parse', '--verify', 'HEAD']);
  const sha = head.status === 0 ? head.stdout.trim() : '';
  return SHA_RE.test(sha) ? sha : null;
}

function normalizeCheck(entry, fallbackKind = 'command') {
  if (Array.isArray(entry)) {
    return { kind: fallbackKind, argv: [...entry], cwd: '.', timeout_s: null };
  }
  if (entry && typeof entry === 'object' && Array.isArray(entry.argv)) {
    return {
      kind: typeof entry.kind === 'string' && entry.kind ? entry.kind : fallbackKind,
      argv: [...entry.argv],
      cwd: typeof entry.cwd === 'string' && entry.cwd ? entry.cwd : '.',
      timeout_s: Number.isInteger(entry.timeout_s) ? entry.timeout_s : null,
    };
  }
  return null;
}

function isValidCheck(check) {
  return Boolean(
    check &&
    Array.isArray(check.argv) &&
    check.argv.length > 0 &&
    check.argv.every((arg) => typeof arg === 'string' && arg.length > 0 && !arg.includes('\0')),
  );
}

function deduplicateChecks(checks) {
  const seen = new Set();
  const out = [];
  for (const check of checks) {
    const key = JSON.stringify([check.kind, check.argv, check.cwd || '.', check.timeout_s ?? null]);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(check);
    }
  }
  return out;
}

/**
 * Resolve the configured commands for a project from Foreman store items or project setup.
 * @param {any} store
 * @param {any} project
 * @returns {{commands: Array<{kind: string, argv: string[], cwd: string, timeout_s: number | null}>, commandSource: 'item-acceptance' | 'project-setup' | 'none'}}
 */
function resolveConfiguredCommands(store, project) {
  const itemChecks = [];
  if (typeof store?.listItems === 'function') {
    const items = store.listItems({ project: project.id, limit: Number.MAX_SAFE_INTEGER });
    for (const item of items) {
      const list = Array.isArray(item?.spec?.acceptance) ? item.spec.acceptance : [];
      for (const raw of list) {
        if (raw && (raw.kind === 'command' || raw.kind === 'validator')) {
          const normalized = normalizeCheck(raw, raw.kind);
          if (isValidCheck(normalized)) itemChecks.push(normalized);
        }
      }
    }
  }
  if (itemChecks.length > 0) {
    return { commands: deduplicateChecks(itemChecks), commandSource: 'item-acceptance' };
  }
  if (project?.setup && Array.isArray(project.setup.argv) && project.setup.argv.length > 0) {
    const setupCheck = normalizeCheck({ kind: 'setup', argv: project.setup.argv, cwd: '.', timeout_s: project.setup.timeout_s ?? null }, 'setup');
    if (isValidCheck(setupCheck)) {
      return { commands: [setupCheck], commandSource: 'project-setup' };
    }
  }
  return { commands: [], commandSource: 'none' };
}

function resolveCanaryCommands(store, project, options) {
  const supplied = options?.commands ?? options?.acceptance ?? (options?.command !== undefined ? [options.command] : null);
  if (supplied !== null && supplied !== undefined) {
    if (!Array.isArray(supplied)) {
      throw new OrchError('supplied canary commands must be an array', 'foreman-canary-bad-commands');
    }
    const normalized = supplied.map((c) => normalizeCheck(c, 'command')).filter(isValidCheck);
    if (!normalized.length) {
      throw new OrchError('supplied canary commands must contain at least one valid argv command', 'foreman-canary-no-commands');
    }
    return { commands: deduplicateChecks(normalized), commandSource: /** @type {const} */ ('supplied') };
  }
  return resolveConfiguredCommands(store, project);
}

function computeAcceptanceHash(commands, setup) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({
      version: 1,
      commands: commands.map((c) => ({
        kind: c.kind,
        argv: c.argv,
        cwd: c.cwd || '.',
        timeout_s: c.timeout_s ?? null,
      })),
      setup: setup ? { argv: setup.argv, timeout_s: setup.timeout_s ?? null } : null,
    }))
    .digest('hex');
}

function normalizeRelativeRepoPath(rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0')) return null;
  const normalized = rel.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return null;
  const parts = normalized.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..' || p.toLowerCase() === '.git')) return null;
  return normalized;
}

function readBlobAtCommit(repo, sha, relPath) {
  const tree = gitSafe(repo, ['ls-tree', '-z', sha, '--', `:(literal)${relPath}`]);
  if (tree.status !== 0 || !tree.stdout) return null;
  const entry = tree.stdout.split('\0').find(Boolean);
  if (!entry) return null;
  const match = /^(100644|100755) blob ([0-9a-f]{40,64})\t(.+)$/.exec(entry);
  if (!match || match[3] !== relPath) return null;
  const blob = gitSafe(repo, ['cat-file', 'blob', match[2]], { maxBuffer: MAX_TARGET_BYTES * 2 });
  if (blob.status !== 0 || blob.error) return null;
  if (blob.stdout.includes('\0')) return null;
  return blob.stdout;
}

function selectTargetAndMutation(repo, baseSha, requestedTarget, preferredOperators) {
  if (requestedTarget !== undefined && requestedTarget !== null) {
    const rel = normalizeRelativeRepoPath(requestedTarget);
    if (!rel) {
      throw new OrchError(`--target must be a relative path inside the repository: ${requestedTarget}`, 'foreman-canary-bad-target');
    }
    const content = readBlobAtCommit(repo, baseSha, rel);
    if (content === null) {
      throw new OrchError(`--target file is not a regular text file at HEAD (${baseSha.slice(0, 12)}): ${rel}`, 'foreman-canary-bad-target');
    }
    const mutation = applyFirstMutation(content, preferredOperators, { filePath: rel });
    return { targetFile: rel, mutation };
  }

  const listed = gitSafe(repo, ['ls-tree', '-r', '-z', baseSha], { maxBuffer: 16 * 1024 * 1024 });
  if (listed.status !== 0) {
    throw new OrchError(`could not list repository files at ${baseSha}: ${listed.stderr || 'git failed'}`, 'foreman-bad-repo');
  }
  const candidates = [];
  for (const entry of listed.stdout.split('\0')) {
    if (!entry) continue;
    const match = /^(100644|100755) blob ([0-9a-f]{40,64})\t(.+)$/.exec(entry);
    if (!match) continue;
    const rel = match[3];
    if (isMutationCandidate(rel)) candidates.push({ rel, blobSha: match[2] });
  }
  candidates.sort((a, b) => a.rel.localeCompare(b.rel));

  for (const candidate of candidates) {
    const blob = gitSafe(repo, ['cat-file', 'blob', candidate.blobSha], { maxBuffer: MAX_TARGET_BYTES * 2 });
    if (blob.status !== 0 || blob.error || blob.stdout.includes('\0')) continue;
    const mutation = applyFirstMutation(blob.stdout, preferredOperators, { filePath: candidate.rel });
    if (mutation.ok) {
      return { targetFile: candidate.rel, mutation };
    }
  }
  return {
    targetFile: null,
    mutation: /** @type {{ok: false, reason: string}} */ ({
      ok: false,
      reason: 'no mutable source file with a matching mutation operator found in repository',
    }),
  };
}

function removeSymlinkOrJunction(target) {
  if (process.platform === 'win32') {
    try {
      fs.rmdirSync(target);
      return;
    } catch { /* fall through to unlinkSync for file symlinks */ }
  }
  try { fs.unlinkSync(target); } catch { /* ignore */ }
}

/**
 * Remove directory junctions / symlinks inside `root` without ever recursing into their targets.
 * Uses native filesystem calls (no shell/cmd invocation) so metacharacters in entry names are safe.
 * @param {string} root
 */
function removeJunctionsSafely(root) {
  if (!root || !fs.existsSync(root)) return;
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      let lst;
      try {
        lst = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) {
        removeSymlinkOrJunction(full);
        continue;
      }
      if (entry.isDirectory()) {
        walk(full);
      }
    }
  };
  walk(root);
}

/**
 * Delete a temporary directory tree without ever recursing through a symlink or junction.
 * @param {string} target
 */
function removeDirNoFollow(target) {
  if (!target) return;
  let lst;
  try {
    lst = fs.lstatSync(target);
  } catch {
    return;
  }
  if (lst.isSymbolicLink()) {
    removeSymlinkOrJunction(target);
    return;
  }
  if (!lst.isDirectory()) {
    try { fs.unlinkSync(target); } catch { /* ignore */ }
    return;
  }
  for (const entry of fs.readdirSync(target)) {
    removeDirNoFollow(path.join(target, entry));
  }
  try { fs.rmdirSync(target); } catch { /* ignore */ }
}

/**
 * Create a detached throwaway git worktree at `baseSha`, run `fn(wtPath)`, and always remove it.
 * @template T
 * @param {string} repo
 * @param {string} baseSha
 * @param {(wtPath: string) => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withThrowawayWorktree(repo, baseSha, fn) {
  const wtParent = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-canary-wt-'));
  const wtPath = path.join(wtParent, 'wt');
  let added = false;
  try {
    const res = await git([...hardening(), 'worktree', 'add', '--detach', wtPath, baseSha], {
      cwd: repo,
      timeoutMs: 120000,
    });
    if (!res.ok) {
      throw new OrchError(`failed to create canary worktree: ${res.stderr.trim() || res.stdout.trim()}`, 'foreman-canary-worktree');
    }
    added = true;
    return await fn(wtPath);
  } finally {
    if (added) {
      removeJunctionsSafely(wtPath);
      await git([...hardening(), 'worktree', 'remove', '--force', wtPath], {
        cwd: repo,
        timeoutMs: 120000,
      });
      if (fs.existsSync(wtPath)) {
        removeDirNoFollow(wtPath);
      }
      await git([...hardening(), 'worktree', 'prune'], {
        cwd: repo,
        timeoutMs: 60000,
      });
    }
    removeDirNoFollow(wtParent);
  }
}

async function executeCheck({ check, root, phase, env, logFile, defaultTimeoutS, maxLogBytes, runCommand, targetFile }) {
  const cwd = path.resolve(root, check.cwd || '.');
  const started = Date.now();
  if (typeof runCommand === 'function') {
    try {
      const res = await runCommand(check.argv, { cwd, root, env, phase, check, targetFile });
      const ms = typeof res?.ms === 'number' ? res.ms : Date.now() - started;
      const exitCode = typeof res?.exitCode === 'number'
        ? res.exitCode
        : typeof res?.exit_code === 'number'
          ? res.exit_code
          : res?.status === 'pass'
            ? 0
            : 1;
      const status = typeof res?.status === 'string' && res.status
        ? res.status
        : exitCode === 0
          ? 'pass'
          : 'fail';
      return {
        ok: status === 'pass' && exitCode === 0,
        status,
        exitCode,
        ms,
        error: res?.error ? String(res.error) : null,
      };
    } catch (error) {
      return {
        ok: false,
        status: 'error',
        exitCode: null,
        ms: Date.now() - started,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  const res = await runCheck(check, { root, logFile, defaultTimeoutS, maxLogBytes, env });
  return {
    ok: res.status === 'pass' && res.exit_code === 0,
    status: res.status,
    exitCode: res.exit_code ?? null,
    ms: res.ms ?? Date.now() - started,
    error: res.error ? String(res.error) : null,
  };
}

function writeMutatedFile(wtPath, targetFile, patchedContent) {
  const repoReal = fs.realpathSync.native(wtPath);
  const full = path.resolve(wtPath, targetFile);
  const realTarget = fs.realpathSync.native(full);
  if (!isInside(realTarget, repoReal) || samePath(realTarget, repoReal)) {
    throw new OrchError(`target file escapes canary worktree: ${targetFile}`, 'foreman-canary-bad-target');
  }
  const st = fs.lstatSync(full);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new OrchError(`target file is not a regular file in worktree: ${targetFile}`, 'foreman-canary-bad-target');
  }
  fs.writeFileSync(full, patchedContent, 'utf8');
}

/**
 * Run the 3-phase acceptance canary for a registered project and persist `qualification:<projectId>`.
 * Phases: (a) clean base in project.repo, (b) fresh worktree at baseSha, (c) seeded defect in fresh worktree.
 * Never modifies `project.repo`.
 *
 * @param {any} store
 * @param {any} cfg
 * @param {string} projectId
 * @param {{targetFile?: string, actor?: string, runCommand?: Function, commands?: any[], acceptance?: any[], command?: any, preferredOperators?: any[]}} [options]
 */
export async function runAcceptanceCanary(store, cfg, projectId, options = {}) {
  void cfg;
  if (!isProjectId(projectId)) {
    throw new OrchError(`invalid project id "${projectId}"`, 'foreman-bad-project');
  }
  const project = store?.getProject?.(projectId);
  if (!project) {
    throw new OrchError(`no such project: ${projectId}`, 'foreman-no-project');
  }
  const baseSha = resolveRepoHead(project.repo);
  if (!baseSha) {
    throw new OrchError(`project ${projectId} repo is not a valid git repository with a HEAD commit: ${project.repo}`, 'foreman-bad-repo');
  }

  const { commands, commandSource } = resolveCanaryCommands(store, project, options);
  const acceptanceHash = computeAcceptanceHash(commands, project.setup || null);

  const drillReceipt = parseJsonSafe(store.kvGet('foreman:drill-receipt'));
  const drillSuiteHash = drillReceipt?.ok === true && typeof drillReceipt.suiteHash === 'string'
    ? drillReceipt.suiteHash
    : null;

  const actor = typeof options.actor === 'string' && options.actor.trim() ? options.actor.trim() : 'cli';
  const foremanSetting = typeof store?.getSetting === 'function' ? store.getSetting('foreman', {})?.value : null;
  const defaultTimeoutS = foremanSetting?.acceptanceTimeoutSeconds ?? 600;
  const maxLogBytes = foremanSetting?.maxLogBytes ?? 262144;

  const { targetFile, mutation } = selectTargetAndMutation(
    project.repo,
    baseSha,
    options.targetFile,
    options.preferredOperators,
  );

  const steps = [];
  let ok = false;
  let error = null;
  const mutationOperator = mutation.ok ? mutation.operator : null;

  const persist = () => {
    const receipt = {
      ok,
      project: projectId,
      baseSha,
      acceptanceHash,
      commandSource,
      drillSuiteHash,
      targetFile,
      mutationOperator,
      mutation: mutation.ok ? { line: mutation.line, before: mutation.before, after: mutation.after } : null,
      steps,
      error,
      ranAt: new Date().toISOString(),
    };
    store.kvSet(`qualification:${projectId}`, JSON.stringify(receipt));
    if (typeof store.event === 'function') {
      store.event('canary', {
        actor,
        data: { project: projectId, ok, baseSha, acceptanceHash, drillSuiteHash, targetFile, mutationOperator },
      });
    }
    return receipt;
  };

  if (!mutation.ok) {
    error = ('reason' in mutation ? mutation.reason : null) || 'could not seed defect mutation';
    return persist();
  }

  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-canary-logs-'));
  let logSeq = 0;
  const nextLog = (label) => path.join(logDir, `${++logSeq}-${label}.log`);

  try {
    // Guard project.repo cleanly before Phase (a): clean-base must run on project.repo
    // (rather than a worktree) so Phase (b) still catches FU-1, so reject dirty checkouts
    // up front and fail if Phase (a) mutates tracked files. Wait: gitignored runtime artifacts
    // stay allowed via default `status --porcelain` (no `--ignored`).
    const preStatus = gitSafe(project.repo, ['status', '--porcelain']);
    if (preStatus.status !== 0 || preStatus.stdout.trim() !== '') {
      error = preStatus.status !== 0
        ? `could not inspect project repository cleanliness: ${preStatus.stderr.trim() || 'git status failed'}`
        : 'project repository is dirty; commit or stash changes before running canary';
      return persist();
    }

    // Phase (a): Clean base in project.repo (must exit 0).
    let baseFailed = false;
    for (let i = 0; i < commands.length; i++) {
      const check = commands[i];
      const env = check.kind === 'setup' ? setupEnv() : safeEnv();
      const res = await executeCheck({
        check,
        root: project.repo,
        phase: 'clean-base',
        env,
        logFile: nextLog(`base-${i + 1}`),
        defaultTimeoutS,
        maxLogBytes,
        runCommand: options.runCommand,
        targetFile,
      });
      steps.push({ phase: 'clean-base', commandIndex: i + 1, argv: check.argv, ...res });
      if (!res.ok) {
        baseFailed = true;
        error = `clean-base check ${i + 1} failed (status=${res.status}, exit=${res.exitCode})`;
        break;
      }
    }
    if (baseFailed) return persist();

    const postStatus = gitSafe(project.repo, ['status', '--porcelain']);
    if (postStatus.status !== 0 || postStatus.stdout.trim() !== '') {
      error = postStatus.status !== 0
        ? `could not inspect project repository cleanliness after clean-base: ${postStatus.stderr.trim() || 'git status failed'}`
        : 'clean-base check modified tracked or untracked files in project repository';
      return persist();
    }

    // Phase (b): Fresh worktree at baseSha (must exit 0).
    let wtFailed = false;
    await withThrowawayWorktree(project.repo, baseSha, async (wtPath) => {
      if (project.setup && commandSource !== 'project-setup') {
        const setupCheck = { kind: 'setup', argv: project.setup.argv, cwd: '.', timeout_s: project.setup.timeout_s ?? null };
        const setupRes = await executeCheck({
          check: setupCheck,
          root: wtPath,
          phase: 'setup',
          env: setupEnv(),
          logFile: nextLog('wt-setup'),
          defaultTimeoutS: project.setup.timeout_s ?? defaultTimeoutS,
          maxLogBytes,
          runCommand: options.runCommand,
          targetFile,
        });
        steps.push({ phase: 'fresh-worktree-setup', commandIndex: 0, argv: setupCheck.argv, ...setupRes });
        if (!setupRes.ok) {
          wtFailed = true;
          error = `fresh-worktree setup failed (status=${setupRes.status}, exit=${setupRes.exitCode})`;
          return;
        }
      }
      for (let i = 0; i < commands.length; i++) {
        const check = commands[i];
        const env = check.kind === 'setup' ? setupEnv() : safeEnv();
        const res = await executeCheck({
          check,
          root: wtPath,
          phase: 'fresh-worktree',
          env,
          logFile: nextLog(`wt-${i + 1}`),
          defaultTimeoutS,
          maxLogBytes,
          runCommand: options.runCommand,
          targetFile,
        });
        steps.push({ phase: 'fresh-worktree', commandIndex: i + 1, argv: check.argv, ...res });
        if (!res.ok) {
          wtFailed = true;
          error = `fresh-worktree check ${i + 1} failed (status=${res.status}, exit=${res.exitCode})`;
          return;
        }
      }
    });
    if (wtFailed) return persist();

    // Phase (c): Seeded defect in a fresh worktree at baseSha (must exit non-zero).
    let defectCaught = false;
    let setupErrored = false;
    await withThrowawayWorktree(project.repo, baseSha, async (wtPath) => {
      if (project.setup && commandSource !== 'project-setup') {
        const setupCheck = { kind: 'setup', argv: project.setup.argv, cwd: '.', timeout_s: project.setup.timeout_s ?? null };
        const setupRes = await executeCheck({
          check: setupCheck,
          root: wtPath,
          phase: 'setup',
          env: setupEnv(),
          logFile: nextLog('mutant-setup'),
          defaultTimeoutS: project.setup.timeout_s ?? defaultTimeoutS,
          maxLogBytes,
          runCommand: options.runCommand,
          targetFile,
        });
        steps.push({ phase: 'seeded-defect-setup', commandIndex: 0, argv: setupCheck.argv, ...setupRes });
        if (!setupRes.ok) {
          setupErrored = true;
          error = `seeded-defect setup failed (status=${setupRes.status}, exit=${setupRes.exitCode})`;
          return;
        }
      }

      writeMutatedFile(wtPath, targetFile, mutation.patched);

      for (let i = 0; i < commands.length; i++) {
        const check = commands[i];
        const env = check.kind === 'setup' ? setupEnv() : safeEnv();
        const res = await executeCheck({
          check,
          root: wtPath,
          phase: 'seeded-defect',
          env,
          logFile: nextLog(`mutant-${i + 1}`),
          defaultTimeoutS,
          maxLogBytes,
          runCommand: options.runCommand,
          targetFile,
        });
        const caught = res.status === 'fail' && res.exitCode !== 0 && res.exitCode !== null;
        steps.push({
          phase: 'seeded-defect',
          commandIndex: i + 1,
          argv: check.argv,
          caught,
          ok: caught,
          status: res.status,
          exitCode: res.exitCode,
          ms: res.ms,
          error: res.error,
        });
        if (caught) {
          defectCaught = true;
          break;
        }
      }
    });

    if (setupErrored) return persist();
    if (!defectCaught) {
      error = 'acceptance check passed on seeded defect (canary did not detect mutation)';
      return persist();
    }

    ok = true;
    return persist();
  } finally {
    removeDirNoFollow(logDir);
  }
}

/**
 * Return true ONLY when both the offline loop drill receipt and the project's acceptance
 * canary receipt pass, the drill receipt matches the currently installed drill sourceHash,
 * both receipts match each other's suiteHash, and the canary matches the project's current
 * baseSha and acceptanceHash (when resolvable). Fails closed otherwise.
 *
 * @param {any} store
 * @param {string} projectId
 * @param {any} [_review]
 * @returns {boolean}
 */
export function isProjectQualified(store, projectId, _review) {
  if (!store || typeof store.kvGet !== 'function' || typeof store.getProject !== 'function') {
    return false;
  }
  if (!isProjectId(projectId)) return false;

  const drillReceipt = parseJsonSafe(store.kvGet('foreman:drill-receipt'));
  const canaryReceipt = parseJsonSafe(store.kvGet(`qualification:${projectId}`));

  if (
    drillReceipt?.ok !== true ||
    typeof drillReceipt.suiteHash !== 'string' ||
    !drillReceipt.suiteHash ||
    typeof drillReceipt.sourceHash !== 'string' ||
    drillReceipt.sourceHash !== DRILL_SOURCE_HASH
  ) {
    return false;
  }
  if (canaryReceipt?.ok !== true || canaryReceipt.project !== projectId) {
    return false;
  }
  if (canaryReceipt.drillSuiteHash !== drillReceipt.suiteHash) {
    return false;
  }
  if (typeof canaryReceipt.baseSha !== 'string' || !SHA_RE.test(canaryReceipt.baseSha)) {
    return false;
  }
  if (typeof canaryReceipt.acceptanceHash !== 'string' || !/^[0-9a-f]{64}$/.test(canaryReceipt.acceptanceHash)) {
    return false;
  }

  const project = store.getProject(projectId);
  if (!project || !project.repo) return false;

  const currentBaseSha = resolveRepoHead(project.repo);
  if (!currentBaseSha || currentBaseSha !== canaryReceipt.baseSha) {
    return false;
  }

  const configured = resolveConfiguredCommands(store, project);
  if (configured.commands.length > 0) {
    const currentAcceptanceHash = computeAcceptanceHash(configured.commands, project.setup || null);
    if (currentAcceptanceHash !== canaryReceipt.acceptanceHash) {
      return false;
    }
  } else if (canaryReceipt.commandSource !== 'supplied') {
    return false;
  }

  return true;
}
