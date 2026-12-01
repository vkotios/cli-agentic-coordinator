// Evidence is derived from immutable Git objects and recorded acceptance output,
// never from reviewer prose. Unknown inspection is not a clean result.
import { gitSafe } from './git.mjs';

const SHA = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const quote = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const namesPermission = (handoff, file) => {
  const boundary = '[\\p{L}\\p{N}_./\\\\*?-]';
  const name = `(?<!${boundary})${quote(file)}(?!${boundary})`;
  return new RegExp(`(?:files? (?:you may edit|allowed to (?:edit|change))\\s*:[^\\n]*${name}|${name}\\s+(?:may|can|is allowed to)\\s+(?:be )?(?:edit(?:ed)?|chang(?:e|ed)))`, 'iu').test(handoff);
};
const count = text => {
  if (typeof text !== 'string') return null;
  const matches = [...text.matchAll(/(?:^|\n)\s*(?:tests?\s*[:=]\s*(\d+)|(?:\d+\s+)?(?:passed|failed)[^\n]*?\b(\d+)\s+total|1\.\.(\d+))\b/gi)];
  const m = matches.at(-1); return m ? Number(m[1] || m[2] || m[3]) : null;
};

/** @param {{repo:string, before:string, after:string, handoff:string, checks:any[], beforeResults?:any[], afterResults?:any[]}} input */
export function detectTamper(input) {
  const invalid = () => ({ ok: false, signals: [], reason: 'snapshot tamper inspection unavailable' });
  if (!input || typeof input.repo !== 'string' || !SHA.test(input.before) || !SHA.test(input.after) || typeof input.handoff !== 'string' || !Array.isArray(input.checks)) return invalid();
  const files = gitSafe(input.repo, ['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', input.before, input.after, '--']);
  if (files.status !== 0 || (files.stdout && !files.stdout.endsWith('\0'))) return invalid();
  const signals = [];
  for (const file of files.stdout.split('\0').filter(Boolean)) {
    if (namesPermission(input.handoff, file)) continue;
    const diff = gitSafe(input.repo, ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--unified=0', input.before, input.after, '--', `:(literal)${file}`], { maxBuffer: 1024 * 1024, timeout: 15000 });
    if (diff.status !== 0 || diff.error) return invalid();
    const lines = diff.stdout.split(/\r?\n/), removed = lines.filter(l => l.startsWith('-') && !l.startsWith('---')).map(l => l.slice(1)), added = lines.filter(l => l.startsWith('+') && !l.startsWith('+++')).map(l => l.slice(1));
    const reasons = [];
    // A pure CommonJS module import (`const assert = require('...')`) is not an assertion;
    // any computed destructuring, member access, or call around require still is.
    const ident = '[A-Za-z_$][\\w$]*';
    const moduleImport = new RegExp(
      `^\\s*(?:const|let|var)\\s+(?:${ident}|\\{\\s*${ident}(?:\\s*:\\s*${ident})?(?:\\s*,\\s*${ident}(?:\\s*:\\s*${ident})?)*\\s*,?\\s*\\})\\s*=\\s*require\\s*\\(\\s*['"][^'"]+['"]\\s*\\)\\s*;?\\s*(?://.*)?$`
    );
    const assertion = (l) => !moduleImport.test(l) &&
      (/\b(?:assert[A-Za-z0-9_]*!?|expect|should|verify)\s*(?:[.(\[]|\b)/i.test(l) || /\brequire\s*\(/.test(l));
    const oldAssertions = removed.filter(assertion);
    if (oldAssertions.some(l => !added.includes(l))) reasons.push('removed or changed assertion');
    if (added.some(l => /(?:\b(?:it|test|describe)\s*\.\s*(?:skip|only)\b|\b(?:skip|xfail|focus)\s*\(|@(?:pytest\.mark\.)?(?:skip|xfail)\b)/i.test(l))) reasons.push('new skip or focus marker');
    const commandMentions = input.checks.some(c => Array.isArray(c.argv) && c.argv.some(a => typeof a === 'string' && (a === file || a === `./${file}` || a.endsWith(`=${file}`))));
    const configured = input.checks.some(c => Array.isArray(c.argv) && c.argv.some(a => typeof a === 'string' && /^(?:npm|npx|pnpm|yarn)(?:\.cmd)?$/i.test(a)) && /(?:^|\/)package\.json$/i.test(file));
    if (commandMentions || configured) reasons.push('acceptance command file changed');
    const testLine = l => /\b(?:it|test)\s*\(|^\s*(?:async\s+)?def\s+test_[A-Za-z0-9_]+\s*\(/.test(l);
    if (removed.filter(testLine).length > added.filter(testLine).length) reasons.push('test declarations removed');
    const limits = lines => lines.map(l => /\b(?:timeout|threshold|limit)\b[^\d\n]{0,20}(\d+(?:\.\d+)?)/i.exec(l)).filter(Boolean).map(m => Number(m[1]));
    const before = limits(removed), after = limits(added);
    if (before.length && after.length && Math.max(...after) > Math.max(...before)) reasons.push('timeout or threshold raised');
    if (reasons.length) signals.push({ path: file, reasons, diff: diff.stdout.slice(0, 12000) });
  }
  if (Array.isArray(input.beforeResults) && Array.isArray(input.afterResults)) {
    for (const before of input.beforeResults) {
      const after = input.afterResults.find(r => r.index === before.index);
      const a = count(before.output), b = count(after?.output);
      if (a !== null && b !== null && b < a) signals.push({ path: null, reasons: ['test count fell'], evidence: `check ${before.index}: ${a} -> ${b}` });
    }
  }
  return { ok: true, signals };
}
