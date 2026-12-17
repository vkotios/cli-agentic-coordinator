import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { declaredTests, readPolicy, testInventory, validatePolicy, sourceInventory, createPlan } from './ci-plan.mjs';
const ROOT = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
const reporter = new URL('./ci-reporter.mjs', import.meta.url).href;
const fileTimeoutMs = 30 * 60 * 1000;

// Use the same checks at file completion and when accepting a shard.
export function verifyFile(root, file, result, platform) {
    const c = result?.counts;
    assert.ok(result?.code === 0 && c?.tests > 0, 'No executed tests in ' + file);
    assert.ok(c.tests === c.pass + c.skipped && c.fail === 0 && c.cancelled === 0, 'Invalid per-file counts in ' + file);
    assert.ok(Array.isArray(result.names) && result.names.length === c.pass, 'Incomplete pass names in ' + file);
    assert.ok(Array.isArray(result.skips) && result.skips.length === c.skipped, 'Incomplete skip names in ' + file);
    const { run, skip, generated } = declaredTests(root, file, platform);
    assert.deepEqual([...result.skips].sort(), skip.sort(), 'Unexpected or missing platform skip in ' + file);
    // A sibling loop or subtest cannot stand in for a missing declaration.
    const passed = result.names.filter((_, i) => !generated.includes(result.sites?.[i]));
    for (const name of run) {
        const index = passed.indexOf(name);
        assert.ok(index >= 0, 'Missing declared test "' + name + '" in ' + file);
        passed.splice(index, 1);
    }
    if (generated.length) {
        assert.ok(Array.isArray(result.sites) && result.sites.length === c.pass, 'Incomplete pass locations in ' + file);
        for (const site of generated)
            assert.ok(result.sites.includes(site), 'Missing generated test at ' + file + ':' + site);
    }
}

