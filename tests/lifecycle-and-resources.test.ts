import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Client } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { startBot } from '../src/app/bootstrap.js';
import { runStreamingProcess } from '../src/features/providers/processRunner.js';
import { loadConfig } from '../src/shared/config/index.js';
import { createSilentLogger } from '../src/shared/logging/index.js';

class FakeGatewayClient extends EventEmitter {
    public commands = new Map();
    public destroyCalls = 0;
    public loginCalls = 0;
    public loginGate?: Promise<void>;
    public onLoginStart?: () => void;
    public loginError?: Error;

    public async login(_token: string): Promise<string> {
        this.loginCalls++;
        this.onLoginStart?.();
        if (this.loginGate) await this.loginGate;
        if (this.loginError) throw this.loginError;
        return 'ok';
    }

    public async destroy(): Promise<void> {
        this.destroyCalls++;
    }
}

function makeTempConfig(tmpDir: string) {
    return loadConfig({
        cwd: process.cwd(),
        loadDotenv: false,
        env: {
            DISCORD_TOKEN: 'synthetic-token-for-lifecycle-test',
            DISCORD_CLIENT_ID: '',
            DATA_DIR: tmpDir,
            SQLITE_PATH: path.join(tmpDir, 'bot.sqlite'),
            SANDBOX_CWD: path.join(tmpDir, 'sandbox-cwd'),
            LOG_DIR: path.join(tmpDir, 'logs'),
            DEFAULT_PROVIDER: 'mock',
            LOG_TO_FILE: 'false',
        },
    });
}

describe('Bootstrap Lifecycle, Graceful Shutdown, Restart & Process Reaping', () => {
    it('Pre-aborted AbortSignal never allocates client, lockfile, or logs in', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-bot-llm-life-1-'));
        try {
            const controller = new AbortController();
            const reason = new Error('already cancelled');
            controller.abort(reason);

            let clientAllocated = false;
            await expect(
                startBot({
                    config: makeTempConfig(tmpDir),
                    logger: createSilentLogger(),
                    handleSignals: false,
                    syncCommands: false,
                    signal: controller.signal,
                    clientFactory: () => {
                        clientAllocated = true;
                        return new FakeGatewayClient() as unknown as Client;
                    },
                }),
            ).rejects.toBe(reason);

            expect(clientAllocated).toBe(false);
            expect(fs.existsSync(path.join(tmpDir, '.bot.lock'))).toBe(false);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('Abort during login immediately stops, destroys client, releases lockfile, and allows clean restart', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-bot-llm-life-2-'));
        try {
            let resolveLogin!: () => void;
            let resolveStarted!: () => void;
            const loginGate = new Promise<void>(r => { resolveLogin = r; });
            const startedGate = new Promise<void>(r => { resolveStarted = r; });

            const fake1 = new FakeGatewayClient();
            fake1.loginGate = loginGate;
            fake1.onLoginStart = resolveStarted;

            const controller = new AbortController();
            const reason = new Error('abort during login');

            const startupPromise = startBot({
                config: makeTempConfig(tmpDir),
                logger: createSilentLogger(),
                handleSignals: false,
                syncCommands: false,
                signal: controller.signal,
                clientFactory: () => fake1 as unknown as Client,
            });

            await startedGate;
            expect(fs.existsSync(path.join(tmpDir, '.bot.lock'))).toBe(true);

            controller.abort(reason);
            await expect(startupPromise).rejects.toBe(reason);

            expect(fake1.destroyCalls).toBe(1);
            expect(fs.existsSync(path.join(tmpDir, '.bot.lock'))).toBe(false);

            // Late login resolution cannot leak resources or block a fresh restart
            resolveLogin();
            await new Promise(resolve => setImmediate(resolve));

            const fake2 = new FakeGatewayClient();
            const restarted = await startBot({
                config: makeTempConfig(tmpDir),
                logger: createSilentLogger(),
                handleSignals: false,
                syncCommands: false,
                clientFactory: () => fake2 as unknown as Client,
            });
            expect(fake2.loginCalls).toBe(1);
            expect(fs.existsSync(path.join(tmpDir, '.bot.lock'))).toBe(true);

            // Repeated stop() is idempotent and releases lockfile + client exactly once
            await restarted.stop();
            await restarted.stop();
            expect(fake2.destroyCalls).toBe(1);
            expect(fs.existsSync(path.join(tmpDir, '.bot.lock'))).toBe(false);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('Default signal ownership registers SIGTERM/SIGINT and cleans them up on stop()', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-bot-llm-life-3-'));
        try {
            const beforeTerm = process.listenerCount('SIGTERM');
            const beforeInt = process.listenerCount('SIGINT');
            const fake = new FakeGatewayClient();

            const started = await startBot({
                config: makeTempConfig(tmpDir),
                logger: createSilentLogger(),
                handleSignals: true,
                syncCommands: false,
                clientFactory: () => fake as unknown as Client,
            });

            expect(process.listenerCount('SIGTERM')).toBe(beforeTerm + 1);
            expect(process.listenerCount('SIGINT')).toBe(beforeInt + 1);

            await started.stop();
            expect(process.listenerCount('SIGTERM')).toBe(beforeTerm);
            expect(process.listenerCount('SIGINT')).toBe(beforeInt);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('runStreamingProcess enforces timeout and AbortSignal cancellation cleanly without hanging', async () => {
        // 1. Timeout reaping
        await expect(
            runStreamingProcess({
                provider: 'mock',
                binary: process.execPath,
                args: ['-e', 'setTimeout(() => {}, 10000)'],
                cwd: os.tmpdir(),
                env: { PATH: process.env.PATH },
                timeoutMs: 120,
            }),
        ).rejects.toMatchObject({ code: 'TIMEOUT' });

        // 2. AbortSignal cancellation reaping
        const controller = new AbortController();
        setTimeout(() => controller.abort(), 80);
        await expect(
            runStreamingProcess({
                provider: 'mock',
                binary: process.execPath,
                args: ['-e', 'setTimeout(() => {}, 10000)'],
                cwd: os.tmpdir(),
                env: { PATH: process.env.PATH },
                timeoutMs: 5000,
                signal: controller.signal,
            }),
        ).rejects.toMatchObject({ code: 'CANCELLED' });
    });
});
