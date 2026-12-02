/**
 * Safe mechanical mutation operators for acceptance and verifier canaries.
 *
 * Ported from cobusgreyling/loop-engineering
 * (`tools/loop-drill/src/mutations.ts:29-72`, commit `1e70c1b5438b27fdb1bdfceacf2e35d6e50f1771`).
 *
 * MIT License
 *
 * Copyright (c) 2026 Cobus Greyling and contributors
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

/**
 * Order matters: the first operator with a match in a file wins, so the
 * least ambiguous edits come first.
 * @type {ReadonlyArray<{id: string, description: string, pattern: RegExp, replace: string}>}
 */
export const MUTATION_OPERATORS = Object.freeze([
  Object.freeze({
    id: 'strict-equality-flip',
    description: 'flip === to !==',
    pattern: /===/g,
    replace: '!==',
  }),
  Object.freeze({
    id: 'strict-inequality-flip',
    description: 'flip !== to ===',
    pattern: /!==/g,
    replace: '===',
  }),
  Object.freeze({
    id: 'boundary-off-by-one',
    description: 'weaken <= to <',
    pattern: /<=/g,
    replace: '<',
  }),
  Object.freeze({
    id: 'boundary-off-by-one-gte',
    description: 'weaken >= to >',
    pattern: />=/g,
    replace: '>',
  }),
  Object.freeze({
    id: 'logical-and-to-or',
    description: 'flip && to ||',
    pattern: /&&/g,
    replace: '||',
  }),
  Object.freeze({
    id: 'return-true-to-false',
    description: 'flip `return true` to `return false`',
    pattern: /\breturn true\b/g,
    replace: 'return false',
  }),
  Object.freeze({
    id: 'return-false-to-true',
    description: 'flip `return false` to `return true`',
    pattern: /\breturn false\b/g,
    replace: 'return true',
  }),
]);

