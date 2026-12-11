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

  const beginCount = lineOffsets.filter(l => l.lineText.replace(/[ \t]+$/, '') === BEGIN).length;
  const endCount = lineOffsets.filter(l => l.lineText.replace(/[ \t]+$/, '') === END).length;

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
      let inPreamble = true;
      let tripleDelim = null;
      for (const entry of lineOffsets) {
        const line = entry.lineText.trim();
        if (tripleDelim) {
          if (line.includes(tripleDelim)) tripleDelim = null;
          continue;
        }
        if (!line || line.startsWith('#')) continue;
        const opensTriple = (d) => {
          const m = /^\S+\s*=\s*("""|''')(.*)$/.exec(line);
          return m && m[1] === d ? !m[2].includes(d) : false;
        };
        if (opensTriple('"""')) { tripleDelim = '"""'; continue; }
        if (opensTriple("'''")) { tripleDelim = "'''"; continue; }
        if (line.startsWith('[')) {
          inPreamble = false;
          const tbl = /^\[\s*([A-Za-z0-9_-]+)\s*\](?:\s*(?:#.*)?)?$/.exec(line);
          if (tbl && desiredArrayTables.has(tbl[1])) {
            return { action: 'refused', detail: `existing TOML declaration for "${tbl[1]}" conflicts with managed [[${tbl[1]}]] block; left untouched`, sha: desiredSha };
          }
          continue;
        }
        if (inPreamble) {
          const kv = /^([A-Za-z0-9_-]+)\s*=/.exec(line);
          if (kv && desiredArrayTables.has(kv[1])) {
            return { action: 'refused', detail: `existing TOML declaration for "${kv[1]}" conflicts with managed [[${kv[1]}]] block; left untouched`, sha: desiredSha };
          }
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
  const beginEntry = lineOffsets.find(l => l.lineText.replace(/[ \t]+$/, '') === BEGIN);
  const endEntry = lineOffsets.find(l => l.lineText.replace(/[ \t]+$/, '') === END);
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