function runOneTestFile(root, file, stress, quiet, killers, deadline, reportDir) {
    return new Promise(resolve => {
        /** @type {NodeJS.ProcessEnv} */
        const env = { ...process.env, FORCE_COLOR: '0', NODE_DISABLE_COLORS: '1', ORCH_TEST_REPS: stress ? 'stress' : '1' };
        for (const key of Object.keys(env))
            if (/^ORCH_.*_REPS$/.test(key) && key !== 'ORCH_TEST_REPS')
                delete env[key];
        // A nested runner must start a new test process, not inherit Node's IPC test context.
        delete env.NODE_TEST_CONTEXT;
        const report = path.join(reportDir, randomUUID() + '.json');
        // Let Node flush test events. --test-force-exit can discard the last
        // events even when every test ran. Bound open handles from the parent.
        const args = ['--test', '--test-concurrency=1', '--test-timeout=' + fileTimeoutMs,
            '--test-reporter=spec', '--test-reporter-destination=stdout',
            '--test-reporter=' + reporter, '--test-reporter-destination=' + report, path.join(root, file)];
        const started = Date.now();
        let launchError = null, timedOut = false, settled = false;
        const child = spawn(process.execPath, args, { cwd: path.join(root, 'orch'), env, windowsHide: true, stdio: quiet ? 'ignore' : ['ignore', 'inherit', 'inherit'], detached: process.platform !== 'win32' });
        const killTree = () => {
            if (process.platform === 'win32') {
                try { execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 5000 }); }
                catch { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
            } else {
                try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
            }
        };
        const onDeadline = () => {
            if (timedOut || settled) return;
            timedOut = true;
            deadline.fired = true;
            killTree();
            setTimeout(() => finish(1, 'TIMEOUT'), 5000).unref();
        };
        const timer = setTimeout(onDeadline, fileTimeoutMs);
        killers.add(onDeadline);
        child.on('error', e => { launchError = e.message; });
        function finish(code, signal) {
            if (settled) return;
            settled = true;
            killers.delete(onDeadline);
            clearTimeout(timer);
            let parsed;
            try {
                parsed = JSON.parse(fs.readFileSync(report, 'utf8'));
            } catch (error) {
                launchError ??= 'Missing or unreadable test report: ' + error.message;
            }
            const counts = parsed?.counts ?? { tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0 };
            const valid = parsed?.complete && counts.tests > 0 && counts.fail === 0 && counts.cancelled === 0;
            const error = timedOut ? 'Test file exceeded its deadline' :
                launchError ?? (code !== 0 ? 'Test process failed (' + (signal ?? code) + ')' :
                    !valid ? 'Incomplete or empty test report' : null);
            if (error && !quiet) console.error(file + ': ' + error);
            resolve({ file, elapsedMs: Date.now() - started, code: error ? (code || 1) : 0, signal, counts,
                skips: parsed?.skips ?? [], names: parsed?.names ?? [], sites: parsed?.sites ?? [], ...(timedOut ? { timedOut } : {}), ...(error ? { error } : {}) });
        }
        child.on('close', finish);
    });
}
function runTests(root, files, concurrency, stress, quiet, deadlineAt) {
    const started = Date.now(), killers = new Set();
    // Absolute deadline shared by every file of this invocation: once it has
    // fired, no queued file may start, so the deadline bounds the whole batch.
    const deadline = { fired: deadlineAt !== undefined && Date.now() >= deadlineAt };
    let timer = null;
    if (deadlineAt !== undefined && !deadline.fired)
        timer = setTimeout(() => { deadline.fired = true; for (const kill of [...killers]) kill(); }, deadlineAt - started);
    installSignalHandlers(killers);
    const reportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-report-'));
    return (async () => {
        /** @type {{ file: string, elapsedMs: number, code: number, signal?: string, counts: Record<string, number | null>, skips: string[], names: string[], sites?: (string | null)[], timedOut?: boolean, error?: string }[]} */
        const results = [];
        let next = 0;
        const worker = async () => {
            while (!deadline.fired && next < files.length) {
                const file = files[next++];
                const result = await runOneTestFile(root, file, stress, quiet, killers, deadline, reportDir);
                if (!result.code) {
                    try { verifyFile(root, file, result, process.platform); }
                    catch (error) {
                        result.code = 1;
                        result.error = error.message;
                        if (!quiet) console.error(file + ': ' + error.message);
                    }
                }
                results.push(result);
            }
        };
        try {
            await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, files.length)) }, () => worker()));
        } finally {
            if (timer) clearTimeout(timer);
            removeSignalHandlers();
            try { fs.rmSync(reportDir, { recursive: true, force: true }); } catch { /* best effort */ }
        }
        for (const file of files.slice(next))
            results.push({ file, elapsedMs: 0, code: 1, signal: 'TIMEOUT', counts: { tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0 }, skips: [], names: [], timedOut: true });
        const counts = {};
        for (const key of ['tests', 'pass', 'fail', 'cancelled', 'skipped']) {
            const vals = results.map(r => r.counts[key]);
            counts[key] = vals.every(v => v !== null) ? vals.reduce((a, b) => a + b, 0) : null;
        }
        const perFile = {};
        for (const r of results)
            perFile[r.file] = { counts: r.counts, skips: r.skips, names: r.names ?? [], sites: r.sites ?? [], code: r.code, elapsedMs: r.elapsedMs, ...(r.timedOut ? { timedOut: true } : {}), ...(r.error ? { error: r.error } : {}) };
        const skips = results.flatMap(r => r.skips);
        const valid = Object.values(counts).every(v => v !== null) && counts.tests > 0 && counts.fail === 0 && counts.cancelled === 0;
        return { files, concurrency, elapsedMs: Date.now() - started, code: deadline.fired || results.some(r => r.code !== 0) || !valid ? 1 : 0,
            signal: results.find(r => r.signal)?.signal, counts, skips, perFile, ...(deadline.fired ? { timedOut: true } : {}) };
    })();
}
// While test children run detached (own process group on POSIX), forward parent
// interrupts to the whole batch so Ctrl-C cannot orphan them.
const signalHandlers = new Map();
function installSignalHandlers(killers) {
    if (signalHandlers.size) return;
    for (const sig of ['SIGINT', 'SIGTERM']) {
        const handler = () => {
            for (const kill of [...killers]) kill();
            process.exit(sig === 'SIGINT' ? 130 : 143);
        };
        signalHandlers.set(sig, handler);
        process.on(sig, handler);
    }
}
function removeSignalHandlers() {
    for (const [sig, handler] of signalHandlers) process.off(sig, handler);
    signalHandlers.clear();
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
/** @param {{quiet?: boolean, label?: string, stress?: boolean, deadlineAt?: number}} [options] */
export async function executeGroups(root, policy, ids, options = {}) {
    const { quiet = false, label = 'subset', stress = false, deadlineAt } = options;
    // One absolute deadline for the whole group: every batch gets only the
    // remaining time, so the per-group budget is not restarted per batch.
    const unique = [...new Set(ids)];
    for (const id of unique)
        if (!policy.groups[id])
            throw Error('Unknown CI group ' + id);
    const parallel = unique.filter(id => policy.groups[id].execution === 'parallel'), serial = unique.filter(id => policy.groups[id].execution === 'serial'), phases = [], started = Date.now();
    if (parallel.length) {
        if (!quiet)
            console.log(`CI ${label}: isolated batch (${parallel.join(', ')}), at most 2 files at once`);
        const r = await runTests(root, parallel.flatMap(id => policy.groups[id].files), 2, stress, quiet, deadlineAt);
        phases.push({ groups: parallel, ...r });
    }
    for (const id of serial) {
        if (phases.some(p => p.code !== 0)) break;
        // Every batch of the group runs even after a failure, so one bad batch
        // cannot hide the remaining files' results behind a later rerun.
        for (const { files, concurrency } of serialBatches(policy.groups[id], stress || process.env.ORCH_CI_SERIAL_NATIVE === '1')) {
            if (!quiet)
                console.log(`CI ${label}: ${id}, ${files.length} files, concurrency ${concurrency}`);
            const r = await runTests(root, files, concurrency, stress, quiet, deadlineAt);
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
/** @param {{quiet?: boolean, label?: string, stress?: boolean, deadlineAt?: number}} [options] */
export async function executeFiles(root, files, options = {}) {
    const { quiet = false, label = 'files', stress = false, deadlineAt } = options;
    const unique = [...new Set(files)];
    if (!unique.length)
        throw Error('No CI files to run');
    const started = Date.now();
    if (!quiet)
        console.log(`CI ${label}: stress files (${unique.join(', ')}), one file at a time`);
    const r = await runTests(root, unique, 1, stress, quiet, deadlineAt);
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
    if (args.includes('--gate')) throw Error('The hosted gate is ci-hosted.mjs gate');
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
