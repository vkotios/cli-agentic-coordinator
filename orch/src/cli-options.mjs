// Shared option inventory and per-command help/validation for Change A.
import { OrchError } from './errors.mjs';
import { PUBLIC_ADAPTERS } from './adapters/index.mjs';

export const BOOLEANS = new Set([
  'json', 'all', 'no-window', 'no-monitor', 'allow-non-ascii', 'keeper', 'verbose', 'help', 'version',
  'force', 'no-wait', 'delete-branch', 'owner-approved-model', 'controller-intervened',
  'dry-run', 'update', 'apply', 'refresh', 'advice', 'adopt',
  'once', 'no-foreman', 'approve', 'reject', 'replace-delivery-urls',
]);

export const REPEATABLE = new Set(['flag', 'allow', 'blind', 'harness', 'instruction-file', 'author-model']);

/** Every valued flag orch accepts anywhere. Unknown names fail in parseArgs. */
const settings = ['tickSeconds', 'maxConcurrent', 'acceptanceTimeoutSeconds', 'igmUrl', 'defaultRoute',
  'purgeIgnored', 'integratePlanItems', 'pause'];
export const OPTIONS = new Set([
  ...settings, 'advice-policy', 'after', 'agent', 'allowed-hosts', 'answers', 'approval', 'attempt',
  'attention', 'attention-command', 'attention-toast', 'authorization', 'base', 'branch', 'by',
  'capability', 'case', 'catalog', 'checks', 'cli', 'codex-config', 'cold-or-warm', 'config',
  'credits-or-cost', 'deadline', 'delivery', 'digest-time', 'dir', 'disposition', 'effort',
  'enroll', 'env', 'file', 'findings', 'finish', 'for-run', 'goal', 'gui-url', 'handoff',
  'handoff-version', 'head', 'host', 'id', 'integrate-plan-items', 'item', 'kind', 'lane',
  'latency', 'ledger', 'max-price', 'max-turns', 'model', 'note', 'notes', 'override-reason',
  'pin', 'plan', 'pool', 'port', 'preview', 'print-timeout', 'priority', 'profile', 'progress',
  'project', 'proposal', 'quiet-hours', 'quirks', 'quota-policy', 'quota-purpose', 'reason',
  'receipt', 'reduce', 'ref', 'repeats', 'repo', 'request', 'retain', 'reverify', 'review',
  'review-root', 'review-route', 'reviewer', 'role', 'roster', 'round', 'route', 'routing-mode',
  'routing-policy', 'rules', 'run', 'run-dir', 'scope', 'scope-run', 'session', 'setup',
  'setup-timeout', 'sha', 'since', 'size', 'slice', 'snapshot', 'state', 'state-root', 'status', 'step',
  'stream', 'tag', 'tail', 'target', 'task', 'text', 'tick', 'tier', 'timeout', 'turns', 'unpin',
  'verdict', 'verification', 'wait-timeout', 'workload', 'wp', 'prompt',
 'gates', 'author', 'author-model', 'set',]);

const shared = ['json', 'state-root', 'help'];

