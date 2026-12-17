import { realpathSync } from 'node:fs';

// Node emits a summary from the test file and another from the parent.
// A clean exit with only a prefix of the events is not a complete report.
// The built-in spec reporter runs alongside this one for human diagnostics.
export default async function* evidence(source) {
  const passes = [], skips = [];
  let fileSummary, summary;
  for await (const { type, data } of source) {
    if (type === 'test:pass' && data.details.type !== 'suite') {
      if (data.skip) skips.push(data.name);
      else passes.push({ name: data.name, file: data.file, line: data.line, column: data.column, nesting: data.nesting });
    }
    if (type === 'test:summary') {
      if (data.file) fileSummary = data;
      else summary = data;
    }
  }

  // The file summary uses the CLI path, while test locations resolve symlinks.
  // Keep only relative positions in evidence shared between OSs.
  const file = fileSummary && realpathSync(fileSummary.file);
  const names = passes.map(p => p.name);
  const sites = passes.map(p => p.nesting === 0 && p.file === file ? `${p.line}:${p.column}` : null);
  const { tests, passed: pass, failed: fail, cancelled, skipped, todo } = summary.counts;
  const counts = { tests, pass, fail, cancelled, skipped };
  const complete = summary.success && fileSummary?.success && !todo &&
    tests === fileSummary.counts.tests && tests === pass + skipped &&
    pass === names.length && skipped === skips.length;
  yield JSON.stringify({ counts, names, sites, skips, complete });
}
