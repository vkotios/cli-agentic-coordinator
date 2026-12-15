// Cleanup must prove ownership and quiescence, and must preserve recoverable work.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { makeCase, orch } from './helpers.mjs';
import { makeRepo, g, commitAll, craftFinishedRun, contendEach } from './wf-helpers.mjs';
import { loadConfig } from '../src/config.mjs';
import { beginResource, confirmResource, readResource, resourceFile, closureFile, withResourceLock, withOperationLock, inspectIdentity, guardRunResource, inspectRemoval, removeResource } from '../src/resources.mjs';
import { cmdCleanup, cmdFinish } from '../src/cleanup.mjs';
import { readClaim } from '../src/claims.mjs';
import { readProcessTable } from '../src/procs.mjs';
import { toArgv, toolList } from '../src/mcp.mjs';

async function lockFile(t, file, env, base) {
  if (process.platform !== 'win32') {
    // POSIX permits unlinking an open file, unlike the NTFS sharing-violation case below.
    // Inject one transient git worktree-removal failure so retry/recovery semantics remain
    // exercised without pretending Linux has Windows file-lock behavior.
    const bin = path.join(base, 'test-bin');
    fs.mkdirSync(bin, { recursive: true });
    const realGit = process.env.PATH.split(path.delimiter).map((d) => path.join(d, 'git')).find((p) => {
      try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; }
    });
    assert.ok(realGit, 'git executable required by test');
    const once = path.join(base, 'fail-worktree-remove-once');
    fs.writeFileSync(once, '1');
    const shQuote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
    fs.writeFileSync(
      path.join(bin, 'git'),
      `#!/bin/sh\nREAL_GIT=\${ORCH_TEST_REAL_GIT:-${shQuote(realGit)}}\nFAIL_ONCE=\${ORCH_TEST_GIT_REMOVE_FAIL_ONCE:-${shQuote(once)}}\nif [ "$1" = "-c" ] && [ "$2" = "core.quotepath=off" ]; then shift 2; fi\nif [ "$1" = "worktree" ] && [ "$2" = "remove" ] && [ -f "$FAIL_ONCE" ]; then rm -f "$FAIL_ONCE"; printf "%s\\n" "simulated transient worktree removal failure" >&2; exit 1; fi\nexec "$REAL_GIT" "$@"\n`
    );
    fs.chmodSync(path.join(bin, 'git'), 0o755);
    env.PATH = `${bin}${path.delimiter}${env.PATH}`;
    env.ORCH_TEST_REAL_GIT = realGit;
    env.ORCH_TEST_GIT_REMOVE_FAIL_ONCE = once;
    return async () => { assert.equal(fs.existsSync(once), false, 'transient failure fixture was exercised'); };
  }
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "$f=[IO.File]::Open($env:ORCH_FIXTURE_LOCK,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read); [Console]::WriteLine('ready'); [Console]::ReadLine() | Out-Null; $f.Dispose()"], { env: { ...process.env, ORCH_FIXTURE_LOCK: file }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => child.stdin.end('\n'));
  await new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error('fixture file lock not ready')), 10000);
    child.stdout.on('data', (d) => { out += d; if (out.includes('ready')) { clearTimeout(timer); resolve(null); } });
    child.on('exit', (code) => { if (!out.includes('ready')) { clearTimeout(timer); reject(new Error(`lock process exited ${code}`)); } });
  });
  return async () => {
    child.stdin.end('\n');
    await new Promise((resolve) => child.on('close', resolve));
  };
}

const json = (r) => JSON.parse(r.stdout);

test('P04: a previous operation lock disappearing during path inspection permits the next holder', async (t) => {
  const c = makeCase('p04-lock-disappears');
  t.after(() => c.cleanup());
  const key = 'wp:wp-next';
  const file = path.join(c.stateRoot, 'resources', 'locks', `${crypto.createHash('sha256').update(key).digest('hex')}.lock`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'previous holder');
  let disappeared = false;
  // Model the previous holder releasing immediately after an existence/stat probe.
  // Both APIs can observe a lock that is already gone by the next filesystem call.
  const probeMethods = /** @type {Array<'existsSync' | 'lstatSync'>} */ (['existsSync', 'lstatSync']);
  for (const method of probeMethods) {
    const original = fs[method].bind(fs);
    t.mock.method(fs, method, (p, ...args) => {
      const result = original(p, ...args);
      if (!disappeared && String(p) === file) {
        fs.unlinkSync(file);
        disappeared = true;
      }
      return result;
    });
  }
  let executed = false;
  await withOperationLock({ stateRoot: c.stateRoot }, key, () => { executed = true; });
  assert.equal(disappeared, true, 'the transient-lock scenario must be exercised');
  assert.equal(executed, true);
  assert.equal(fs.existsSync(file), false, 'the next holder releases its own lock');
});

test('P04: a linked operation lock is refused without touching its target', async (t) => {
  const c = makeCase('p04-lock-link');
  t.after(() => c.cleanup());
  const key = 'wp:wp-linked';
  const file = path.join(c.stateRoot, 'resources', 'locks', `${crypto.createHash('sha256').update(key).digest('hex')}.lock`);
  const target = path.join(c.base, 'owner-lock');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(target);
  const ownerFile = path.join(target, 'original.txt');
  fs.writeFileSync(ownerFile, 'owner original');
  fs.symlinkSync(target, file, 'junction');
  await assert.rejects(withOperationLock({ stateRoot: c.stateRoot }, key, () => assert.fail('linked lock acquired')), { code: 'resource-path-unsafe' });
  assert.equal(fs.readFileSync(ownerFile, 'utf8'), 'owner original');
});

test('P04: a directory operation lock is refused without changing its contents', async (t) => {
  const c = makeCase('p04-lock-directory');
  t.after(() => c.cleanup());
  const key = 'wp:wp-directory';
  const file = path.join(c.stateRoot, 'resources', 'locks', `${crypto.createHash('sha256').update(key).digest('hex')}.lock`);
  fs.mkdirSync(file, { recursive: true });
  const original = path.join(file, 'original.txt');
  fs.writeFileSync(original, 'preserved');
  await assert.rejects(withOperationLock({ stateRoot: c.stateRoot }, key, () => assert.fail('directory lock acquired')), { code: 'resource-path-unsafe' });
  assert.equal(fs.readFileSync(original, 'utf8'), 'preserved');
});

