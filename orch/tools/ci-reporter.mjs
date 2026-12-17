// Node emits a summary from the test file and another from the parent.
// A clean exit with only a prefix of the events is not a complete report.
// The built-in spec reporter runs alongside this one for human diagnostics.
export default async function* evidence(source) {
  const names = [], skips = [];
  let fileSummary, summary;
  for await (const { type, data } of source) {
    if (type === 'test:pass' && data.details.type !== 'suite') {
      (data.skip ? skips : names).push(data.name);
    }
    if (type === 'test:summary') {
      if (data.file) fileSummary = data;
      else summary = data;
    }
  }

  const { tests, passed: pass, failed: fail, cancelled, skipped, todo } = summary.counts;
  const counts = { tests, pass, fail, cancelled, skipped };
  const complete = summary.success && fileSummary?.success && !todo &&
    tests === fileSummary.counts.tests && tests === pass + skipped &&
    pass === names.length && skipped === skips.length;
  yield JSON.stringify({ counts, names, skips, complete });
}
