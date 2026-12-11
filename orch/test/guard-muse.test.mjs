// Muse Code runs the same hooks/guard.mjs as Claude Code and Codex: its PreToolUse deny contract is the same
// hookSpecificOutput.permissionDecision JSON. Muse names its built-in tools in lowercase (`bash`, `powershell`,
// `read_file`, `edit_file`, `write_file`), and its file tools may carry the path as `file_path` or `path`;
// the guard must judge them exactly as it judges Claude Code's `Bash`, `PowerShell`, `Read`, `Edit`, `Write`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { KIT } from './helpers.mjs';

const GUARD = path.resolve(KIT, '..', 'hooks', 'guard.mjs');

function hook(input) {
  const r = spawnSync(process.execPath, [GUARD], { input: JSON.stringify(input), encoding: 'utf8', cwd: KIT, windowsHide: true, timeout: 30000 });
  const out = (r.stdout || '').trim();
  return { status: r.status, stdout: out, decision: out ? JSON.parse(out) : null };
}
const pre = (tool_name, tool_input) => ({ hook_event_name: 'PreToolUse', session_id: 's', cwd: KIT, tool_name, tool_input, tool_use_id: 'u1' });
const denied = (r) => r.decision?.hookSpecificOutput?.permissionDecision === 'deny';

test('muse guard: a direct worker launch is denied under the lowercase shell tool names', () => {
  for (const tool of ['bash', 'powershell', 'Bash', 'PowerShell', 'BASH']) {
    const r = hook(pre(tool, { command: 'codex exec "do it"' }));
    assert.equal(r.status, 0, tool);
    assert.ok(denied(r), tool);
  }
});

test('muse guard: an ordinary command passes under every shell tool name', () => {
  for (const tool of ['bash', 'powershell']) assert.equal(hook(pre(tool, { command: 'git status' })).stdout, '', tool);
});

test('muse guard: .env files are protected through file_path or path, and .env.example is not', () => {
  for (const tool of ['read_file', 'edit_file', 'write_file', 'Read']) {
    for (const key of ['file_path', 'path']) {
      assert.ok(denied(hook(pre(tool, { [key]: 'app/.env' }))), `${tool} ${key}`);
      assert.equal(hook(pre(tool, { [key]: 'app/.env.example' })).stdout, '', `${tool} ${key} example`);
    }
  }
});

test('muse guard: every path-carrying field is judged, not just the first one present', () => {
  for (const input of [{ file_path: 'a.txt', path: 'app/.env' }, { path: 'a.txt', file_path: 'app/.env' }, { file_path: 'a.txt', notebook_path: 'app/.env' }]) {
    assert.ok(denied(hook(pre('read_file', input))), JSON.stringify(input));
  }
  assert.equal(hook(pre('read_file', { file_path: 'a.txt', path: 'b.txt' })).stdout, '');
});

test('muse guard: tools that are not shell or file tools are not judged', () => {
  for (const tool of ['search', 'mcp__orch__run', 'apply_patch', 'bash_input']) assert.equal(hook(pre(tool, { command: 'codex exec x' })).stdout, '', tool);
});

test('muse guard: the Claude Code tool names still work exactly as before', () => {
  assert.ok(denied(hook(pre('Bash', { command: 'codex exec "x"' }))));
  assert.ok(denied(hook(pre('Edit', { file_path: '.env' }))));
  assert.equal(hook(pre('Bash', { command: 'git status' })).stdout, '');
});
