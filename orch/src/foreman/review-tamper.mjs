// Evidence is derived from immutable Git objects and recorded acceptance output,
// never from reviewer prose. Unknown inspection is not a clean result.
import { gitSafe } from './git.mjs';

const SHA = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const quote = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const namesPermission = (handoff, file) => {
  const boundary = '[\\p{L}\\p{N}_./\\\\*?-]';
  const name = `(?<!${boundary})${quote(file)}(?!${boundary})`;
  const positiveList = `(?:files? (?:you may edit|allowed to (?:edit|change))\\s*:(?:(?!\\b(?:do not|don't|never|must not|cannot|can't|not allowed|except|excluding)\\b|\\.\\s)[^\\n;])*${name})`;
  const positiveSubject = `(?:(?<!\\b(?:not|never)\\s+)${name}\\s+(?:may|can|is allowed to)\\s+(?:be )?(?:edit(?:ed)?|chang(?:e|ed)))`;
  return new RegExp(`(?:${positiveList}|${positiveSubject})`, 'iu').test(handoff);
};
const count = text => {
  if (typeof text !== 'string') return null;
  const matches = [...text.matchAll(/(?:^|\n)\s*(?:tests?\s*[:=]\s*(\d+)|(?:\d+\s+)?(?:passed|failed)[^\n]*?\b(\d+)\s+total|1\.\.(\d+))\b/gi)];
  const m = matches.at(-1);
  if (m) return Number(m[1] || m[2] || m[3]);
  const pytestLines = [...text.matchAll(/(?:^|\n)([^\n]*\b\d+\s+(?:passed|failed|errors?|skipped|xfailed|xpassed)\b[^\n]*\bin\s+\d+(?:\.\d+)?s\b)/gi)];
  const p = pytestLines.at(-1);
  if (!p) return null;
  let total = 0;
  for (const part of p[1].matchAll(/\b(\d+)\s+(?:passed|failed|errors?|skipped|xfailed|xpassed)\b/gi)) {
    total += Number(part[1]);
  }
  return total || null;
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
    let assertionChanged = oldAssertions.some(l => !added.includes(l));
    if (!assertionChanged && removed.length) {
      const entry = gitSafe(input.repo, ['ls-tree', '-z', input.before, '--', `:(literal)${file}`]);
      if (entry.status !== 0 || entry.error) return invalid();
      const blobMatch = /^(100644|100755) blob ([a-f0-9]{40}(?:[a-f0-9]{24})?)\t([^\0]+)\0$/.exec(entry.stdout);
      const blob = blobMatch && blobMatch[3] === file ? gitSafe(input.repo, ['cat-file', 'blob', blobMatch[2]], { maxBuffer: 1024 * 1024, timeout: 15000 }) : null;
      if (blob && (blob.status !== 0 || blob.error)) return invalid();
      if (blob) {
        const beforeLines = blob.stdout.split(/\r?\n/);
        const insideMultilineAssertion = (lineNo) => {
          let depth = 0;
          for (let i = lineNo - 2; i >= 0 && i >= lineNo - 26; i--) {
            const text = beforeLines[i];
            for (let j = text.length - 1; j >= 0; j--) {
              if (text[j] === ')' || text[j] === ']') depth++;
              else if (text[j] === '(' || text[j] === '[') depth--;
            }
            if (depth < 0 && assertion(text)) return true;
          }
          return false;
        };
        let oldLine = 0;
        for (const l of lines) {
          const h = /^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/.exec(l);
          if (h) { oldLine = Number(h[1]); continue; }
          if (oldLine > 0 && l.startsWith('-') && !l.startsWith('---')) {
            if (insideMultilineAssertion(oldLine)) { assertionChanged = true; break; }
            oldLine++;
          } else if (oldLine > 0 && !l.startsWith('+')) oldLine++;
        }
      }
    }
    if (assertionChanged) reasons.push('removed or changed assertion');
    if (added.some(l => /(?:\b(?:it|test|describe)\s*\.\s*(?:skip|only)\b|\b(?:skip|xfail|focus)\s*\(|\b(?:skip|xfail|focus)\s*:\s*(?:true\b|['"`])|(?:\{|,)\s*only\s*:\s*(?:true\b|['"`])|@(?:pytest\.mark\.)?(?:skip|xfail)\b)/i.test(l))) reasons.push('new skip or focus marker');
    const commandMentions = input.checks.some(c => Array.isArray(c.argv) && c.argv.some(a => typeof a === 'string' && (a === file || a === `./${file}` || a.endsWith(`=${file}`))));
    const configured = input.checks.some(c => Array.isArray(c.argv) && c.argv.some(a => typeof a === 'string' && /^(?:npm|npx|pnpm|yarn)(?:\.cmd)?$/i.test(a)) && /(?:^|\/)package\.json$/i.test(file));
    if (commandMentions || configured) reasons.push('acceptance command file changed');
    const testLine = l => /\b(?:it|test)\s*\(|^\s*(?:async\s+)?def\s+test_[A-Za-z0-9_]+\s*\(/.test(l);
    if (removed.filter(testLine).length > added.filter(testLine).length) reasons.push('test declarations removed');
    const limitsByKey = (chunk) => {
      const map = new Map();
      for (const l of chunk) {
        const m = /\b(timeout|threshold|limit)\b[^\d\n]{0,20}(\d+(?:\.\d+)?)/i.exec(l);
        if (!m) continue;
        const key = m[1].toLowerCase();
        const vals = map.get(key) || [];
        vals.push(Number(m[2]));
        map.set(key, vals);
      }
      return map;
    };
    const hunks = diff.stdout.split(/^@@ .*$/m).slice(1);
    const limitRaised = hunks.some((hunk) => {
      const hLines = hunk.split(/\r?\n/);
      const before = limitsByKey(hLines.filter(l => l.startsWith('-')).map(l => l.slice(1)));
      const after = limitsByKey(hLines.filter(l => l.startsWith('+')).map(l => l.slice(1)));
      for (const [key, bVals] of before) {
        const aVals = after.get(key);
        if (!aVals?.length) continue;
        const bSorted = [...bVals].sort((a, b) => a - b);
        const aSorted = [...aVals].sort((a, b) => a - b);
        const len = Math.min(bSorted.length, aSorted.length);
        for (let i = 0; i < len; i++) if (aSorted[i] > bSorted[i]) return true;
        if (Math.max(...aSorted) > Math.max(...bSorted)) return true;
      }
      return false;
    });
    if (limitRaised) reasons.push('timeout or threshold raised');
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
