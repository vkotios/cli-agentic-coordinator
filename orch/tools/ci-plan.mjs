import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
const ROOT = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
const slash = s => s.replaceAll('\\', '/');
const safe = p => typeof p === 'string' && p.startsWith('orch/test/') && p.endsWith('.test.mjs') && !p.split('/').includes('..') && !p.includes('\\');
const matches = (value, pattern) => new RegExp('^' + pattern.split('**').map(part => part.split('*').map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')).join('.*') + '$').test(value);
const git = (root, args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
export function readPolicy(root = ROOT) { return JSON.parse(fs.readFileSync(path.join(root, 'orch/tools/ci-policy.json'), 'utf8')); }
export function testInventory(root = ROOT) { const out = []; function walk(dir) { for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    if (e.isDirectory())
        walk(f);
    else if (e.name.endsWith('.test.mjs'))
        out.push(slash(path.relative(root, f)));
} } walk(path.join(root, 'orch/test')); return out.sort(); }
export function sourceInventory(root = ROOT) {
    return git(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']).split('\0').filter(f => f && fs.existsSync(path.join(root, f)));
}
/** Test files that actually call the repetition helper: the stress-bearing
 * inventory. Parsed as code, so a `testReps(` mention inside a string or a
 * comment (for example a synthetic fixture written by a test) does not count. */
export function stressCallers(root = ROOT) {
    const callers = [];
    for (const file of testInventory(root)) {
        const ast = ts.createSourceFile(file, fs.readFileSync(path.join(root, file), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
        const localNames = new Set(['testReps']);
        for (const statement of ast.statements) {
            if (!ts.isImportDeclaration(statement)) continue;
            const bindings = statement.importClause?.namedBindings;
            if (!bindings || !ts.isNamedImports(bindings)) continue;
            for (const { propertyName, name } of bindings.elements) {
                if ((propertyName ?? name).text === 'testReps') localNames.add(name.text);
            }
        }
        let calls = false;
        const walk = (n) => { if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && localNames.has(n.expression.text)) calls = true; ts.forEachChild(n, walk); };
        walk(ast);
        if (calls) callers.push(file);
    }
    return callers.sort();
}
export function validatePolicy(policy, files, inputs = undefined) {
    if (policy.version !== 1 || !policy.groups || !Array.isArray(policy.critical) || !Array.isArray(policy.shared) || !Array.isArray(policy.ignored) || !Array.isArray(policy.stress))
        throw Error('Invalid CI policy');
    const stressSeen = new Set();
    for (const f of policy.stress) {
        if (!safe(f))
            throw Error('Unsafe stress test path ' + f);
        if (stressSeen.has(f))
            throw Error('duplicate stress test ' + f);
        stressSeen.add(f);
    }
    const seen = new Set();
    let commit = 0;
    for (const [id, g] of Object.entries(policy.groups)) {
        if (!/^[a-z][a-z0-9-]*$/.test(id) || !['commit', 'integration'].includes(g.stage))
            throw Error('Invalid group ' + id);
        if (!['parallel', 'serial'].includes(g.execution))
            throw Error('Invalid execution ' + id);
        if (!Array.isArray(g.files) || !g.files.length || !Array.isArray(g.inputs))
            throw Error('Empty group ' + id);
        if (g.isolatedFiles !== undefined && (id !== 'native' || g.execution !== 'serial' ||
            !Array.isArray(g.isolatedFiles) || new Set(g.isolatedFiles).size !== g.isolatedFiles.length ||
            g.isolatedFiles.some(f => !g.files.includes(f) || stressSeen.has(f))))
            throw Error('Invalid isolated files for ' + id);
        if (g.bundle !== undefined && (g.stage !== 'integration' || typeof g.bundle !== 'string' || !/^short-[a-z0-9-]+$/.test(g.bundle)))
            throw Error('Invalid bundle for ' + id);
        if (g.stage === 'commit')
            commit++;
        for (const f of g.files) {
            if (!safe(f))
                throw Error('Unsafe test path ' + f);
            if (seen.has(f))
                throw Error('duplicate test ' + f);
            seen.add(f);
        }
    }
    if (!commit)
        throw Error('Missing commit stage');
    for (const f of files)
        if (!seen.has(f))
            throw Error('unclassified test ' + f);
    for (const f of seen)
        if (!files.includes(f))
            throw Error('missing test ' + f);
    for (const f of stressSeen)
        if (!seen.has(f))
            throw Error('unregistered stress test ' + f);
    if (inputs)
        for (const pattern of policy.critical)
            if (!inputs.some(f => matches(f, pattern)))
                throw Error('Critical input pattern has no matching source: ' + pattern);
    return true;
}
export function selectPlan(policy, { changedFiles, dependencies = /** @type {Record<string,string[]>} */ ({}), fullReason = null }) {
    const entries = Object.entries(policy.groups), commit = entries.filter(([, g]) => g.stage === 'commit').map(([id]) => id), all = entries.filter(([, g]) => g.stage === 'integration').map(([id]) => id), selected = new Set(), reasons = [];
    let stress = false;
    const broaden = reason => { for (const id of all)
        selected.add(id); reasons.push(reason); };
    if (fullReason) {
        broaden(fullReason);
        // Unknown history cannot prove that lifecycle inputs stayed unchanged.
        stress = true;
    }
    for (const file of [...new Set(changedFiles)].sort()) {
        if (policy.critical.some(p => matches(file, p))) {
            broaden('critical lifecycle: ' + file);
            stress = true;
            continue;
        }
        if (policy.shared.some(p => matches(file, p)) || (dependencies.$shared ?? []).some(p => matches(file, p))) {
            broaden('shared input: ' + file);
            continue;
        }
        let known = false;
        for (const [id, g] of entries) {
            const deps = dependencies[id] ?? [];
            const concrete = g.files.includes(file) || g.inputs.some(p => matches(file, p)) || deps.some(p => p !== '**' && matches(file, p));
            if (concrete || deps.includes('**')) {
                // An uncertain import selects its consumer but cannot make an unmapped input known.
                if (concrete) known = true;
                if (g.stage === 'integration')
                    selected.add(id);
                reasons.push(id + ': ' + file);
            }
        }
        if (!known && !policy.ignored.some(p => matches(file, p)))
            broaden('unknown input: ' + file);
    }
    return { commit, integration: all.filter(id => selected.has(id)), stress, reasons, changedFiles: [...new Set(changedFiles)].sort() };
}
export function changedSince(root, base, head = 'HEAD', { local = true } = {}) {
    try {
        if (!base)
            throw Error('missing');
        const mergeBase = git(root, ['merge-base', base, head]).trim();
        if (!mergeBase)
            throw Error('missing');
        const split = s => s.split('\0').filter(Boolean), files = split(git(root, ['diff', '--name-only', '--no-renames', '-z', mergeBase, head]));
        if (local) {
            files.push(...split(git(root, ['diff', '--name-only', '--no-renames', '-z', 'HEAD'])), ...split(git(root, ['ls-files', '--others', '--exclude-standard', '-z'])));
        }
        return { files: [...new Set(files)], reason: null, base: mergeBase };
    }
    catch {
        return { files: [], reason: 'missing or unavailable Git baseline; all integration required', base: null };
    }
}
export async function resolveBaseline({ event, payload, head, successfulRuns }) {
    if (event === 'pull_request') {
        const base = payload?.pull_request?.base?.sha;
        return base ? { base, reason: null } : { base: null, reason: 'missing PR baseline; all integration required' };
    }
    if (event === 'push' && payload?.ref === 'refs/heads/main') {
        try {
            const runs = await successfulRuns(), run = runs.find(r => r.head_sha !== head);
            if (run?.head_sha)
                return { base: run.head_sha, reason: null };
        }
        catch { /* An unavailable baseline broadens checks. */ }
        return { base: null, reason: 'unavailable successful-main baseline; all integration required' };
    }
    return { base: null, reason: 'no reliable baseline; all integration required' };
}
export function inputDependencies(root, policy) {
    const files = sourceInventory(root), cache = new Map();
    function collect(rel, seen) {
        if (seen.has(rel))
            return;
        seen.add(rel);
        if (!/\.mjs$/.test(rel))
            return;
        const filename = path.join(root, rel);
        if (!fs.existsSync(filename)) {
            seen.add('**');
            return;
        }
        if (!slash(fs.realpathSync(filename)).startsWith(slash(fs.realpathSync(root)) + '/'))
            throw Error('Input escapes checkout');
        let deps = cache.get(rel);
        if (!deps) {
            deps = [];
            const ast = ts.createSourceFile(rel, fs.readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
            const add = s => { if (s.startsWith('.'))
                deps.push(slash(path.relative(root, path.resolve(path.dirname(filename), s)))); };
            function walk(n) { if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier))
                add(n.moduleSpecifier.text); if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
                const a = n.arguments[0];
                if (a && ts.isStringLiteral(a))
                    add(a.text);
                else
                    deps.push('**');
            } ts.forEachChild(n, walk); }
            walk(ast);
            cache.set(rel, deps);
        }
        for (const dep of deps) {
            if (dep === '**')
                seen.add(dep);
            else
                collect(dep, seen);
        }
    }
    const shared = new Set();
    for (const file of files)
        if (policy.shared.some(p => matches(file, p)))
            collect(file, shared);
    /** @type {Record<string, string[]>} */
    const out = { $shared: [...shared] };
    for (const [id, g] of Object.entries(policy.groups)) {
        const seen = new Set();
        for (const file of g.files)
            collect(file, seen);
        for (const file of files)
            if (g.inputs.some(p => matches(file, p)))
                collect(file, seen);
        out[id] = [...seen];
    }
    return out;
}
export const PLATFORMS = ['linux', 'darwin', 'win32'];

/** Per file, the declared test names as multisets: `run` names must execute on
 * the given platform, `skip` names are permitted platform skips. Covers direct
 * `test(name, { skip: <expr> }, ...)` calls and `const winTest = (name, fn) =>
 * test(name, { skip: ... }, fn)` wrapper calls across the whole module scope
 * (describe/suite callbacks included), except function bodies. Control flow
 * gates reachability per platform: if/else conditions, the left side of && and
 * ||, ternary branches, switch clauses and counter-loop conditions are
 * evaluated per platform with the same constant evaluator as the skip
 * expressions, so a declaration behind a constant-dead guard
 * (if (false), false && ..., true || ..., a switch clause that cannot match,
 * for (let i = 0; i < 0; i++)) registers nothing. A guard that cannot be
 * evaluated from constants and process.platform keeps the declaration
 * reachable but forbids it from granting a skip permit (registered as
 * must-run instead), so a runtime-guarded declaration can never mint a permit
 * for a skip it did not take. A skip expression is a permit only when it
 * references `process.platform`, is truthy on the reporting platform and falsy
 * on at least one other supported platform (so `!== 'plan9'` style tautologies
 * do not permit skips everywhere). Unconditional skip:true is never a permit. */
/** A counter loop whose condition is already false at its constant initial
 * value, with an update that moves the counter away from ever satisfying the
 * condition (for (let i = 0; i < 0; i++)), can never start its body: the
 * declarations inside are dead on every platform. Any other loop shape is
 * conservatively treated as reachable, exactly as before. */
function deadCounterLoop(n) {
    if (!ts.isForStatement(n) || !n.initializer || !n.condition || !n.incrementor) return false;
    if (!ts.isVariableDeclarationList(n.initializer) || n.initializer.declarations.length !== 1) return false;
    const d = n.initializer.declarations[0];
    if (!ts.isIdentifier(d.name) || !d.initializer || !ts.isNumericLiteral(d.initializer)) return false;
    const name = d.name.text, start = Number(d.initializer.text);
    const cond = n.condition;
    if (!ts.isBinaryExpression(cond)) return false;
    const kind = cond.operatorToken.kind;
    const num = e => ts.isNumericLiteral(e) ? Number(e.text) : null;
    const isCounter = e => ts.isIdentifier(e) && e.text === name;
    if (!isCounter(cond.left) || num(cond.right) === null) return false;
    const bound = num(cond.right);
    const first = kind === ts.SyntaxKind.LessThanToken ? start < bound
        : kind === ts.SyntaxKind.LessThanEqualsToken ? start <= bound
        : kind === ts.SyntaxKind.GreaterThanToken ? start > bound
        : kind === ts.SyntaxKind.GreaterThanEqualsToken ? start >= bound : null;
    if (first === null) return false;
    const u = n.incrementor;
    let direction = 0; // +1 the counter grows, -1 it shrinks
    if ((ts.isPostfixUnaryExpression(u) || ts.isPrefixUnaryExpression(u)) && isCounter(u.operand))
        direction = u.operator === ts.SyntaxKind.PlusPlusToken ? 1 : u.operator === ts.SyntaxKind.MinusMinusToken ? -1 : 0;
    else if (ts.isBinaryExpression(u) && isCounter(u.left) && num(u.right) !== null)
        direction = u.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken ? (num(u.right) >= 0 ? 1 : -1)
            : u.operatorToken.kind === ts.SyntaxKind.MinusEqualsToken ? (num(u.right) >= 0 ? -1 : 1) : 0;
    else if (ts.isBinaryExpression(u) && u.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isBinaryExpression(u.right) &&
        u.right.operatorToken.kind === ts.SyntaxKind.PlusToken && isCounter(u.right.left) && num(u.right.right) !== null)
        direction = num(u.right.right) >= 0 ? 1 : -1;
    if (direction === 0) return false;
    // The condition is satisfied by values the update moves away from, and it
    // is already false at the initial value: the body can never start.
    const toward = kind === ts.SyntaxKind.LessThanToken || kind === ts.SyntaxKind.LessThanEqualsToken ? -1 : 1;
    return first === false && direction === -toward;
}

/** @param {string} [platform] */
export function declaredTests(root = ROOT, files = [], platform = process.platform) {
    const value = (node, plat) => {
        if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
        if (node.kind === ts.SyntaxKind.FalseKeyword || node.kind === ts.SyntaxKind.NullKeyword) return false;
        if (ts.isStringLiteral(node) || ts.isNumericLiteral(node)) return node.text;
        if (ts.isParenthesizedExpression(node)) return value(node.expression, plat);
        if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken)
            return !value(node.operand, plat);
        if (ts.isBinaryExpression(node)) {
            if (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken || node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken)
                return value(node.left, plat) === value(node.right, plat);
            if (node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken || node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken)
                return value(node.left, plat) !== value(node.right, plat);
            if (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
                const l = value(node.left, plat);
                return l ? value(node.right, plat) : l;
            }
            if (node.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
                const l = value(node.left, plat);
                return l ? l : value(node.right, plat);
            }
        }
        if (ts.isConditionalExpression(node)) return value(node.condition, plat) ? value(node.whenTrue, plat) : value(node.whenFalse, plat);
        if (ts.isPropertyAccessExpression(node) && node.name.text === 'platform' && ts.isIdentifier(node.expression) && node.expression.text === 'process')
            return plat;
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'includes' &&
            ts.isArrayLiteralExpression(node.expression.expression) && node.arguments.length === 1)
            return node.expression.expression.elements.some(e => value(e, plat) === value(node.arguments[0], plat));
        throw Error('unevaluable skip expression');
    };
    const referencesPlatform = (node) => {
        let found = false;
        const w = n => {
            if (ts.isPropertyAccessExpression(n) && n.name.text === 'platform' && ts.isIdentifier(n.expression) && n.expression.text === 'process') found = true;
            ts.forEachChild(n, w);
        };
        w(node);
        return found;
    };
    const skipPropOf = obj => obj.properties.find(p => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === 'skip');
    const declared = new Map();
    for (const file of files) {
        const ast = ts.createSourceFile(file, fs.readFileSync(path.join(root, file), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
        const run = new Map(), skip = new Map();
        let dynamic = 0;
        declared.set(file, { run, skip, dynamic: () => dynamic });
        const bump = (map, name) => map.set(name, (map.get(name) ?? 0) + 1);
        const testNames = new Set(['test', 'it']);
        const wrappers = new Map();
        // Enclosing reachability guards: each evaluates per platform; a guard
        // that evaluates false makes nested declarations unreachable (dead) on
        // that platform. A guard that cannot be evaluated from constants and
        // process.platform is treated as reachable, but it forbids skip
        // permits (fail closed: the declaration registers as must-run).
        const condOf = (node, negate) => plat => { const v = !!value(node, plat); return negate ? !v : v; };
        const gate = (conds, plat) => conds.every(c => {
            try { return c(plat); } catch { return true; }
        });
        const guardsEvaluable = conds => conds.every(c => {
            for (const plat of PLATFORMS) { try { c(plat); } catch { return false; } }
            return true;
        });
        const register = (nameExpr, expr, conds) => {
            if (!gate(conds, platform)) return;
            if (!ts.isStringLiteral(nameExpr)) { dynamic++; return; }
            const name = nameExpr.text;
            if (!expr || !referencesPlatform(expr)) { bump(run, name); return; }
            let onPlatform = false, elsewhere = false, evaluable = true;
            for (const plat of PLATFORMS) {
                let v = false;
                try { v = !!value(expr, plat); } catch { evaluable = false; }
                if (v && plat === platform) onPlatform = true;
                if (!v && plat !== platform) elsewhere = true;
            }
            // A permit requires the expression to be falsy on at least one other
            // supported platform (tautologies like !== 'plan9' permit nothing)
            // and every enclosing guard to be evaluable: a declaration behind a
            // runtime guard may never run, so it must not mint a permit.
            if (evaluable && onPlatform && elsewhere && guardsEvaluable(conds)) bump(skip, name);
            else bump(run, name);
        };
        const visit = (n, conds) => {
            if (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n)) return;
            // describe/suite callbacks run at module load, so their bodies are
            // registration scope and must be walked.
            if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) &&
                (n.expression.text === 'describe' || n.expression.text === 'suite')) {
                const cb = n.arguments.find(a => ts.isFunctionExpression(a) || ts.isArrowFunction(a));
                if (cb) visit(cb.body, conds);
                return;
            }
            if (ts.isImportDeclaration(n)) {
                const bindings = n.importClause?.namedBindings;
                if (bindings && ts.isNamedImports(bindings))
                    for (const el of bindings.elements)
                        if ((el.propertyName ?? el.name).text === 'test' || (el.propertyName ?? el.name).text === 'it') testNames.add(el.name.text);
                return;
            }
            if (ts.isVariableStatement(n) && (n.declarationList.flags & ts.NodeFlags.Const)) {
                for (const d of n.declarationList.declarations)
                    if (ts.isIdentifier(d.name) && d.initializer && ts.isArrowFunction(d.initializer) && ts.isCallExpression(d.initializer.body)) {
                        const call = d.initializer.body, params = d.initializer.parameters;
                        const opts = call.arguments.find(a => ts.isObjectLiteralExpression(a));
                        const firstParam = params[0]?.name, firstArg = call.arguments[0], bodyParam = params[1]?.name;
                        // The wrapper must forward the test body verbatim as the
                        // inner call's callback; a body-discarding wrapper is not a
                        // legitimate declaration source.
                        if (ts.isIdentifier(call.expression) && testNames.has(call.expression.text) &&
                            params.length >= 2 && ts.isIdentifier(firstParam) && ts.isIdentifier(firstArg) && ts.isIdentifier(bodyParam) &&
                            firstArg.text === firstParam.text && opts &&
                            call.arguments.slice(2).some(a => ts.isIdentifier(a) && a.text === bodyParam.text)) {
                            const prop = skipPropOf(opts);
                            if (prop) wrappers.set(d.name.text, prop.initializer);
                        }
                    }
                return;
            }
            if (ts.isIfStatement(n)) {
                visit(n.thenStatement, [...conds, condOf(n.expression, false)]);
                if (n.elseStatement) visit(n.elseStatement, [...conds, condOf(n.expression, true)]);
                return;
            }
            // Short-circuit operators gate their right side exactly like an if:
            // the right operand only runs when the left has the right truthiness,
            // so a constant-dead left side (false && / true ||) makes the nested
            // registration unreachable on every platform.
            if (ts.isBinaryExpression(n) && (n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken || n.operatorToken.kind === ts.SyntaxKind.BarBarToken)) {
                visit(n.left, conds);
                visit(n.right, [...conds, condOf(n.left, n.operatorToken.kind === ts.SyntaxKind.BarBarToken)]);
                return;
            }
            // A conditional expression walks each branch under its own copy of
            // the condition, like if/else.
            if (ts.isConditionalExpression(n)) {
                visit(n.condition, conds);
                visit(n.whenTrue, [...conds, condOf(n.condition, false)]);
                visit(n.whenFalse, [...conds, condOf(n.condition, true)]);
                return;
            }
            if (ts.isForStatement(n)) {
                if (n.initializer) visit(n.initializer, conds);
                const bodyConds = deadCounterLoop(n) ? [...conds, () => false]
                    : n.condition ? [...conds, condOf(n.condition, false)] : conds;
                if (n.incrementor) visit(n.incrementor, bodyConds);
                visit(n.statement, bodyConds);
                return;
            }
            if (ts.isWhileStatement(n)) {
                visit(n.expression, conds);
                visit(n.statement, [...conds, condOf(n.expression, false)]);
                return;
            }
            // A do body runs at least once before its condition is evaluated.
            if (ts.isDoStatement(n)) {
                visit(n.expression, conds);
                visit(n.statement, conds);
                return;
            }
            // Switch clauses run when the discriminant equals the case value or
            // an earlier matched clause falls through; the default clause keeps
            // every platform reachable (it also runs through fallthrough).
            // Unevaluable discriminants keep every clause reachable.
            if (ts.isSwitchStatement(n)) {
                visit(n.expression, conds);
                let matched = [];
                for (const clause of n.caseBlock.clauses) {
                    const caseExpr = ts.isCaseClause(clause) ? clause.expression : null;
                    if (caseExpr) {
                        visit(caseExpr, conds);
                        const equals = plat => value(n.expression, plat) === value(caseExpr, plat);
                        matched = [...matched, equals];
                    }
                    const clauseConds = caseExpr
                        ? [...conds, plat => matched.some(c => { try { return c(plat); } catch { return true; } })]
                        : conds;
                    for (const st of clause.statements) visit(st, clauseConds);
                }
                return;
            }
            if (ts.isCallExpression(n)) {
                // Namespace/member calls (nt.test(...)) are registrations too.
                const calleeName = ts.isIdentifier(n.expression) ? n.expression.text
                    : ts.isPropertyAccessExpression(n.expression) ? n.expression.name.text : null;
                const firstArg = n.arguments[0];
                if (calleeName && testNames.has(calleeName) && firstArg) {
                    const opts = n.arguments.length >= 2 && ts.isObjectLiteralExpression(n.arguments[1]) ? n.arguments[1] : null;
                    const prop = opts ? skipPropOf(opts) : null;
                    register(firstArg, prop ? prop.initializer : null, conds);
                } else if (calleeName && wrappers.has(calleeName) && firstArg) {
                    register(firstArg, wrappers.get(calleeName), conds);
                }
            }
            ts.forEachChild(n, c => visit(c, conds));
        };
        // The whole module scope is walked (loops, ifs, blocks) except function
        // bodies, so conditionally or dynamically registered tests are inventoried.
        for (const st of ast.statements) visit(st, []);
    }
    return declared;
}
/** Per file, the test names permitted to skip on the given platform (multiset).
 * @param {string} [platform] */