/** @type {Record<string, {summary: string, accepts: string[], positionals?: string, examples: string[], usage: string}>} */
export const COMMAND_SPECS = {
  run: {
    summary: 'Admit and launch a worker',
    usage: 'orch run --cli <adapter> --model <id> --dir <worktree> --handoff <file>',
    accepts: [...shared, 'cli', 'model', 'dir', 'handoff', 'agent', 'flag', 'max-turns', 'max-price', 'lane',
      'no-window', 'no-monitor', 'allow-non-ascii', 'wp', 'slice', 'by', 'allow', 'size', 'effort', 'print-timeout',
      'owner-approved-model', 'quota-policy', 'quota-purpose', 'capability', 'routing-policy', 'routing-mode',
      'task', 'profile', 'roster', 'ledger', 'role'],
    examples: [
      'orch run --cli codex --model <id> --dir <worktree> --handoff <file>',
      'orch run --cli opencode --model <id> --dir <worktree> --handoff <file> --size S --capability <group>',
    ],
  },
  status: {
    summary: 'Read one run or every run',
    usage: 'orch status <id> | --all [--json]',
    accepts: [...shared, 'all'],
    positionals: '<id>',
    examples: ['orch status <id>', 'orch status --all --json'],
  },
  list: {
    summary: 'List recorded runs',
    usage: 'orch list [--json]',
    accepts: [...shared],
    examples: ['orch list', 'orch list --json'],
  },
  result: {
    summary: 'Print the final message of a run',
    usage: 'orch result <id> [--json]',
    accepts: [...shared],
    positionals: '<id>',
    examples: ['orch result <id> --json'],
  },
  log: {
    summary: 'Tail a run stream',
    usage: 'orch log <id> [--tail N] [--stream stderr|stdout|keeper|events]',
    accepts: [...shared, 'tail', 'stream'],
    positionals: '<id>',
    examples: ['orch log <id> --stream stderr --tail 40'],
  },
  cancel: {
    summary: 'Tree-kill a recorded worker, or escalate to the keeper',
    usage: 'orch cancel <id> | --keeper <id> [--json]',
    accepts: [...shared, 'keeper'],
    positionals: '<id>',
    examples: ['orch cancel <id>', 'orch cancel --keeper <id>'],
  },
  'wait-lane': {
    summary: 'Wait until a serial lane is free',
    usage: 'orch wait-lane [--lane local] [--timeout <s>] [--json]',
    accepts: [...shared, 'lane', 'timeout', 'verbose'],
    examples: ['orch wait-lane --lane local --timeout 30'],
  },
  monitor: {
    summary: 'Start a monitor for a running worker',
    usage: 'orch monitor <id> [--json]',
    accepts: [...shared],
    positionals: '<id>',
    examples: ['orch monitor <id>'],
  },
  gc: {
    summary: 'Garbage-collect finished lane holders',
    usage: 'orch gc [--lane local] [--json]',
    accepts: [...shared, 'lane'],
    examples: ['orch gc --json'],
  },
  claim: {
    summary: 'Claim a work package',
    usage: 'orch claim <WP> --by <holder> [--gates per-slice|package] [--session <s>] [--note <t>]',
    accepts: [...shared, 'by', 'gates', 'session', 'note'],
    positionals: '<WP>',
    examples: ['orch claim WP-1 --by codex'],
  },
  release: {
    summary: 'Release a work package claim',
    usage: 'orch release <WP> --by <holder> [--force --reason <t>]',
    accepts: [...shared, 'by', 'force', 'reason'],
    positionals: '<WP>',
    examples: ['orch release WP-1 --by codex'],
  },
  claims: {
    summary: 'List every claim',
    usage: 'orch claims [--json]',
    accepts: [...shared],
    examples: ['orch claims --json'],
  },
  worktree: {
    summary: 'Create, list or remove orch-recorded worktrees',
    usage: 'orch worktree create|list|remove ...',
    accepts: [...shared, 'repo', 'wp', 'slice', 'by', 'base', 'force', 'delete-branch'],
    positionals: '<create|list|remove> [id]',
    examples: [
      'orch worktree create --repo <path> --wp WP-1 --slice s1 --by codex',
      'orch worktree list --json',
      'orch worktree remove <id>',
    ],
  },
  scope: {
    summary: 'Check changed paths against a run allowlist',
    usage: 'orch scope <run-id> [--json]',
    accepts: [...shared],
    positionals: '<run-id>',
    examples: ['orch scope <run-id> --json'],
  },
  review: {
    summary: 'Launch a blind reviewer, or finish one',
    usage: 'orch review --run <impl> --ref <commit> --reviewer <cli> --model <id> --prompt <file> --by <x>  |  orch review --dir <dir> --wp <WP> --size <XS|S|M> --ref <commit> --reviewer <cli> --model <id> --prompt <file> --by <x> --author-model <id>... or --author unknown',
    accepts: [...shared, 'run', 'dir', 'ref', 'reviewer', 'model', 'prompt', 'by', 'blind', 'review-root', 'no-wait', 'author', 'author-model', 'slice',
      'wait-timeout', 'finish', 'flag', 'max-turns', 'max-price', 'effort', 'print-timeout', 'agent',
      'allow-non-ascii', 'owner-approved-model', 'quota-policy', 'quota-purpose', 'capability', 'size',
      'routing-policy', 'routing-mode', 'task', 'profile', 'roster', 'ledger', 'wp', 'no-window', 'no-monitor'],
    examples: [
      'orch review --run <impl> --ref HEAD --reviewer vibe --model <id> --prompt review.md --by codex',
      'orch review --finish <review-id> --by codex',
    ],
  },
  gate: {
    summary: 'Record or read a review gate',
    usage: 'orch gate record|status --wp <WP> --slice <id> ...',
    accepts: [...shared, 'wp', 'slice', 'round', 'findings', 'verification', 'scope', 'scope-run', 'override-reason', 'by'],
    positionals: '<record|status>',
    examples: ['orch gate status --wp WP-1 --slice s1 --json'],
  },
  record: {
    summary: 'Append a ledger row for a finished run',
    usage: 'orch record <run-id> --disposition <d> ...',
    accepts: [...shared, 'disposition', 'notes', 'attempt', 'turns', 'checks', 'ledger', 'workload', 'size',
      'project', 'handoff-version', 'cold-or-warm', 'credits-or-cost', 'quirks', 'controller-intervened', 'force'],
    positionals: '<run-id>',
    examples: ['orch record <run-id> --disposition accepted'],
  },
  pick: {
    summary: 'Choose an implementer or reviewer from the roster and ledger',
    usage: 'orch pick --workload implement|review --size XS|S|M [--capability <group>] [--json]',
    accepts: [...shared, 'workload', 'size', 'for-run', 'roster', 'ledger', 'quota-policy', 'quota-purpose',
      'capability', 'refresh', 'routing-policy', 'routing-mode', 'task', 'advice', 'advice-policy'],
    examples: [
      'orch pick --workload implement --size S --capability <group> --json',
      'orch pick --workload implement --size S --json',
      'orch pick --workload review --size S --for-run <impl-run> --capability <group> --json',
    ],
  },
  adopt: {
    summary: 'Install orch-owned instruction blocks',
    usage: 'orch adopt --repo <path> [--harness ...] [--dry-run] [--update] [--json]',
    accepts: [...shared, 'repo', 'harness', 'dry-run', 'update', 'codex-config', 'instruction-file'],
    examples: ['orch adopt --repo <path> --dry-run --json'],
  },
  cleanup: {
    summary: 'Remove worktrees and claims for a finished work package',
    usage: 'orch cleanup --wp <WP> --dry-run | --apply --by <holder>',
    accepts: [...shared, 'wp', 'dry-run', 'apply', 'by', 'retain', 'reverify'],
    examples: ['orch cleanup --wp WP-1 --dry-run --json'],
  },
  finish: {
    summary: 'Finish a work package and clean up',
    usage: 'orch finish <WP> --by <holder> [--gates per-slice|package --reason <text>] [--retain <decisions.json>] [--json]',
    accepts: [...shared, 'by', 'gates', 'reason', 'retain', 'dry-run', 'force', 'delete-branch'],
    positionals: '<WP>',
    examples: ['orch finish WP-1 --by codex --json'],
  },
  maintain: {
    summary: 'Retention maintenance',
    usage: 'orch maintain --dry-run | --apply [--kind transcripts|metadata|all]',
    accepts: [...shared, 'dry-run', 'apply', 'kind', 'after', 'run', 'review', 'enroll', 'pin', 'unpin', 'by', 'reason'],
    examples: ['orch maintain --dry-run --json'],
  },
  usage: {
    summary: 'Read subscription telemetry',
    usage: 'orch usage [--refresh] [--pool <id>] [--role controller|worker|reviewer] [--json]',
    accepts: [...shared, 'refresh', 'pool', 'role', 'config'],
    examples: ['orch usage --refresh --json'],
  },
  quota: {
    summary: 'Inspect quota holds and warnings',
    usage: 'orch quota [--quota-policy <file>] [--refresh] [--json]',
    accepts: [...shared, 'quota-policy', 'refresh'],
    examples: ['orch quota --refresh --json'],
  },
  modelrouter: {
    summary: 'Inspect or preview model-catalogue changes',
    usage: 'orch modelrouter catalog|update|history|rollback|recover ...',
    accepts: [...shared, 'catalog', 'proposal', 'dry-run', 'apply', 'approval', 'snapshot', 'roster', 'routing-policy'],
    positionals: '<catalog|update|history|rollback|recover>',
    examples: ['orch modelrouter catalog --json'],
  },
  setup: {
    summary: 'Resumable onboarding and qualification',
    usage: 'orch setup <subcommand> --session <dir> ...',
    accepts: [...shared, 'repo', 'harness', 'session', 'catalog', 'roster', 'answers', 'config', 'adopt',
      'update', 'approval', 'preview', 'request'],
    positionals: '<subcommand>',
    examples: ['orch setup status --session <dir> --json'],
  },
  enqueue: {
    summary: 'Enqueue a Foreman item or plan',
    usage: 'orch enqueue --file <item.json> | --item <json> | --plan <plan.json>',
    accepts: [...shared, 'file', 'item', 'plan', 'by'],
    examples: ['orch enqueue --file <item.json>'],
  },
  foreman: {
    summary: 'Operate the Foreman queue',
    usage: 'orch foreman <subcommand> ...',
    accepts: [...shared, 'once', 'tick', 'by', 'project', 'goal', 'text', 'sha', 'head', 'receipt', 'reason',
      'force', 'file', 'item', 'plan', 'priority', 'verdict', 'note', 'id', 'repo', 'branch', 'setup',
      'setup-timeout', 'target', 'since', 'approve', 'reject', 'verbose', 'replace-delivery-urls',
      'delivery', 'gui-url', 'authorization', 'attention', 'attention-command', 'attention-toast',
      'digest-time', 'quiet-hours', 'rules', 'progress', 'latency', 'reduce', 'integrate-plan-items',
      'review-route', 'tier', 'request', 'state', 'status', 'tag', 'review', ...settings],
    positionals: '<subcommand> ...',
    examples: [
      ...[
        'status', 'start --once', 'stop', 'pause', 'resume', 'attention', 'digest --since 24h', 'drill',
        'settings', 'canary <project>', 'items', 'item <id>', 'checks', 'verdict <check-id> --verdict <v> --reason <text>',
        'check-now <id>', 'park <id> --reason <text>', 'accept <id>', 'requeue <id>', 'archive <id>', 'edit <id> --priority P1',
        'project list', 'project add --id <id> --repo <path>', 'project update <id> --setup none',
        'project routing-rules <id>', 'project pause <id>', 'project resume <id>', 'goal list',
        ...['approve','retire','close'].map(a => 'goal ' + a + ' <id> --project <project>'),
        'plan list', 'plan show <plan>', 'plan approve <plan> --sha <sha256>', 'plan abandon <plan>',
        'plan review <plan> --approve --receipt <sha256> --head <sha>', 'plan fix-item <plan> --file <file>',
        'plan feedback-resolve <plan> --head <sha>', 'review show <item>',
        ...['start','validate','skip-advice','diff','override-pass','override-changes'].map(a => 'review ' + a + ' <item> --request <json>'),
        'learning list <project>', 'learning add <item> --request <json>', 'learning promote <project> --request <json>',
        'superseded list <item>', 'superseded cleanup <item> --request <json>',
      ].map(example => 'orch foreman ' + example),
    ],
  },
  gui: {
    summary: 'Local control-plane UI',
    usage: 'orch gui serve | set-password --env <VARIABLE> | --file <path>',
    accepts: [...shared, 'host', 'port', 'allowed-hosts', 'no-foreman', 'env', 'file'],
    positionals: '<serve|set-password>',
    examples: [
      'orch gui serve',
      'orch gui set-password --env <VARIABLE>',
    ],
  },
  eval: {
    summary: 'Run or report registered eval cases',
    usage: 'orch eval run|report ...',
    accepts: [...shared, 'case', 'route', 'review-route', 'effort', 'repeats', 'repo', 'timeout'],
    positionals: '<run|report>',
    examples: ['orch eval run --case all --route fake:a-model --json'],
  },
  resume: {
    summary: 'Continue a completed run in its recorded vendor session',
    usage: 'orch resume <run-id> --handoff <file>',
    accepts: [...shared, 'handoff', 'by', 'quota-purpose', 'owner-approved-model'],
    positionals: '<run-id>',
    examples: [
      'orch resume <run-id> --handoff follow-up.md',
      'orch resume <run-id> --handoff follow-up.md --quota-purpose retry --json',
    ],
  },
  'gate-mode': {
    summary: 'Print the acceptance-gate mode in force for a work package',
    usage: 'orch gate-mode <WP> [--json]',
    accepts: [...shared, 'set', 'reason', 'by'],
    positionals: '<WP>',
    examples: ['orch gate-mode WP-1 --json'],
  },
  'session-brief': {
    summary: 'Read-only session-start snapshot of a repository',
    usage: 'orch session-brief [--repo <path>] [--json]',
    accepts: [...shared, 'repo'],
    examples: ['orch session-brief --json'],
  },
};

