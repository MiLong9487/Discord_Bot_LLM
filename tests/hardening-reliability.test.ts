import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { startBot } from '../src/app/bootstrap.js';
import { executeMemoryForget, executeMemoryTogglePersonal } from '../src/commands/memory/index.js';
import { executeProviderAction } from '../src/commands/provider/index.js';
import { fetchSafeDiscordImages } from '../src/features/chat/api.js';
import { DreamingProposalSchema } from '../src/features/dreaming/api.js';
import { MockProvider, ProviderError } from '../src/features/providers/api.js';
import { SessionCoordinator } from '../src/features/sessions/api.js';
import {
    executePinnedHttpRequest,
    makeChannelScope,
    safeHttpFetch,
    sanitizeUrlForLog,
} from '../src/shared/security/index.js';
import { createMemoryAdapter, createTestHarness } from './helpers.js';

function startLocalServer(
    handler: http.RequestListener,
): Promise<{ server: http.Server; port: number; close: () => Promise<void> }> {
    return new Promise((resolve, reject) => {
        const server = http.createServer(handler);
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            if (!addr || typeof addr === 'string') {
                reject(new Error('Failed to bind local test server'));
                return;
            }
            resolve({
                server,
                port: addr.port,
                close: () =>
                    new Promise<void>(res => {
                        server.close(() => res());
                    }),
            });
        });
    });
}

