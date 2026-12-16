import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readPolicy, testInventory, validatePolicy, sourceInventory, createPlan } from './ci-plan.mjs';
const ROOT = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
export function checkRequiredJobs(results, required) { const names = [...(required.full ? ['full'] : ['plan', 'commit', ...(required.integration ? ['integration'] : []), ...(required.stress ? ['stress'] : [])]), ...(required.security ? ['security'] : []), ...(required.lint ? ['lint'] : [])]; for (const name of names)
    if (results[name] !== 'success')
        throw Error(`Required ${name} job did not succeed: ${results[name] ?? 'missing'}`); return true; }
// Incremental spec-reporter parser: retains only test names and summary counts,
// so a verbose or hung file cannot grow the parent's memory without bound.
// Test lines are `<marker> name (Xms)` with an optional `# ...` annotation;
// markers: U+2714 pass, U+2716 fail, U+25CC/U+FE63 skip (color-dependent).
export function createSpecParser() {
    const counts = {}, skips = [], names = [];
    let buf = '', duplicateSummary = false;
    const testRe = /^\s*([\u2714\u2716\u25CC\uFE63])\s+(.+?)\s+\(\d+(?:\.\d+)?ms\)(?:\s+#.*)?$/;
    const countRe = /(?:ℹ|#)\s+(tests|pass|fail|cancelled|skipped)\s+(\d+)\s*$/;
    const line = l => {
        const t = testRe.exec(l);
        if (t) {
            if (t[1] === '\u25CC' || t[1] === '\uFE63') skips.push(t[2]);
            else names.push(t[2]);
            return;
        }
        const c = countRe.exec(l);
        if (c) {
            if (c[1] in counts) duplicateSummary = true;
            counts[c[1]] = Number(c[2]);
        }
    };
    return {
        push(chunk) { buf += chunk; const lines = buf.split('\n'); buf = lines.pop(); for (const l of lines) line(l); },
        finish() { if (buf) line(buf); buf = ''; return { counts, skips, names, duplicateSummary }; },
    };
}
// Pids of every test process this runner spawns. The shard reaper walks from
// these roots as well as from the runner itself, so descendants of a test
// process that already exited are still found and contained.
export const testRoots = new Set();
function runOneTestFile(root, file, stress, quiet, killers, deadline, specDir) {
    return new Promise(resolve => {
        /** @type {NodeJS.ProcessEnv} */
        const env = { ...process.env, FORCE_COLOR: '0', NODE_DISABLE_COLORS: '1', ORCH_TEST_REPS: stress ? 'stress' : '1' };
        for (const key of Object.keys(env))
            if (/^ORCH_.*_REPS$/.test(key) && key !== 'ORCH_TEST_REPS')
                delete env[key];
        // A nested runner must start a new test process, not inherit Node's IPC test context.
        delete env.NODE_TEST_CONTEXT;
        // Reporter output goes to a dedicated file inside a private per-batch
        // directory (0700, random name), so test-controlled stdout/stderr can
        // never forge the evidence and no predictable path can be symlinked.
        const specFile = path.join(specDir, randomUUID() + '.out');
        const args = ['--test', '--test-concurrency=1', '--test-force-exit', '--test-timeout=1800000', '--test-reporter=spec', '--test-reporter-destination=' + specFile, path.join(root, file)], started = Date.now();
        let launchError = null, timedOut = false, settled = false;
        const child = spawn(process.execPath, args, { cwd: path.join(root, 'orch'), env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
        if (child.pid) testRoots.add(child.pid);
        const killTree = () => {
            if (process.platform === 'win32') {
                try { execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); }
                catch { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
            } else {
                try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
            }
            // Orphaned grandchildren can hold the pipes open; destroying them lets
            // 'close' fire even if a stray process survives the tree kill.
            try { child.stdout.destroy(); child.stderr.destroy(); } catch { /* already destroyed */ }
        };
        const onDeadline = () => { timedOut = true; deadline.fired = true; killTree(); setTimeout(() => finish(1, 'TIMEOUT'), 5000); };
        killers.add(onDeadline);
        const output = (chunk, stream) => { if (!quiet)
            stream.write(chunk); };
        child.stdout.on('data', b => output(b, process.stdout));
        child.stderr.on('data', b => output(b, process.stderr));
        child.on('error', e => { launchError = e.message; });
        function finish(code, signal) {
            if (settled) return;
            settled = true;
            killers.delete(onDeadline);
            let parsed = { counts: {}, skips: [], names: [], duplicateSummary: false };
            try {
                // Stat first and read only the last 32 MB via an offset, so a
                // huge reporter file cannot OOM the parent.
                const CAP = 32 * 1024 * 1024;
                const size = fs.statSync(specFile).size;
                const fd = fs.openSync(specFile, 'r');
                try {
                    const start = Math.max(0, size - CAP);
                    const buf = Buffer.alloc(size - start);
                    fs.readSync(fd, buf, 0, buf.length, start);
                    const parser = createSpecParser();
                    parser.push(buf.toString('utf8'));
                    parsed = parser.finish();
                } finally {
                    fs.closeSync(fd);
                }
            } catch { /* missing reporter file: counts stay null and the file fails */ } finally {
                try { fs.rmSync(specFile, { force: true }); } catch { /* best effort */ }
            }
            const counts = {};
            for (const key of ['tests', 'pass', 'fail', 'cancelled', 'skipped'])
                counts[key] = key in parsed.counts ? parsed.counts[key] : null;
            const valid = !parsed.duplicateSummary && Object.values(counts).every(v => v !== null) && counts.tests > 0 && counts.fail === 0 && counts.cancelled === 0;
            resolve({ file, elapsedMs: Date.now() - started, code: timedOut || code !== 0 || !valid || launchError ? (code || 1) : 0, signal, counts, skips: parsed.skips, names: parsed.names, ...(timedOut ? { timedOut: true } : {}), ...(launchError ? { error: launchError } : {}) });
        }
        child.on('close', finish);
    });
}
/** @param {{ assert: (where: string) => void }} [guard] */
function runTests(root, files, concurrency, stress, quiet, deadlineAt, guard) {
    const started = Date.now(), killers = new Set();
    // Absolute deadline shared by every file of this invocation: once it has
    // fired, no queued file may start, so the deadline bounds the whole batch.
    const deadline = { fired: deadlineAt !== undefined && Date.now() >= deadlineAt };
    let timer = null;
    if (deadlineAt !== undefined && !deadline.fired)
        timer = setTimeout(() => { deadline.fired = true; for (const kill of [...killers]) kill(); }, deadlineAt - started);
    installSignalHandlers(killers);
    const specDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-spec-'));
    return (async () => {
        /** @type {{ file: string, elapsedMs: number, code: number, signal?: string, counts: Record<string, number | null>, skips: string[], names: string[], timedOut?: boolean, error?: string }[]} */
        const results = [];
        let next = 0;
        // A worktree integrity failure stops the batch: the file is recorded as
        // failed, no queued file starts, and the remaining files are recorded
        // instead of silently vanishing from the evidence.
        let guardFailed = false;
        const guardError = error => 'worktree integrity failure: ' + String(error?.message ?? error);
        const worker = async () => { while (!deadline.fired && !guardFailed && next < files.length) { const file = files[next++];
            if (guard) {
                try { guard.assert('before ' + file); }
                catch (error) {
                    guardFailed = true;
                    results.push({ file, elapsedMs: 0, code: 1, signal: 'INTEGRITY', counts: { tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0 }, skips: [], names: [], error: guardError(error) });
                    continue;
                }
            }
            const result = await runOneTestFile(root, file, stress, quiet, killers, deadline, specDir);
            if (guard) {
                try { guard.assert('after ' + file); }
                catch (error) {
                    result.code = 1;
                    result.error = guardError(error);
                    guardFailed = true;
                }
            }
            results.push(result);
        } };
        try {
            await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, files.length)) }, () => worker()));
        } finally {
            if (timer) clearTimeout(timer);
            removeSignalHandlers();
            try { fs.rmSync(specDir, { recursive: true, force: true }); } catch { /* best effort */ }
        }
        // Files never started still appear in the evidence as timed out (or,
        // after an integrity failure, as not started), so the phase inventory
        // accounts for every file and the gate fails closed.
        for (const file of files.slice(next))
            results.push(guardFailed
                ? { file, elapsedMs: 0, code: 1, signal: 'INTEGRITY', counts: { tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0 }, skips: [], names: [], error: 'not started: worktree integrity failure' }
                : { file, elapsedMs: 0, code: 1, signal: 'TIMEOUT', counts: { tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0 }, skips: [], names: [], timedOut: true });
        const counts = {};
        for (const key of ['tests', 'pass', 'fail', 'cancelled', 'skipped']) {
            const vals = results.map(r => r.counts[key]);
            counts[key] = vals.every(v => v !== null) ? vals.reduce((a, b) => a + b, 0) : null;
        }
        const perFile = {};
        for (const r of results)
            perFile[r.file] = { counts: r.counts, skips: r.skips, names: r.names ?? [], code: r.code, elapsedMs: r.elapsedMs, ...(r.timedOut ? { timedOut: true } : {}), ...(r.error ? { error: r.error } : {}) };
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
/** @param {{quiet?: boolean, label?: string, stress?: boolean, deadlineAt?: number, guard?: { assert: (where: string) => void }}} [options] */
export async function executeGroups(root, policy, ids, options = {}) {
    const { quiet = false, label = 'subset', stress = false, deadlineAt, guard } = options;
    // One absolute deadline for the whole group: every batch gets only the
    // remaining time, so the per-group budget is not restarted per batch.
    const batchDeadline = () => deadlineAt === undefined ? undefined : deadlineAt;
    const unique = [...new Set(ids)];
    for (const id of unique)
        if (!policy.groups[id])
            throw Error('Unknown CI group ' + id);
    const parallel = unique.filter(id => policy.groups[id].execution === 'parallel'), serial = unique.filter(id => policy.groups[id].execution === 'serial'), phases = [], started = Date.now();
    if (parallel.length) {
        if (!quiet)
            console.log(`CI ${label}: isolated batch (${parallel.join(', ')}), at most 2 files at once`);
        const r = await runTests(root, parallel.flatMap(id => policy.groups[id].files), 2, stress, quiet, batchDeadline(), guard);
        phases.push({ groups: parallel, ...r });
    }
    for (const id of serial) {
        if (phases.some(p => p.code !== 0)) break;
        // Every batch of the group runs even after a failure, so one bad batch
        // cannot hide the remaining files' results behind a later rerun.
        for (const { files, concurrency } of serialBatches(policy.groups[id], stress || process.env.ORCH_CI_SERIAL_NATIVE === '1')) {
            if (!quiet)
                console.log(`CI ${label}: ${id}, ${files.length} files, concurrency ${concurrency}`);
            const r = await runTests(root, files, concurrency, stress, quiet, batchDeadline(), guard);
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
/** @param {{quiet?: boolean, label?: string, stress?: boolean, deadlineAt?: number, guard?: { assert: (where: string) => void }}} [options] */
export async function executeFiles(root, files, options = {}) {
    const { quiet = false, label = 'files', stress = false, deadlineAt, guard } = options;
    const unique = [...new Set(files)];
    if (!unique.length)
        throw Error('No CI files to run');
    const started = Date.now();
    if (!quiet)
        console.log(`CI ${label}: stress files (${unique.join(', ')}), one file at a time`);
    const r = await runTests(root, unique, 1, stress, quiet, deadlineAt, guard);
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
