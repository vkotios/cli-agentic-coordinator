// Guard adapter for Mistral Vibe (hooks/guard-vibe.mjs). Vibe's pre_tool hook contract (Vibe 2.26.0 shipped docs):
//   stdin  {"hook_event_name":"pre_tool","tool_name":"file_system.bash","tool_input":{...},"cwd":"...", ...}
//   pass   exit 0 and empty stdout
//   deny   exit 0 and stdout {"decision":"deny","reason":"<text>"}
//   other  any non-zero exit, timeout or non-JSON stdout is a failure; with `strict = true` in hooks.toml a failure denies.
// Vibe ignores the Claude-shaped output of hooks/guard.mjs, so this adapter prints Vibe's own shape.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { KIT } from './helpers.mjs';

const GUARD = path.resolve(KIT, '..', 'hooks', 'guard-vibe.mjs');

function hook(input, { raw = null } = {}) {
  const r = spawnSync(process.execPath, [GUARD], { input: raw ?? JSON.stringify(input), encoding: 'utf8', cwd: KIT, windowsHide: true, timeout: 30000 });
  const out = (r.stdout || '').trim();
  return { status: r.status, stdout: out, stderr: r.stderr || '', decision: out ? JSON.parse(out) : null };
}

const pre = (tool_name, tool_input, extra = {}) => ({
  hook_event_name: 'pre_tool', session_id: 's', parent_session_id: null, transcript_path: 'x', cwd: KIT, tool_name, tool_call_id: 'call_1', tool_input, ...extra,
});
const DIRECT = 'codex exec "do it"';

test('vibe guard: a direct worker launch is denied in every shell tool Vibe can report, with exit 0', () => {
  for (const tool of ['file_system.bash', 'bash', 'git_bash', 'powershell', 'process_start', 'File_System.Bash']) {
    const r = hook(pre(tool, { command: DIRECT }));
    assert.equal(r.status, 0, tool);
    assert.equal(r.decision?.decision, 'deny', tool);
    assert.match(r.decision.reason, /orch/i, tool);
    assert.equal(Object.keys(r.decision).sort().join(), 'decision,reason', 'only the fields Vibe defines');
  }
});

test('vibe guard: an ordinary command and unrelated tools pass with empty output', () => {
  /** @type {Array<[string, object]>} */
  const cases = [['file_system.bash', { command: 'git status' }], ['bash', { command: 'node --version' }], ['orch_run', { cli: 'codex' }], ['file_system.read_file', { file_path: 'src/a.mjs' }], ['mystery_tool', {}]];
  for (const [tool, input] of cases) {
    const r = hook(pre(tool, input));
    assert.equal(r.status, 0, tool);
    assert.equal(r.stdout, '', tool);
  }
});

test('vibe guard: secret .env files are protected through file_path, and .env.example is not', () => {
  for (const tool of ['file_system.read_file', 'file_system.write_file', 'file_system.search_replace', 'read_file', 'write_file', 'edit']) {
    const bad = hook(pre(tool, { file_path: 'config/.env' }));
    assert.equal(bad.decision?.decision, 'deny', tool);
    assert.equal(hook(pre(tool, { file_path: 'config/.env.example' })).stdout, '', tool);
  }
});

test('vibe guard: only pre_tool events are judged', () => {
  for (const event of ['post_tool', 'post_agent', 'something_else']) {
    assert.equal(hook(pre('file_system.bash', { command: DIRECT }, { hook_event_name: event })).stdout, '', event);
  }
});

test('vibe guard: the destructive-command rules apply too', () => {
  const r = hook(pre('file_system.bash', { command: 'git reset --hard HEAD~1' }));
  assert.equal(r.decision?.decision, 'deny');
});

test('vibe guard: a payload it cannot read fails loudly (non-zero exit, nothing on stdout) so strict = true denies', () => {
  for (const raw of ['not json', '', '{"tool_name":']) {
    const r = hook(null, { raw });
    assert.notEqual(r.status, 0, JSON.stringify(raw));
    assert.equal(r.stdout, '', JSON.stringify(raw));
    assert.ok(r.stderr.trim().length > 0, 'a reason on stderr');
  }
});

test('vibe guard: a file tool may carry its path as file_path or path', () => {
  for (const tool of ['file_system.read_file', 'write_file', 'edit']) {
    assert.equal(hook(pre(tool, { path: 'cfg/.env' })).decision?.decision, 'deny', `${tool} path`);
    assert.equal(hook(pre(tool, { path: 'cfg/.env.example' })).stdout, '', `${tool} path example`);
  }
});

test('vibe guard: the full command line is judged, including an args array', () => {
  const r = hook(pre('process_start', { command: 'codex', args: ['exec', 'do it'] }));
  assert.equal(r.decision?.decision, 'deny');
  assert.equal(hook(pre('process_start', { command: 'git', args: ['status'] })).stdout, '');
});

test('vibe guard: a shell tool without a usable command string is denied, not passed', () => {
  for (const input of [{}, { command: 42 }, { command: '' }, { command: null }]) {
    const r = hook(pre('file_system.bash', input));
    assert.equal(r.status, 0, JSON.stringify(input));
    assert.equal(r.decision?.decision, 'deny', JSON.stringify(input));
    assert.match(r.decision.reason, /command/i);
  }
});

test('vibe guard: every path-carrying field of a file tool is judged, not just the first one present', () => {
  for (const input of [{ file_path: 'a.txt', path: 'cfg/.env' }, { file_path: 'cfg/.env', path: 'a.txt' }]) {
    assert.equal(hook(pre('file_system.read_file', input)).decision?.decision, 'deny', JSON.stringify(input));
  }
  assert.equal(hook(pre('read_file', { file_path: 'a.txt', path: 'b.txt' })).stdout, '');
});

