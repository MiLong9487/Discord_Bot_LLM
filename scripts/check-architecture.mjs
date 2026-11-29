import { readdir, readFile } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';
import ts from 'typescript';

const root = resolve('src');
const files = [];

async function collect(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
        const fullPath = resolve(directory, entry.name);
        if (entry.isDirectory()) {
            await collect(fullPath);
        } else if (/\.(ts|js)$/.test(fullPath) && !fullPath.endsWith('.d.ts')) {
            files.push(fullPath);
        }
    }
}

await collect(root);

const existing = new Set(files);
const graph = new Map();
const errors = [];
const relName = file => relative(root, file).replaceAll('\\', '/');

function featureOf(modulePath) {
    if (!modulePath.startsWith('features/')) return null;
    return modulePath.split('/')[1] ?? null;
}

function commandOf(modulePath) {
    if (!modulePath.startsWith('commands/')) return null;
    return modulePath.split('/')[1] ?? null;
}

for (const file of files) {
    const raw = await readFile(file, 'utf8');
    const from = relName(file);
    const source = ts.createSourceFile(file, raw, ts.ScriptTarget.Latest, true);
    const edges = [];

    // Static multi-backend safety guards via TypeScript AST (ignores comments; catches actual code usage)
    const walkGuard = node => {
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
            const prop = node.expression.name.text;
            const targetText = node.expression.expression.getText(source);
            if (prop === 'put' && /\brest\b/i.test(targetText)) {
                errors.push(`Forbidden bulk REST.put command overwrite in ${from}; use non-destructive syncOwnedCommands.`);
            }
            if (prop === 'setPresence' || prop === 'setActivity' || prop === 'setStatus') {
                errors.push(`Forbidden shared-bot presence mutation (${prop}) in ${from}.`);
            }
        }
        if (ts.isPropertyAccessExpression(node) && node.name.text === 'GuildVoiceStates') {
            errors.push(`Forbidden shared-bot voice intent (GuildVoiceStates) in ${from}.`);
        }
        ts.forEachChild(node, walkGuard);
    };
    walkGuard(source);

    for (const statement of source.statements) {
        if (!(ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) || !statement.moduleSpecifier) {
            continue;
        }
        const specifier = statement.moduleSpecifier.text;
        if (typeof specifier !== 'string' || !specifier.startsWith('.')) continue;

        const targetTs = resolve(dirname(file), specifier.replace(/\.js$/, '.ts'));
        const dependency = existing.has(targetTs) ? targetTs : resolve(dirname(file), specifier);
        if (!existing.has(dependency)) continue;

        const to = relName(dependency);
        const isTypeOnly =
            Boolean(statement.isTypeOnly) ||
            Boolean(ts.isImportDeclaration(statement) && statement.importClause?.isTypeOnly) ||
            Boolean(
                ts.isImportDeclaration(statement) &&
                    statement.importClause?.namedBindings &&
                    ts.isNamedImports(statement.importClause.namedBindings) &&
                    statement.importClause.namedBindings.elements.length > 0 &&
                    statement.importClause.namedBindings.elements.every(el => el.isTypeOnly),
            );

        if (!isTypeOnly) {
            edges.push(dependency);
        }

        const fromFeature = featureOf(from);
        const toFeature = featureOf(to);
        const fromCmd = commandOf(from);
        const toCmd = commandOf(to);

        // Rule 1: shared/ knows nothing about features/, app/, or commands/
        if (from.startsWith('shared/') && /^(features|app|commands)\//.test(to)) {
            errors.push(`Forbidden dependency (shared -> upper layer): ${from} -> ${to}`);
        }

        // Rule 2: features/ must never depend on app/ or commands/
        if (from.startsWith('features/') && /^(app|commands)\//.test(to)) {
            errors.push(`Forbidden dependency (feature -> app/commands): ${from} -> ${to}`);
        }

        // Rule 3: Cross-feature imports must go strictly through features/<target>/api.ts
        if (fromFeature && toFeature && fromFeature !== toFeature && to !== `features/${toFeature}/api.ts`) {
            errors.push(`Forbidden cross-feature internal import: ${from} -> ${to} (use features/${toFeature}/api.ts)`);
        }

        // Rule 4: commands/ must not depend on app/ or sibling commands/, and must use features/<target>/api.ts
        if (fromCmd) {
            if (to.startsWith('app/')) {
                errors.push(`Forbidden dependency (command -> app): ${from} -> ${to}`);
            }
            if (toCmd && toCmd !== fromCmd) {
                errors.push(`Forbidden cross-command dependency: ${from} -> ${to}`);
            }
            if (toFeature && to !== `features/${toFeature}/api.ts`) {
                errors.push(`Forbidden command -> feature internal import: ${from} -> ${to} (use features/${toFeature}/api.ts)`);
            }
        }

        // Rule 5: app/ importing features must use features/<target>/api.ts
        if (from.startsWith('app/') && toFeature && to !== `features/${toFeature}/api.ts`) {
            errors.push(`Forbidden app -> feature internal import: ${from} -> ${to} (use features/${toFeature}/api.ts)`);
        }
    }

    graph.set(file, edges);
}

// Runtime cycle detection (ignoring type-only imports)
const visiting = new Set();
const visited = new Set();

function visit(file, chain = []) {
    if (visiting.has(file)) {
        errors.push(`Runtime cycle: ${[...chain, file].map(relName).join(' -> ')}`);
        return;
    }
    if (visited.has(file)) return;
    visiting.add(file);
    for (const dependency of graph.get(file) ?? []) {
        visit(dependency, [...chain, file]);
    }
    visiting.delete(file);
    visited.add(file);
}

for (const file of files) {
    visit(file);
}

if (errors.length > 0) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
} else {
    console.log(`Architecture checks passed for ${files.length} source modules.`);
}