async function fixture(t, name) {
  const c = makeCase(name);
  t.after(() => c.cleanup());
  const repo = path.join(c.base, 'repo');
  makeRepo(repo, { 'a.txt': 'original\n', '.gitignore': 'private.bin\n' });
  assert.equal((await orch(['claim', 'WP-clean', '--by', 'owner'], c.env)).code, 0);
  const r = await orch(['worktree', 'create', '--repo', repo, '--wp', 'WP-clean', '--slice', 's1', '--by', 'owner', '--json'], c.env);
  assert.equal(r.code, 0, r.stderr);
  return { c, repo, w: json(r) };
}

test('P02: changed device stamps are verified and migrated under the resource lock', async (t) => {
  const { c, w } = await fixture(t, 'p02-device-migrate');
  const cfg = loadConfig(c.stateRoot);
  const original = readResource(cfg, w.id);
  const changed = structuredClone(original);
  const changeDev = (stamp) => stamp.replace(/^[^:]+/, (dev) => String(BigInt(dev) + 1n));
  changed.common_identity = changeDev(changed.common_identity);
  changed.identity.path = changeDev(changed.identity.path);
  changed.identity.admin = changeDev(changed.identity.admin);
  const file = resourceFile(cfg, w.id);
  fs.writeFileSync(file, JSON.stringify(changed));
  const before = fs.readFileSync(file);
  const identity = await inspectIdentity(changed);
  assert.equal(identity.ok, true);
  assert.deepEqual(identity.migrate, { common_identity: original.common_identity, path: original.identity.path, admin: original.identity.admin });
  assert.deepEqual(fs.readFileSync(file), before);
  await inspectRemoval(cfg, changed);
  assert.deepEqual(fs.readFileSync(file), before, 'dry inspection is read-only');
  assert.equal(await guardRunResource(cfg, w.path, () => 'ran'), 'ran');
  const refreshed = readResource(cfg, w.id);
  assert.equal(refreshed.common_identity, original.common_identity);
  assert.deepEqual(refreshed.identity, original.identity);
  assert.equal((await inspectIdentity(refreshed)).migrate, undefined);
  fs.writeFileSync(file, JSON.stringify(changed));
  await withResourceLock(cfg, changed, () => removeResource(cfg, changed, { review: null }));
  assert.equal(readResource(cfg, w.id).common_identity, original.common_identity);
});

test('P02: changed inode refuses the run without rewriting its resource record', async (t) => {
  const { c, w } = await fixture(t, 'p02-inode-mismatch');
  const cfg = loadConfig(c.stateRoot);
  const record = readResource(cfg, w.id);
  record.common_identity = record.common_identity.replace(/^[^:]+/, (dev) => String(BigInt(dev) + 1n));
  record.identity.path = record.identity.path.replace(/^([^:]+):([^:]+)/, (_, dev, ino) => `${dev}:${BigInt(ino) + 1n}`);
  const file = resourceFile(cfg, w.id);
  fs.writeFileSync(file, JSON.stringify(record));
  const before = fs.readFileSync(file);
  await assert.rejects(guardRunResource(cfg, w.path, () => assert.fail('must not run')), { code: 'resource-unavailable' });
  assert.deepEqual(fs.readFileSync(file), before);
});

test('P02: explicit reverify previews and adopts changed stamps', async (t) => {
  const { c, w } = await fixture(t, 'p02-reverify');
  const cfg = loadConfig(c.stateRoot);
  const original = readResource(cfg, w.id);
  const changed = structuredClone(original);
  changed.identity.path = changed.identity.path.replace(/^([^:]+):([^:]+)/, (_, dev, ino) => `${dev}:${BigInt(ino) + 1n}`);
  const file = resourceFile(cfg, w.id);
  fs.writeFileSync(file, JSON.stringify(changed));
  const before = fs.readFileSync(file);
  await assert.rejects(cmdCleanup(cfg, { reverify: '', by: 'owner' }, { log() {} }), { code: 'bad-cleanup-option' });
  const unauthorized = await orch(['cleanup', '--reverify', w.id, '--by', 'other', '--json'], c.env);
  assert.notEqual(unauthorized.code, 0);
  assert.deepEqual(fs.readFileSync(file), before);
  await assert.rejects(guardRunResource(cfg, w.path, () => assert.fail('must not run')), { code: 'resource-unavailable' });
  const dry = await orch(['cleanup', '--reverify', w.id, '--dry-run', '--by', 'owner', '--json'], c.env);
  assert.equal(dry.code, 0, dry.stderr);
  assert.deepEqual(json(dry).stamp_differences, ['path']);
  assert.equal(json(dry).old_stamps.path, changed.identity.path);
  assert.equal(json(dry).new_stamps.path, original.identity.path);
  assert.deepEqual(fs.readFileSync(file), before);
  const applied = await orch(['cleanup', '--reverify', w.id, '--by', 'owner', '--json'], c.env);
  assert.equal(applied.code, 0, applied.stderr);
  const record = readResource(cfg, w.id);
  assert.equal(record.identity.path, original.identity.path);
  assert.equal(record.reverified_by, 'owner');
  assert.ok(record.reverified_at);
  assert.equal(record.reverified_old_stamps.path, changed.identity.path);
  assert.equal(record.reverified_new_stamps.path, original.identity.path);
  assert.equal(await guardRunResource(cfg, w.path, () => 'ran'), 'ran');
});

test('P02: negative recorded stamp components are valid for reverify', async (t) => {
  const { c, w } = await fixture(t, 'p02-reverify-negative');
  const cfg = loadConfig(c.stateRoot);
  const record = readResource(cfg, w.id);
  record.identity.path = '-1:-2:-3';
  const file = resourceFile(cfg, w.id);
  fs.writeFileSync(file, JSON.stringify(record));
  const before = fs.readFileSync(file);
  const result = await orch(['cleanup', '--reverify', w.id, '--dry-run', '--by', 'owner', '--json'], c.env);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(json(result).state, 'verified');
  assert.deepEqual(json(result).failures, []);
  assert.deepEqual(fs.readFileSync(file), before);
});

test('P02: MCP cleanup passes explicit reverify and dry-run flags', () => {
  const schema = toolList().find((tool) => tool.name === 'cleanup').inputSchema;
  assert.equal(schema.properties.reverify.type, 'string');
  assert.deepEqual(toArgv('cleanup', { reverify: 'wt-example', 'dry-run': true, by: 'owner' }), ['--reverify', 'wt-example', '--dry-run', '--by', 'owner']);
});