test('vibe guard: a tool_input.args that is present but not an array of strings is denied, never silently dropped', () => {
  for (const args of ['status', ['exec', 5], { a: 1 }, [null]]) {
    const r = hook(pre('process_start', { command: 'git', args }));
    assert.equal(r.status, 0, JSON.stringify(args));
    assert.equal(r.decision?.decision, 'deny', JSON.stringify(args));
    assert.match(r.decision.reason, /args/i);
  }
  assert.equal(hook(pre('process_start', { command: 'git', args: [] })).stdout, '', 'an empty array is fine');
});

test('vibe guard: output is pure ASCII and one line, whatever the input contains', () => {
  const r = hook(pre('file_system.bash', { command: `${DIRECT} # café → x` }));
  assert.equal(r.decision?.decision, 'deny');
  assert.match(r.stdout, /^[\x20-\x7e]+$/);
});

test('vibe guard: argv elements keep their boundaries when checked directly', () => {
  for (const input of [
    { command: 'C:\\Program Files\\Tools\\codex.exe', args: ['exec', 'do it'] },
    { command: 'codex', args: ['exec', 'help me fix this bug'] },
    { command: 'codex', args: ['exec', 'Please say " --help " then proceed'] },
    { command: 'vibe', args: ['line 1\nline 2', '-p'] },
    { command: 'git', args: ['push', '--force'] },
    { command: 'bash', args: ['-c', 'rm -rf /'] },
  ]) {
    assert.equal(hook(pre('process_start', input)).decision?.decision, 'deny', JSON.stringify(input));
  }
  for (const input of [
    { command: 'git', args: ['commit', '-m', 'fix: help text; update'] },
    { command: 'git', args: ['commit', '-m', 'fix; rm -rf /'] },
    { command: 'C:\\Program Files\\Git\\bin\\git.exe', args: ['status'] },
    { command: 'env', args: ['FOO=1', 'git', 'status'] },
    { command: 'git', args: ['push', '--', 'origin', 'HEAD:main'] },
    { command: 'env', args: ['--block-signal=INT', 'git', 'status'] },
    { command: '/usr/bin/env', args: ['git', 'status'] },
  ]) {
    assert.equal(hook(pre('process_start', input)).stdout, '', JSON.stringify(input));
  }
});

test('vibe guard: env-wrapped and option-shadowed destructive argv is denied', () => {
  for (const input of [
    { command: 'env', args: ['-i', 'rm', '-rf', 'victim'] },
    { command: 'env', args: ['--ignore-environment', 'rm', '-r', 'ordinary-dir'] },
    { command: 'env', args: ['-u', 'FOO', 'rm', '-r', 'ordinary-dir'] },
    { command: 'env', args: ['-S', 'rm -rf victim', 'x'] },
    { command: 'env', args: ['--split-string=rm -rf victim', 'x'] },
    { command: 'rm', args: ['-r', 'ordinary-dir'] },
    { command: 'rm', args: ['-rf', 'ordinary-dir'] },
    { command: 'git', args: ['push', '--', 'origin', '+HEAD:main'] },
    { command: 'env', args: ['--mystery-option', 'rm', '-rf', 'victim'] },
    { command: 'env', args: ['--block-signal', 'git', 'reset', '--hard', 'HEAD'] },
    { command: 'env', args: ['-S', 'rm', '-rf', 'victim'] },
    { command: 'env', args: ['--split-string=rm', '-rf', 'victim', 'x'] },
    { command: '/usr/bin/env', args: ['rm', '-rf', 'victim'] },
    { command: 'C:\\Program Files\\env.exe', args: ['rm', '-rf', 'victim'] },
    // GNU env re-reads the split words as its own arguments, options included
    { command: 'env', args: ['-S', '-i git reset --hard HEAD'] },
    { command: 'env', args: ['--split-string=-u FOO rm -rf victim'] },
    { command: 'env', args: ['-S', '-S rm -rf victim'] },
    // escapes, variables and comments GNU env expands but the guard cannot: refused
    { command: 'env', args: ['-S', 'rm\\_-rf\\_victim'] },
    { command: 'env', args: ['-S', '${X}rm -rf victim'] },
    { command: 'env', args: ['--split-string=codex\\_exec\\_hi'] },
    { command: 'env', args: ['-S', 'node #comment'] },
  ]) {
    assert.equal(hook(pre('process_start', input)).decision?.decision, 'deny', JSON.stringify(input));
  }
});

test('vibe guard: env -S with harmless split words is still allowed', () => {
  for (const input of [
    { command: 'env', args: ['-S', 'node --version'] },
    { command: 'env', args: ['-S', '-i node --version'] },
  ]) {
    assert.equal(hook(pre('process_start', input)).stdout, '', JSON.stringify(input));
  }
});

test('vibe guard: a leading-dash pathspec after -- is still checked for dirty checkout', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-vibe-checkout-'));
  const repo = path.join(base, 'repo');
  fs.mkdirSync(repo);
  const g = (...a) => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8', windowsHide: true });
  g('init', '-q');
  g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, '-draft.txt'), 'one\n');
  g('add', '--', '-draft.txt');
  g('commit', '-q', '-m', 'init');
  fs.writeFileSync(path.join(repo, '-draft.txt'), 'two\n');
  const denied = hook(pre('process_start', { command: 'git', args: ['checkout', '--', '-draft.txt'] }, { cwd: repo }));
  assert.equal(denied.decision?.decision, 'deny', 'a leading-dash pathspec is a pathspec after --');
  fs.rmSync(base, { recursive: true, force: true });
});
