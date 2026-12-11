// `orch adopt --harness vibe|muse` installs the guard and (for Vibe) the orch MCP entry, so a Vibe or Muse session
// can act as an orchestrator in the adopted repository.
//   vibe  .vibe/config.toml  managed block: [[mcp_servers]] orch (node <kit>/orch/bin/orch.mjs mcp)
//         .vibe/hooks.toml   managed block: [[hooks]] pre_tool guard -> node "<kit>/hooks/guard-vibe.mjs", strict = true
//   muse  .muse/hooks.json   PreToolUse guard -> node "<kit>/hooks/guard.mjs" (JSON merge, like .claude/settings.json)
// Status stays `configured-unqualified`: only a live controller trial can show the CLI really loads and obeys the hook.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { cmdAdopt } from '../src/adopt.mjs';
import { BEGIN, END } from '../src/managed-toml.mjs';
import { makeCase } from './helpers.mjs';
import { makeRepo } from './wf-helpers.mjs';

const read = (f) => fs.readFileSync(f, 'utf8');
const json = (f) => JSON.parse(read(f));
const sha = (s) => crypto.createHash('sha256').update(s.replace(/\r\n/g, '\n')).digest('hex');
function fixture(t, name) {
  const c = makeCase('vibemuse-' + name);
  t.after(() => c.cleanup());
  const repo = path.join(c.base, 'repo');
  makeRepo(repo, { 'README.md': 'Example\n' });
  const p = (rel) => path.join(repo, rel);
  return { ...c, repo, p, adopt: (args = {}) => cmdAdopt({ repo, harness: ['vibe'], json: true, ...args }, { log() {} }) };
}
function snapshot(dir) {
  const out = {};
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === '.git') continue;
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else out[path.relative(dir, f).split(path.sep).join('/')] = crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
    }
  })(dir);
  return out;
}
/** The managed block (BEGIN line through END line, LF) inside a file's text. */
function blockOf(text) {
  const lf = text.replace(/\r\n/g, '\n');
  const i = lf.indexOf(BEGIN);
  const j = lf.indexOf(END, i);
  return lf.slice(i, j + END.length) + '\n';
}

