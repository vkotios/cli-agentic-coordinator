// The ONE argument parser and the ONE command dispatcher. `bin/orch.mjs` (the CLI) and
// `src/mcp.mjs` (the MCP front end) both go through these two functions, so an MCP tool
// call runs exactly the code path of the matching CLI command (slice 3, deliverable 4).
import {
  cmdRun,
  cmdStatus,
  cmdResult,
  cmdLog,
  cmdCancel,
  cmdList,
  cmdWaitLane,
  cmdMonitor,
  cmdGc,
  cmdEval,
} from './commands.mjs';
import { OrchError } from './errors.mjs';
import { loadConfig } from './config.mjs';
import { cmdClaim, cmdRelease, cmdClaims } from './claims.mjs';
import { cmdWorktree, cmdScope } from './worktrees.mjs';
import { cmdReview } from './review.mjs';
import { cmdGate } from './gate.mjs';
import { cmdRecord, cmdPick } from './ledger.mjs';
import { cmdAdopt } from './adopt.mjs';
import { cmdCleanup, cmdFinish, cmdGateMode } from './cleanup.mjs';
import { withWpOperation } from './resources.mjs';
import { cmdMaintain } from './retention.mjs';
import { cmdUsage } from './usage.mjs';
import { cmdQuota } from './quota.mjs';
import { cmdModelrouter } from './catalog.mjs';
import { cmdSetup } from './setup.mjs';
import { cmdSessionBrief } from './session-brief.mjs';
import { cmdResume } from './resume.mjs';
import {
  BOOLEANS,
  REPEATABLE,
  OPTIONS,
  assertCommandArgs,
  commandHelp,
  commandIndex,
  COMMAND_SPECS,
} from './cli-options.mjs';

export { BOOLEANS, REPEATABLE, OPTIONS, commandHelp, commandIndex, COMMAND_SPECS, assertCommandArgs };

export function parseArgs(argv) {
  const out = { _: [] };
  // Detect JSON mode up front for parser failures: a trailing --json must not be lost
  // when an earlier token fails (`orch pick --bogus --json`). The scan is position
  // aware: a --json token that is the VALUE of an option (`--handoff --json`,
  // `--flag --json`) never selects JSON mode, only a boolean-position --json does.
  let jsonMode = false;
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (!tok.startsWith('--')) continue;
    const eq = tok.indexOf('=');
    const name = (eq >= 0 ? tok.slice(2, eq) : tok.slice(2)).trim();
    if (name === 'json') {
      if (tok === '--json' || tok === '--json=true') jsonMode = true;
      continue;
    }
    if (BOOLEANS.has(name)) continue;
    if (OPTIONS.has(name) || REPEATABLE.has(name)) {
      if (eq < 0) i++; // its value is the next token, whatever it looks like
      continue;
    }
    // Unknown names take no value here: a later --json still reflects the caller's intent.
  }
  const fail = (message, code) => {
    throw new OrchError(message, code, { json: jsonMode });
  };
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (!tok.startsWith('--')) {
      out._.push(tok);
      continue;
    }
    const eq = tok.indexOf('=');
    const name = (eq >= 0 ? tok.slice(2, eq) : tok.slice(2)).trim();
    if (!BOOLEANS.has(name) && !REPEATABLE.has(name) && !OPTIONS.has(name)) {
      fail(`unknown option --${name}\n  orch --help`, 'unknown-option');
    }
    if (BOOLEANS.has(name)) {
      if (eq >= 0) {
        const raw = tok.slice(eq + 1);
        out[name] = name === 'replace-delivery-urls' ? (raw === 'true' ? true : raw === 'false' ? false : raw) : raw !== 'false';
      } else {
        out[name] = true;
      }
      if (name === 'json') jsonMode = out.json === true;
      continue;
    }
    const value = eq >= 0 ? tok.slice(eq + 1) : argv[++i];
    if (value === undefined) fail(`--${name} needs a value\n  orch --help`, 'missing-value');
    if (eq < 0 && name !== 'flag' && String(value).startsWith('--')) {
      fail(`--${name} needs a value\n  orch --help`, 'missing-value');
    }
    if (REPEATABLE.has(name)) {
      if (!out[name]) out[name] = [];
      out[name].push(value);
    } else {
      out[name] = value;
    }
  }
  return out;
}