test('P02: reverify refuses missing or differently registered worktrees without record changes', async (t) => {
  for (const scenario of ['missing', 'branch']) {
    const { c, repo, w } = await fixture(t, `p02-reverify-${scenario}`);
    const cfg = loadConfig(c.stateRoot);
    if (scenario === 'missing') g(repo, 'worktree', 'move', w.path, path.join(c.base, 'moved'));
    else g(w.path, 'checkout', '--detach');
    const file = resourceFile(cfg, w.id);
    const before = fs.readFileSync(file);
    const result = await orch(['cleanup', '--reverify', w.id, '--by', 'owner', '--json'], c.env);
    assert.equal(result.code, 3, result.stderr);
    assert.ok(json(result).failures.includes(scenario === 'missing' ? 'path and root' : 'branch'));
    assert.deepEqual(fs.readFileSync(file), before);
  }
});

test('P02: reverify refuses invalid authority and structural identity without record changes', async (t) => {
  for (const scenario of ['claim', 'registration', 'admin', 'common', 'confirmed', 'review-head']) {
    const { c, repo, w } = await fixture(t, `p02-reverify-${scenario}`);
    const cfg = loadConfig(c.stateRoot);
    const record = readResource(cfg, w.id);
    record.identity.path = record.identity.path.replace(/^([^:]+):([^:]+)/, (_, dev, ino) => `${dev}:${BigInt(ino) + 1n}`);
    if (scenario === 'claim') record.claim_token = 'earlier-claim';
    if (scenario === 'registration') g(repo, 'worktree', 'lock', w.path);
    if (scenario === 'admin') record.identity.admin_dir = c.base;
    if (scenario === 'common') record.common_dir = c.base;
    if (scenario === 'confirmed') record.state = 'retained';
    if (scenario === 'review-head') { record.kind = 'review'; record.baseline = 'different-commit'; }
    const file = resourceFile(cfg, w.id);
    fs.writeFileSync(file, JSON.stringify(record));
    const before = fs.readFileSync(file);
    if (scenario === 'claim') {
      await assert.rejects(cmdCleanup(cfg, { reverify: w.id, by: 'owner', json: true }, { log() {} }), { code: 'not-claimed' });
      assert.deepEqual(fs.readFileSync(file), before);
    }
    const result = await orch(['cleanup', '--reverify', w.id, '--by', 'owner', '--json'], c.env);
    if (scenario === 'claim') {
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /resource belongs to an earlier claim/);
    } else {
      assert.equal(result.code, 3, result.stderr);
      const check = { registration: 'git registration', admin: 'admin directory path', common: 'common directory path', confirmed: 'confirmed resource', 'review-head': 'review HEAD' }[scenario];
      assert.deepEqual(json(result).failures, [check], scenario);
    }
    assert.deepEqual(fs.readFileSync(file), before, scenario);
  }
});

test('P02: reverify adopts stamps for a review at its baseline HEAD', async (t) => {
  const { c, w } = await fixture(t, 'p02-reverify-review');
  const cfg = loadConfig(c.stateRoot);
  const record = readResource(cfg, w.id);
  const originalStamp = record.identity.path;
  record.kind = 'review';
  record.baseline = g(w.path, 'rev-parse', 'HEAD').trim();
  record.identity.path = '1:2:3';
  fs.writeFileSync(resourceFile(cfg, w.id), JSON.stringify(record));
  const result = await orch(['cleanup', '--reverify', w.id, '--by', 'owner', '--json'], c.env);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(json(result).state, 'reverified');
  assert.deepEqual(json(result).failures, []);
  const adopted = readResource(cfg, w.id);
  assert.equal(adopted.identity.path, originalStamp);
  assert.equal(adopted.reverified_old_stamps.path, '1:2:3');
  assert.equal(adopted.reverified_new_stamps.path, originalStamp);
});

test('P02: finish and cleanup do not implicitly reverify', async (t) => {
  const { c, w } = await fixture(t, 'p02-no-implicit-reverify');
  const cfg = loadConfig(c.stateRoot);
  const record = readResource(cfg, w.id);
  record.identity.path = record.identity.path.replace(/^([^:]+):([^:]+)/, (_, dev, ino) => `${dev}:${BigInt(ino) + 1n}`);
  const file = resourceFile(cfg, w.id);
  fs.writeFileSync(file, JSON.stringify(record));
  const before = fs.readFileSync(file);
  for (const args of [['cleanup', '--wp', 'WP-clean', '--apply', '--by', 'owner'], ['finish', 'WP-clean', '--by', 'owner']]) {
    const result = await orch([...args, '--json'], c.env);
    assert.equal(result.code, 3, result.stderr);
    assert.equal(json(result).blocked_by.check, 'resource-identity');
    assert.deepEqual(fs.readFileSync(file), before);
    assert.ok(fs.existsSync(w.path));
  }
});

test('P02: identity blockers explain the check and operator action', async (t) => {
  const { c, w } = await fixture(t, 'p02-identity-guidance');
  const cfg = loadConfig(c.stateRoot);
  const record = readResource(cfg, w.id);
  record.identity.path = record.identity.path.replace(/^([^:]+):([^:]+)/, (_, dev, ino) => `${dev}:${BigInt(ino) + 1n}`);
  fs.writeFileSync(resourceFile(cfg, w.id), JSON.stringify(record));
  for (const args of [['finish', 'WP-clean', '--by', 'owner'], ['cleanup', '--wp', 'WP-clean', '--apply', '--by', 'owner']]) {
    const result = await orch([...args, '--json'], c.env);
    assert.equal(result.code, 3);
    const out = json(result);
    if (args[0] === 'finish') assert.equal(out.state, 'incomplete');
    assert.deepEqual(out.blocked_by, { check: 'resource-identity', resource: w.id, detail: 'worktree path identity changed', operator_action: `orch cleanup --reverify ${w.id} --by <holder> (preview first with --dry-run)` });
    assert.deepEqual(out.resources.find((r) => r.id === w.id).blocked_by, out.blocked_by);
    const human = await orch(args, c.env);
    assert.equal(human.code, 3);
    assert.ok(human.stdout.includes(`blocked by resource-identity: worktree path identity changed; orch cleanup --reverify ${w.id} --by <holder> (preview first with --dry-run)`));
  }
});