export function platformSkips(root = ROOT, files = [], platform = process.platform) {
    const out = new Map();
    for (const [file, { skip }] of declaredTests(root, files, platform))
        out.set(file, skip);
    return out;
}
/** @param {{root?:string,base?:string|null,head?:string,github?:boolean}} [options] */
export async function createPlan({ root = ROOT, base, head = 'HEAD', github = false } = {}) {
    const policy = readPolicy(root);
    validatePolicy(policy, testInventory(root), sourceInventory(root));
    const actualHead = git(root, ['rev-parse', 'HEAD']).trim();
    let baselineReason = null;
    // An unresolvable --head (for example a revision outside a shallow,
    // depth-1 qualification checkout) fails closed with the same error as a
    // resolvable but unchecked-out head instead of surfacing the git crash.
    let headOid;
    try { headOid = git(root, ['rev-parse', head]).trim(); }
    catch { throw Error('Plan head must match the checked-out source'); }
    if (headOid !== actualHead)
        throw Error('Plan head must match the checked-out source');
    if (github) {
        head = actualHead;
        const payload = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
        const resolved = await resolveBaseline({ event: process.env.GITHUB_EVENT_NAME, payload, head, successfulRuns: async () => { const repo = process.env.GITHUB_REPOSITORY; if (!/^[\w.-]+\/[\w.-]+$/.test(repo))
                throw Error('Invalid repository'); const res = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/test.yml/runs?branch=main&event=push&status=success&per_page=100`, { headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${process.env.GITHUB_TOKEN ?? ''}` } }); if (!res.ok)
                throw Error('Baseline HTTP ' + res.status); const body = await res.json(); return body.workflow_runs; } });
        base = resolved.base;
        baselineReason = resolved.reason;
        if (base) {
            try {
                git(root, ['merge-base', '--is-ancestor', base, head]);
            }
            catch {
                base = null;
                baselineReason = 'non-ancestor baseline; all integration required';
            }
        }
    }
    else if (base === undefined) {
        try {
            git(root, ['rev-parse', '--verify', 'origin/main']);
            base = 'origin/main';
        }
        catch {
            base = null;
        }
    }
    const changed = changedSince(root, base, head, { local: !github }), selection = selectPlan(policy, { changedFiles: changed.files, dependencies: inputDependencies(root, policy), fullReason: baselineReason ?? changed.reason });
    return { version: 1, head: actualHead, base: changed.base, worktreeDirty: !github && git(root, ['status', '--porcelain', '--untracked-files=all']).trim() !== '', ...selection, platforms: [...PLATFORMS], groups: policy.groups, stressFiles: policy.stress };
}
async function main() { const args = process.argv.slice(2), value = flag => { const i = args.indexOf(flag); if (i < 0)
    return undefined; if (!args[i + 1] || args[i + 1].startsWith('--'))
    throw Error('Missing ' + flag); return args[i + 1]; }; const plan = await createPlan({ base: value('--base'), head: value('--head') ?? 'HEAD', github: args.includes('--github') }), output = value('--output'); if (output)
    fs.writeFileSync(output, JSON.stringify(plan, null, 2) + '\n'); if (process.env.GITHUB_OUTPUT)
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `integration=${JSON.stringify(plan.integration)}\nstress=${plan.stress}\n`); console.log(JSON.stringify(plan, null, 2)); }
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
    main().catch(e => { console.error(e.message); process.exitCode = 1; });