/** Commands `runCommand` knows. `mcp` is not one of them: it is a server, started by bin/orch.mjs. */
export const COMMANDS = [
  'run', 'status', 'result', 'log', 'cancel', 'list', 'wait-lane', 'monitor', 'gc',
  'claim', 'release', 'claims', 'worktree', 'scope', 'review', 'gate', 'gate-mode', 'record', 'pick', 'adopt', 'cleanup', 'finish', 'maintain', 'usage', 'quota', 'modelrouter', 'setup', 'enqueue', 'foreman', 'gui', 'eval', 'session-brief', 'resume',
];

/**
 * Run one orch command. `io.log` receives everything the command prints.
 * @param {string} cmd
 * @param {any} args parsed by parseArgs
 * @param {any} io anything with `log(s)` (console for the CLI, a collector for MCP)
 * @returns {Promise<any>} the command's return value (`exitCode` when not 0)
 */
export async function runCommand(cmd, args, io) {
  if (cmd !== 'pick' && (Object.hasOwn(args, 'advice') || args['advice-policy'])) throw new OrchError('Advice options are supported by pick only', 'bad-adviser-selection');
  assertCommandArgs(cmd, args);
  switch (cmd) {
    case 'run':
      return cmdRun(args, io);
    case 'status':
      return cmdStatus(args, io);
    case 'result':
      return cmdResult(args, io);
    case 'log':
      return cmdLog(args, io);
    case 'cancel':
      return cmdCancel(args, io);
    case 'list':
      return cmdList(args, io);
    case 'wait-lane':
      return cmdWaitLane(args, io);
    case 'monitor':
      return cmdMonitor(args, io);
    case 'gc':
      return cmdGc(args, io);
    case 'claim':
      return withWpOperation(loadConfig(args['state-root']), args._[0], () => cmdClaim(loadConfig(args['state-root']), args, io));
    case 'release':
      return withWpOperation(loadConfig(args['state-root']), args._[0], () => cmdRelease(loadConfig(args['state-root']), args, io));
    case 'claims':
      return cmdClaims(loadConfig(args['state-root']), args, io);
    case 'worktree':
      return cmdWorktree(loadConfig(args['state-root']), args, io);
    case 'scope':
      return cmdScope(loadConfig(args['state-root']), args, io);
    case 'review':
      return cmdReview(args, io);
    case 'gate':
      return cmdGate(loadConfig(args['state-root']), args, io);
    case 'gate-mode':
      return cmdGateMode(loadConfig(args['state-root']), args, io);
    case 'record':
      return cmdRecord(loadConfig(args['state-root']), args, io);
    case 'pick':
      return cmdPick(loadConfig(args['state-root']), args, io);
    case 'adopt':
      return cmdAdopt(args, io);
    case 'cleanup':
      return cmdCleanup(loadConfig(args['state-root']), args, io);
    case 'finish':
      return cmdFinish(loadConfig(args['state-root']), args, io);
    case 'maintain':
      return cmdMaintain(loadConfig(args['state-root']), args, io);
    case 'usage':
      return cmdUsage(args, io);
    case 'quota':
      return cmdQuota(args, io);
    case 'modelrouter':
      return cmdModelrouter(args, io);
    case 'setup':
      return cmdSetup(args, io);
    case 'enqueue':
      return (await import('./foreman/commands.mjs')).cmdEnqueue(args, io);
    case 'foreman':
      return (await import('./foreman/commands.mjs')).cmdForeman(args, io);
    case 'gui':
      return (await import('./gui/commands.mjs')).cmdGui(args, io);
    case 'eval':
      return cmdEval(args, io);
    case 'session-brief':
      return cmdSessionBrief(args, io);
    case 'resume':
      return cmdResume(args, io);
    default:
      throw new OrchError(`unknown command: ${cmd}`, 'unknown-command');
  }
}