describe('Hardening & Reliability Regression Suite', () => {
    it('P0-3: Pinned HTTP transport blocks private/loopback IPs, enforces Host/gzip/zip-bomb/redirect limits, and strips URL tokens in logs', async () => {
        let observedHost: string | undefined;
        let hitCount = 0;
        const local = await startLocalServer((req, res) => {
            hitCount++;
            observedHost = req.headers.host;
            if (req.url === '/ok-gzip') {
                const gz = zlib.gzipSync(Buffer.from('Hello Pinned SSRF-Safe World!', 'utf8'));
                res.writeHead(200, {
                    'content-type': 'text/plain; charset=utf-8',
                    'content-encoding': 'gzip',
                });
                res.end(gz);
                return;
            }
            if (req.url === '/zip-bomb') {
                // 200 KB of zeros compresses to < 400 bytes, exceeding a 4 KB decompressed cap
                const gz = zlib.gzipSync(Buffer.alloc(200_000, 0x41));
                res.writeHead(200, {
                    'content-type': 'text/plain',
                    'content-encoding': 'gzip',
                });
                res.end(gz);
                return;
            }
            if (req.url === '/redirect-private') {
                res.writeHead(302, { location: 'http://127.0.0.1:9999/internal' });
                res.end();
                return;
            }
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('ok');
        });

        try {
            // 1. Direct private / loopback / IPv4-mapped IPv6 / cloud metadata blocked BEFORE any TCP connection
            const blockedUrls = [
                `http://127.0.0.1:${local.port}/secret`,
                `http://localhost:${local.port}/secret`,
                `http://[::ffff:127.0.0.1]:${local.port}/secret`,
                'http://169.254.169.254/latest/meta-data/',
            ];
            for (const url of blockedUrls) {
                const res = await safeHttpFetch(url, { maxBytes: 4096, timeoutMs: 2000 });
                expect(res.ok).toBe(false);
            }
            expect(hitCount).toBe(0);

            // 2. executePinnedHttpRequest connects directly to resolvedIp while preserving Host header & decoding gzip
            const okCtrl = new AbortController();
            const okRes = await executePinnedHttpRequest({
                url: new URL(`http://example.test:${local.port}/ok-gzip`),
                resolvedIp: '127.0.0.1',
                family: 4,
                maxBytes: 4096,
                signal: okCtrl.signal,
            });
            expect(okRes.kind).toBe('ok');
            if (okRes.kind === 'ok') {
                expect(okRes.status).toBe(200);
                expect(okRes.body.toString('utf8')).toBe('Hello Pinned SSRF-Safe World!');
            }
            expect(observedHost).toBe(`example.test:${local.port}`);

            // 3. Zip-bomb decompressed cap aborts & rejects tiny compressed payload that expands beyond maxBytes
            const bombCtrl = new AbortController();
            const bombRes = await executePinnedHttpRequest({
                url: new URL(`http://example.test:${local.port}/zip-bomb`),
                resolvedIp: '127.0.0.1',
                family: 4,
                maxBytes: 4096,
                signal: bombCtrl.signal,
            });
            expect(bombRes.kind).toBe('error');
            if (bombRes.kind === 'error') {
                expect(bombRes.reason).toBe('decoded_size_exceeded');
            }

            // 4. Redirect to loopback IP is rejected cleanly
            const redirRes = await safeHttpFetch(`http://public.example.test:${local.port}/redirect-private`, {
                maxBytes: 4096,
                timeoutMs: 3000,
                lookup: async (hostname: string) => {
                    if (hostname === 'public.example.test') {
                        return [{ address: '93.184.216.34', family: 4 }];
                    }
                    return [{ address: '127.0.0.1', family: 4 }];
                },
                fetchImpl: async () =>
                    new Response(null, {
                        status: 302,
                        headers: { location: `http://127.0.0.1:${local.port}/secret` },
                    }),
            });
            expect(redirRes.ok).toBe(false);
            if (!redirRes.ok) {
                expect(redirRes.reason).toBe('private_ip_literal');
            }

            // 5. Log URL sanitization strips credentials, Discord CDN signature query params, and hashes
            const cdnUrl =
                'https://user:pass@cdn.discordapp.com/attachments/111/222/cat.png?ex=abc&is=def&hm=secret#frag';
            expect(sanitizeUrlForLog(cdnUrl)).toBe(
                'https://cdn.discordapp.com/attachments/111/222/cat.png',
            );
        } finally {
            await local.close();
        }
    });

    it('P1-1: Dreaming single-flight prevents duplicate runs, discards stale proposals after mid-flight redaction, and stops cleanly', async () => {
        let releaseLlm!: () => void;
        let llmStarted!: () => void;
        const llmStartedPromise = new Promise<void>(r => {
            llmStarted = r;
        });
        const llmGate = new Promise<void>(r => {
            releaseLlm = r;
        });

        let llmCalls = 0;
        const dreamingProvider = new MockProvider({
            id: 'codex',
            responder: async () => {
                llmCalls++;
                llmStarted();
                await llmGate;
                return JSON.stringify({
                    memoriesToAdd: [
                        {
                            tier: 'semantic',
                            category: 'preference',
                            content: '阿明最喜歡吃味噌拉麵',
                            ownerUserId: null,
                            factKey: null,
                            importance: 0.85,
                            confidence: 0.9,
                            topics: ['拉麵'],
                        },
                    ],
                    profileUpdates: [],
                });
            },
        });

        const h = createTestHarness({
            providers: [dreamingProvider],
            primaryProvider: 'codex',
            fallbackOrder: ['codex'],
            useLlmDreaming: true,
        });
        const scope = makeChannelScope('g-dream', 'c-dream');

        // Also validate Dreaming schema tolerates LLM returning null for optional fields
        const parsed = DreamingProposalSchema.parse({
            memoriesToAdd: [
                {
                    tier: 'semantic',
                    category: 'fact',
                    content: '這是一條包含 null 欄位的測試記憶',
                    ownerUserId: null,
                    factKey: null,
                },
            ],
            profileUpdates: [
                {
                    userId: 'u1',
                    displayName: '阿明',
                    slotKey: 'pref:food',
                    value: '味噌拉麵',
                    interactionHabits: null,
                },
            ],
        });
        expect(parsed.memoriesToAdd[0]!.ownerUserId).toBeUndefined();
        expect(parsed.profileUpdates[0]!.interactionHabits).toBeUndefined();

        // Seed 6 undreamed messages
        for (let i = 1; i <= 6; i++) {
            h.runtime.archive.append({
                discordMessageId: `dm-msg-${i}`,
                scope,
                authorId: 'u1',
                authorName: '阿明',
                role: 'user',
                content: `測試訊息 ${i}：我超愛吃味噌拉麵`,
                createdAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
            });
        }

        // Trigger enqueueScope + sweepIdleAndScheduled + consolidateScope concurrently on SAME scope
        const p1 = h.runtime.dreaming.consolidateScope(scope, 'manual');
        const pQueued = h.runtime.dreaming.enqueueScope(scope, 'message_threshold');
        const p2 = h.runtime.dreaming.sweepIdleAndScheduled();
        await llmStartedPromise;

        // While LLM is running, redact ALL source messages (simulating /memory forget mid-flight)
        h.runtime.archive.redactByDiscordMessageIds([
            'dm-msg-1',
            'dm-msg-2',
            'dm-msg-3',
            'dm-msg-4',
            'dm-msg-5',
            'dm-msg-6',
        ]);

        releaseLlm();
        await Promise.all([p1, pQueued, p2]);

        // Single-flight guaranteed LLM ran only ONCE, and post-LLM revalidation discarded stale memories!
        expect(llmCalls).toBe(1);
        expect(h.runtime.memoryStore.listVisible(scope)).toHaveLength(0);

        await h.cleanup();
    });

    it('P1-2: SessionCoordinator.shutdown prevents queued turns from starting and startBot failure releases lockfile', async () => {
        const coordinator = new SessionCoordinator(1);
        let releaseFirst!: () => void;
        let firstStarted!: () => void;
        const firstStartedPromise = new Promise<void>(r => {
            firstStarted = r;
        });

        let secondRan = false;
        const firstTask = coordinator.runExclusive('scope:1', async signal => {
            firstStarted();
            await new Promise<void>(resolve => {
                releaseFirst = resolve;
                signal.addEventListener('abort', () => resolve(), { once: true });
            });
            return 'first-done';
        });

        await firstStartedPromise;
        const secondTask = coordinator.runExclusive('scope:1', async () => {
            secondRan = true;
            return 'second-should-never-run';
        });

        await coordinator.shutdown();
        releaseFirst();
        await firstTask;
        await expect(secondTask).rejects.toThrow(/stopped/i);
        expect(secondRan).toBe(false);

        // Startup failure inside startBot MUST release .bot.lock cleanly!
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-bot-llm-lock-fail-'));
        try {
            const lockPath = path.join(tmpDir, '.bot.lock');
            const h = createTestHarness();
            h.config.paths.sqlitePath = path.join(tmpDir, 'bot.sqlite');
            h.config.paths.dataDir = tmpDir;
            h.config.paths.sandboxCwd = path.join(tmpDir, 'sandbox');
            h.config.discord.token = 'fake-token';
            h.config.discord.clientId = '1234567890';
            h.config.discord.syncCommands = false;

            // Force login failure via clientFactory -> startBot throws, lockfile MUST be removed!
            await expect(
                startBot({
                    config: h.config,
                    runtime: h.runtime,
                    clientFactory: () => {
                        throw new Error('simulated_client_construction_crash');
                    },
                }),
            ).rejects.toThrow('simulated_client_construction_crash');

            expect(fs.existsSync(lockPath)).toBe(false);
            await h.cleanup();
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('P1-3: /memory forget and /memory disable invalidate live provider sessions across all guild channels', async () => {
        const provider = new MockProvider({ id: 'codex', responder: () => '收到！' });
        const h = createTestHarness({
            providers: [provider],
            primaryProvider: 'codex',
            fallbackOrder: ['codex'],
        });

        const ch1 = makeChannelScope('g-priv', 'c-1');
        const ch2 = makeChannelScope('g-priv', 'c-2');
        const out = createMemoryAdapter();

        // Add guild-scoped explicit memory
        h.runtime.memoryStore.addExplicitMemory({
            scope: ch1,
            actorUserId: 'u1',
            actorName: '小明',
            content: '小明住在嘉義市東區',
        });

        // Both Channel 1 and Channel 2 converse and build active provider sessions
        await h.runtime.conversation.handleIncomingMessage({
            messageId: 'p-1',
            scope: ch1,
            authorId: 'u1',
            authorName: '小明',
            authorIsBot: false,
            content: '@小光 我住在哪裡？',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            nowMs: 1_700_000_000_000,
            adapter: out.adapter,
        });
        await h.runtime.conversation.handleIncomingMessage({
            messageId: 'p-2',
            scope: ch2,
            authorId: 'u1',
            authorName: '小明',
            authorIsBot: false,
            content: '@小光 嘉義市今天好熱',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            nowMs: 1_700_000_001_000,
            adapter: out.adapter,
        });

        const ch1Before = h.runtime.sessions.get(ch1.scopeKey)!;
        const ch2Before = h.runtime.sessions.get(ch2.scopeKey)!;
        expect(ch1Before.providerSessionId).toBeTruthy();
        expect(ch2Before.providerSessionId).toBeTruthy();

        // Forget in Channel 1 -> MUST invalidate BOTH Channel 1 AND Channel 2 provider sessions!
        const forgetMsg = executeMemoryForget(
            h.runtime,
            { userId: 'u1', isGuildAdmin: false, adminUserIds: [] },
            ch1,
            '嘉義市',
        );
        expect(forgetMsg).toContain('失效');
        expect(forgetMsg).toContain('第三方推理後端');

        const ch1After = h.runtime.sessions.get(ch1.scopeKey)!;
        const ch2After = h.runtime.sessions.get(ch2.scopeKey)!;
        expect(ch1After.providerSessionId).toBeNull();
        expect(ch2After.providerSessionId).toBeNull();
        expect(ch1After.generation).toBe(ch1Before.generation + 1);
        expect(ch2After.generation).toBe(ch2Before.generation + 1);

        // Next turn creates fresh sessions, then `/memory disable` invalidates them again & blocks habit updates
        await h.runtime.conversation.handleIncomingMessage({
            messageId: 'p-3',
            scope: ch1,
            authorId: 'u1',
            authorName: '小明',
            authorIsBot: false,
            content: '@小光 你好呀',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            nowMs: 1_700_000_002_000,
            adapter: out.adapter,
        });
        expect(h.runtime.sessions.get(ch1.scopeKey)!.providerSessionId).toBeTruthy();

        executeMemoryTogglePersonal(h.runtime, ch1, 'u1', '小明', true);
        expect(h.runtime.sessions.get(ch1.scopeKey)!.providerSessionId).toBeNull();
        h.runtime.profiles.setInteractionHabits(ch1, 'u1', '小明', '不應該被寫入的習慣');
        expect(h.runtime.profiles.getForUser(ch1, 'u1')?.interactionHabits).toBe('');

        await h.cleanup();
    });

    it('P1-5: Memory recall excludes expired FTS matches, strictly enforces budgetChars, and defers Delta Ledger until turn succeeds', async () => {
        let shouldFail = true;
        const flakyProvider = new MockProvider({
            id: 'codex',
            failWith: () => (shouldFail ? new ProviderError('codex', 'TIMEOUT', 'timeout', true) : null),
            responder: () => '這次成功了！',
        });
        const h = createTestHarness({
            providers: [flakyProvider],
            primaryProvider: 'codex',
            fallbackOrder: ['codex'],
        });
        const scope = makeChannelScope('g-mem', 'c-mem');
        const out = createMemoryAdapter();

        // 1. Insert an EXPIRED memory (past expires_at) — FTS5 has it, but retriever & listVisible MUST exclude it!
        h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'episodic',
            category: 'event',
            content: '過期的量子拉麵優惠活動',
            targetScopeKey: scope.scopeKey,
            targetScopeType: scope.scopeType,
            guildId: scope.guildId,
            channelId: scope.channelId,
            ownerUserId: 'u1',
            relatedUserIds: ['u1'],
            topics: ['拉麵'],
            sourceMessageIds: [],
            epistemicStatus: 'explicit',
            importance: 0.95,
            confidence: 1.0,
            expiresAt: '2020-01-01T00:00:00.000Z',
        });
        expect(h.runtime.memoryStore.listVisible(scope)).toHaveLength(0);
        const expiredRecall = h.runtime.retriever.retrieve({
            scope,
            queryText: '量子拉麵優惠活動',
            nowMs: Date.parse('2026-11-30T00:00:00.000Z'),
        });
        expect(expiredRecall).toHaveLength(0);

        // 2. Oversized single memory MUST be truncated to strictly respect budgetChars
        h.runtime.memoryStore.addExplicitMemory({
            scope,
            actorUserId: 'u1',
            actorName: '小明',
            content: `超長記憶開頭抹茶蛋糕：${'好吃'.repeat(120)}`,
        });
        const tightRecall = h.runtime.retriever.retrieve({
            scope,
            queryText: '抹茶蛋糕',
            budgetChars: 100,
            useDeltaLedger: false,
        });
        expect(tightRecall).toHaveLength(1);
        expect(tightRecall[0]!.memory.content.length).toBeLessThanOrEqual(60);
        expect(typeof tightRecall[0]!.breakdown.lexicalOverlap).toBe('number');

        // 3. Deferred Delta Ledger: Turn 1 fails -> memory MUST NOT be suppressed on Turn 2!
        h.runtime.retriever.ledger.clearScope(scope.scopeKey);
        await h.runtime.conversation.handleIncomingMessage({
            messageId: 'dl-1',
            scope,
            authorId: 'u1',
            authorName: '小明',
            authorIsBot: false,
            content: '@小光 我喜歡抹茶蛋糕嗎？',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            nowMs: 1_700_000_000_000,
            adapter: out.adapter,
        });
        expect(flakyProvider.calls).toHaveLength(0);

        shouldFail = false;
        await h.runtime.conversation.handleIncomingMessage({
            messageId: 'dl-2',
            scope,
            authorId: 'u1',
            authorName: '小明',
            authorIsBot: false,
            content: '@小光 再問一次，我喜歡抹茶蛋糕嗎？',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            nowMs: 1_700_000_002_000,
            adapter: out.adapter,
        });
        expect(flakyProvider.calls).toHaveLength(1);
        expect(flakyProvider.calls[0]!.request.userPrompt).toContain('抹茶蛋糕');

        await h.cleanup();
    });

    it('P1-6 & P0-2: Resilient initAll, cancel-safe SESSION_EXPIRED retry, honest non-AV fallback, and /provider generation guard', async () => {
        // 1. initAll survives a throwing provider and keeps healthy providers available
        const crashingInit = new MockProvider({ id: 'antigravity' });
        crashingInit.init = async () => {
            throw new Error('broken_binary_init');
        };
        const healthyFallback = new MockProvider({
            id: 'claude',
            displayName: 'Anthropic Claude Code',
            capabilities: { supportsAudioVideo: false },
            responder: () => '我沒辦法直接聽語音喔！',
        });
        const h1 = createTestHarness({
            providers: [crashingInit, healthyFallback],
            primaryProvider: 'antigravity',
            fallbackOrder: ['antigravity', 'claude'],
        });
        await h1.runtime.providerManager.initAll();
        const snap = h1.runtime.providerManager.getStatusSnapshot();
        expect(snap.find(s => s.id === 'antigravity')?.availability.available).toBe(false);
        expect(snap.find(s => s.id === 'claude')?.availability.available).toBe(true);

        // 2. Fallback to non-AV provider strips media and injects honest degradation notice
        const avRes = await h1.runtime.providerManager.sendWithFallback({
            preferredProvider: 'antigravity',
            request: {
                scopeKey: 'guild:1:channel:1',
                systemPrompt: 'sys',
                userPrompt: '幫我聽這段語音',
                media: [
                    {
                        kind: 'audio',
                        mimeType: 'audio/ogg',
                        data: Buffer.from('OggS-fake'),
                        name: 'voice.ogg',
                    },
                ],
            },
        });
        expect(avRes.provider).toBe('claude');
        expect(healthyFallback.calls[0]!.request.media).toBeUndefined();
        expect(healthyFallback.calls[0]!.request.userPrompt).toContain('不支援直接讀取音訊或影片');
        await h1.cleanup();

        // 3. SESSION_EXPIRED retry cancelled mid-flight MUST propagate CANCELLED (not fallback!)
        let attempt = 0;
        const primary = new MockProvider({
            id: 'antigravity',
            failWith: () => {
                attempt++;
                if (attempt === 1) return new ProviderError('antigravity', 'SESSION_EXPIRED', 'expired', true);
                return new ProviderError('antigravity', 'CANCELLED', 'cancelled on retry', false);
            },
        });
        const secondary = new MockProvider({ id: 'claude', responder: () => 'should not be called' });
        const h2 = createTestHarness({
            providers: [primary, secondary],
            primaryProvider: 'antigravity',
            fallbackOrder: ['antigravity', 'claude'],
        });
        await expect(
            h2.runtime.providerManager.sendWithFallback({
                preferredProvider: 'antigravity',
                request: {
                    scopeKey: 'guild:1:channel:2',
                    providerSessionId: 'stale-sess',
                    systemPrompt: 'sys',
                    userPrompt: 'hello',
                },
            }),
        ).rejects.toMatchObject({ code: 'CANCELLED' });
        expect(secondary.calls).toHaveLength(0);
        await h2.cleanup();

        // 4. Concurrent /provider switch cancels slow in-flight turn & prevents stale session overwrite
        let releaseSlow!: () => void;
        let slowStarted!: () => void;
        const slowStartedPromise = new Promise<void>(r => {
            slowStarted = r;
        });
        const slowPrimary = new MockProvider({
            id: 'antigravity',
            responder: async () => {
                slowStarted();
                await new Promise<void>(r => {
                    releaseSlow = r;
                });
                return '舊後端遲來的回覆';
            },
        });
        const newTarget = new MockProvider({ id: 'claude', responder: () => '新後端回覆' });
        const h3 = createTestHarness({
            providers: [slowPrimary, newTarget],
            primaryProvider: 'antigravity',
            fallbackOrder: ['antigravity', 'claude'],
        });
        const scope = makeChannelScope('g-switch', 'c-switch');
        const out = createMemoryAdapter();

        const turnPromise = h3.runtime.conversation.handleIncomingMessage({
            messageId: 'sw-1',
            scope,
            authorId: 'u1',
            authorName: '小明',
            authorIsBot: false,
            content: '@小光 慢慢想',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            nowMs: 1_700_000_000_000,
            adapter: out.adapter,
        });
        await slowStartedPromise;

        // Admin switches provider to `claude` while `antigravity` turn is still running
        executeProviderAction(
            h3.runtime,
            { userId: 'admin', isGuildAdmin: true, adminUserIds: ['admin'] },
            scope,
            'claude',
            false,
        );
        releaseSlow();
        await turnPromise;

        // Session MUST remain on `claude`, NOT overwritten back to `antigravity`, and stale bubble NOT sent!
        expect(h3.runtime.sessions.get(scope.scopeKey)?.activeProvider).toBe('claude');
        expect(out.sent).toHaveLength(0);
        await h3.cleanup();
    });

    it('Remaining risks: Coordinator enforces bounded queue & strict concurrency, image loader caps failed attempts, and /memory forget redacts bot echo from Handoff & cancels in-flight chat', async () => {
        // 1. SessionCoordinator never overshoots maxConcurrentTurns and rejects excess beyond bounded queue
        const coord = new SessionCoordinator(1, 2);
        let peakActive = 0;
        const gates: Array<() => void> = [];
        const makeBlockingTask = (idx: number) =>
            coord.runExclusive(`scope:${idx}`, async () => {
                peakActive = Math.max(peakActive, coord.getActiveCount());
                await new Promise<void>(resolve => {
                    gates.push(resolve);
                });
                return idx;
            });

        const t1 = makeBlockingTask(1); // active (1/1)
        const t2 = makeBlockingTask(2); // queued (1/2)
        const t3 = makeBlockingTask(3); // queued (2/2)
        await expect(makeBlockingTask(4)).rejects.toThrow(/capacity exceeded/i);

        // Release sequentially and verify peakActive NEVER exceeds 1
        while (gates.length < 1) await new Promise(r => setImmediate(r));
        gates.shift()!();
        await t1;
        while (gates.length < 1) await new Promise(r => setImmediate(r));
        gates.shift()!();
        await t2;
        while (gates.length < 1) await new Promise(r => setImmediate(r));
        gates.shift()!();
        await t3;
        expect(peakActive).toBe(1);

        // 2. Image loader caps total fetch attempts even when a batch contains many failing attachments
        let fetchAttempts = 0;
        const manyRefs = Array.from({ length: 12 }, (_, i) => ({
            url: `https://cdn.discordapp.com/attachments/1/2/img-${i}.png`,
            name: `img-${i}.png`,
            contentType: 'image/png',
        }));
        const imgs = await fetchSafeDiscordImages(manyRefs, {
            maxImages: 2,
            maxBytes: 1024,
            timeoutMs: 1000,
            lookup: async () => [{ address: '162.159.135.232', family: 4 }],
            fetchImpl: async () => {
                fetchAttempts++;
                return new Response(null, { status: 404 });
            },
        });
        expect(imgs).toHaveLength(0);
        expect(fetchAttempts).toBeLessThanOrEqual(4);

        // 3. /memory forget redacts BOTH user source message AND bot echo reply (clean Handoff) + cancels in-flight chat
        let releaseInFlight!: () => void;
        let inFlightStarted!: () => void;
        const inFlightGate = new Promise<void>(r => {
            inFlightStarted = r;
        });
        let callNum = 0;
        const provider = new MockProvider({
            id: 'codex',
            responder: async () => {
                callNum++;
                if (callNum === 1) {
                    return '喔喔原來你住在花蓮瑞穗溫泉附近！';
                }
                inFlightStarted();
                await new Promise<void>(r => {
                    releaseInFlight = r;
                });
                return '你剛剛說花蓮瑞穗溫泉對吧？';
            },
        });
        const h = createTestHarness({
            providers: [provider],
            primaryProvider: 'codex',
            fallbackOrder: ['codex'],
        });
        const scope = makeChannelScope('g-forget-handoff', 'c-1');
        const out = createMemoryAdapter();

        // Turn 1: user shares location -> extracted into memory AND echoed by bot reply in archive
        await h.runtime.conversation.handleIncomingMessage({
            messageId: 'fh-1',
            scope,
            authorId: 'u1',
            authorName: '阿明',
            authorIsBot: false,
            content: '@小光 我住在花蓮瑞穗溫泉附近',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            nowMs: 1_700_000_000_000,
            adapter: out.adapter,
        });
        expect(out.sent).toHaveLength(1);
        expect(h.runtime.conversation.buildHandoffSummary(scope)).toContain('花蓮瑞穗溫泉');

        // Turn 2 starts slow in-flight chat referencing old context; user runs /memory forget mid-flight!
        const turn2 = h.runtime.conversation.handleIncomingMessage({
            messageId: 'fh-2',
            scope,
            authorId: 'u1',
            authorName: '阿明',
            authorIsBot: false,
            content: '@小光 我住哪裡來著？',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            nowMs: 1_700_000_005_000,
            adapter: out.adapter,
        });
        await inFlightGate;

        executeMemoryForget(
            h.runtime,
            { userId: 'u1', isGuildAdmin: false, adminUserIds: [] },
            scope,
            '花蓮瑞穗溫泉',
        );
        releaseInFlight();
        await turn2;

        // Bot's stale Turn 2 reply MUST NOT be sent, AND Handoff summary MUST NOT contain user msg OR bot echo!
        expect(out.sent).toHaveLength(1);
        expect(h.runtime.conversation.buildHandoffSummary(scope)).not.toContain('花蓮瑞穗溫泉');
        expect(h.runtime.sessions.get(scope.scopeKey)?.providerSessionId).toBeNull();

        await h.cleanup();
    });

    it('Forget cascade covers multi-bubble replies, non-primary coalesced sources, UI vs DB separation, and queued not-yet-started turns', async () => {
        // 1. Multi-bubble reply to a coalesced multi-source batch:
        //    msg-primary = "嘿小光你好" (primary), msg-secondary = "我最喜歡吃台東池上便當" (non-primary!)
        //    Bot replies with TWO bubbles (`bubble-0` and `bubble-1`), both referencing 池上便當.
        //    Discord UI replyToMessageId is ONLY on bubble 0 (or omitted when not quoting),
        //    while DB message_reply_sources links BOTH bubbles to BOTH msg-primary and msg-secondary!
        const multiBubbleProvider = new MockProvider({
            id: 'codex',
            responder: () => '哈囉你好呀！\n\n原來你最喜歡吃台東池上便當，那家飯真的超香！',
        });
        const h1 = createTestHarness({
            providers: [multiBubbleProvider],
            primaryProvider: 'codex',
            fallbackOrder: ['codex'],
        });
        const scope = makeChannelScope('g-multi-bubble', 'c-1');
        const out = createMemoryAdapter();

        // Archive both coalesced user messages and extract memory from the non-primary message
        h1.runtime.archive.append({
            discordMessageId: 'mb-primary',
            scope,
            authorId: 'u1',
            authorName: '阿明',
            role: 'user',
            content: '@小光 哈囉',
            createdAt: new Date(1_700_000_000_000).toISOString(),
        });
        h1.runtime.archive.append({
            discordMessageId: 'mb-secondary',
            scope,
            authorId: 'u1',
            authorName: '阿明',
            role: 'user',
            content: '我最喜歡吃台東池上便當',
            createdAt: new Date(1_700_000_001_000).toISOString(),
        });
        h1.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'preference',
            content: '阿明最喜歡吃台東池上便當',
            targetScopeKey: `guild:${scope.guildId}`,
            targetScopeType: 'guild',
            guildId: scope.guildId,
            channelId: scope.channelId,
            ownerUserId: 'u1',
            relatedUserIds: ['u1'],
            topics: ['美食'],
            sourceMessageIds: ['mb-secondary'],
            epistemicStatus: 'confirmed',
            importance: 0.85,
            confidence: 0.9,
        });

        const batchRes = await h1.runtime.conversation.executeBatchTurn(
            {
                scope,
                intent: 'addressed',
                primaryMessageId: 'mb-primary',
                primaryAuthorId: 'u1',
                primaryAnchorSeq: 1,
                foldedCount: 0,
                messages: [
                    {
                        messageId: 'mb-primary',
                        authorId: 'u1',
                        authorName: '阿明',
                        content: '@小光 哈囉',
                        atMs: 1_700_000_000_000,
                        anchorSeq: 1,
                        intent: 'addressed',
                    },
                    {
                        messageId: 'mb-secondary',
                        authorId: 'u1',
                        authorName: '阿明',
                        content: '我最喜歡吃台東池上便當',
                        atMs: 1_700_000_001_000,
                        anchorSeq: 2,
                        intent: 'addressed',
                    },
                ],
            },
            out.adapter,
        );

        // Verify 2 distinct bubbles were sent and bubble-1 has NO Discord UI replyToMessageId
        expect(batchRes.sentBubbles).toHaveLength(2);
        expect(out.sent[1]!.replyToMessageId).toBeUndefined();
        expect(h1.runtime.conversation.buildHandoffSummary(scope)).toContain('台東池上便當');

        // Forget the NON-PRIMARY coalesced message's memory -> BOTH bubbles must be redacted from Handoff!
        executeMemoryForget(
            h1.runtime,
            { userId: 'u1', isGuildAdmin: false, adminUserIds: [] },
            scope,
            '台東池上便當',
        );
        const handoffAfterForget = h1.runtime.conversation.buildHandoffSummary(scope);
        expect(handoffAfterForget).not.toContain('台東池上便當');
        expect(handoffAfterForget).not.toContain('哈囉你好呀');
        await h1.cleanup();

        // 2. Queued (not-yet-started) chat turn behind an active turn MUST NOT start or re-introduce forgotten content!
        let releaseTurn1!: () => void;
        let turn1Started!: () => void;
        const turn1Gate = new Promise<void>(r => {
            turn1Started = r;
        });
        const observedPrompts: string[] = [];
        const blockingProvider = new MockProvider({
            id: 'codex',
            responder: async (req) => {
                observedPrompts.push(req.userPrompt);
                if (observedPrompts.length === 1) {
                    turn1Started();
                    await new Promise<void>(r => {
                        releaseTurn1 = r;
                    });
                }
                return '回覆';
            },
        });
        const h2 = createTestHarness({
            providers: [blockingProvider],
            primaryProvider: 'codex',
            fallbackOrder: ['codex'],
        });
        const qScope = makeChannelScope('g-queued-forget', 'c-1');
        const qOut = createMemoryAdapter();

        // Start Turn 1 (active) BEFORE Turn 2 arrives
        const pTurn1 = h2.runtime.conversation.executeBatchTurn(
            {
                scope: qScope,
                intent: 'addressed',
                primaryMessageId: 'qf-1',
                primaryAuthorId: 'u1',
                primaryAnchorSeq: 1,
                foldedCount: 0,
                messages: [
                    {
                        messageId: 'qf-1',
                        authorId: 'u1',
                        authorName: '阿明',
                        content: '先聊別的',
                        atMs: 1_700_000_000_000,
                        anchorSeq: 1,
                        intent: 'addressed',
                    },
                ],
            },
            qOut.adapter,
        );
        await turn1Gate;

        // Turn 2 arrives while Turn 1 is active: archived, extracted, and queued behind Turn 1 in SessionCoordinator!
        h2.runtime.archive.append({
            discordMessageId: 'qf-2',
            scope: qScope,
            authorId: 'u1',
            authorName: '阿明',
            role: 'user',
            content: '秘密座標澎湖七美雙心石滬',
            createdAt: new Date(1_700_000_002_000).toISOString(),
        });
        h2.runtime.memoryStore.ingestCandidate(qScope, {
            tier: 'semantic',
            category: 'fact',
            content: '阿明想去澎湖七美雙心石滬',
            targetScopeKey: qScope.scopeKey,
            targetScopeType: qScope.scopeType,
            guildId: qScope.guildId,
            channelId: qScope.channelId,
            ownerUserId: 'u1',
            relatedUserIds: ['u1'],
            topics: ['旅遊'],
            sourceMessageIds: ['qf-2'],
            epistemicStatus: 'confirmed',
            importance: 0.9,
            confidence: 0.9,
        });

        const pTurn2 = h2.runtime.conversation.executeBatchTurn(
            {
                scope: qScope,
                intent: 'addressed',
                primaryMessageId: 'qf-2',
                primaryAuthorId: 'u1',
                primaryAnchorSeq: 2,
                foldedCount: 0,
                messages: [
                    {
                        messageId: 'qf-2',
                        authorId: 'u1',
                        authorName: '阿明',
                        content: '秘密座標澎湖七美雙心石滬',
                        atMs: 1_700_000_002_000,
                        anchorSeq: 2,
                        intent: 'addressed',
                    },
                ],
            },
            qOut.adapter,
        );

        // Run /memory forget while Turn 1 is active and Turn 2 is queued!
        executeMemoryForget(
            h2.runtime,
            { userId: 'u1', isGuildAdmin: false, adminUserIds: [] },
            qScope,
            '雙心石滬',
        );
        releaseTurn1();
        await Promise.all([pTurn1, pTurn2]);

        // Queued Turn 2 MUST NEVER have reached the provider or sent any bubble!
        expect(observedPrompts).toHaveLength(1);
        expect(observedPrompts[0]).not.toContain('雙心石滬');
        expect(qOut.sent).toHaveLength(0);
        await h2.cleanup();
    });
});
