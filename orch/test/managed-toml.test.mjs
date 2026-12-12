// A managed block inside a TOML file that the owner also edits (Vibe's .vibe/config.toml and .vibe/hooks.toml).
// adopt owns ONLY the text between the two marker lines; every other byte of the file is preserved exactly.
// planManagedToml() is pure: it takes the current file text (or null when the file does not exist) and returns the plan.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { BEGIN, END, blockText, planManagedToml } from '../src/managed-toml.mjs';

const BODY = '[[hooks]]\nname = "orch-guard"\ntype = "pre_tool"';
const OTHER = '[[hooks]]\nname = "mine"\ntype = "post_tool"';
const sha = (s) => crypto.createHash('sha256').update(s.replace(/\r\n/g, '\n')).digest('hex');
const block = (body = BODY) => `${BEGIN}\n${body}\n${END}\n`;

test('managed toml: the block text is the two markers around the body, LF, one trailing newline', () => {
  assert.equal(blockText(BODY), block());
  assert.equal(blockText(`${BODY}\n\n`), block(), 'trailing blank lines of the body are dropped');
  assert.match(BEGIN, /^# /);
  assert.match(END, /^# /);
  assert.notEqual(BEGIN, END);
});

test('managed toml: a missing file is created with just the block; its sha is the sha of the LF block text', () => {
  const r = planManagedToml(null, BODY);
  assert.equal(r.action, 'create');
  assert.equal(r.content, block());
  assert.equal(r.sha, sha(block()));
});

test('managed toml: owner content is preserved byte for byte and the block is appended after a blank line', () => {
  const owner = `${OTHER}\n`;
  const r = planManagedToml(owner, BODY);
  assert.equal(r.action, 'update');
  assert.equal(r.content, `${owner}\n${block()}`);
  assert.ok(r.content.startsWith(owner));
  const noNewline = planManagedToml(OTHER, BODY);
  assert.equal(noNewline.content, `${OTHER}\n\n${block()}`, 'a final newline is added before the blank line');
  const empty = planManagedToml('', BODY);
  assert.equal(empty.action, 'update');
  assert.equal(empty.content, block(), 'an empty file gets only the block');
});

test('managed toml: a BOM is kept and CRLF files get a CRLF block', () => {
  const owner = `\uFEFF${OTHER.replace(/\n/g, '\r\n')}\r\n`;
  const r = planManagedToml(owner, BODY);
  assert.ok(r.content.startsWith(owner));
  assert.ok(r.content.endsWith(block().replace(/\n/g, '\r\n')));
  assert.ok(!/(^|[^\r])\n/.test(r.content.slice(1)), 'no bare LF in a CRLF file');
  assert.equal(r.sha, sha(block()), 'the sha is always over the LF form');
  assert.equal(planManagedToml(r.content, BODY).action, 'unchanged', 'the CRLF block is recognised as current');
});

test('managed toml: an identical block is unchanged and the file is left alone', () => {
  const file = `${OTHER}\n\n${block()}`;
  const r = planManagedToml(file, BODY);
  assert.equal(r.action, 'unchanged');
  assert.equal(r.content, undefined);
  assert.equal(r.sha, sha(block()));
});

test('managed toml: a block that is behind the desired one is stale without --update, replaced with it', () => {
  const old = block('[[hooks]]\nname = "orch-guard"\ntype = "pre_tool"\nmatch = "bash"');
  const file = `${OTHER}\n\n${old}\n# owner footer\n`;
  const recordedSha = sha(old);
  const stale = planManagedToml(file, BODY, { recordedSha });
  assert.equal(stale.action, 'stale');
  assert.equal(stale.content, undefined);
  const upd = planManagedToml(file, BODY, { recordedSha, update: true });
  assert.equal(upd.action, 'update');
  assert.equal(upd.content, `${OTHER}\n\n${block()}\n# owner footer\n`, 'only the block changed; text before and after it is untouched');
  assert.equal(upd.sha, sha(block()));
});

test('managed toml: a block the owner edited, or one adopt has no record of, is a conflict and is never replaced', () => {
  const edited = block(`${BODY}\n# I changed this`);
  assert.equal(planManagedToml(edited, BODY, { recordedSha: sha(block('something else')), update: true }).action, 'conflict');
  assert.equal(planManagedToml(edited, BODY, { update: true }).action, 'conflict', 'no recorded sha: adopt did not write it');
  assert.equal(planManagedToml(edited, BODY, { recordedSha: sha(edited), update: true }).action, 'update', 'recorded and unmodified is fine');
});

test('managed toml: broken or ambiguous markers are refused, never repaired', () => {
  for (const file of [
    `${BEGIN}\n${BODY}\n`,
    `${BODY}\n${END}\n`,
    `${END}\n${BODY}\n${BEGIN}\n`,
    `${block()}\n${block()}`,
    `${BEGIN}\n${BEGIN}\n${BODY}\n${END}\n`,
  ]) {
    const r = planManagedToml(file, BODY);
    assert.equal(r.action, 'refused', JSON.stringify(file));
    assert.equal(r.content, undefined);
    assert.match(r.detail, /marker/i);
  }
});

test('managed toml: marker lines are matched as whole lines only, and a body containing a marker line is rejected', () => {
  const quoted = `note = "${BEGIN}"\n`;
  assert.equal(planManagedToml(quoted, BODY).action, 'update', 'a marker inside a string value is not a marker');
  assert.throws(() => planManagedToml(null, `${BODY}\n${END}`), /marker/i);
  assert.throws(() => blockText(`${BEGIN}\nx`), /marker/i);
});

test('managed toml: a block whose END line is the last line of the file with no final line break is still recognised', () => {
  const noNl = (s) => s.replace(/\r?\n$/, '');
  const lfFile = `${OTHER}\n\n${noNl(block())}`;
  assert.equal(planManagedToml(lfFile, BODY).action, 'unchanged', 'identical block, final newline stripped by an editor');
  const crlf = `${OTHER}\n\n${block()}`.replace(/\n/g, '\r\n');
  assert.equal(planManagedToml(noNl(crlf), BODY).action, 'unchanged', 'the same with CRLF');
  const old = block('[[hooks]]\nname = "orch-guard"\ntype = "pre_tool"\nmatch = "bash"');
  const stale = `${OTHER}\n\n${noNl(old)}`;
  const upd = planManagedToml(stale, BODY, { recordedSha: sha(old), update: true });
  assert.equal(upd.action, 'update');
  assert.equal(upd.content, `${OTHER}\n\n${noNl(block())}`, 'the file still ends without a final line break: nothing after END is touched');
  assert.equal(planManagedToml(stale, BODY, { recordedSha: sha(old) }).action, 'stale');
  assert.equal(planManagedToml(noNl(block(`${BODY}\n# edited`)), BODY, { recordedSha: sha(old), update: true }).action, 'conflict');
});

test('managed toml: marker text inside an owner string or comment never confuses a later run', () => {
  for (const owner of [`note = "${BEGIN}"\n`, `${BEGIN} trailing text\n`, `x = 1 # ${END}\n`]) {
    const first = planManagedToml(owner, BODY);
    assert.equal(first.action, 'update', JSON.stringify(owner));
    assert.ok(first.content.startsWith(owner));
    const again = planManagedToml(first.content, BODY, { recordedSha: first.sha });
    assert.equal(again.action, 'unchanged', `second run: ${JSON.stringify(owner)}`);
    const old = block('[[hooks]]\nname = "orch-guard"\ntype = "pre_tool"\nmatch = "bash"');
    const stale = planManagedToml(`${owner}\n${old}`, BODY, { recordedSha: sha(old), update: true });
    assert.equal(stale.action, 'update', `stale: ${JSON.stringify(owner)}`);
    assert.equal(stale.content, `${owner}\n${block()}`);
  }
});

test('managed toml: a BOM in front of the first line never hides a marker and is kept', () => {
  assert.equal(planManagedToml(`\ufeff${block()}`, BODY).action, 'unchanged');
  const old = block('[[hooks]]\nname = "orch-guard"\ntype = "pre_tool"\nmatch = "bash"');
  const upd = planManagedToml(`\ufeff${old}`, BODY, { recordedSha: sha(old), update: true });
  assert.equal(upd.action, 'update');
  assert.equal(upd.content, `\ufeff${block()}`);
});

test('managed toml: every plan detail is plain ASCII', () => {
  const old = block('[[hooks]]\nname = "x"');
  const plans = [
    planManagedToml(null, BODY), planManagedToml('', BODY), planManagedToml(`${OTHER}\n`, BODY), planManagedToml(block(), BODY),
    planManagedToml(old, BODY, { recordedSha: sha(old) }), planManagedToml(old, BODY, { recordedSha: sha(old), update: true }),
    planManagedToml(old, BODY), planManagedToml(`${BEGIN}\n`, BODY),
  ];
  for (const p of plans) assert.match(p.detail, /^[\x20-\x7e]+$/, p.action);
});

test('managed toml: trailing whitespace on marker lines never causes duplicate append', () => {
  const spaced = `${BEGIN}   \n${BODY}\n${END}\t \n`;
  assert.equal(planManagedToml(spaced, BODY).action, 'unchanged');
  const stale = planManagedToml(spaced, `${BODY}\nextra = 1`, { recordedSha: sha(block()), update: true });
  assert.equal(stale.action, 'update');
  assert.equal(stale.content.split(BEGIN).length - 1, 1);
});

test('managed toml: refuses append when owner file declares incompatible array or table key', () => {
  const conflict = 'mcp_servers = []\n';
  const plan = planManagedToml(conflict, '[[mcp_servers]]\nname = "orch"\n');
  assert.equal(plan.action, 'refused');
  assert.match(plan.detail, /mcp_servers/i);
  const tblConflict = '[mcp_servers]\nfoo = 1\n';
  assert.equal(planManagedToml(tblConflict, '[[mcp_servers]]\nname = "orch"\n').action, 'refused');
  // Existing [[mcp_servers]] entry still appends cleanly
  assert.equal(planManagedToml('[[mcp_servers]]\nname = "other"\n', '[[mcp_servers]]\nname = "orch"\n').action, 'update');
});

test('managed toml: a dotted managed [[a.b]] block conflicts with the owner declaration of a', () => {
  const body = '[[mcp_servers.orch]]\nname = "orch"\n';
  assert.equal(planManagedToml('mcp_servers = []\n', body).action, 'refused');
  assert.equal(planManagedToml('[mcp_servers]\nfoo = 1\n', body).action, 'refused');
  assert.equal(planManagedToml('name = "x"\n', body).action, 'update');
});

test('managed toml: multiline string content is never treated as a declaration', () => {
  const body = '[[mcp_servers]]\nname = "orch"\n';
  const inString = 'description = """\nsample\n[mcp_servers]\nmcp_servers = 1\n"""\n';
  assert.equal(planManagedToml(inString, body).action, 'update');
  const oneLine = 'description = """has [mcp_servers] inside"""\n';
  assert.equal(planManagedToml(oneLine, body).action, 'update');
});

test('managed toml: quoted, dotted and sub-table declarations of the root are refused; compatible ones append', () => {
  const body = '[[mcp_servers]]\nname = "orch"\n';
  for (const owner of ['["mcp_servers"]\nx = 1\n', "['mcp_servers']\nx = 1\n", 'mcp_servers.x = 1\n', '"mcp_servers".x = 1\n', '[mcp_servers.foo]\nx = 1\n', '[[mcp_servers.x]]\na = 1\n']) {
    assert.equal(planManagedToml(owner, body, { update: true }).action, 'refused', owner);
  }
  // an existing array of the same root, or the same name nested under another table
  assert.equal(planManagedToml('[[mcp_servers]]\nname = "x"\n', body).action, 'update');
  assert.equal(planManagedToml('[a]\nmcp_servers = 1\n', body).action, 'update');
  // a quoted key with spaces opens a multiline string like a bare key does
  assert.equal(planManagedToml('"my key" = """\n[mcp_servers]\n"""\n', body).action, 'update');
});

test('managed toml: a copy of the block inside an owner string is not taken as installed or replaced', () => {
  const body = '[[mcp_servers]]\nname = "orch"\n';
  const owner = `description = """\n${blockText(body)}"""\n`;
  const plan = planManagedToml(owner, body, { update: true });
  assert.equal(plan.action, 'update', 'the block is appended, not reported unchanged');
  assert.ok(plan.content.startsWith(owner), 'the owner string is left exactly as it was');
  // marker-looking lines only inside a string do not count as markers either
  assert.equal(planManagedToml(`notes = '''\n${BEGIN}\n'''\n`, body).action, 'update');
});
