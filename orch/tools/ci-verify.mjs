import path from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createPlan, sourceInventory } from './ci-plan.mjs';
import { planSteps, runStep, findOnPath } from './pre-push-gate.mjs';
import { executeGroups, runStressMode, saveResult } from './ci-run.mjs';
const root = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
// Compose one execution, without accepting a result from another invocation.
export function verificationSteps(steps, delivery) {
    // The affected invocation always contains the commit groups. Deduplicate
    // only this exact command, so a future change to the gate is never dropped.
    return steps.filter(s => (s.required || delivery) &&
        !(s.cmd === process.execPath && s.cwd === path.join(root, 'orch') &&
          JSON.stringify(s.args) === JSON.stringify(['tools/ci-run.mjs', '--mode', 'commit'])));
}

export function sourceDigest(dir) {
    const hash = createHash('sha256');
    hash.update(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, windowsHide: true }));
    hash.update(JSON.stringify([process.version, process.platform, process.arch, process.execArgv, process.env.NODE_OPTIONS,
        execFileSync('git', ['--version'], { encoding: 'utf8', windowsHide: true })]));
    for (const file of [...sourceInventory(dir), 'orch/node_modules/.package-lock.json'].sort()) {
        const location = path.join(dir, file);
        if (!fs.existsSync(location)) continue;
        const stat = fs.lstatSync(location);
        const content = stat.isSymbolicLink() ? fs.readlinkSync(location)
            : stat.isFile() ? fs.readFileSync(location) : 'directory';
        hash.update(JSON.stringify([file, stat.mode, createHash('sha256').update(content).digest('hex')]));
    }
    return hash.digest('hex');
}

async function main() {
    const args = process.argv.slice(2), delivery = args.includes('--delivery');
    const valueFlags = new Set(['--base', '--head']), boolFlags = new Set(['--delivery', '--list']);
    const unknown = args.filter((a, i) => !valueFlags.has(a) && !boolFlags.has(a) && !(i > 0 && valueFlags.has(args[i - 1])));
    if (unknown.length)
        throw Error('Unknown arguments: ' + unknown.join(' ') + ' (usage: node ci-verify.mjs [--delivery] [--list] [--base <ref>] [--head <ref>])');
    const value = key => {
        const index = args.indexOf(key);
        if (index === -1) return undefined;
        if (!args[index + 1] || args[index + 1].startsWith('-')) throw Error('Missing ' + key);
        return args[index + 1];
    };
    const before = sourceDigest(root);
    const plan = await createPlan({ base: value('--base'), head: value('--head') ?? 'HEAD' });
    const steps = verificationSteps(planSteps({ has: findOnPath, base: value('--base') }), delivery);
    console.log('CI_PLAN ' + JSON.stringify({ ...plan, delivery, sourceDigest: before,
        steps: steps.map(s => s.name), concurrency: { parallel: 2, serial: 1, isolatedNative: process.env.ORCH_CI_SERIAL_NATIVE === '1' ? 1 : 2 },
        ordinaryFiles: [...plan.commit, ...plan.integration].flatMap(id => plan.groups[id].files).length,
        repeatedFiles: plan.stress ? plan.stressFiles.length : 0 }));
    if (args.includes('--list'))
        return;
    for (const step of steps) {
        const result = runStep(step);
        console.log(result.name, result.status, result.detail ?? '');
        if (result.status === 'FAIL') throw Error(result.name + ' failed');
    }
    if (before !== sourceDigest(root)) throw Error('Verification inputs changed during preflight');
    process.exitCode = await runVerificationTests(root, plan);
    if (before !== sourceDigest(root)) throw Error('Verification inputs changed during tests');
}
/** @param {{quiet?: boolean, record?: (root: string, result: object) => void}} [options] */
export async function runVerificationTests(root, plan, options = {}) {
    const { quiet = false, record = saveResult } = options;
    const selected = await executeGroups(root, { groups: plan.groups }, [...plan.commit, ...plan.integration], { label: 'affected', quiet });
    record(root, selected);
    if (selected.code !== 0 || !plan.stress)
        return selected.code;
    const stress = await runStressMode(root, { stress: plan.stressFiles }, { label: 'required-lifecycle-stress', quiet });
    record(root, stress);
    return stress.code;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
    main().catch(e => { console.error(e.message); process.exitCode = 1; });