test('P02: non-present and earlier-claim identity blockers give actionable guidance', async (t) => {
  const { c, w } = await fixture(t, 'p02-identity-other-guidance');
  const cfg = loadConfig(c.stateRoot);
  const record = readResource(cfg, w.id);
  record.state = 'cleanup-pending';
  record.identity.path = '1:2:3';
  const file = resourceFile(cfg, w.id);
  fs.writeFileSync(file, JSON.stringify(record));
  let result = await orch(['cleanup', '--wp', 'WP-clean', '--dry-run', '--json'], c.env);
  assert.equal(json(result).blocked_by.operator_action, 'Resource is cleanup-pending; --reverify applies only to present resources. Inspect the worktree and retry orch cleanup --apply');
  record.state = 'present';
  record.claim_token = 'earlier-claim';
  fs.writeFileSync(file, JSON.stringify(record));
  const action = 'Resource belongs to an earlier or unreadable claim; --reverify cannot be used. Retain it explicitly with orch cleanup --wp <WP> --retain <decision-file>';
  for (const args of [['--dry-run'], ['--apply', '--by', 'owner']]) {
    result = await orch(['cleanup', '--wp', 'WP-clean', ...args, '--json'], c.env);
    const out = json(result);
    const reason = args[0] === '--dry-run' ? 'resource claim identity changed or unreadable' : 'resource belongs to an earlier claim; explicit retention required';
    assert.equal(result.code, args[0] === '--dry-run' ? 0 : 3, result.stderr);
    assert.deepEqual(out.blocked_by, { check: 'resource-identity', resource: w.id, detail: reason, operator_action: action });
    assert.deepEqual(out.resources.find((r) => r.id === w.id).blocked_by, out.blocked_by);
  }
});

test('P02: resumed finish carries the cleanup blocker', async (t) => {
  const { c, w } = await fixture(t, 'p02-resumed-blocker');
  const cfg = loadConfig(c.stateRoot);
  const record = readResource(cfg, w.id);
  record.identity.path = '1:2:3';
  fs.writeFileSync(resourceFile(cfg, w.id), JSON.stringify(record));
  const file = closureFile(cfg, 'WP-clean');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ wp: 'WP-clean', by: 'owner', claim_token: readClaim(cfg, 'WP-clean').value.token, closed_at: '2026-09-23T13:00:00Z', resources: [] }));
  const result = await orch(['finish', 'WP-clean', '--by', 'owner', '--json'], c.env);
  assert.equal(result.code, 3, result.stderr);
  const out = json(result);
  assert.equal(out.blocked_by.check, 'resource-identity');
  assert.deepEqual(out.blocked_by, out.resources.find((r) => r.id === w.id).blocked_by);
});

test('P02: resumed finish clears an earlier cleanup blocker', async (t) => {
  const { c, w } = await fixture(t, 'p02-resumed-clear-blocker');
  const cfg = loadConfig(c.stateRoot);
  const record = readResource(cfg, w.id);
  record.identity.path = '1:2:3';
  fs.writeFileSync(resourceFile(cfg, w.id), JSON.stringify(record));
  const file = closureFile(cfg, 'WP-clean');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ wp: 'WP-clean', by: 'owner', claim_token: readClaim(cfg, 'WP-clean').value.token, closed_at: '2026-09-23T13:00:00Z', resources: [] }));
  const blocked = await orch(['finish', 'WP-clean', '--by', 'owner', '--json'], c.env);
  assert.equal(blocked.code, 3, blocked.stderr);
  assert.equal(json(blocked).blocked_by.check, 'resource-identity');
  const decisions = path.join(c.base, 'retain.json');
  fs.writeFileSync(decisions, JSON.stringify([{ id: w.id, reason: 'inspect identity', revisit: 'after inspection' }]));
  const resolved = await orch(['finish', 'WP-clean', '--by', 'owner', '--retain', decisions, '--json'], c.env);
  assert.equal(resolved.code, 0, resolved.stderr);
  assert.equal(json(resolved).state, 'finished');
  assert.equal(Object.hasOwn(json(resolved), 'blocked_by'), false);
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(file, 'utf8')), 'blocked_by'), false);
});

test('P02: a queued dependent run prevents even forced worktree removal', async (t) => {
  const { c, w } = await fixture(t, 'p02-active');
  craftFinishedRun(c.stateRoot, { dir: w.path, baseline: w.baseline, allow: ['a.txt'], wp: 'WP-clean', extra: { status: 'queued' } });
  const r = await orch(['worktree', 'remove', w.id, '--force', '--json'], c.env);
  assert.equal(r.code, 3, 'force must not discard a directory with a queued launch');
  assert.ok(fs.existsSync(path.join(w.path, 'a.txt')));
});

test('P02: queued runs in worktree subdirectories protect the whole resource', async (t) => {
  const { c, w } = await fixture(t, 'p02-subdir-active');
  const dir = path.join(w.path, 'nested');
  fs.mkdirSync(dir);
  craftFinishedRun(c.stateRoot, { dir, baseline: w.baseline, allow: ['a.txt'], wp: 'another-WP', extra: { status: 'queued' } });
  const r = await orch(['worktree', 'remove', w.id, '--force', '--json'], c.env);
  assert.equal(r.code, 3, 'a subdirectory launch must block even forced removal');
  assert.ok(fs.existsSync(path.join(w.path, 'a.txt')));
});

test('P02: cleanup dry-run is read-only; apply removes only a clean owned worktree', async (t) => {
  const { c, repo, w } = await fixture(t, 'p02-cycle');
  const before = g(repo, 'worktree', 'list', '--porcelain');
  const dry = await orch(['cleanup', '--wp', 'WP-clean', '--dry-run', '--json'], c.env);
  assert.equal(dry.code, 0, dry.stderr);
  assert.equal(json(dry).resources.find((r) => r.id === w.id).action, 'remove');
  assert.equal(g(repo, 'worktree', 'list', '--porcelain'), before);
  const applied = await orch(['cleanup', '--wp', 'WP-clean', '--apply', '--by', 'owner', '--json'], c.env);
  assert.equal(applied.code, 0, applied.stderr);
  assert.equal(json(applied).resources.find((r) => r.id === w.id).state, 'removed');
  assert.equal(fs.existsSync(w.path), false);
  const listed = json(await orch(['worktree', 'list', '--json'], c.env)).worktrees.find((r) => r.id === w.id);
  assert.ok(listed.removed_at, 'worktree listing must use the verified cleanup receipt');
  assert.ok(g(repo, 'rev-parse', '--verify', `refs/heads/${w.branch}`).trim(), 'branch stays independently recoverable');
  const repeated = await orch(['cleanup', '--wp', 'WP-clean', '--apply', '--by', 'owner', '--json'], c.env);
  assert.equal(repeated.code, 0, repeated.stderr);
});

