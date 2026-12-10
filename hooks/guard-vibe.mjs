#!/usr/bin/env node
// PreToolUse guard hook for the Mistral Vibe CLI.
//
// Input (stdin): {"hook_event_name":"pre_tool","tool_name":"file_system.bash",
//   "tool_input":{...},"cwd":"..."}.
// pass: exit 0 and empty stdout. deny: exit 0 and stdout exactly one JSON object
//   {"decision":"deny","reason":"<text>"}. An unreadable payload fails loudly (non-zero
//   exit, reason on stderr, nothing on stdout) so `strict = true` in hooks.toml denies it.
// Sources: Vibe 2.26.0 shipped hook docs. Rules are reused from rules.mjs, not copied.
import { checkCommand, checkPath } from './rules.mjs';

const SHELL_TOOLS = new Set(['bash', 'git_bash', 'powershell', 'process_start']);
const FILE_TOOLS = new Set(['read_file', 'write_file', 'search_replace', 'edit']);
const NEEDS_QUOTES = /[\s'"`;|&(){}<>`$]/;

function shellToken(s) {
  return s && !NEEDS_QUOTES.test(s) ? s : '"' + s.replace(/"/g, '\\"') + '"';
}

export function decideVibe(input) {
  if (!input || input.hook_event_name !== 'pre_tool') return { block: false };
  const raw = typeof input.tool_name === 'string' ? input.tool_name : '';
  const tool = raw.toLowerCase();
  const base = tool.includes('.') ? tool.slice(tool.lastIndexOf('.') + 1) : tool;
  const args = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  if (SHELL_TOOLS.has(base)) {
    const cmd = args.command;
    if (typeof cmd !== 'string' || !cmd.trim())
      return { block: true, reason: 'Blocked: the shell tool arrived without a usable command string.' };
    if (args.args != null && (!Array.isArray(args.args) || !args.args.every((a) => typeof a === 'string')))
      return { block: true, reason: 'Blocked: tool args are malformed (must be an array of strings).' };
    const rest = Array.isArray(args.args) ? args.args : [];
    const line = rest.length ? [cmd, ...rest].map(shellToken).join(' ') : cmd;
    return checkCommand(line, input.cwd || process.cwd());
  }
  if (FILE_TOOLS.has(base)) {
    for (const field of ['file_path', 'path']) {
      const value = args[field];
      if (value != null) {
        const result = checkPath(value);
        if (result.block) return result;
      }
    }
    return { block: false };
  }
  return { block: false };
}

export function denyJsonVibe(reason) {
  const text = String(reason).replace(/\s+/g, ' ').trim().replace(/[^\x20-\x7e]/g, '?');
  return JSON.stringify({ decision: 'deny', reason: text });
}

async function main() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) raw += chunk;
  let input;
  try {
    input = JSON.parse(raw.replace(/^﻿/, ''));
  } catch (e) {
    process.stderr.write(`guard-vibe: unreadable input: ${(e && e.message) || e}\n`);
    process.exitCode = 1;
    return;
  }
  const result = decideVibe(input);
  if (result.block) process.stdout.write(denyJsonVibe(result.reason));
}

const invokedDirectly = process.argv[1] && /guard-vibe\.mjs$/i.test(process.argv[1]);
if (invokedDirectly) {
  main().catch((e) => {
    process.stderr.write(`guard-vibe: ${(e && e.message) || e}\n`);
    process.exitCode = 1;
  });
}
