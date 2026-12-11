// Managed TOML block utilities
import crypto from 'node:crypto';
import { OrchError } from './errors.mjs';

export const BEGIN = '# >>> orch (managed block, do not edit) >>>';
export const END = '# <<< orch <<<';

/**
 * Return the managed block text for a given body.
 * The body is trimmed of trailing blank lines.
 * Throws OrchError if any line of the body is exactly BEGIN or END.
 */
export function blockText(body) {
  // Split into lines (LF only). Input may contain CRLF but tests use LF.
  const lines = body.split('\n');
  // Remove trailing blank lines (empty strings).
  let end = lines.length;
  while (end > 0 && lines[end - 1] === '') {
    end--;
  }
  const trimmedLines = lines.slice(0, end);
  // Validate markers are not present as whole lines.
  for (const line of trimmedLines) {
    if (line === BEGIN || line === END) {
      throw new OrchError('body contains a managed block marker line', 'orch-error');
    }
  }
  const cleanedBody = trimmedLines.join('\n');
  return `${BEGIN}\n${cleanedBody}\n${END}\n`;
}

// A TOML key segment: basic string, literal string or bare key.
const KEY = String.raw`(?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)`;
const ASSIGN = new RegExp(String.raw`^\s*${KEY}(?:\s*\.\s*${KEY})*\s*=\s*(.*)$`);
// The first segment of a key or table header, captured as basic / literal / bare.
const ROOT = String.raw`\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))`;
const HEADER = new RegExp(String.raw`^\[(\[)?${ROOT}\s*(\.|\])`);
const KEY_ROOT = new RegExp(String.raw`^${ROOT}\s*(\.|=)`);

function closesTriple(text, delim) {
  return delim === '"""' ? /(?:^|[^\\])(?:\\\\)*"""/.test(text) : text.includes("'''");
}

/** The root name from ROOT's three captures: basic string, literal string, bare key. */
function rootName(basic, literal, bare) {
  if (basic !== undefined) { try { return JSON.parse(`"${basic}"`); } catch { return basic; } }
  return literal ?? bare;
}

/**
 * For each line, whether it continues a multiline string opened on an earlier line
 * (basic or literal, after a bare, quoted or dotted key). Such lines are string content:
 * never a marker, table header or declaration.
 * @param {string[]} lines
 * @returns {boolean[]}
 */
export function multilineStringLines(lines) {
  const inside = [];
  let delim = null;
  for (const ln of lines) {
    if (delim) {
      inside.push(true);
      if (closesTriple(ln, delim)) delim = null;
      continue;
    }
    inside.push(false);
    const m = ASSIGN.exec(ln);
    if (!m) continue;
    const value = m[1].trimStart();
    for (const d of ['"""', "'''"]) {
      if (value.startsWith(d)) {
        if (!closesTriple(value.slice(3), d)) delim = d;
        break;
      }
    }
  }
  return inside;
}

/**
 * Plan how to create / update a TOML file that contains a managed block.
 * Returns {action, detail, sha, content?} according to the spec.
 */
