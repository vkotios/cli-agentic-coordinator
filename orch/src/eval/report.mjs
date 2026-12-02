// Evaluation report (Phase 4): aggregate saved eval run records.
//
// Run records live under `<state-root>/eval/runs/<eval-run-id>.json` (the state
// root defaults to `orch/.state`; pass `--state-root` to point at another
// directory, e.g. a `.orch-state` folder). `orch eval report` reads those files
// and aggregates per (case, route):
//   - pass rate over ALL runs (failed and aborted runs stay in the denominator),
//   - MEDIAN wall time over ALL runs (failed and aborted runs stay in the median),
//   - median diff delta vs the reference (implement cases only),
//   - usage coverage: the fraction of runs where each usage field was reported
//     (unreported stays `null` in the record, never coerced to 0),
//   - reviewer-canary score: seeded defects found vs false alarms.
// No tier re-ranking or ladder selection lives here: the owner sets the ladder.
import fs from 'node:fs';
import path from 'node:path';
import { OrchError } from '../errors.mjs';
import { loadConfig } from '../config.mjs';
import { nowIso } from '../util.mjs';

export function evalRoot(cfg) {
  return path.join(cfg.stateRoot, 'eval');
}

export function evalRunsDir(cfg) {
  return path.join(evalRoot(cfg), 'runs');
}

export function evalWorktreesDir(cfg) {
  return path.join(evalRoot(cfg), 'worktrees');
}

