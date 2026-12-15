// Runs one orch command in this process, exactly as the CLI and the MCP server do
// (`parseArgs` + `runCommand` from cli.mjs), and returns its parsed JSON answer. The Foreman
// and the GUI never re-implement a command; they call it through here.
import { parseArgs, runCommand, assertCommandArgs } from '../cli.mjs';
import { OrchError } from '../errors.mjs';
import { cmdReview } from '../review.mjs';
import { cmdWorktree } from '../worktrees.mjs';
import { cmdRun } from '../commands.mjs';
import { cmdResume } from '../resume.mjs';
import { loadConfig } from '../config.mjs';

/**
 * @param {string|null} stateRoot
 * @returns {(argv: string[], options?: {expectedClaimToken?: string, inspectOnly?: boolean}) => Promise<{ok: boolean, exitCode: number, out: any, text: string, error: string|null, code: string|null}>}
 */
export function makeCall(stateRoot) {
  return async function call(argv, options = {}) {
    const lines = [];
    const io = { log: (s) => lines.push(String(s)) };
    try {
      const [cmd, ...rest] = argv;
      const args = parseArgs(rest);
      args.json = true;
      if (stateRoot && !args['state-root']) args['state-root'] = stateRoot;
      if (cmd !== 'pick' && (Object.hasOwn(args, 'advice') || args['advice-policy'])) throw new OrchError('Advice options are supported by pick only', 'bad-adviser-selection');
      if (options.expectedClaimToken !== undefined && !['review', 'worktree', 'run', 'resume'].includes(cmd)) throw new Error('claim binding is not supported for this command');
      if (options.inspectOnly && (cmd !== 'review' || !args.finish || options.expectedClaimToken === undefined)) throw new Error('review inspection requires a bound review finish');
      if (options.expectedClaimToken !== undefined) assertCommandArgs(cmd, args);
      let value;
      if (options.expectedClaimToken === undefined) {
        value = await runCommand(cmd, args, io);
      } else if (cmd === 'review') {
        value = await cmdReview(args, /** @type {any} */ (io), options);
      } else if (cmd === 'worktree') {
        value = await cmdWorktree(loadConfig(args['state-root']), args, io, options);
      } else if (cmd === 'resume') {
        value = await cmdResume(args, io, options);
      } else {
        value = await cmdRun(args, io, options);
      }
      const text = lines.join('\n');
      let out = null;
      try { out = JSON.parse(text); } catch { out = null; }
      const exitCode = value && typeof value.exitCode === 'number' ? value.exitCode : 0;
      return { ok: exitCode === 0, exitCode, out, text, error: null, code: null };
    } catch (error) {
      const code = error instanceof OrchError ? error.code || 'orch-error' : 'unexpected';
      return { ok: false, exitCode: 2, out: null, text: lines.join('\n'), error: String(error && error.message ? error.message : error), code };
    }
  };
}
