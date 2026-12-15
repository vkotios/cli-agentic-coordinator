import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readPolicy, testInventory, validatePolicy, sourceInventory, createPlan } from './ci-plan.mjs';
const ROOT = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
export function checkRequiredJobs(results, required) { const names = [...(required.full ? ['full'] : ['plan', 'commit', ...(required.integration ? ['integration'] : []), ...(required.stress ? ['stress'] : [])]), ...(required.security ? ['security'] : []), ...(required.lint ? ['lint'] : [])]; for (const name of names)
    if (results[name] !== 'success')
        throw Error(`Required ${name} job did not succeed: ${results[name] ?? 'missing'}`); return true; }
function runTests(root, files, concurrency, stress, quiet, deadlineMs) {
    return new Promise(resolve => {
        /** @type {NodeJS.ProcessEnv} */
        const env = { ...process.env, FORCE_COLOR: '0', NODE_DISABLE_COLORS: '1', ORCH_TEST_REPS: stress ? 'stress' : '1' };
        for (const key of Object.keys(env))
            if (/^ORCH_.*_REPS$/.test(key) && key !== 'ORCH_TEST_REPS')
                delete env[key];
        // A nested runner must start a new test process, not inherit Node's IPC test context.
        delete env.NODE_TEST_CONTEXT;
        const args = ['--test', `--test-concurrency=${concurrency}`, '--test-force-exit', '--test-timeout=1800000', '--test-reporter=spec', ...files.map(f => path.join(root, f))], started = Date.now();
        let tail = '', launchError = null, timedOut = false, timer = null;
        const child = spawn(process.execPath, args, { cwd: path.join(root, 'orch'), env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        if (deadlineMs)
            timer = setTimeout(() => { timedOut = true; child.kill(); }, deadlineMs);
        const output = (chunk, stream) => { if (!quiet)
            stream.write(chunk); tail = (tail + chunk.toString()).slice(-2 * 1024 * 1024); };
        child.stdout.on('data', b => output(b, process.stdout));
        child.stderr.on('data', b => output(b, process.stderr));
        child.on('error', e => { launchError = e.message; });
        child.on('close', (code, signal) => { if (timer) clearTimeout(timer); const counts = {}; for (const key of ['tests', 'pass', 'fail', 'cancelled', 'skipped']) {
            const m = [...tail.matchAll(new RegExp(`(?:ℹ|#)\\s+${key}\\s+(\\d+)\\s*$`, 'gm'))];
            counts[key] = m.length ? Number(m.at(-1)[1]) : null;
        } const skips = [...new Set([...tail.matchAll(/^\s*◌\s+(.+?)\s+\(\d+(?:\.\d+)?ms\)\s+# SKIP/gm)].map(m => m[1]))];
        const valid = Object.values(counts).every(v => v !== null) && counts.tests > 0 && counts.fail === 0 && counts.cancelled === 0; resolve({ files, concurrency, elapsedMs: Date.now() - started, code: timedOut || code !== 0 || !valid || launchError ? (code || 1) : 0, signal, counts, skips, ...(timedOut ? { timedOut: true } : {}), ...(launchError ? { error: launchError } : {}) }); });
    });
}
// Each allowlisted file owns a temporary repository and state directory, uses
// no shared port and runs in a separate process. Unknown files stay exclusive.
export function serialBatches(group, serialOnly = false) {
    const isolated = new Set(serialOnly ? [] : group.isolatedFiles);
    return [
        { files: group.files.filter(f => isolated.has(f)), concurrency: 2 },
        { files: group.files.filter(f => !isolated.has(f)), concurrency: 1 },
    ].filter(batch => batch.files.length);
}
/** @param {{quiet?: boolean, label?: string, stress?: boolean, deadlineMs?: number}} [options] */
export async function executeGroups(root, policy, ids, options = {}) {
    const { quiet = false, label = 'subset', stress = false, deadlineMs } = options;
    const unique = [...new Set(ids)];
    for (const id of unique)
        if (!policy.groups[id])
            throw Error('Unknown CI group ' + id);
    const parallel = unique.filter(id => policy.groups[id].execution === 'parallel'), serial = unique.filter(id => policy.groups[id].execution === 'serial'), phases = [], started = Date.now();
    if (parallel.length) {
        if (!quiet)
            console.log(`CI ${label}: isolated batch (${parallel.join(', ')}), at most 2 files at once`);
        const r = await runTests(root, parallel.flatMap(id => policy.groups[id].files), 2, stress, quiet, deadlineMs);
        phases.push({ groups: parallel, ...r });
    }
    for (const id of serial) {
        if (phases.some(p => p.code !== 0)) break;
        // Every batch of the group runs even after a failure, so one bad batch
        // cannot hide the remaining files' results behind a later rerun.
        for (const { files, concurrency } of serialBatches(policy.groups[id], stress || process.env.ORCH_CI_SERIAL_NATIVE === '1')) {
            if (!quiet)
                console.log(`CI ${label}: ${id}, ${files.length} files, concurrency ${concurrency}`);
            const r = await runTests(root, files, concurrency, stress, quiet, deadlineMs);
            phases.push({ groups: [id], ...r });
        }
    }
    const result = { scope: label, groups: unique, stress, elapsedMs: Date.now() - started, code: phases.some(p => p.code !== 0) ? 1 : 0, phases };
    if (!quiet)
        console.log('CI_RESULT ' + JSON.stringify(result));
    return result;
}
/** Run an explicit file list (the registered stress files) as one serial batch,
 * instead of re-running every group. `--mode full` still runs all groups. */
export async function executeFiles(root, files, { quiet = false, label = 'files', stress = false } = {}) {
    const unique = [...new Set(files)];
    if (!unique.length)
        throw Error('No CI files to run');
    const started = Date.now();
    if (!quiet)
        console.log(`CI ${label}: stress files (${unique.join(', ')}), one file at a time`);
    const r = await runTests(root, unique, 1, stress, quiet);
    const result = { scope: label, groups: [label], files: unique, stress, elapsedMs: Date.now() - started, code: r.code, phases: [{ groups: [label], ...r }] };
    if (!quiet)
        console.log('CI_RESULT ' + JSON.stringify(result));
    return result;
}
export function runStressMode(root, policy, options = {}) {
    return executeFiles(root, policy.stress, { label: 'stress', stress: true, ...options });
}
export function saveResult(root, result) { const dir = path.join(root, 'orch/.state-test/ci-results'); fs.mkdirSync(dir, { recursive: true }); const file = path.join(dir, `${result.scope}-${Date.now()}-${process.pid}.json`); fs.writeFileSync(file, JSON.stringify(result, null, 2) + '\n'); if (process.env.GITHUB_STEP_SUMMARY) {
    const rows = result.phases.map(p => `| ${p.groups.join(', ')} | ${p.counts.tests ?? 'unavailable'} | ${p.counts.pass ?? 'unavailable'} | ${p.counts.fail ?? 'unavailable'} | ${p.counts.skipped ?? 'unavailable'} | ${(p.elapsedMs / 1000).toFixed(1)} |`);
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n### ${result.scope} checks (${result.code === 0 ? 'passed' : 'failed'})\n\nThis reports only the selected groups; full acceptance is a separate result.\n\n| Groups | Tests | Passed | Failed | Skipped | Seconds |\n|---|---:|---:|---:|---:|---:|\n${rows.join('\n')}\n`);
} return file; }
async function main() {
    const args = process.argv.slice(2), value = k => { const i = args.indexOf(k); return i < 0 ? undefined : args[i + 1]; };
    if (args.includes('--gate')) {
        const full = process.env.CI_FULL_REQUIRED === 'true', raw = JSON.parse(process.env.CI_JOB_RESULTS ?? '{}'), results = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, typeof v === 'string' ? v : v.result]));
        checkRequiredJobs(results, { full, integration: process.env.CI_INTEGRATION_REQUIRED === 'true', stress: process.env.CI_STRESS_REQUIRED === 'true', security: process.env.CI_SECURITY_REQUIRED === 'true', lint: process.env.CI_LINT_REQUIRED === 'true' });
        console.log('All required CI jobs succeeded');
        return;
    }
    const mode = value('--mode') ?? 'commit', policy = readPolicy(ROOT);
    validatePolicy(policy, testInventory(ROOT), sourceInventory(ROOT));
    let ids;
    if (mode === 'commit')
        ids = Object.keys(policy.groups).filter(id => policy.groups[id].stage === 'commit');
    else if (mode === 'integration') {
        const id = value('--group');
        if (!id || policy.groups[id]?.stage !== 'integration')
            throw Error('Expected a registered integration group');
        ids = [id];
    }
    else if (mode === 'full')
        ids = Object.keys(policy.groups);
    else if (mode === 'stress') {
        const result = await runStressMode(ROOT, policy);
        saveResult(ROOT, result);
        process.exitCode = result.code;
        return;
    }
    else if (mode === 'affected') {
        const plan = await createPlan({ base: value('--base'), head: value('--head') ?? 'HEAD' });
        console.log('CI_PLAN ' + JSON.stringify(plan));
        ids = [...plan.commit, ...plan.integration];
    }
    else
        throw Error('Unknown CI mode ' + mode);
    const result = await executeGroups(ROOT, policy, ids, { label: mode, stress: false });
    saveResult(ROOT, result);
    process.exitCode = result.code;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
    main().catch(e => { console.error(e.message); process.exitCode = 1; });