/** Median of the finite numbers in `values`; `null` when there are none. */
export function median(values) {
  const nums = (values || []).filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (!nums.length) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

function readRecord(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** All saved eval run records, optionally filtered to one case id.
 * @param {{caseId?: string}} [opts]
 */
export function listEvalRuns(cfg, opts = {}) {
  const { caseId } = opts;
  const dir = evalRunsDir(cfg);
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
  } catch {
    files = [];
  }
  return files
    .map((f) => readRecord(path.join(dir, f)))
    .filter((r) => r && typeof r === 'object' && (!caseId || r.case_id === caseId));
}

/**
 * Aggregate records into one row per (case_id, case_version, case_hash, route).
 * Failed and aborted runs are never excluded from denominators or medians.
 */
export function aggregateEvalRuns(records) {
  const groups = new Map();
  for (const record of records || []) {
    const reviewRoute = record.kind === 'reviewer-canary' ? (record.review_route || null) : null;
    const key = `${record.case_id || '?'}|${record.case_version || '?'}|${record.case_hash || '?'}|${record.route || '?'}|${reviewRoute || ''}`;
    if (!groups.has(key)) {
      groups.set(key, {
        case_id: record.case_id || null,
        case_version: record.case_version || null,
        case_hash: record.case_hash || null,
        kind: record.kind || null,
        route: record.route || null,
        review_route: reviewRoute,
        records: [],
      });
    }
    groups.get(key).records.push(record);
  }
  const rows = [];
  for (const group of groups.values()) {
    const runs = group.records;
    const passed = runs.filter((r) => r.status === 'pass').length;
    const failed = runs.filter((r) => r.status === 'fail').length;
    const aborted = runs.filter((r) => r.status === 'aborted').length;
    const coverage = {};
    for (const field of ['tokens_in', 'tokens_out', 'cost', 'wall_s']) {
      const reported = runs.filter((r) => r.usage && r.usage[field] !== null && r.usage[field] !== undefined).length;
      coverage[field] = runs.length ? reported / runs.length : null;
    }
    let canary = null;
    if (group.kind === 'reviewer-canary') {
      const seeded = runs.reduce((n, r) => n + ((r.canary && r.canary.seeded) || []).length, 0);
      const found = runs.reduce((n, r) => n + ((r.canary && r.canary.found) || []).length, 0);
      const falseAlarms = runs.reduce((n, r) => n + ((r.canary && r.canary.false_alarms) || 0), 0);
      canary = {
        seeded,
        found,
        found_rate: seeded ? found / seeded : null,
        false_alarms: falseAlarms,
        median_false_alarms: median(runs.map((r) => (r.canary ? r.canary.false_alarms : null))),
      };
    }
    rows.push({
      case_id: group.case_id,
      case_version: group.case_version,
      case_hash: group.case_hash,
      kind: group.kind,
      route: group.route,
      review_route: group.review_route,
      runs: runs.length,
      passed,
      failed,
      aborted,
      pass_rate: runs.length ? passed / runs.length : null,
      median_wall_s: median(runs.map((r) => r.wall_s)),
      median_diff_delta: median(runs.map((r) => (r.diff ? r.diff.delta_vs_reference : null))),
      usage_coverage: coverage,
      canary,
    });
  }
  rows.sort((a, b) => (
    String(a.case_id).localeCompare(String(b.case_id)) ||
    String(a.case_version).localeCompare(String(b.case_version)) ||
    String(a.case_hash).localeCompare(String(b.case_hash)) ||
    String(a.route).localeCompare(String(b.route)) ||
    String(a.review_route || '').localeCompare(String(b.review_route || ''))
  ));
  return rows;
}

/** Build the full report object for `orch eval report`.
 * @param {{caseId?: string}} [opts]
 */
export function buildEvalReport(cfg, opts = {}) {
  const { caseId } = opts;
  const records = listEvalRuns(cfg, { caseId });
  return {
    version: 1,
    generated_at: nowIso(),
    case: caseId || null,
    runs: records.length,
    rows: aggregateEvalRuns(records),
  };
}

function pct(value) {
  return value === null || value === undefined ? 'n/a' : `${Math.round(value * 100)}%`;
}

function num(value, suffix = '') {
  if (value === null || value === undefined) return 'n/a';
  return `${Number.isInteger(value) ? value : Math.round(value * 100) / 100}${suffix}`;
}

function renderRow(row) {
  const hashTag = row.case_hash ? ` #${String(row.case_hash).slice(0, 8)}` : '';
  const reviewerTag = row.review_route ? ` (reviewer ${row.review_route})` : '';
  const lines = [
    `${row.case_id} (v${row.case_version || '?'}${hashTag}) [${row.kind}] via ${row.route}${reviewerTag}`,
    `  runs: ${row.runs} (pass ${row.passed}, fail ${row.failed}, aborted ${row.aborted})  pass rate: ${pct(row.pass_rate)}`,
    `  median wall: ${num(row.median_wall_s, 's')}  median diff delta vs reference: ${num(row.median_diff_delta, ' lines')}`,
    `  usage coverage: tokens_in ${pct(row.usage_coverage.tokens_in)}, tokens_out ${pct(row.usage_coverage.tokens_out)}, cost ${pct(row.usage_coverage.cost)}, wall_s ${pct(row.usage_coverage.wall_s)}`,
  ];
  if (row.canary) {
    lines.push(
      `  reviewer canary: defects found ${row.canary.found}/${row.canary.seeded} (${pct(row.canary.found_rate)})  false alarms: ${row.canary.false_alarms} total, median ${num(row.canary.median_false_alarms)} per run`,
    );
  }
  return lines.join('\n');
}

/**
 * `orch eval report [--case <id>] [--json]`
 * Reads saved records under `<state-root>/eval/runs/` and prints the aggregate.
 */
export async function reportEvalCommand(args, io = console) {
  const cfg = loadConfig(args['state-root']);
  const report = buildEvalReport(cfg, { caseId: args.case || null });
  if (args.json) {
    io.log(JSON.stringify(report, null, 2));
    return { ...report, exitCode: 0 };
  }
  if (!report.rows.length) {
    io.log(`no eval runs recorded${report.case ? ` for case ${report.case}` : ''} (run \`orch eval run --case <id> --route <cli:model>\` first)`);
    return { ...report, exitCode: 0 };
  }
  const lines = [`eval report (${report.runs} run${report.runs === 1 ? '' : 's'}${report.case ? `, case ${report.case}` : ''})`];
  for (const row of report.rows) lines.push('', renderRow(row));
  io.log(lines.join('\n'));
  return { ...report, exitCode: 0 };
}
