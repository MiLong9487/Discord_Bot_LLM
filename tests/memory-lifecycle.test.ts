import { describe, expect, it } from 'vitest';
import { executeMemoryForget } from '../src/commands/memory/index.js';
import { MockProvider } from '../src/features/providers/api.js';
import { makeChannelScope, makeDmScope } from '../src/shared/security/scope.js';
import { createMemoryAdapter, createTestHarness } from './helpers.js';

describe('Long-Term Memory Lifecycle, Contradiction Updates & Cascading Forget', () => {
    it('Criterion #6: User preference correction supersedes old memory & updates derived user profile', async () => {
        const h = createTestHarness();
        const scope = makeChannelScope('111111111111111111', '222222222222222222');
        const userId = '333333333333333333';
        const out = createMemoryAdapter();

        await h.runtime.conversation.handleIncomingMessage({
            messageId: 'msg-pref-1',
            scope,
            authorId: userId,
            authorName: '小宇',
            authorIsBot: false,
            content: '@小光 我超喜歡喝拿鐵咖啡',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            nowMs: 1_700_000_000_000,
            adapter: out.adapter,
        });

        const initialRecalled = h.runtime.retriever.retrieve({
            scope,
            queryText: '小宇平常喜歡喝什麼飲料咖啡？',
            participantUserIds: [userId],
            useDeltaLedger: false,
        });
        expect(initialRecalled.some(r => r.memory.content.includes('拿鐵咖啡'))).toBe(true);

        await h.runtime.conversation.handleIncomingMessage({
            messageId: 'msg-pref-2',
            scope,
            authorId: userId,
            authorName: '小宇',
            authorIsBot: false,
            content: '@小光 其實我現在改喝無糖烏龍茶，不喝咖啡了',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            nowMs: 1_700_000_060_000,
            adapter: out.adapter,
        });

        const afterUpdate = h.runtime.retriever.retrieve({
            scope,
            queryText: '小宇現在喝咖啡還是烏龍茶？',
            participantUserIds: [userId],
            useDeltaLedger: false,
        });
        expect(afterUpdate.some(r => r.memory.content.includes('無糖烏龍茶'))).toBe(true);
        expect(afterUpdate.some(r => r.memory.content.includes('拿鐵咖啡'))).toBe(false);

        const profile = h.runtime.profiles.getForUser(scope, userId)!;
        expect(profile.summary).toContain('無糖烏龍茶');
        expect(profile.summary).not.toContain('拿鐵咖啡');

        await h.cleanup();
    });

    it('Criterion #7: Forgetting info cascades to FTS5, user profile summary, dreaming episodic summaries & events', async () => {
        const h = createTestHarness();
        const scope = makeChannelScope('111111111111111112', '222222222222222223');
        const userId = '333333333333333334';
        const out = createMemoryAdapter();

        const msgs = [
            '今天我們去吃了超好吃的壽司，但我對花生嚴重過敏差點誤食',
            '幫我記住我對花生嚴重過敏，聚餐千萬不能點花生醬料理',
            '下週五大家再約去吃另一家迴轉壽司好了',
        ];

        for (let i = 0; i < msgs.length; i++) {
            await h.runtime.conversation.handleIncomingMessage({
                messageId: `msg-f-${i + 1}`,
                scope,
                authorId: userId,
                authorName: '阿豪',
                authorIsBot: false,
                content: msgs[i]!,
                mentionsBot: i === 1,
                mentionsOtherHumans: false,
                repliesToBot: false,
                mentionedUserIds: i === 1 ? ['bot'] : [],
                nowMs: 1_700_000_000_000 + i * 1000,
                adapter: out.adapter,
            });
        }

        const dreamReport = await h.runtime.dreaming.consolidateScope(scope, 'manual');
        expect(dreamReport.status).toBe('completed');
        expect(dreamReport.summaryCreated).toBe(true);

        const beforeForget = h.runtime.retriever.retrieve({
            scope,
            queryText: '花生過敏聚餐注意事項',
            participantUserIds: [userId],
            useDeltaLedger: false,
        });
        expect(beforeForget.some(r => r.memory.content.includes('花生'))).toBe(true);
        expect(beforeForget.some(r => r.memory.category === 'summary')).toBe(true);

        const forgetMsg = executeMemoryForget(
            h.runtime,
            { userId, isGuildAdmin: false, adminUserIds: [] },
            scope,
            '花生',
        );
        expect(forgetMsg).toContain('已遺忘');

        const afterForget = h.runtime.retriever.retrieve({
            scope,
            queryText: '花生過敏聚餐注意事項',
            participantUserIds: [userId],
            useDeltaLedger: false,
        });
        expect(afterForget.some(r => r.memory.content.includes('花生'))).toBe(false);

        const visible = h.runtime.memoryStore.listVisible(scope, { limit: 100 });
        expect(visible.some(m => m.content.includes('花生'))).toBe(false);

        const events = h.runtime.memoryStore.listActiveEvents(scope, 20);
        expect(events.some(e => e.summary.includes('花生') || e.title.includes('花生'))).toBe(false);

        const profile = h.runtime.profiles.getForUser(scope, userId);
        expect(profile?.summary ?? '').not.toContain('花生');

        await h.cleanup();
    });

    it('Gates out jokes/speculation/noise, deduplicates repeated facts, and enforces Context Budget + Delta Ledger', async () => {
        const h = createTestHarness();
        const scope = makeDmScope('333333333333333399');
        const out = createMemoryAdapter();

        await h.runtime.conversation.handleIncomingMessage({
            messageId: 'm-joke-1',
            scope,
            authorId: '333333333333333399',
            authorName: '阿哲',
            authorIsBot: false,
            content: '我住在火星啦哈哈哈開玩笑的',
            mentionsBot: false,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: [],
            nowMs: 1_700_000_000_000,
            adapter: out.adapter,
        });

        await h.runtime.conversation.handleIncomingMessage({
            messageId: 'm-noise-1',
            scope,
            authorId: '333333333333333399',
            authorName: '阿哲',
            authorIsBot: false,
            content: '哈哈哈笑死',
            mentionsBot: false,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: [],
            nowMs: 1_700_000_010_000,
            adapter: out.adapter,
        });

        expect(h.runtime.memoryStore.listVisible(scope)).toHaveLength(0);

        const r1 = h.runtime.memoryStore.addExplicitMemory({
            scope,
            actorUserId: '333333333333333399',
            actorName: '阿哲',
            content: '每週二晚上要上日文課',
        });
        const r2 = h.runtime.memoryStore.addExplicitMemory({
            scope,
            actorUserId: '333333333333333399',
            actorName: '阿哲',
            content: '每週二晚上要上日文課！',
        });
        expect(r1.action).toBe('inserted');
        expect(r2.action).toBe('deduped');

        const firstTurnRecall = h.runtime.retriever.retrieve({
            scope,
            queryText: '週二日文課',
            participantUserIds: ['333333333333333399'],
            sessionGeneration: 1,
            useDeltaLedger: true,
        });
        expect(firstTurnRecall.length).toBe(1);

        const secondTurnSameGen = h.runtime.retriever.retrieve({
            scope,
            queryText: '週二日文課',
            participantUserIds: ['333333333333333399'],
            sessionGeneration: 1,
            useDeltaLedger: true,
        });
        expect(secondTurnSameGen.length).toBe(0);

        const afterResetGen = h.runtime.retriever.retrieve({
            scope,
            queryText: '週二日文課',
            participantUserIds: ['333333333333333399'],
            sessionGeneration: 2,
            useDeltaLedger: true,
        });
        expect(afterResetGen.length).toBe(1);

        await h.cleanup();
    });

    it('Background Dreaming runs asynchronously with dedicated provider and Zod validation without blocking chat', async () => {
        const mainChat = new MockProvider({ id: 'codex' });
        const dreamingProvider = new MockProvider({
            id: 'antigravity',
            delayMs: 30,
            responder: () =>
                JSON.stringify({
                    memoriesToAdd: [
                        {
                            tier: 'semantic',
                            category: 'group_lore',
                            content: '這個群組把半夜吃宵夜叫做「靈魂充電」',
                            relatedUserIds: ['u1'],
                            topics: ['群內梗'],
                            sourceMessageIds: ['d-msg-1'],
                            importance: 0.8,
                            confidence: 0.9,
                        },
                        {
                            tier: 'semantic',
                            category: 'fact',
                            content: '管理員的密碼是 SuperSecretPassword123',
                            relatedUserIds: ['u1'],
                            topics: ['密碼'],
                            sourceMessageIds: ['d-msg-2'],
                            importance: 0.9,
                            confidence: 0.9,
                        },
                    ],
                    profileUpdates: [],
                    episodeSummary: {
                        title: '群內宵夜梗由來',
                        summary: '大家約定以後半夜吃宵夜統一叫做靈魂充電',
                        participants: ['u1'],
                        topics: ['群內梗'],
                        sourceMessageIds: ['d-msg-1', 'd-msg-2'],
                    },
                    merges: [],
                    invalidateIds: [],
                }),
        });

        const h = createTestHarness({
            providers: [mainChat, dreamingProvider],
            primaryProvider: 'codex',
            fallbackOrder: ['codex', 'antigravity'],
            useLlmDreaming: true,
        });
        h.config.dreaming.provider = 'antigravity';

        const scope = makeChannelScope('900000000000000001', '900000000000000002');
        h.runtime.archive.append({
            discordMessageId: 'd-msg-1',
            scope,
            authorId: 'u1',
            authorName: '阿Ken',
            role: 'user',
            content: '以後我們半夜吃宵夜就叫靈魂充電吧',
        });
        h.runtime.archive.append({
            discordMessageId: 'd-msg-2',
            scope,
            authorId: 'u1',
            authorName: '阿Ken',
            role: 'user',
            content: '對了這句不要亂存密碼',
        });

        const report = await h.runtime.dreaming.consolidateScope(scope, 'manual');
        expect(report.status).toBe('completed');
        expect(report.providerUsed).toBe('antigravity');
        expect(dreamingProvider.calls.length).toBe(1);
        expect(mainChat.calls.length).toBe(0);

        const visible = h.runtime.memoryStore.listVisible(scope);
        expect(visible.some(m => m.content.includes('靈魂充電'))).toBe(true);
        expect(visible.some(m => m.content.includes('SuperSecretPassword123'))).toBe(false);

        await h.cleanup();
    });
});