test('vibe adopt: installs the orch MCP entry and the strict guard hook as managed blocks, nothing for other harnesses', async (t) => {
  const f = fixture(t, 'fresh');
  const r = await f.adopt();
  assert.equal(r.exitCode, 0);
  const cfg = read(f.p('.vibe/config.toml'));
  const hooks = read(f.p('.vibe/hooks.toml'));
  assert.ok(cfg.startsWith(BEGIN) && cfg.includes(END));
  for (const needle of ['[[mcp_servers]]', 'name = "orch"', 'transport = "stdio"', 'command = "node"', 'startup_timeout_sec = 30', 'tool_timeout_sec = 120']) assert.ok(cfg.includes(needle), needle);
  assert.match(cfg, /args = \['[^']*orch\.mjs', 'mcp'\]/);
  for (const needle of ['[[hooks]]', 'name = "orch-guard"', 'type = "pre_tool"', 'match = "*"', 'strict = true']) assert.ok(hooks.includes(needle), needle);
  assert.match(hooks, /command = 'node "[^"']*hooks\/guard-vibe\.mjs"'/);
  assert.ok(!/\\/.test(cfg + hooks), 'paths use forward slashes');
  for (const rel of ['.mcp.json', '.claude/settings.json', '.codex/hooks.json', '.muse']) assert.equal(fs.existsSync(f.p(rel)), false, rel);
  const man = json(f.p('.orch-adopt.json'));
  assert.deepEqual(Object.keys(man.toml_blocks).sort(), ['.vibe/config.toml', '.vibe/hooks.toml']);
  assert.equal(man.toml_blocks['.vibe/config.toml'], sha(blockOf(cfg)));
  assert.equal(man.toml_blocks['.vibe/hooks.toml'], sha(blockOf(hooks)));
  assert.equal(r.readiness[0].hooks, 'configured-unqualified');
  assert.equal(r.readiness[0].mcp, 'configured-unqualified');
});

test('vibe adopt: owner bytes are preserved, a repeat run writes nothing, a dry run writes nothing', async (t) => {
  const f = fixture(t, 'owner');
  fs.mkdirSync(f.p('.vibe'));
  const ownerCfg = '﻿theme = "dark"\r\n';
  const ownerHooks = '[[hooks]]\nname = "mine"\ntype = "post_tool"\ncommand = "echo done"\n';
  fs.writeFileSync(f.p('.vibe/config.toml'), ownerCfg);
  fs.writeFileSync(f.p('.vibe/hooks.toml'), ownerHooks);
  const before = snapshot(f.repo);
  const dry = await f.adopt({ 'dry-run': true });
  assert.equal(dry.exitCode, 0);
  assert.deepEqual(snapshot(f.repo), before);
  for (const rel of ['.vibe/config.toml', '.vibe/hooks.toml']) assert.equal(dry.items.find((i) => i.path === rel).action, 'update', rel);
  assert.equal((await f.adopt()).exitCode, 0);
  assert.ok(read(f.p('.vibe/config.toml')).startsWith(ownerCfg), 'BOM and CRLF owner text kept');
  assert.ok(read(f.p('.vibe/hooks.toml')).startsWith(ownerHooks));
  const after = snapshot(f.repo);
  assert.equal((await f.adopt()).written.length, 0);
  assert.deepEqual(snapshot(f.repo), after);
});

test('vibe adopt: a block the owner edited is a conflict and nothing at all is written', async (t) => {
  const f = fixture(t, 'conflict');
  assert.equal((await f.adopt()).exitCode, 0);
  const file = f.p('.vibe/hooks.toml');
  fs.writeFileSync(file, read(file).replace('strict = true', 'strict = false'));
  const before = snapshot(f.repo);
  const r = await f.adopt();
  assert.notEqual(r.exitCode, 0);
  assert.equal(r.items.find((i) => i.path === '.vibe/hooks.toml').action, 'conflict');
  assert.deepEqual(snapshot(f.repo), before);
});

test('vibe adopt: damaged markers are refused and nothing at all is written', async (t) => {
  const f = fixture(t, 'refused');
  fs.mkdirSync(f.p('.vibe'));
  fs.writeFileSync(f.p('.vibe/hooks.toml'), `${BEGIN}\n[[hooks]]\nname = "x"\n`);
  const before = snapshot(f.repo);
  const r = await f.adopt();
  assert.notEqual(r.exitCode, 0);
  assert.equal(r.items.find((i) => i.path === '.vibe/hooks.toml').action, 'refused');
  assert.deepEqual(snapshot(f.repo), before, 'no other file was written either');
});

test('vibe adopt: a block adopt wrote but that is now behind is stale, and --update replaces only that block', async (t) => {
  const f = fixture(t, 'stale');
  assert.equal((await f.adopt()).exitCode, 0);
  const good = read(f.p('.vibe/config.toml'));
  const old = good.replace('startup_timeout_sec = 30', 'startup_timeout_sec = 10');
  fs.writeFileSync(f.p('.vibe/config.toml'), old);
  const manFile = f.p('.orch-adopt.json');
  const man = json(manFile);
  man.toml_blocks['.vibe/config.toml'] = sha(blockOf(old));
  fs.writeFileSync(manFile, JSON.stringify(man, null, 2) + '\n');
  const before = snapshot(f.repo);
  const stale = await f.adopt();
  assert.equal(stale.items.find((i) => i.path === '.vibe/config.toml').action, 'stale');
  assert.deepEqual(snapshot(f.repo), before);
  assert.equal((await f.adopt({ update: true })).exitCode, 0);
  assert.equal(read(f.p('.vibe/config.toml')), good);
});

test('muse adopt: installs the guard hook in .muse/hooks.json for the lower-case Muse tool names', async (t) => {
  const f = fixture(t, 'muse');
  const r = await f.adopt({ harness: ['muse'] });
  assert.equal(r.exitCode, 0);
  const doc = json(f.p('.muse/hooks.json'));
  assert.equal(doc.schema_version, 1);
  assert.equal(doc.hooks.PreToolUse.length, 1);
  const group = doc.hooks.PreToolUse[0];
  assert.equal(group.matcher, 'bash|powershell|read_file|edit_file|write_file');
  assert.equal(group.hooks.length, 1);
  assert.equal(group.hooks[0].type, 'command');
  assert.match(group.hooks[0].command, /^node "[^"]*hooks\/guard\.mjs"$/);
  assert.equal(group.hooks[0].timeout, 20);
  assert.equal(r.readiness[0].hooks, 'configured-unqualified');
  assert.ok(json(f.p('.mcp.json')).mcpServers.orch, 'the existing Muse MCP wiring is still installed');
  assert.equal(fs.existsSync(f.p('.vibe')), false);
  const after = snapshot(f.repo);
  assert.equal((await f.adopt({ harness: ['muse'] })).written.length, 0);
  assert.deepEqual(snapshot(f.repo), after);
});

test('muse adopt: owner hooks are preserved and an unreadable hooks file is refused', async (t) => {
  const f = fixture(t, 'muse-owner');
  fs.mkdirSync(f.p('.muse'));
  const owner = { schema_version: 1, hooks: { PreToolUse: [{ matcher: 'bash', hooks: [{ type: 'command', command: 'owner-check' }] }], PostToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'owner-log' }] }] } };
  fs.writeFileSync(f.p('.muse/hooks.json'), JSON.stringify(owner, null, 2) + '\n');
  assert.equal((await f.adopt({ harness: ['muse'] })).exitCode, 0);
  const doc = json(f.p('.muse/hooks.json'));
  assert.deepEqual(doc.hooks.PreToolUse[0], owner.hooks.PreToolUse[0]);
  assert.deepEqual(doc.hooks.PostToolUse, owner.hooks.PostToolUse);
  assert.equal(doc.hooks.PreToolUse.length, 2);

  const g = fixture(t, 'muse-broken');
  fs.mkdirSync(g.p('.muse'));
  fs.writeFileSync(g.p('.muse/hooks.json'), '{ not json');
  const before = snapshot(g.repo);
  const r = await g.adopt({ harness: ['muse'] });
  assert.notEqual(r.exitCode, 0);
  assert.equal(r.items.find((i) => i.path === '.muse/hooks.json').action, 'refused');
  assert.deepEqual(snapshot(g.repo), before);
});

