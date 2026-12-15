#!/usr/bin/env node
// orch - launch/job layer for cli-agentic-coordinator: keeper, monitor, workflow commands.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OrchError } from '../src/errors.mjs';
import { assertSupportedPlatform } from '../src/platform.mjs';
import { terminateSelf } from '../src/procs.mjs';
import { parseArgs, runCommand, COMMANDS, commandHelp, commandIndex } from '../src/cli.mjs';

// Keep the literal list in sync with CLAIMANTS in src/claims.mjs (claimant-help.test.mjs checks it).
const CLAIMANT_LIST = '--by <claude-code|codex|opencode|vibe|copilot|muse|owner|foreman>';

/** The command index, with the accepted `--by` claimants listed. */
function indexText() {
  return `${commandIndex()}\nClaimants: ${CLAIMANT_LIST}\n`;
}

// The parser lives in src/cli.mjs (shared with the MCP front end); re-exported for the tests.
export { parseArgs };

function writeError(e, json = e?.json === true) {
  if (e instanceof OrchError) {
    if (json) {
      const usageLine = String(e.message).split(/\r?\n/).find((l) => l.startsWith('usage: ')) || null;
      process.stderr.write(`${JSON.stringify({ error: true, code: e.code, message: e.message, usage: usageLine })}\n`);
    } else {
      process.stderr.write(`orch: ${e.message}\n`);
    }
    process.exitCode = 2;
    return;
  }
  if (json) {
    process.stderr.write(`${JSON.stringify({ error: true, code: 'internal', message: String(e && e.message ? e.message : e) })}\n`);
    process.exitCode = 1;
    return;
  }
  process.stderr.write(`orch: unexpected error: ${(e && e.stack) || e}\n`);
  process.exitCode = 1;
}

async function main() {
  // Windows only for now: fail fast, before any command (help included) does anything.
  assertSupportedPlatform();
  const argv = process.argv.slice(2);
  const cmd = argv[0] && !argv[0].startsWith('--') ? argv[0] : null;
  let args;
  try {
    args = parseArgs(cmd ? argv.slice(1) : argv);
  } catch (e) {
    if (e instanceof OrchError && cmd && (COMMANDS.includes(cmd) || cmd === 'mcp') && /orch --help/.test(e.message)) {
      e.message = e.message.replace(/orch --help/g, `orch ${cmd} --help`);
    }
    writeError(e);
    return;
  }

  if (!cmd) {
    process.stdout.write(indexText());
    return;
  }
  if (args.help) {
    if (!COMMANDS.includes(cmd) && cmd !== 'mcp') {
      process.stderr.write(`unknown command: ${cmd}\n\n${indexText()}`);
      process.exitCode = 2;
      return;
    }
    if (cmd === 'mcp') {
      process.stdout.write('orch mcp - stdio MCP server over the same commands\n\nUsage: orch mcp [--state-root <dir>]\n\nExamples:\n  orch mcp\n  orch mcp --state-root <dir>\n');
      return;
    }
    process.stdout.write(commandHelp(cmd));
    return;
  }

  if (cmd === 'mcp') {
    // A long-running stdio server; stdout belongs to the protocol from here on.
    const { serveMcp } = await import('../src/mcp.mjs');
    await serveMcp({ stateRoot: args['state-root'] });
    return;
  }
  if (!COMMANDS.includes(cmd)) {
    process.stderr.write(`unknown command: ${cmd}\n\n${indexText()}`);
    process.exitCode = 2;
    return;
  }
  try {
    /** @type {any} */
    const r = await runCommand(cmd, args, console);
    if (r && typeof r.exitCode === 'number' && r.exitCode !== 0) process.exitCode = r.exitCode;
  } catch (e) {
    writeError(e, args.json === true);
  }
}

/**
 * EXIT GUARD (astra M5). Once a command has printed its answer, nothing may hold the
 * process open: a deadline can abandon an fs read, but the read keeps its threadpool
 * thread and the process then never exits (measured). If the process is still alive
 * shortly after the answer, it terminates itself. The timer is unref'd, so in every
 * normal case the process has already exited and the guard never fires.
 */
export function armExitGuard(ms = 2000) {
  const t = setTimeout(() => {
    try {
      process.stderr.write(`orch: an abandoned operation was still pending ${ms} ms after the answer; terminating
`);
    } catch {
      /* ignore */
    }
    terminateSelf();
  }, ms);
  t.unref();
  return t;
}

// Only run when invoked as a program; the test suite imports parseArgs from here.
const invokedDirectly = !!process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  main()
    .finally(() => armExitGuard())
    .catch((e) => {
      writeError(e);
    });
}