test('P02: ignored owner data and unique commits are retained by package cleanup', async (t) => {
  const { c, w } = await fixture(t, 'p02-protected');
  fs.writeFileSync(path.join(w.path, 'private.bin'), 'owner data');
  let r = await orch(['cleanup', '--wp', 'WP-clean', '--apply', '--by', 'owner', '--json'], c.env);
  assert.equal(r.code, 3, r.stderr);
  assert.equal(fs.readFileSync(path.join(w.path, 'private.bin'), 'utf8'), 'owner data');
  fs.unlinkSync(path.join(w.path, 'private.bin'));
  fs.writeFileSync(path.join(w.path, 'a.txt'), 'unique work\n');
  commitAll(w.path);
  r = await orch(['cleanup', '--wp', 'WP-clean', '--apply', '--by', 'owner', '--json'], c.env);
  assert.equal(r.code, 3, r.stderr);
  assert.match(json(r).resources[0].reason, /unmerged/);
  assert.equal(fs.readFileSync(path.join(w.path, 'a.txt'), 'utf8'), 'unique work\n');
});

test('P02: reused worktree paths do not inherit ownership', async (t) => {
  const { c, repo, w } = await fixture(t, 'p02-reuse');
  g(repo, 'worktree', 'remove', w.path);
  g(repo, 'worktree', 'add', '-b', 'foreign', w.path, 'HEAD');
  const r = await orch(['cleanup', '--wp', 'WP-clean', '--apply', '--by', 'owner', '--json'], c.env);
  assert.equal(r.code, 3, r.stderr);
  assert.ok(fs.existsSync(w.path));
  assert.match(json(r).resources[0].reason, /identity|registration/);
});

test('P02: finish rejects unrecorded work and accepts an explicit retained resource decision', async (t) => {
  const { c, w } = await fixture(t, 'p02-finish');
  const id = craftFinishedRun(c.stateRoot, { dir: w.path, baseline: w.baseline, allow: ['a.txt'], wp: 'WP-clean', slice: 's1' });
  let r = await orch(['finish', 'WP-clean', '--by', 'owner', '--json'], c.env);
  assert.equal(r.code, 3, r.stderr);
  assert.equal(json(r).state, 'incomplete');
  assert.equal((await orch(['record', id, '--disposition', 'blocked', '--notes', 'no implementation accepted', '--json'], c.env)).code, 0);
  fs.writeFileSync(path.join(w.path, 'a.txt'), 'work to preserve\n');
  const decisions = path.join(c.base, 'retain.json');
  fs.writeFileSync(decisions, JSON.stringify([{ id: w.id, reason: 'owner investigation', revisit: 'after investigation' }]));
  r = await orch(['finish', 'WP-clean', '--by', 'owner', '--retain', decisions, '--json'], c.env);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(json(r).state, 'finished');
  assert.equal(json(await orch(['claims', '--json'], c.env)).claims.length, 0);
  assert.equal(fs.readFileSync(path.join(w.path, 'a.txt'), 'utf8'), 'work to preserve\n');
  r = await orch(['finish', 'WP-clean', '--by', 'owner', '--json'], c.env);
  assert.equal(r.code, 0, r.stderr);
  await orch(['claim', 'WP-clean', '--by', 'codex'], c.env);
  r = await orch(['cleanup', '--wp', 'WP-clean', '--apply', '--by', 'owner', '--json'], c.env);
  assert.notEqual(r.code, 0, 'a closed receipt cannot authorize cleanup after a new claim');
});

test('P02: finish handles old-boot and reused monitor identities', { skip: !['darwin', 'linux'].includes(process.platform) }, async (t) => {
  const table = await readProcessTable({ pids: [process.pid], deadlineMs: 4000 });
  const current = table.find((p) => p.pid === process.pid).createdAt;
  const parts = current.split(':');
  parts[1] = parts[1] === '00000000-0000-4000-8000-000000000001' ? '00000000-0000-4000-8000-000000000002' : '00000000-0000-4000-8000-000000000001';
  const oldBoot = parts.join(':');
  const reused = current.replace(/\d+$/, (n) => String(BigInt(n) + 1n));
  // Linux start-time ticks are boot-relative and monotonic, so a differing tick in the same
  // boot and pid namespace is a confirmed reuse and the recorded monitor is gone; darwin keeps
  // the conservative wall-clock rule and stays blocked.
  const reusedFinishes = process.platform === 'linux';
  for (const [name, pid, stamp, finishes] of [
    ['absent-old-boot', 2147483647, oldBoot, true],
    ['present-old-boot', process.pid, oldBoot, true],
    ['present-reused', process.pid, reused, reusedFinishes],
    ['present-live', process.pid, current, false],
  ]) {
    const { c, w } = await fixture(t, `p02-${name}`);
    const id = craftFinishedRun(c.stateRoot, { dir: w.path, baseline: w.baseline, allow: ['a.txt'], wp: 'WP-clean', slice: 's1' });
    fs.writeFileSync(path.join(c.stateRoot, 'runs', id, 'spawned.json'), JSON.stringify({ monitor_pid: pid, monitor_created_at: stamp }));
    assert.equal((await orch(['record', id, '--disposition', 'blocked'], c.env)).code, 0);
    const result = await orch(['finish', 'WP-clean', '--by', 'owner', '--json'], c.env);
    assert.equal(result.code, finishes ? 0 : 3, result.stdout + result.stderr);
    assert.equal(json(result).state, finishes ? 'finished' : 'incomplete');
    if (!finishes) {
      const detail = `run ${id} process ${pid} still live or uncertain`;
      assert.ok(json(result).issues.includes(detail));
      assert.deepEqual(json(result).blocked_by, { check: 'process-liveness', run: id, pid, detail, operator_action: `Inspect with orch status ${id} and, if the process is truly gone, retry` });
      const human = await orch(['finish', 'WP-clean', '--by', 'owner'], c.env);
      assert.equal(human.code, 3);
      assert.ok(human.stdout.includes(`blocked by process-liveness: ${detail}; Inspect with orch status ${id} and, if the process is truly gone, retry`));
      const cleanup = await orch(['cleanup', '--wp', 'WP-clean', '--apply', '--by', 'owner', '--json'], c.env);
      assert.equal(cleanup.code, 3);
      assert.deepEqual(json(cleanup).blocked_by, { ...json(result).blocked_by, resource: w.id });
    }
  }
});