export function planManagedToml(existing, body, { recordedSha = null, update = false } = {}) {
  const desiredBlockLF = blockText(body);
  const desiredSha = crypto.createHash('sha256').update(desiredBlockLF).digest('hex');
  const shaOf = txt => crypto.createHash('sha256').update(txt).digest('hex');

  // Case: file does not exist
  if (existing === null) {
    return { action: 'create', detail: 'file does not exist', sha: desiredSha, content: desiredBlockLF };
  }

  // Detect line ending style and BOM
  const hasCRLF = /\r\n/.test(existing);
  const newline = hasCRLF ? '\r\n' : '\n';
  const hasBOM = existing.startsWith('\uFEFF');

  // Convert desired block to file's line ending style
  const desiredBlock = desiredBlockLF.replace(/\n/g, newline);

  // Build line-offset map: each entry is { lineText (without trailing whitespace), offset (char pos in existing) }
  // Handle BOM: if present, skip it when comparing the first line to markers
  let offset = 0;
  const lineOffsets = [];
  let lineStart = hasBOM ? 1 : 0;
  while (offset < existing.length) {
    const lfPos = existing.indexOf('\n', lineStart);
    const lineEnd = lfPos === -1 ? existing.length : lfPos;
    let lineText = existing.slice(lineStart, lineEnd);
    // Remove trailing CR if present
    if (lineText.endsWith('\r')) {
      lineText = lineText.slice(0, -1);
    }
    lineOffsets.push({ lineText, offset: lineStart });
    if (lfPos === -1) break;
    lineStart = lfPos + 1;
    offset = lineStart;
  }

  // Marker lines count only outside multiline strings: a copy of the block inside an
  // owner's string is neither proof of installation nor ours to replace.
  const inString = multilineStringLines(lineOffsets.map((l) => l.lineText));
  const isMarker = (l, i, marker) => !inString[i] && l.lineText.replace(/[ \t]+$/, '') === marker;
  const beginCount = lineOffsets.filter((l, i) => isMarker(l, i, BEGIN)).length;
  const endCount = lineOffsets.filter((l, i) => isMarker(l, i, END)).length;

  // No markers present – append case
  if (beginCount === 0 && endCount === 0) {
    if (existing === '') {
      return { action: 'update', detail: 'empty file', sha: desiredSha, content: desiredBlock };
    }
    const desiredArrayTables = new Set();
    for (const ln of desiredBlockLF.split('\n')) {
      const m = /^\s*\[\[\s*([A-Za-z0-9_.-]+?)\s*\]\]/.exec(ln);
      if (m) desiredArrayTables.add(m[1].split('.')[0]);
    }
    if (desiredArrayTables.size > 0) {
      // Any other declaration of the same root (a table, a sub-table, a dotted or quoted
      // key, a plain value) makes the appended [[root]] invalid TOML: refuse instead.
      // An existing [[root]] array of tables is compatible.
      const refuse = (root) => ({ action: 'refused', detail: `existing TOML declaration for "${root}" conflicts with managed [[${root}]] block; left untouched`, sha: desiredSha });
      let inPreamble = true;
      for (let i = 0; i < lineOffsets.length; i++) {
        if (inString[i]) continue;
        const line = lineOffsets[i].lineText.trim();
        if (!line || line.startsWith('#')) continue;
        if (line.startsWith('[')) {
          inPreamble = false;
          const h = HEADER.exec(line);
          if (!h) continue;
          const root = rootName(h[2], h[3], h[4]);
          const arrayOfRoot = h[1] !== undefined && h[5] === ']';
          if (desiredArrayTables.has(root) && !arrayOfRoot) return refuse(root);
          continue;
        }
        if (inPreamble) {
          const k = KEY_ROOT.exec(line);
          const root = k ? rootName(k[1], k[2], k[3]) : null;
          if (root !== null && desiredArrayTables.has(root)) return refuse(root);
        }
      }
    }
    let prefix = existing;
    // Ensure existing ends with a newline
    if (!prefix.endsWith('\n') && !prefix.endsWith('\r')) {
      prefix += newline;
    }
    const content = prefix + newline + desiredBlock;
    return { action: 'update', detail: 'append block', sha: desiredSha, content };
  }

  // Marker sanity checks
  if (beginCount !== 1 || endCount !== 1) {
    return { action: 'refused', detail: 'incorrect marker count', sha: desiredSha };
  }
  const beginEntry = lineOffsets.find((l, i) => isMarker(l, i, BEGIN));
  const endEntry = lineOffsets.find((l, i) => isMarker(l, i, END));
  if (!beginEntry || !endEntry || beginEntry.offset > endEntry.offset) {
    return { action: 'refused', detail: 'marker order issue', sha: desiredSha };
  }

  // Extract current block using character offsets from lineOffsets
  const beginPos = beginEntry.offset;
  const endPos = endEntry.offset;
  // Find the end of the line after END marker (including its newline characters)
  let afterEndIdx = endPos + endEntry.lineText.length;
  let afterEndLineEnd = existing.indexOf('\n', afterEndIdx);
  if (afterEndLineEnd === -1) {
    afterEndLineEnd = existing.length;
  } else {
    afterEndLineEnd += 1;
  }
  const currentBlock = existing.slice(beginPos, afterEndLineEnd);
  const currentBlockLF = currentBlock.replace(/\r\n/g, '\n');
  const normalizeMarkerLine = (ln) => {
    const trimmed = ln.replace(/[ \t]+$/, '');
    return trimmed === BEGIN || trimmed === END ? trimmed : ln;
  };

  // Handle END at EOF without trailing newline (rule 8)
  const endAtEOFNoNewline = afterEndIdx === existing.length;
  const currentBlockLFForCompare = (endAtEOFNoNewline ? currentBlockLF + '\n' : currentBlockLF)
    .split('\n')
    .map(normalizeMarkerLine)
    .join('\n');
  if (currentBlockLFForCompare === desiredBlockLF) {
    return { action: 'unchanged', detail: 'block already up-to-date', sha: desiredSha };
  }

  const currentSha = shaOf(currentBlockLFForCompare);
  if (recordedSha && currentSha === recordedSha) {
    if (update) {
      const replacementBlock = endAtEOFNoNewline ? desiredBlock.slice(0, -newline.length) : desiredBlock;
      const newContent = existing.slice(0, beginPos) + replacementBlock + existing.slice(beginPos + currentBlock.length);
      return { action: 'update', detail: 'replace stale block', sha: desiredSha, content: newContent };
    }
    return { action: 'stale', detail: 'recorded but not updated', sha: desiredSha };
  }

  return { action: 'conflict', detail: 'owner edited block', sha: desiredSha };
}
