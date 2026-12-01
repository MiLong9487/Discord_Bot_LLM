import { execFileSync } from 'node:child_process';
import { copyFile, cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repository = fileURLToPath(new URL('..', import.meta.url));
const temporary = await mkdtemp(join(tmpdir(), 'discord-bot-llm-prod-check-'));
const defaultNpmCache = process.env.npm_config_cache || join(homedir(), '.npm');

try {
    for (const file of ['package.json', 'package-lock.json']) {
        await copyFile(join(repository, file), join(temporary, file));
    }
    await cp(join(repository, 'dist'), join(temporary, 'dist'), { recursive: true });
    await cp(join(repository, 'config.example'), join(temporary, 'config'), { recursive: true });
    await mkdir(join(temporary, 'data'), { recursive: true });

    const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const npmArgs = ['ci', '--omit=dev', '--ignore-scripts', '--prefer-offline'];
    if (defaultNpmCache) {
        npmArgs.push('--cache', defaultNpmCache);
    }

    execFileSync(npmBin, npmArgs, {
        cwd: temporary,
        stdio: 'pipe',
    });

    const probeCode = `
        import path from 'node:path';
        import logger, { UserActionError, ConfigurationError, logOperationError } from './dist/shared/logging/index.js';
        import { loadConfig } from './dist/shared/config/index.js';
        import { createAppRuntime } from './dist/app/runtime.js';
        import { loadCommands } from './dist/app/commandLoader.js';
        import { syncOwnedCommands } from './dist/features/multiBackend/api.js';

        const config = loadConfig({
            cwd: process.cwd(),
            loadDotenv: false,
            env: {
                SQLITE_PATH: path.join(process.cwd(), 'data', 'prod-check.sqlite'),
                DATA_DIR: path.join(process.cwd(), 'data'),
                PERSONA_DIR: path.join(process.cwd(), 'config', 'persona'),
                SANDBOX_CWD: path.join(process.cwd(), 'runtime', 'sandbox-cwd'),
                DEFAULT_PROVIDER: 'mock',
                LOG_TO_FILE: 'false',
            },
        });
        const runtime = createAppRuntime({ config, logger });
        if (!runtime.db.checkFts5()) throw new Error('FTS5 probe failed in production install');
        const versions = runtime.db.getAppliedMigrationVersions();
        if (!versions.includes(1) || !versions.includes(2) || !versions.includes(3) || !versions.includes(4) || !versions.includes(5)) {
            throw new Error('Expected migrations 1-5, got: ' + JSON.stringify(versions));
        }
        const commands = await loadCommands(undefined, { commandPrefix: '' });
        if (commands.size < 8) {
            throw new Error('Expected >=8 compiled commands, got ' + commands.size);
        }
        let nextCmdId = 1;
        const syncReport = await syncOwnedCommands({
            rest: {
                get: async () => [],
                post: async () => ({ id: String(nextCmdId++) }),
                patch: async () => ({}),
                delete: async () => ({}),
            },
            clientId: 'prod-check-client',
            target: { type: 'global' },
            ownerInstanceId: 'prod-check-owner',
            commands: [...commands.values()].slice(0, 2).map(c => ({
                baseName: c.baseName,
                name: c.name,
                body: c.data.toJSON(),
            })),
            ownershipStore: runtime.commandOwnership,
            conflictPolicy: 'skip',
            delayMs: 25,
            logger,
        });
        if (syncReport.created.length !== 2) {
            throw new Error('Expected 2 paced commands created without event-loop drain, got ' + syncReport.created.length);
        }
        logOperationError(new UserActionError('prod-check-user-error'), logger);
        logOperationError(new ConfigurationError('prod-check-config-error'), logger);
        await runtime.stop();
        console.log('PROD_PROBE_OK', JSON.stringify({ migrations: versions, commands: commands.size, synced: syncReport.created.length }));
    `;

    const output = execFileSync(process.execPath, ['--input-type=module', '-e', probeCode], {
        cwd: temporary,
        env: { ...process.env, LOG_TO_FILE: 'false', LOG_LEVEL: 'error' },
        encoding: 'utf8',
    });

    if (!output.includes('PROD_PROBE_OK')) {
        throw new Error(`Unexpected production check output: ${output}`);
    }
    console.log(`PASS: production-only installation verified (${output.trim()}).`);
} finally {
    await rm(temporary, { recursive: true, force: true });
}