test('P02: a failed Git removal is pending and retry removes the same verified resource', async (t) => {
  const { c, w } = await fixture(t, 'p02-retry');
  const unlock = await lockFile(t, path.join(w.path, 'a.txt'), c.env, c.base);
  const args = ['cleanup', '--wp', 'WP-clean', '--apply', '--by', 'owner', '--json'];
  const first = await orch(args, c.env);
  assert.equal(first.code, 3, first.stderr);
  assert.equal(json(first).state, 'cleanup-pending', first.stdout);
  assert.ok(fs.existsSync(w.path));
  await unlock();
  const retry = await orch(args, c.env);
  assert.equal(retry.code, 0, retry.stdout + retry.stderr);
  const rec = readResource(loadConfig(c.stateRoot), w.id);
  assert.equal(rec.attempts.length, 2);
  assert.equal(rec.attempts[0].state, 'cleanup-pending');
  assert.equal(rec.attempts[1].state, 'removed');
});

test('P02: review cleanup retry preserves the original review result bytes', async (t) => {
  const { c, repo } = await fixture(t, 'p02-review-retry');
  const cfg = loadConfig(c.stateRoot);
  const id = 'rv-20260923-130000-abcdef';
  const wt = path.join(c.base, 'reviews', id);
  const baseline = g(repo, 'rev-parse', 'HEAD').trim();
  const r = await beginResource(cfg, { id, kind: 'review', review_id: id, wp: 'WP-clean', by: 'owner', repo, root: path.dirname(wt), path: wt, baseline });
  g(repo, 'worktree', 'add', '--detach', wt, baseline);
  await confirmResource(cfg, r);
  const rv = { id, wp: 'WP-clean', by: 'owner', worktree: wt, source_repo: repo, worktree_created: true, finished_at: '2026-09-23T13:00:00Z', status: 'finished', outcome: 'reviewed', containment: 'clean', breaches: [], unknown: [], blinded: [], evidence: { immutable: 'original findings' } };
  const file = path.join(c.stateRoot, 'reviews', `${id}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(rv, null, 2));
  const original = fs.readFileSync(file);
  const unlock = await lockFile(t, path.join(wt, 'a.txt'), c.env, c.base);
  let result = await orch(['review', '--finish', id, '--by', 'owner', '--json'], c.env);
  assert.equal(result.code, 3, result.stderr);
  await unlock();
  result = await orch(['review', '--finish', id, '--by', 'owner', '--json'], c.env);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.equal(json(result).worktree_removed, true);
  assert.deepEqual(fs.readFileSync(file), original, 'cleanup cannot re-grade or rewrite a finished review');
});

test('P02: interrupted creation intent is inventoried without assuming ownership', async (t) => {
  const { c, repo } = await fixture(t, 'p02-intent');
  const cfg = loadConfig(c.stateRoot);
  const target = path.join(repo, '.worktrees', 'interrupted');
  const id = 'wt-interrupted-abcdef';
  await beginResource(cfg, { id, kind: 'implementation', wp: 'WP-clean', by: 'owner', repo, root: path.dirname(target), path: target, branch: 'interrupted', baseline: g(repo, 'rev-parse', 'HEAD').trim() });
  assert.equal(fs.existsSync(target), false, 'intent is durable before Git creation');
  g(repo, 'worktree', 'add', '-b', 'interrupted', target, 'HEAD');
  const result = await orch(['cleanup', '--wp', 'WP-clean', '--apply', '--by', 'owner', '--json'], c.env);
  assert.equal(result.code, 3, result.stderr);
  assert.match(json(result).resources.find((r) => r.id === id).reason, /intent.*identity/);
  assert.ok(fs.existsSync(target));
});

test('P02: concurrent cleanup produces one removal and a stable receipt', async (t) => {
  const { c, w } = await fixture(t, 'p02-concurrent');
  const args = ['cleanup', '--wp', 'WP-clean', '--apply', '--by', 'owner', '--json'];
  const results = await contendEach([args, args], c.env);
  assert.ok(results.every((r) => r.code === 0), JSON.stringify(results));
  assert.equal(readResource(loadConfig(c.stateRoot), w.id).attempts.length, 1);
  assert.equal(fs.existsSync(w.path), false);
});

test('P02: terminal status without process evidence never permits deletion', async (t) => {
  const { c, w } = await fixture(t, 'p02-unknown');
  const id = craftFinishedRun(c.stateRoot, { dir: w.path, baseline: w.baseline, allow: ['a.txt'], wp: 'WP-clean' });
  fs.writeFileSync(path.join(c.stateRoot, 'runs', id, 'keeper.ndjson'), '');
  const r = await orch(['cleanup', '--wp', 'WP-clean', '--apply', '--by', 'owner', '--json'], c.env);
  assert.equal(r.code, 3, r.stderr);
  assert.match(json(r).resources[0].reason, /liveness unknown/);
  assert.ok(fs.existsSync(w.path));
});

test('P02: a replaced path on the original branch is still foreign', async (t) => {
  const { c, repo, w } = await fixture(t, 'p02-samebranch');
  g(repo, 'worktree', 'remove', w.path);
  g(repo, 'worktree', 'add', w.path, w.branch);
  const r = await orch(['cleanup', '--wp', 'WP-clean', '--apply', '--by', 'owner', '--json'], c.env);
  assert.equal(r.code, 3, r.stderr);
  assert.match(json(r).resources[0].reason, /identity/);
  assert.ok(fs.existsSync(w.path));
});

test('P02: an interrupted resource lock is not taken over', async (t) => {
  const { c, w } = await fixture(t, 'p02-resource-lock');
  const cfg = loadConfig(c.stateRoot);
  const rec = readResource(cfg, w.id);
  await withResourceLock(cfg, rec, async () => {
    const result = await orch(['cleanup', '--wp', 'WP-clean', '--apply', '--by', 'owner', '--json'], c.env);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /operation locked/);
    assert.ok(fs.existsSync(w.path));
  });
});

test('P02: foreign legacy resources stay inventory-only', async (t) => {
  const { c } = await fixture(t, 'p02-legacy');
  const foreign = path.join(c.base, 'foreign');
  fs.mkdirSync(foreign);
  fs.writeFileSync(path.join(foreign, 'owner.txt'), 'preserve');
  fs.writeFileSync(path.join(c.stateRoot, 'worktrees', 'wt-foreign.json'), JSON.stringify({ id: 'wt-foreign', wp: 'WP-clean', path: foreign }));
  const result = await orch(['cleanup', '--wp', 'WP-clean', '--apply', '--by', 'owner', '--json'], c.env);
  assert.equal(result.code, 3, result.stderr);
  assert.match(json(result).resources.find((r) => r.id === 'wt-foreign').reason, /legacy or foreign/);
  assert.equal(fs.readFileSync(path.join(foreign, 'owner.txt'), 'utf8'), 'preserve');
});

test('P02: finish can release a logically closed package and retry pending cleanup', async (t) => {
  const { c, w } = await fixture(t, 'p02-finish-pending');
  const unlock = await lockFile(t, path.join(w.path, 'a.txt'), c.env, c.base);
  let result = await orch(['finish', 'WP-clean', '--by', 'owner', '--json'], c.env);
  assert.equal(result.code, 3, result.stdout + result.stderr);
  assert.equal(json(result).state, 'cleanup-pending');
  assert.equal(json(await orch(['claims', '--json'], c.env)).claims.length, 0);
  const closedAt = json(result).closed_at;
  await unlock();
  result = await orch(['finish', 'WP-clean', '--by', 'owner', '--json'], c.env);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.equal(json(result).state, 'finished');
  assert.equal(json(result).closed_at, closedAt);
  assert.equal(fs.existsSync(w.path), false);
});

test('P02: intervening owner content prevents partial-removal retry', async (t) => {
  const { c, w } = await fixture(t, 'p02-partial-new');
  const original = fs.readFileSync(path.join(w.path, 'a.txt'));
  const unlock = await lockFile(t, path.join(w.path, 'a.txt'), c.env, c.base);
  const args = ['cleanup', '--wp', 'WP-clean', '--apply', '--by', 'owner', '--json'];
  assert.equal((await orch(args, c.env)).code, 3);
  await unlock();
  fs.writeFileSync(path.join(w.path, 'owner-new.txt'), 'new owner work');
  const result = await orch(args, c.env);
  assert.equal(result.code, 3, result.stdout + result.stderr);
  assert.equal(fs.readFileSync(path.join(w.path, 'owner-new.txt'), 'utf8'), 'new owner work');
  assert.deepEqual(fs.readFileSync(path.join(w.path, 'a.txt')), original);
});

test('P02: a junction cannot redirect cleanup to an outside directory', async (t) => {
  const { c, repo, w } = await fixture(t, 'p02-junction');
  const moved = path.join(c.base, 'moved-worktree');
  g(repo, 'worktree', 'move', w.path, moved);
  const outside = path.join(c.base, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'owner.txt'), 'preserve outside');
  fs.symlinkSync(outside, w.path, 'junction');
  const result = await orch(['cleanup', '--wp', 'WP-clean', '--apply', '--by', 'owner', '--json'], c.env);
  assert.equal(result.code, 3, result.stdout + result.stderr);
  assert.match(json(result).resources[0].reason, /identity|link/);
  assert.equal(fs.readFileSync(path.join(outside, 'owner.txt'), 'utf8'), 'preserve outside');
});

test('P02: a terminal record with unknown processes cannot close even with retention', async (t) => {
  const { c, w } = await fixture(t, 'p02-close-unknown');
  const id = craftFinishedRun(c.stateRoot, { dir: w.path, baseline: w.baseline, allow: ['a.txt'], wp: 'WP-clean', slice: 's1' });
  assert.equal((await orch(['record', id, '--disposition', 'blocked'], c.env)).code, 0);
  fs.writeFileSync(path.join(c.stateRoot, 'runs', id, 'keeper.ndjson'), '');
  const decisions = path.join(c.base, 'retain.json');
  fs.writeFileSync(decisions, JSON.stringify([{ id: w.id, reason: 'preserve', revisit: 'later' }]));
  const result = await orch(['finish', 'WP-clean', '--by', 'owner', '--retain', decisions, '--json'], c.env);
  assert.equal(result.code, 3, result.stdout + result.stderr);
  assert.equal(json(result).state, 'incomplete');
  assert.equal(json(await orch(['claims', '--json'], c.env)).claims.length, 1);
});

test('P02: accepting a run without a completed independent review cannot close it', async (t) => {
  const { c, w } = await fixture(t, 'p02-acceptance');
  const id = craftFinishedRun(c.stateRoot, { dir: w.path, baseline: w.baseline, allow: ['a.txt'], wp: 'WP-clean', slice: 's1' });
  assert.equal((await orch(['record', id, '--disposition', 'accepted'], c.env)).code, 0);
  const result = await orch(['finish', 'WP-clean', '--by', 'owner', '--json'], c.env);
  assert.equal(result.code, 3, result.stdout + result.stderr);
  assert.match(json(result).issues.join('\n'), /independent review/);
  assert.ok(fs.existsSync(w.path));
});

test('P02: launch cannot enter a worktree while its cleanup lock is held', async (t) => {
  const { c, w } = await fixture(t, 'p02-launch-lock');
  const cfg = loadConfig(c.stateRoot);
  await withResourceLock(cfg, readResource(cfg, w.id), async () => {
    const result = await orch(['run', '--cli', 'fake', '--dir', w.path, '--handoff', c.handoffPath, '--no-window', '--json'], c.env);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /operation locked/);
    assert.equal(fs.existsSync(path.join(c.stateRoot, 'runs')), false, 'no queued launch may slip through a cleanup lock');
  });
});

test('P02: subdirectory and junction launches share the resource cleanup lock', async (t) => {
  const { c, w } = await fixture(t, 'p02-alias-launch');
  const nested = path.join(w.path, 'nested');
  fs.mkdirSync(nested);
  const alias = path.join(c.base, 'alias');
  fs.symlinkSync(w.path, alias, 'junction');
  await withResourceLock(loadConfig(c.stateRoot), readResource(loadConfig(c.stateRoot), w.id), async () => {
    for (const dir of [nested, alias, path.join(alias, 'nested')]) {
      const result = await orch(['run', '--cli', 'fake', '--dir', dir, '--handoff', c.handoffPath, '--no-window', '--json'], c.env);
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /operation locked/);
      assert.equal(fs.existsSync(path.join(c.stateRoot, 'runs')), false);
    }
  });
});

test('P02: retained legacy decisions survive repeated finalization', async (t) => {
  const { c } = await fixture(t, 'p02-legacy-finish');
  const id = 'wt-legacy';
  fs.writeFileSync(path.join(c.stateRoot, 'worktrees', `${id}.json`), JSON.stringify({ id, wp: 'WP-clean', path: c.work }));
  const decisions = path.join(c.base, 'retain.json');
  fs.writeFileSync(decisions, JSON.stringify([{ id, reason: 'legacy owner work', revisit: 'manual ownership inspection' }]));
  let result = await orch(['finish', 'WP-clean', '--by', 'owner', '--retain', decisions, '--json'], c.env);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  result = await orch(['finish', 'WP-clean', '--by', 'owner', '--json'], c.env);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.equal(json(result).resources.find((r) => r.id === id).intentional, true);
});

test('P02 repair: a cleanup retry reports retention required without reopening the package', async (t) => {
  const { c, w } = await fixture(t, 'p02-retention-status');
  const unlock = await lockFile(t, path.join(w.path, 'a.txt'), c.env, c.base);
  const first = json(await orch(['finish', 'WP-clean', '--by', 'owner', '--json'], c.env));
  assert.equal(first.state, 'cleanup-pending');
  await unlock();
  fs.writeFileSync(path.join(w.path, 'owner-new.txt'), 'preserve new work');
  const retry = await orch(['finish', 'WP-clean', '--by', 'owner', '--json'], c.env);
  const result = json(retry);
  assert.equal(retry.code, 3);
  assert.equal(result.state, 'retained');
  assert.match(result.issues.join('\n'), /explicit retained-resource decisions required/);
  assert.equal(result.closed_at, first.closed_at, 'logical closure is immutable');
  assert.deepEqual(result.run_ids, first.run_ids);
  assert.equal(json(await orch(['claims', '--json'], c.env)).claims.length, 0);
  const decisions = path.join(c.base, 'retain.json');
  fs.writeFileSync(decisions, JSON.stringify([{ id: w.id, reason: 'inspect new owner work', revisit: 'after inspection' }]));
  const resolved = json(await orch(['finish', 'WP-clean', '--by', 'owner', '--retain', decisions, '--json'], c.env));
  assert.equal(resolved.state, 'finished');
  assert.equal(resolved.closed_at, first.closed_at);
  assert.deepEqual(resolved.issues, [], 'resolved blockers do not survive a successful retry');
  assert.equal(fs.readFileSync(path.join(w.path, 'owner-new.txt'), 'utf8'), 'preserve new work');
});

test('P02 repair: text finish output explains blocking issues', async (t) => {
  const { c, w } = await fixture(t, 'p02-blocking-text');
  const id = craftFinishedRun(c.stateRoot, { dir: w.path, baseline: w.baseline, allow: ['a.txt'], wp: 'WP-clean', extra: { status: 'queued' } });
  const result = await orch(['finish', 'WP-clean', '--by', 'owner'], c.env);
  assert.equal(result.code, 3);
  assert.match(result.stdout, /not terminal/);
  assert.ok(result.stdout.includes(`run ${id} has no recorded disposition`));
  assert.ok(fs.existsSync(w.path));
  assert.equal(json(await orch(['claims', '--json'], c.env)).claims.length, 1);
});

test('P02 repair: resumed finish emits a release-pending response on release failure', async (t) => {
  const c = makeCase('p02-release-response');
  t.after(() => c.cleanup());
  assert.equal((await orch(['claim', 'WP-clean', '--by', 'owner'], c.env)).code, 0);
  const cfg = loadConfig(c.stateRoot);
  const token = readClaim(cfg, 'WP-clean').value.token;
  const file = closureFile(cfg, 'WP-clean');
  const closedAt = '2026-09-23T13:00:00Z';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ wp: 'WP-clean', by: 'owner', claim_token: token, closed_at: closedAt, state: 'finished', resources: [], run_ids: [] }));
  const rename = fs.renameSync;
  // Inject a claim read failure after the durable receipt, before release.
  // All filesystem operations and the claim reader remain real.
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (String(to) === file) fs.writeFileSync(path.join(c.stateRoot, 'claims', 'wp-clean.json'), '{unreadable');
  });
  const output = [];
  try {
    const result = await cmdFinish(cfg, { _: ['WP-clean'], by: 'owner', json: true }, { log: (s) => output.push(s) });
    assert.equal(result.state, 'release-pending');
    assert.equal(result.exitCode, 3);
    assert.equal(output.length, 1, 'the caller must receive the release-pending result');
    assert.equal(JSON.parse(output[0]).state, 'release-pending');
    assert.equal(JSON.parse(output[0]).closed_at, closedAt);
    assert.ok(fs.existsSync(path.join(c.stateRoot, 'claims', 'wp-clean.json')), 'uncertain claim is preserved');
  } finally { t.mock.restoreAll(); }
});

test('P02 repair: unsupported finish options cannot remove resources or release claims', async (t) => {
  const observations = [];
  for (const option of ['--dry-run', '--force', '--delete-branch']) {
    const { c, w } = await fixture(t, `p02-option-${option.slice(2)}`);
    const before = fs.readFileSync(path.join(c.stateRoot, 'claims', 'wp-clean.json'));
    const result = await orch(['finish', 'WP-clean', '--by', 'owner', option, '--json'], c.env);
    observations.push({ option, rejected: result.code !== 0 && /not supported|does not support/.test(result.stderr), worktreePresent: fs.existsSync(w.path), claimUnchanged: fs.existsSync(path.join(c.stateRoot, 'claims', 'wp-clean.json')) && fs.readFileSync(path.join(c.stateRoot, 'claims', 'wp-clean.json')).equals(before), receiptAbsent: !fs.existsSync(closureFile(loadConfig(c.stateRoot), 'WP-clean')) });
  }
  assert.ok(observations.every((r) => r.rejected && r.worktreePresent && r.claimUnchanged && r.receiptAbsent), JSON.stringify(observations));
});

test('P02 repair: missing run directory is validated before resource locks', async (t) => {
  const { c, w } = await fixture(t, 'p02-missing-dir');
  const cfg = loadConfig(c.stateRoot);
  await withResourceLock(cfg, readResource(cfg, w.id), async () => {
    const result = await orch(['run', '--cli', 'fake', '--handoff', c.handoffPath, '--no-window'], c.env, { cwd: w.path });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /--dir is required/);
    assert.deepEqual(fs.existsSync(cfg.runsDir) ? fs.readdirSync(cfg.runsDir) : [], [], 'no run or worker is created');
  });
});