export function commandHelp(cmd) {
  const spec = COMMAND_SPECS[cmd];
  if (!spec) return null;
  const lines = [
    `orch ${cmd} - ${spec.summary}`,
    '',
    `Usage: ${spec.usage}`,
    '',
    'Options:',
  ];
  for (const name of [...spec.accepts].sort()) {
    if (name === 'cli') lines.push(`  --cli <${PUBLIC_ADAPTERS.join('|')}>`);
    else if (BOOLEANS.has(name)) lines.push(`  --${name}`);
    else if (REPEATABLE.has(name)) lines.push(`  --${name} <value> (repeatable)`);
    else lines.push(`  --${name} <value>`);
  }
  if (spec.positionals) lines.push('', `Positionals: ${spec.positionals}`);
  lines.push('', 'Examples:');
  for (const ex of spec.examples) lines.push(`  ${ex}`);
  if (cmd === 'gui') lines.push('', 'Supply a password through --env or --file, never as a positional argument.');
  if (cmd === 'pick') {
    lines.push('', 'A scoped quota policy omits managed harnesses until --capability is set.');
  }
  if (cmd === 'review') {
    lines.push('', 'Follow up an unfinished reviewer in its own session with: orch resume <reviewer-run-id> --handoff <file>');
  }
  if (cmd === 'resume') {
    lines.push('', 'Orch supplies the vendor session id. Do not pass --cli, --model, --dir, or a raw session id.');
  }
  lines.push('');
  return lines.join('\n');
}