const HASH_COMMENT_EXTS = new Set(['rb', 'py', 'php']);
const SHELL_EXTS = new Set(['sh', 'bash', 'zsh']);
const JS_EXTS = new Set(['js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx']);
const REGEX_LITERAL_EXTS = new Set(['js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'rb']);
const REGEX_KEYWORDS = new Set(['return', 'case', 'throw', 'in', 'of', 'typeof', 'void', 'delete', 'yield', 'await', 'else', 'do', 'new']);
const REGEX_PRECEDERS = new Set(['(', '[', '{', ':', ';', ',', '=', '!', '&', '|', '?', '+', '-', '*', '%', '^', '~', '<', '>']);

function scanRegexLiteral(content, start) {
  let inClass = false;
  for (let i = start + 1; i < content.length; i += 1) {
    const ch = content[i];
    if (ch === '\n' || ch === '\r') return -1;
    if (ch === '\\') {
      if (i + 1 >= content.length || content[i + 1] === '\n' || content[i + 1] === '\r') return -1;
      i += 1;
      continue;
    }
    if (ch === '[') {
      inClass = true;
    } else if (ch === ']' && inClass) {
      inClass = false;
    } else if (ch === '/' && !inClass) {
      let end = i;
      while (end + 1 < content.length && /[a-z]/i.test(content[end + 1])) end += 1;
      return end;
    }
  }
  return -1;
}

/**
 * Build a mask indicating which character positions are executable code
 * (skipping line comments, block comments, strings, regex literals, and template text
 * while unmasking `${...}` template interpolations).
 * @param {string} content
 * @param {string} [filePath]
 * @returns {Uint8Array}
 */
function codeMask(content, filePath = '') {
  const ext = typeof filePath === 'string' ? (filePath.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase() || '') : '';
  const allHashComments = HASH_COMMENT_EXTS.has(ext);
  const isPhp = ext === 'php';
  const isShell = SHELL_EXTS.has(ext);
  const jsShebangOnly = JS_EXTS.has(ext);
  const allowRegexLiterals = ext === '' || REGEX_LITERAL_EXTS.has(ext);
  const mask = new Uint8Array(content.length);
  /** @type {'code' | 'line' | 'block' | 'single' | 'double' | 'template'} */
  let state = 'code';
  let canStartRegex = true;
  let lastNonWs = '';
  /** @type {number[]} */
  const templateBraceStack = [];

  for (let at = 0; at < content.length; at += 1) {
    const char = content[at];
    const next = content[at + 1];
    if (state === 'code') {
      if (char === '/' && next === '/') {
        state = 'line';
        at += 1;
      } else if (char === '/' && next === '*') {
        state = 'block';
        at += 1;
      } else if (
        char === '#'
        && (allHashComments
          ? !(isPhp && next === '[')
          : isShell
            ? (at === 0 || /[\s;&|()]/.test(content[at - 1]))
            : jsShebangOnly
              ? (at === 0 && next === '!')
              : (at === 0 || /\s/.test(content[at - 1])))
      ) {
        // `#` opens a comment in rb/py/php (except PHP 8+ `#[Attr]`); shell comments start at
        // token boundaries (`foo#bar` stays a word); JS/TS allow `#!` shebangs only (`#priv` stays code).
        state = 'line';
      } else if (char === "'") {
        state = 'single';
      } else if (char === '"') {
        state = 'double';
      } else if (char === '`') {
        state = 'template';
      } else if (allowRegexLiterals && char === '/' && canStartRegex) {
        const regexEnd = scanRegexLiteral(content, at);
        if (regexEnd >= 0) {
          at = regexEnd;
          canStartRegex = false;
          lastNonWs = '/';
        } else {
          mask[at] = 1;
          canStartRegex = true;
          lastNonWs = '/';
        }
      } else if (char === '}' && templateBraceStack.length > 0) {
        templateBraceStack[templateBraceStack.length - 1] -= 1;
        if (templateBraceStack[templateBraceStack.length - 1] === 0) {
          templateBraceStack.pop();
          state = 'template';
        } else {
          mask[at] = 1;
          canStartRegex = false;
          lastNonWs = '}';
        }
      } else if (char === '{' && templateBraceStack.length > 0) {
        templateBraceStack[templateBraceStack.length - 1] += 1;
        mask[at] = 1;
        canStartRegex = true;
        lastNonWs = '{';
      } else if (/[A-Za-z_$]/.test(char)) {
        let end = at;
        while (end + 1 < content.length && /[A-Za-z0-9_$]/.test(content[end + 1])) end += 1;
        const word = content.slice(at, end + 1);
        for (let k = at; k <= end; k += 1) mask[k] = 1;
        canStartRegex = lastNonWs !== '.' && REGEX_KEYWORDS.has(word);
        lastNonWs = content[end];
        at = end;
      } else {
        mask[at] = 1;
        if (!/\s/.test(char)) {
          canStartRegex = REGEX_PRECEDERS.has(char);
          lastNonWs = char;
        }
      }
      continue;
    }
    if (state === 'line') {
      if (char === '\n') state = 'code';
      continue;
    }
    if (state === 'block') {
      if (char === '*' && next === '/') {
        state = 'code';
        at += 1;
      }
      continue;
    }
    if (state === 'template') {
      if (char === '\\') {
        at += 1;
      } else if (char === '$' && next === '{') {
        templateBraceStack.push(1);
        at += 1;
        state = 'code';
        canStartRegex = true;
        lastNonWs = '{';
      } else if (char === '`') {
        state = 'code';
        canStartRegex = false;
        lastNonWs = '`';
      }
      continue;
    }
    if (char === '\\') {
      at += 1;
    } else if (state === 'single' && char === "'") {
      state = 'code';
      canStartRegex = false;
      lastNonWs = "'";
    } else if (state === 'double' && char === '"') {
      state = 'code';
      canStartRegex = false;
      lastNonWs = '"';
    } else if (char === '\n') {
      state = 'code';
    }
  }
  return mask;
}

/**
 * @param {Uint8Array} mask
 * @param {number} index
 * @param {number} length
 */
function isCode(mask, index, length) {
  for (let at = index; at < index + length; at += 1) {
    if (mask[at] !== 1) return false;
  }
  return true;
}

/**
 * @param {string} content
 * @param {number} line
 */
function lineAt(content, line) {
  return content.split('\n')[line - 1] ?? '';
}

/**
 * Order operators according to an optional preferred operator list.
 * @param {Array<string | {id: string, description?: string, pattern: RegExp, replace: string}>} [preferredOperators]
 * @returns {ReadonlyArray<{id: string, description?: string, pattern: RegExp, replace: string}>}
 */
function resolveOperators(preferredOperators) {
  if (!Array.isArray(preferredOperators) || preferredOperators.length === 0) {
    return MUTATION_OPERATORS;
  }
  const objectOps = preferredOperators.filter(
    /** @returns {op is {id: string, description?: string, pattern: RegExp, replace: string}} */
    (op) => Boolean(op && typeof op === 'object' && op.pattern instanceof RegExp && typeof op.replace === 'string'),
  );
  if (objectOps.length > 0) return objectOps;
  const byId = new Map(MUTATION_OPERATORS.map((op) => [op.id, op]));
  const preferred = [];
  const seen = new Set();
  for (const id of preferredOperators) {
    if (typeof id === 'string' && byId.has(id) && !seen.has(id)) {
      seen.add(id);
      const found = byId.get(id);
      if (found) preferred.push(found);
    }
  }
  for (const op of MUTATION_OPERATORS) {
    if (!seen.has(op.id)) preferred.push(op);
  }
  return preferred;
}

/**
 * Apply the first matching mechanical mutation operator to `sourceText`,
 * mutating only the first executable-code occurrence.
 * @param {string} sourceText
 * @param {Array<string | {id: string, description?: string, pattern: RegExp, replace: string}>} [preferredOperators]
 * @param {{filePath?: string}} [options]
 * @returns {{ok: true, operator: string, description: string, line: number, before: string, after: string, patched: string} | {ok: false, reason: string}}
 */
export function applyFirstMutation(sourceText, preferredOperators, options = {}) {
  if (typeof sourceText !== 'string' || !sourceText) {
    return { ok: false, reason: 'source text must be a non-empty string' };
  }
  const operators = resolveOperators(preferredOperators);
  if (!operators.length) {
    return { ok: false, reason: 'no valid mutation operators available' };
  }
  const mask = codeMask(sourceText, options?.filePath);
  for (const operator of operators) {
    const pattern = new RegExp(operator.pattern.source, 'g');
    let match;
    while ((match = pattern.exec(sourceText)) !== null) {
      const index = match.index;
      if (!isCode(mask, index, match[0].length)) continue;
      const patched = sourceText.slice(0, index) + operator.replace + sourceText.slice(index + match[0].length);
      const line = sourceText.slice(0, index).split('\n').length;
      return {
        ok: true,
        operator: operator.id,
        description: operator.description || operator.id,
        line,
        before: lineAt(sourceText, line).trim(),
        after: lineAt(patched, line).trim(),
        patched,
      };
    }
  }
  return { ok: false, reason: 'no matching mutation operator found in code' };
}

const SKIP_DIRECTORIES = /(^|\/)(node_modules|dist|build|out|coverage|vendor|\.git|__snapshots__|\.worktrees)(\/|$)/;
const SOURCE_EXTENSIONS = /\.(ts|tsx|js|jsx|mjs|cjs|java|go|rs|c|cc|cpp|cs|kt|swift|php|rb)$/;
const TEST_FILE = /(^|\/)(test|tests|spec|__tests__)(\/|$)|\.(test|spec)\.[a-z]+$/;

/**
 * Return true if `relativePath` is a non-test, non-generated source file suitable for mutation.
 * @param {string} relativePath
 * @returns {boolean}
 */
export function isMutationCandidate(relativePath) {
  if (typeof relativePath !== 'string' || !relativePath) return false;
  const normalized = relativePath.replace(/\\/g, '/');
  if (SKIP_DIRECTORIES.test(normalized)) return false;
  if (TEST_FILE.test(normalized)) return false;
  return SOURCE_EXTENSIONS.test(normalized);
}
