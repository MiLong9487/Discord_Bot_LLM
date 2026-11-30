import { describe, expect, it } from 'vitest';
import { executeProviderAction } from '../src/commands/provider/index.js';
import { executeResetAction } from '../src/commands/reset/index.js';
import { executeStopAction } from '../src/commands/stop/index.js';
import { MockProvider } from '../src/features/providers/api.js';
import { makeChannelScope, makeDmScope } from '../src/shared/security/scope.js';
import { createMemoryAdapter, createTestHarness } from './helpers.js';

describe('Acceptance Criteria: Persistence, Reset, Cross-Provider & Concurrency', () => {
    it('Criterion #1: Recalls important events after full Bot restart (new DB & Runtime instance)', async () => {
        const first = createTestHarness();
        const scope = makeChannelScope('100000000000000001', '200000000000000001');
        const out1 = createMemoryAdapter();

        await first.runtime.conversation.handleIncomingMessage({
            messageId: '300000000000000001',
            scope,
            authorId: '400000000000000001',
            authorName: '阿明',
            authorIsBot: false,
            content: '@小光 幫我記住我下週五要去京都看楓葉，而且我超愛吃博多豚骨拉麵',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            nowMs: 1_700_000_000_000,
            adapter: out1.adapter,
        });

        await first.runtime.stop();
        first.db.close();

        const restartedCodex = new MockProvider({
            id: 'codex',
            responder: req => {
                expect(req.userPrompt).toContain('京都看楓葉');
                expect(req.userPrompt).toContain('博多豚骨拉麵');
                return '當然記得！你下週五要去京都看楓葉，順便可以找博多豚骨拉麵吃。';
            },
        });
        const second = createTestHarness({
            tmpDir: first.tmpDir,
            providers: [restartedCodex],
            primaryProvider: 'codex',
            fallbackOrder: ['codex'],
        });

        const out2 = createMemoryAdapter();
        await second.runtime.conversation.handleIncomingMessage({
            messageId: '300000000000000002',
            scope,
            authorId: '400000000000000001',
            authorName: '阿明',
            authorIsBot: false,
            content: '@小光 還記得我下週要去京都幹嘛還有我愛吃什麼拉麵嗎？',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            nowMs: 1_700_000_100_000,
            adapter: out2.adapter,
        });

        expect(out2.sent.length).toBeGreaterThan(0);
        expect(out2.sent[0]!.text).toContain('京都');
        await second.cleanup();
    });

    it('Criterion #2: /reset recreates provider session while preserving persona & long-term memory', async () => {
        const codex = new MockProvider({ id: 'codex' });
        const h = createTestHarness({
            providers: [codex],
            primaryProvider: 'codex',
            fallbackOrder: ['codex'],
        });
        const scope = makeDmScope('400000000000000002');
        const out = createMemoryAdapter();

        await h.runtime.conversation.handleIncomingMessage({
            messageId: '300000000000000010',
            scope,
            authorId: '400000000000000002',
            authorName: '小美',
            authorIsBot: false,
            content: '請幫我記住我養了一隻叫做麻糬的橘貓',
            mentionsBot: false,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: [],
            nowMs: 1_700_000_000_000,
            adapter: out.adapter,
        });

        const beforeReset = h.runtime.sessions.get(scope.scopeKey)!;
        expect(beforeReset.generation).toBe(1);
        expect(beforeReset.providerSessionId).toBeTruthy();

        const resetMsg = executeResetAction(h.runtime, scope, '400000000000000002');
        expect(resetMsg).toContain('第 2 代');

        const afterReset = h.runtime.sessions.get(scope.scopeKey)!;
        expect(afterReset.generation).toBe(2);
        expect(afterReset.providerSessionId).toBeNull();

        await h.runtime.conversation.handleIncomingMessage({
            messageId: '300000000000000011',
            scope,
            authorId: '400000000000000002',
            authorName: '小美',
            authorIsBot: false,
            content: '我家的橘貓叫什麼名字？',
            mentionsBot: false,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: [],
            nowMs: 1_700_000_050_000,
            adapter: out.adapter,
        });

        expect(codex.calls.length).toBe(2);
        const firstCall = codex.calls[0]!;
        const secondCall = codex.calls[1]!;
        expect(secondCall.request.providerSessionId).toBeUndefined();
        expect(secondCall.request.systemPrompt).toBe(firstCall.request.systemPrompt);
        expect(secondCall.request.systemPrompt).toContain('=== IDENTITY ===');
        expect(secondCall.request.systemPrompt).toContain('=== SOUL ===');
        expect(secondCall.request.systemPrompt).toContain('=== BEHAVIOR ===');
        expect(secondCall.request.userPrompt).toContain('麻糬');
        expect(secondCall.sessionId).not.toBe(beforeReset.providerSessionId);

        await h.cleanup();
    });

    it('Criterion #3: Switching Codex -> Claude Code -> Antigravity recalls the exact same memory & handoff', async () => {
        const codex = new MockProvider({ id: 'codex' });
        const claude = new MockProvider({ id: 'claude' });
        const antigravity = new MockProvider({ id: 'antigravity' });
        const h = createTestHarness({
            providers: [codex, claude, antigravity],
            primaryProvider: 'codex',
            fallbackOrder: ['codex', 'claude', 'antigravity'],
            adminUserIds: ['admin-1'],
        });
        const scope = makeChannelScope('100000000000000003', '200000000000000003');
        const out = createMemoryAdapter();
        const adminAuth = { userId: 'admin-1', isGuildAdmin: true, adminUserIds: ['admin-1'] };

        await h.runtime.conversation.handleIncomingMessage({
            messageId: '300000000000000020',
            scope,
            authorId: '400000000000000003',
            authorName: '阿凱',
            authorIsBot: false,
            content: '@小光 記一下我們群組每週三晚上九點都會固定打魔物獵人',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            nowMs: 1_700_000_000_000,
            adapter: out.adapter,
        });
        expect(codex.calls.length).toBe(1);

        expect(executeProviderAction(h.runtime, adminAuth, scope, 'claude')).toContain('claude');

        await h.runtime.conversation.handleIncomingMessage({
            messageId: '300000000000000021',
            scope,
            authorId: '400000000000000003',
            authorName: '阿凱',
            authorIsBot: false,
            content: '@小光 我們群組每週三晚上固定打什麼遊戲？',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            nowMs: 1_700_000_060_000,
            adapter: out.adapter,
        });
        expect(claude.calls.length).toBe(1);
        expect(claude.calls[0]!.request.userPrompt).toContain('魔物獵人');
        expect(claude.calls[0]!.request.userPrompt).toContain('<handoff_context');

        expect(executeProviderAction(h.runtime, adminAuth, scope, 'antigravity')).toContain('antigravity');

        await h.runtime.conversation.handleIncomingMessage({
            messageId: '300000000000000022',
            scope,
            authorId: '400000000000000003',
            authorName: '阿凱',
            authorIsBot: false,
            content: '@小光 再確認一次週三晚上魔物獵人是幾點？',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            nowMs: 1_700_000_120_000,
            adapter: out.adapter,
        });
        expect(antigravity.calls.length).toBe(1);
        expect(antigravity.calls[0]!.request.userPrompt).toContain('魔物獵人');
        expect(antigravity.calls[0]!.request.userPrompt).toContain('<handoff_context');
        expect(antigravity.calls[0]!.request.systemPrompt).toEqual(codex.calls[0]!.request.systemPrompt);

        await h.cleanup();
    });

    it('Criterion #4: Concurrent multi-user & multi-scope messages never contaminate sessions', async () => {
        const activeByScope = new Map<string, number>();
        let maxOverlapInSameScope = 0;

        const codex = new MockProvider({
            id: 'codex',
            delayMs: 35,
            responder: async req => {
                const cur = (activeByScope.get(req.scopeKey) ?? 0) + 1;
                activeByScope.set(req.scopeKey, cur);
                if (cur > maxOverlapInSameScope) maxOverlapInSameScope = cur;
                await new Promise(resolve => setTimeout(resolve, 25));
                activeByScope.set(req.scopeKey, (activeByScope.get(req.scopeKey) ?? 1) - 1);
                const tag = req.userPrompt.includes('第一個頻道問題')
                    ? 'carol'
                    : req.userPrompt.includes('第二個頻道問題')
                        ? 'dave'
                        : 'dm';
                return `reply-for-${req.scopeKey}-${tag}`;
            },
        });

        const h = createTestHarness({
            providers: [codex],
            primaryProvider: 'codex',
            fallbackOrder: ['codex'],
        });

        const scopeA = makeDmScope('500000000000000001');
        const scopeB = makeDmScope('500000000000000002');
        const scopeChan = makeChannelScope('100000000000000009', '200000000000000009');
        const outA = createMemoryAdapter();
        const outB = createMemoryAdapter();
        const outChan = createMemoryAdapter();

        await Promise.all([
            h.runtime.conversation.handleIncomingMessage({
                messageId: 'm-a1',
                scope: scopeA,
                authorId: '500000000000000001',
                authorName: 'Alice',
                authorIsBot: false,
                content: '我是 Alice，這是我的私訊',
                mentionsBot: false,
                mentionsOtherHumans: false,
                repliesToBot: false,
                mentionedUserIds: [],
                nowMs: 1_700_000_000_000,
                adapter: outA.adapter,
            }),
            h.runtime.conversation.handleIncomingMessage({
                messageId: 'm-b1',
                scope: scopeB,
                authorId: '500000000000000002',
                authorName: 'Bob',
                authorIsBot: false,
                content: '我是 Bob，這是我的私訊',
                mentionsBot: false,
                mentionsOtherHumans: false,
                repliesToBot: false,
                mentionedUserIds: [],
                nowMs: 1_700_000_000_005,
                adapter: outB.adapter,
            }),
            h.runtime.conversation.handleIncomingMessage({
                messageId: 'm-c1',
                scope: scopeChan,
                authorId: '500000000000000003',
                authorName: 'Carol',
                authorIsBot: false,
                content: '@小光 第一個頻道問題',
                mentionsBot: true,
                mentionsOtherHumans: false,
                repliesToBot: false,
                mentionedUserIds: ['bot'],
                nowMs: 1_700_000_000_010,
                adapter: outChan.adapter,
            }),
            h.runtime.conversation.handleIncomingMessage({
                messageId: 'm-c2',
                scope: scopeChan,
                authorId: '500000000000000004',
                authorName: 'Dave',
                authorIsBot: false,
                content: '@小光 第二個頻道問題',
                mentionsBot: true,
                mentionsOtherHumans: false,
                repliesToBot: false,
                mentionedUserIds: ['bot'],
                nowMs: 1_700_000_000_015,
                adapter: outChan.adapter,
            }),
        ]);

        expect(maxOverlapInSameScope).toBe(1);
        expect(outA.sent.every(s => s.text.includes(scopeA.scopeKey))).toBe(true);
        expect(outB.sent.every(s => s.text.includes(scopeB.scopeKey))).toBe(true);
        expect(outChan.sent.length).toBe(2);
        expect(outChan.sent.every(s => s.text.includes(scopeChan.scopeKey))).toBe(true);

        const sessA = h.runtime.sessions.get(scopeA.scopeKey)!;
        const sessB = h.runtime.sessions.get(scopeB.scopeKey)!;
        const sessChan = h.runtime.sessions.get(scopeChan.scopeKey)!;
        expect(new Set([sessA.providerSessionId, sessB.providerSessionId, sessChan.providerSessionId]).size).toBe(3);

        await h.cleanup();
    });

    it('Supports /stop cancellation of an active turn without hanging', async () => {
        const slowProvider = new MockProvider({ id: 'codex', delayMs: 2000 });
        const h = createTestHarness({
            providers: [slowProvider],
            primaryProvider: 'codex',
            fallbackOrder: ['codex'],
        });
        const scope = makeDmScope('500000000000000099');
        const out = createMemoryAdapter();

        const turnPromise = h.runtime.conversation.handleIncomingMessage({
            messageId: 'm-slow-1',
            scope,
            authorId: '500000000000000099',
            authorName: 'SlowUser',
            authorIsBot: false,
            content: '幫我想個長故事',
            mentionsBot: false,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: [],
            nowMs: 1_700_000_000_000,
            adapter: out.adapter,
        });

        await new Promise(resolve => setTimeout(resolve, 30));
        const stopMsg = executeStopAction(h.runtime, scope);
        expect(stopMsg).toContain('已停止');

        await turnPromise;
        expect(out.sent.length).toBe(0);
        await h.cleanup();
    });
});