export function commandIndex() {
  const names = Object.keys(COMMAND_SPECS).sort();
  const lines = [
    'orch - launch and supervise worker CLI runs, and record the work-package workflow',
    '',
    'Commands:',
  ];
  for (const name of names) {
    lines.push(`  ${name.padEnd(12)} ${COMMAND_SPECS[name].summary}  (orch ${name} --help)`);
  }
  lines.push('  mcp          stdio MCP server over the same commands  (orch mcp --help)');
  lines.push('');
  lines.push('Common: --state-root <dir>   (default: orch/.state; or $ORCH_STATE_ROOT / "stateRoot" in orch.config.json)');
  lines.push('Platform: Windows 10/11, Linux and macOS.');
  lines.push('');
  return lines.join('\n');
}

/** Reject options the command does not accept. Shared with help. */
export function assertCommandArgs(cmd, args) {
  const spec = COMMAND_SPECS[cmd];
  if (!spec) return;
  const [sub, action] = args._ || [];
  let max = spec.positionals ? 1 : 0;
  if (cmd === 'worktree' && sub === 'remove') max = 2;
  if (cmd === 'foreman') {
    if (['goal','project','review','learning','superseded','plan'].includes(sub)) {
      max = action === 'list' && ['goal','project','plan'].includes(sub) || sub === 'project' && action === 'add' ? 2 : 3;
    } else if (['item','canary','verdict','check-now','park','accept','requeue','archive','edit'].includes(sub)) max = 2;
  }
  if (args._?.length > max) throw new OrchError('unexpected positional argument\nusage: ' + spec.usage, 'unexpected-option');
  const allowed = new Set(spec.accepts);
  for (const key of Object.keys(args)) {
    if (key === '_') continue;
    if (!allowed.has(key)) {
      throw new OrchError(`unexpected option --${key}\nusage: ${spec.usage}`, 'unexpected-option');
    }
  }
}
