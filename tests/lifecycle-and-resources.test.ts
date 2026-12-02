import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Client } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { startBot } from '../src/app/bootstrap.js';
import { acquireLockfile } from '../src/app/lockfile.js';
import { runStreamingProcess } from '../src/features/providers/processRunner.js';
import { loadConfig } from '../src/shared/config/index.js';
import { ConfigurationError, createSilentLogger } from '../src/shared/logging/index.js';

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

    it('Lockfile enforces single-instance contention, recovers stale/corrupted locks atomically, and checks ownership before release', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-bot-llm-lock-unit-'));
        const lockPath = path.join(tmpDir, '.bot.lock');
        try {
            // 1. Live instance acquires lock; simultaneous second contender MUST fail with ConfigurationError
            //    and MUST NOT delete the first instance's lockfile!
            const releaseFirst = acquireLockfile(tmpDir);
            expect(fs.existsSync(lockPath)).toBe(true);
            const firstContent = fs.readFileSync(lockPath, 'utf8').trim();
            expect(firstContent.startsWith(`${process.pid}:`)).toBe(true);

            expect(() => acquireLockfile(tmpDir)).toThrow(ConfigurationError);
            expect(fs.existsSync(lockPath)).toBe(true);
            expect(fs.readFileSync(lockPath, 'utf8').trim()).toBe(firstContent);

            // 2. Ownership-verified release: if lockfile now belongs to a different owner token,
            //    calling a stale release closure MUST NOT remove the current owner's lockfile!
            fs.writeFileSync(lockPath, `${process.pid}:other-owner-token\n`, 'utf8');
            releaseFirst();
            expect(fs.existsSync(lockPath)).toBe(true);
            expect(fs.readFileSync(lockPath, 'utf8').trim()).toBe(`${process.pid}:other-owner-token`);

            // 3. Stale lock from abnormal exit (non-existent PID) is cleaned up & atomically re-acquired
            fs.writeFileSync(lockPath, '99999999:dead-instance-token\n', 'utf8');
            const releaseRecovered = acquireLockfile(tmpDir);
            expect(fs.readFileSync(lockPath, 'utf8').trim().startsWith(`${process.pid}:`)).toBe(true);
            releaseRecovered();
            expect(fs.existsSync(lockPath)).toBe(false);

            // 4. Conservative grace window: fresh empty/unparseable lockfile is NOT deleted
            fs.writeFileSync(lockPath, '', 'utf8');
            expect(() => acquireLockfile(tmpDir, { staleUnparseableGraceMs: 5_000 })).toThrow(ConfigurationError);
            expect(fs.existsSync(lockPath)).toBe(true);

            // 5. Expired corrupted lockfile past grace window IS recovered cleanly
            const past = new Date(Date.now() - 10_000);
            fs.writeFileSync(lockPath, 'not-a-valid-pid', 'utf8');
            fs.utimesSync(lockPath, past, past);
            const releaseFromCorrupt = acquireLockfile(tmpDir, { staleUnparseableGraceMs: 1_000 });
            expect(fs.existsSync(lockPath)).toBe(true);
            releaseFromCorrupt();
            expect(fs.existsSync(lockPath)).toBe(false);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('Lockfile arbitrates real concurrent multi-process startup races (clean dir & stale dead-PID lock)', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-bot-llm-lock-mp-'));
        const lockDir = path.join(tmpDir, 'data');
        const bundledLockfile = path.join(tmpDir, 'lockfile.mjs');
        const workerScript = path.join(tmpDir, 'contender.mjs');
        try {
            // Bundle the exact src/app/lockfile.ts once so all child Node processes start rapidly & race tightly
            const esbuildBin = path.resolve(process.cwd(), 'node_modules/.bin/esbuild');
            execFileSync(esbuildBin, [
                path.resolve(process.cwd(), 'src/app/lockfile.ts'),
                '--bundle',
                '--platform=node',
                '--format=esm',
                `--outfile=${bundledLockfile}`,
            ]);

            fs.writeFileSync(
                workerScript,
                `
import { acquireLockfile } from ${JSON.stringify(bundledLockfile)};
const dir = process.argv[2];
const holdMs = Number(process.argv[3] || 250);
try {
    const release = acquireLockfile(dir);
    process.stdout.write('WIN:' + process.pid + '\\n');
    setTimeout(() => {
        release();
        process.exit(0);
    }, holdMs);
} catch (err) {
    process.stdout.write('LOSE:' + (err?.name || 'Error') + '\\n');
    process.exit(2);
}
`,
                'utf8',
            );

            const runRace = async (contenders: number) => {
                const procs = Array.from({ length: contenders }, () =>
                    new Promise<{ code: number | null; out: string }>((resolve) => {
                        const child = spawn(process.execPath, [workerScript, lockDir, '300'], {
                            stdio: ['ignore', 'pipe', 'pipe'],
                        });
                        let out = '';
                        child.stdout.on('data', (chunk: Buffer) => {
                            out += chunk.toString('utf8');
                        });
                        child.on('close', (code) => resolve({ code, out: out.trim() }));
                    }),
                );
                return Promise.all(procs);
            };

            // Race 1: 6 real OS processes race on a fresh directory -> EXACTLY 1 wins, 5 lose cleanly
            const race1 = await runRace(6);
            expect(race1.filter(r => r.out.startsWith('WIN:'))).toHaveLength(1);
            expect(race1.filter(r => r.out === 'LOSE:ConfigurationError')).toHaveLength(5);
            expect(fs.existsSync(path.join(lockDir, '.bot.lock'))).toBe(false);

            // Race 2: 6 real OS processes race against a stale dead-PID lockfile -> EXACTLY 1 recovers & wins
            fs.mkdirSync(lockDir, { recursive: true });
            fs.writeFileSync(path.join(lockDir, '.bot.lock'), '99999999:stale-owner\n', 'utf8');
            const race2 = await runRace(6);
            expect(race2.filter(r => r.out.startsWith('WIN:'))).toHaveLength(1);
            expect(race2.filter(r => r.out === 'LOSE:ConfigurationError')).toHaveLength(5);
            expect(fs.existsSync(path.join(lockDir, '.bot.lock'))).toBe(false);

            // After winner releases cleanly, a fresh contender acquires immediately
            const releaseAfter = acquireLockfile(lockDir);
            expect(fs.existsSync(path.join(lockDir, '.bot.lock'))).toBe(true);
            releaseAfter();
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('startBot wires onProactiveAdapter so ProactiveScheduler can fetch & send to channels after restart without prior inbound traffic', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-bot-llm-proactive-wire-'));
        try {
            const baseCfg = makeTempConfig(tmpDir);
            const config = {
                ...baseCfg,
                proactive: {
                    ...baseCfg.proactive,
                    triggerChance: 1,
                },
            };
            const sentMessages: string[] = [];
            let fetchedChannelId: string | null = null;
            const fakeClient = new FakeGatewayClient() as FakeGatewayClient & {
                isReady: () => boolean;
                channels: {
                    cache: Map<string, unknown>;
                    fetch: (id: string) => Promise<unknown>;
                };
            };
            fakeClient.isReady = () => true;
            fakeClient.channels = {
                cache: new Map(),
                fetch: async (id: string) => {
                    fetchedChannelId = id;
                    return {
                        isSendable: () => true,
                        sendTyping: async () => {},
                        send: async (payload: { content: string }) => {
                            sentMessages.push(payload.content);
                            return { id: `pro-sent-${sentMessages.length}` };
                        },
                    };
                },
            };

            const started = await startBot({
                config,
                logger: createSilentLogger(),
                handleSignals: false,
                syncCommands: false,
                clientFactory: () => fakeClient as unknown as Client,
            });

            try {
                const scope = {
                    scopeType: 'channel' as const,
                    scopeKey: 'guild:700000000000000001:channel:710000000000000001',
                    guildId: '700000000000000001',
                    channelId: '710000000000000001',
                };
                const noonTaipeiMs = Date.parse('2026-11-29T04:00:00Z');
                started.runtime.conversation.proactive.setChannelProactive(scope, true);
                started.runtime.archive.append({
                    discordMessageId: 'seed-user-1',
                    scope,
                    authorId: 'user-1',
                    authorName: '阿明',
                    role: 'user',
                    content: '今天上班好累喔',
                    createdAt: new Date(noonTaipeiMs - 60 * 60_000).toISOString(),
                });

                // Notice: zero messages routed via MessageCreate since startup, so in-memory scopeAdapters & chatter are empty!
                const fired = await started.runtime.conversation.proactive.sweep(noonTaipeiMs);
                expect(fired).toBe(scope.scopeKey);
                expect(fetchedChannelId).toBe('710000000000000001');
                expect(sentMessages.length).toBeGreaterThanOrEqual(1);
            } finally {
                await started.stop();
            }
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});