test('copilot adopt: no Vibe or Muse files, hooks stay not-installed', async (t) => {
  const f = fixture(t, 'copilot');
  const r = await f.adopt({ harness: ['copilot'] });
  assert.equal(r.exitCode, 0);
  for (const rel of ['.vibe', '.muse']) assert.equal(fs.existsSync(f.p(rel)), false, rel);
  assert.equal(r.readiness[0].hooks, 'not-installed');
});

test('vibe adopt: the orch Vibe worker merges its model into .vibe/config.toml without disturbing the managed block', async (t) => {
  const { mergeVibeConfig } = await import('../src/adapters/vibe.mjs');
  const decl = { alias: 'my-alias', name: 'my-model', provider: 'mistral' };
  const f = fixture(t, 'worker-merge');
  assert.equal((await f.adopt()).exitCode, 0);
  const adopted = read(f.p('.vibe/config.toml'));
  const merged = mergeVibeConfig(adopted, decl);
  assert.ok(merged.includes(blockOf(adopted).replace(/\n$/, '')), 'the managed block is byte-identical inside the merged file');
  assert.match(merged, /alias = "my-alias"/);
  assert.equal(mergeVibeConfig(merged, decl), merged, 'merging twice changes nothing');
  fs.writeFileSync(f.p('.vibe/config.toml'), merged);
  const again = await f.adopt();
  assert.equal(again.items.find((i) => i.path === '.vibe/config.toml').action, 'unchanged', 'a later adopt still sees its own block as current');
  assert.equal(again.exitCode, 0);
  // owner top-level keys before the block, and an owner table after it, keep working too
  const owner = `theme = "dark"\n\n${adopted}\n[tools.bash]\npermission = "ask"\n`;
  const m2 = mergeVibeConfig(owner, decl);
  assert.ok(m2.includes('theme = "dark"') && m2.includes('[tools.bash]\npermission = "ask"'));
  assert.ok(m2.includes(blockOf(adopted).replace(/\n$/, '')));
});

test('vibe adopt: the block bodies come from a pure function of the two kit paths', async () => {
  const { vibeBlocks } = await import('../src/adopt.mjs');
  const blocks = vibeBlocks('C:/kit/orch/bin/orch.mjs', 'C:/kit/hooks/guard-vibe.mjs');
  assert.deepEqual(blocks.map(([rel]) => rel), ['.vibe/config.toml', '.vibe/hooks.toml']);
  assert.equal(blocks[0][1], ['[[mcp_servers]]', 'name = "orch"', 'transport = "stdio"', 'command = "node"', "args = ['C:/kit/orch/bin/orch.mjs', 'mcp']", 'startup_timeout_sec = 30', 'tool_timeout_sec = 120'].join('\n'));
  assert.equal(blocks[1][1], ['[[hooks]]', 'name = "orch-guard"', 'type = "pre_tool"', 'match = "*"', 'strict = true', 'timeout = 20', `command = 'node "C:/kit/hooks/guard-vibe.mjs"'`].join('\n'));
});

test('vibe adopt: a kit path that cannot be written into a TOML literal string is refused, never written', async () => {
  const { vibeBlocks } = await import('../src/adopt.mjs');
  for (const bad of ["C:/it's/x.mjs", 'C:/a\nb/x.mjs', 'C:/a\rb/x.mjs']) {
    assert.throws(() => vibeBlocks(bad, 'C:/k/guard-vibe.mjs'), /single quote|line break/i, JSON.stringify(bad));
    assert.throws(() => vibeBlocks('C:/k/orch.mjs', bad), /single quote|line break/i, JSON.stringify(bad));
  }
  assert.doesNotThrow(() => vibeBlocks('C:/Program Files/kit/orch.mjs', 'C:/Program Files/kit/guard-vibe.mjs'), 'spaces are fine');
});

test('vibe adopt: a [[models]] section before the managed block survives the worker merge, same alias or not', async (t) => {
  const { mergeVibeConfig } = await import('../src/adapters/vibe.mjs');
  for (const decl of [{ alias: 'a', name: 'm', provider: 'mistral' }, { alias: 'other', name: 'other-model', provider: 'mistral' }]) {
    const f = fixture(t, `models-first-${decl.alias}`);
    fs.mkdirSync(f.p('.vibe'));
    fs.writeFileSync(f.p('.vibe/config.toml'), '[[models]]\nname = "m"\nprovider = "mistral"\nalias = "a"\n');
    assert.equal((await f.adopt()).exitCode, 0);
    const adopted = read(f.p('.vibe/config.toml'));
    const merged = mergeVibeConfig(adopted, decl);
    assert.ok(merged.includes(blockOf(adopted).replace(/\n$/, '')), `block intact (${decl.alias})`);
    assert.ok(merged.indexOf(BEGIN) < merged.indexOf(END));
    fs.writeFileSync(f.p('.vibe/config.toml'), merged);
    const again = await f.adopt();
    assert.equal(again.items.find((i) => i.path === '.vibe/config.toml').action, 'unchanged', `re-adopt (${decl.alias})`);
  }
});

test('vibe adopt: a stale hook block reads stale-unqualified in the readiness, and the items carry no internal fields', async (t) => {
  const f = fixture(t, 'stale-readiness');
  const first = await f.adopt();
  assert.ok(first.items.every((i) => !('tomlRecord' in i) && !('record' in i)), 'no internal manifest fields in the items');
  const file = f.p('.vibe/hooks.toml');
  const old = read(file).replace('timeout = 20', 'timeout = 10');
  fs.writeFileSync(file, old);
  const manFile = f.p('.orch-adopt.json');
  const man = json(manFile);
  man.toml_blocks['.vibe/hooks.toml'] = sha(blockOf(old));
  fs.writeFileSync(manFile, JSON.stringify(man, null, 2) + '\n');
  const stale = await f.adopt();
  assert.equal(stale.items.find((i) => i.path === '.vibe/hooks.toml').action, 'stale');
  assert.equal(stale.readiness[0].hooks, 'stale-unqualified');
  const { hooksPathFor } = await import('../src/adopt.mjs');
  assert.deepEqual(['claude', 'codex', 'vibe', 'muse', 'copilot', 'opencode'].map(hooksPathFor), ['.claude/settings.json', '.codex/hooks.json', '.vibe/hooks.toml', '.muse/hooks.json', null, null]);
});

test('vibe adopt: kit paths with shell-significant or control characters are refused for the guard command', async () => {
  const { vibeBlocks } = await import('../src/adopt.mjs');
  for (const bad of ['/tmp/a"b/g.mjs', '/tmp/$HOME/g.mjs', '/tmp/`x`/g.mjs', 'C:/%TEMP%/g.mjs', '/tmp/a\u0001b/g.mjs']) {
    assert.throws(() => vibeBlocks('C:/k/orch.mjs', bad), /guard|character/i, JSON.stringify(bad));
  }
  assert.throws(() => vibeBlocks('/tmp/a\u0001b/orch.mjs', 'C:/k/g.mjs'), /character/i, 'control character in the orch path');
  assert.doesNotThrow(() => vibeBlocks('/tmp/a"b$c/orch.mjs', 'C:/k/g.mjs'), 'the orch path sits in a TOML literal, not in a shell command');
});

test('vibe adopt: the [[models]] scan stops at a BEGIN marker line even when it carries trailing whitespace or BOM', async () => {
  const { mergeVibeConfig } = await import('../src/adapters/vibe.mjs');
  for (const prefix of ['', '\uFEFF']) {
    const text = `${prefix}[[models]]\nname = "m"\nprovider = "mistral"\nalias = "a"\n\n${prefix}${BEGIN}  \n[[mcp_servers]]\nname = "orch"\n${END}\n`;
    const merged = mergeVibeConfig(text, { alias: 'a', name: 'm', provider: 'mistral' });
    assert.ok(merged.includes(`${BEGIN}  \n[[mcp_servers]]\nname = "orch"\n${END}`), `marker intact (${JSON.stringify(prefix)})`);
    assert.ok(merged.indexOf(BEGIN) < merged.indexOf(END));
  }
});

test('muse adopt: shell-significant or control characters in guard path are refused', async () => {
  const { museGuardProblem } = await import('../src/adopt.mjs');
  for (const bad of ['/tmp/$HOME-kit/hooks/guard.mjs', '/tmp/a"b/guard.mjs', 'C:/%TEMP%/guard.mjs']) {
    assert.ok(typeof museGuardProblem(bad) === 'string', bad);
  }
  assert.equal(museGuardProblem('C:/Program Files/kit/hooks/guard.mjs'), null);
});
