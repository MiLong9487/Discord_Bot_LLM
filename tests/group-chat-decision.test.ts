import { describe, expect, it } from 'vitest';
import {
    analyzeIncomingTriggers,
    detectImplicitBotAddress,
    evaluateProactiveEligibility,
    formatDiscordReply,
    partitionBacklog,
} from '../src/features/chat/api.js';
import { MockProvider, ProviderError } from '../src/features/providers/api.js';
import { makeChannelScope } from '../src/shared/security/scope.js';
import { createMemoryAdapter, createTestHarness } from './helpers.js';

describe('Group Chat Behavior, Response Decision Engine & Proactive Controls', () => {
    it('Criterion #8: Meaningless group chatter triggers ZERO expensive Agent inferences', async () => {
        const codex = new MockProvider({ id: 'codex' });
        const h = createTestHarness({
            providers: [codex],
            primaryProvider: 'codex',
            fallbackOrder: ['codex'],
            rng: () => 0.99,
        });
        const scope = makeChannelScope('600000000000000001', '610000000000000001');
        const out = createMemoryAdapter();

        const noisyMessages = [
            '哈哈哈',
            '笑死',
            '草',
            '早安',
            'ok',
            '+1',
            '666',
            '今天天氣還行',
            '等一下去買飯',
            '剛剛那個影片超好笑',
            '???',
            'www',
            '嗯嗯',
            '對啊',
            '真的假的',
        ];

        for (let i = 0; i < 30; i++) {
            const text = noisyMessages[i % noisyMessages.length]!;
            const res = await h.runtime.conversation.handleIncomingMessage({
                messageId: `noise-${i}`,
                scope,
                authorId: `user-${i % 4}`,
                authorName: `群友${i % 4}`,
                authorIsBot: false,
                content: text,
                mentionsBot: false,
                mentionsOtherHumans: i % 3 === 0,
                repliesToBot: false,
                mentionedUserIds: i % 3 === 0 ? ['user-9'] : [],
                nowMs: 1_700_000_000_000 + i * 2500,
                adapter: out.adapter,
            });
            expect(res.action).toBe('silent');
        }

        expect(codex.calls.length).toBe(0);
        expect(out.sent.length).toBe(0);

        await h.cleanup();
    });

    it('Supports @mention, 1:1 free follow-up window, and third-party interposition cutoff', async () => {
        let t = 1_700_000_000_000;
        const codex = new MockProvider({ id: 'codex' });
        const h = createTestHarness({
            providers: [codex],
            primaryProvider: 'codex',
            fallbackOrder: ['codex'],
            now: () => t,
            rng: () => 0.99,
        });
        const scope = makeChannelScope('600000000000000002', '610000000000000002');
        const out = createMemoryAdapter();

        const r1 = await h.runtime.conversation.handleIncomingMessage({
            messageId: 'fu-1',
            scope,
            authorId: 'user-A',
            authorName: '阿明',
            authorIsBot: false,
            content: '@小光 你推薦哪家拉麵店？',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            nowMs: t,
            adapter: out.adapter,
        });
        expect(r1.action).toBe('reply');
        expect(codex.calls.length).toBe(1);

        t += 10_000;
        const r2 = await h.runtime.conversation.handleIncomingMessage({
            messageId: 'fu-2',
            scope,
            authorId: 'user-A',
            authorName: '阿明',
            authorIsBot: false,
            content: '那湯頭偏濃還是偏清爽？',
            mentionsBot: false,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: [],
            nowMs: t,
            adapter: out.adapter,
        });
        expect(r2.action).toBe('reply');
        expect(r2.reason).toBe('active_followup_window');
        expect(codex.calls.length).toBe(2);

        t += 6_000;
        const r3 = await h.runtime.conversation.handleIncomingMessage({
            messageId: 'fu-3',
            scope,
            authorId: 'user-B',
            authorName: '小華',
            authorIsBot: false,
            content: '阿明我們晚上要不要順便打球？',
            mentionsBot: false,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: [],
            nowMs: t,
            adapter: out.adapter,
        });
        expect(r3.action).toBe('silent');

        t += 6_000;
        const r4 = await h.runtime.conversation.handleIncomingMessage({
            messageId: 'fu-4',
            scope,
            authorId: 'user-A',
            authorName: '阿明',
            authorIsBot: false,
            content: '好啊晚上七點球場見',
            mentionsBot: false,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: [],
            nowMs: t,
            adapter: out.adapter,
        });
        expect(r4.action).toBe('silent');
        expect(codex.calls.length).toBe(2);

        await h.cleanup();
    });

    it('Coalesces rapid consecutive messages into a single Agent turn & folds busy backlogs', async () => {
        const codex = new MockProvider({ id: 'codex' });
        const h = createTestHarness({
            providers: [codex],
            primaryProvider: 'codex',
            fallbackOrder: ['codex'],
            coalesceWindowMs: 40,
        });
        const scope = makeChannelScope('600000000000000003', '610000000000000003');
        const out = createMemoryAdapter();

        await h.runtime.conversation.handleIncomingMessage({
            messageId: 'c-1',
            scope,
            authorId: 'user-A',
            authorName: '阿明',
            authorIsBot: false,
            content: '@小光 欸欸',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            nowMs: Date.now(),
            adapter: out.adapter,
        });
        await h.runtime.conversation.handleIncomingMessage({
            messageId: 'c-2',
            scope,
            authorId: 'user-A',
            authorName: '阿明',
            authorIsBot: false,
            content: '@小光 我剛買了新鍵盤',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            nowMs: Date.now() + 5,
            adapter: out.adapter,
        });
        await h.runtime.conversation.handleIncomingMessage({
            messageId: 'c-3',
            scope,
            authorId: 'user-A',
            authorName: '阿明',
            authorIsBot: false,
            content: '@小光 打起來超順手',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            nowMs: Date.now() + 10,
            adapter: out.adapter,
        });

        await new Promise(resolve => setTimeout(resolve, 120));

        expect(codex.calls.length).toBe(1);
        expect(codex.calls[0]!.request.userPrompt).toContain('新鍵盤');
        expect(codex.calls[0]!.request.userPrompt).toContain('超順手');

        const many = Array.from({ length: 25 }, (_, i) => ({
            messageId: `b-${i}`,
            authorId: 'u',
            authorName: 'U',
            content: `訊息內容編號 ${i}`,
            atMs: 1000 + i * 1000,
            anchorSeq: i + 1,
            intent: 'addressed' as const,
        }));
        const part = partitionBacklog(many, 10, 2000);
        expect(part.kept.length).toBe(10);
        expect(part.foldedCount).toBe(15);
        expect(part.kept[0]!.messageId).toBe('b-0');
        expect(part.kept[part.kept.length - 1]!.messageId).toBe('b-24');

        await h.cleanup();
    });

    it('ReplyFormatter handles [SILENT], repetition loops, natural bubbles & code blocks; Proactive enforces opt-in & no-monologue', () => {
        expect(formatDiscordReply('[SILENT]').silent).toBe(true);
        expect(formatDiscordReply('SKIP - not relevant').silent).toBe(true);
        expect(formatDiscordReply('這句話重複了'.repeat(40)).silent).toBe(true);

        const casual = formatDiscordReply('真的假的！感覺超讚欸。\n那你週末要再去一次嗎？', { maxBubbles: 3 });
        expect(casual.silent).toBe(false);
        expect(casual.bubbles.length).toBeGreaterThanOrEqual(2);
        expect(casual.bubbles.length).toBeLessThanOrEqual(3);

        const code = '```ts\nconst x = 1;\nconsole.log("hello! world.");\n```';
        const formattedCode = formatDiscordReply(code, { maxBubbles: 3 });
        expect(formattedCode.bubbles).toEqual([code]);

        const basePolicy = {
            scopeKey: 'guild:1:channel:2',
            enabled: true,
            idleMinutes: 45,
            cooldownMinutes: 120,
            dailyMax: 3,
            activeStartHour: 9,
            activeEndHour: 23,
        };
        const noonTaipeiMs = Date.parse('2026-11-29T04:00:00Z');

        expect(
            evaluateProactiveEligibility({
                policy: { ...basePolicy, enabled: false },
                nowMs: noonTaipeiMs,
                timezone: 'Asia/Taipei',
                isBusy: false,
                lastUserMessageAtMs: noonTaipeiMs - 60 * 60_000,
                lastBotReplyAtMs: noonTaipeiMs - 90 * 60_000,
                lastProactiveAtMs: 0,
                proactiveCountToday: 0,
                maxFreshHours: 24,
            }).eligible,
        ).toBe(false);

        // Normal bot reply 50m ago (channel idle >= 45m) MUST be eligible (regression fix for normal-reply lockout)
        expect(
            evaluateProactiveEligibility({
                policy: basePolicy,
                nowMs: noonTaipeiMs,
                timezone: 'Asia/Taipei',
                isBusy: false,
                lastUserMessageAtMs: noonTaipeiMs - 60 * 60_000,
                lastBotReplyAtMs: noonTaipeiMs - 50 * 60_000,
                lastProactiveAtMs: 0,
                proactiveCountToday: 0,
                maxFreshHours: 24,
            }),
        ).toEqual({ eligible: true, reason: 'eligible' });

        // Normal bot reply only 10m ago is NOT idle enough even if user spoke 60m ago
        expect(
            evaluateProactiveEligibility({
                policy: basePolicy,
                nowMs: noonTaipeiMs,
                timezone: 'Asia/Taipei',
                isBusy: false,
                lastUserMessageAtMs: noonTaipeiMs - 60 * 60_000,
                lastBotReplyAtMs: noonTaipeiMs - 10 * 60_000,
                lastProactiveAtMs: 0,
                proactiveCountToday: 0,
                maxFreshHours: 24,
            }),
        ).toEqual({ eligible: false, reason: 'not_idle_enough' });

        // Hard no-monologue rule: NEVER speak proactively twice without a human message in between
        expect(
            evaluateProactiveEligibility({
                policy: basePolicy,
                nowMs: noonTaipeiMs,
                timezone: 'Asia/Taipei',
                isBusy: false,
                lastUserMessageAtMs: noonTaipeiMs - 180 * 60_000,
                lastBotReplyAtMs: noonTaipeiMs - 130 * 60_000,
                lastProactiveAtMs: noonTaipeiMs - 130 * 60_000,
                proactiveCountToday: 1,
                maxFreshHours: 24,
            }),
        ).toEqual({ eligible: false, reason: 'no_monologue_guard' });

        // After a human replies following a proactive turn and channel goes idle past cooldown, eligible again
        expect(
            evaluateProactiveEligibility({
                policy: basePolicy,
                nowMs: noonTaipeiMs,
                timezone: 'Asia/Taipei',
                isBusy: false,
                lastUserMessageAtMs: noonTaipeiMs - 60 * 60_000,
                lastBotReplyAtMs: noonTaipeiMs - 55 * 60_000,
                lastProactiveAtMs: noonTaipeiMs - 180 * 60_000,
                proactiveCountToday: 1,
                maxFreshHours: 24,
            }),
        ).toEqual({ eligible: true, reason: 'eligible' });

        // A [SILENT] proactive attempt enforces cooldown without triggering no_monologue_guard
        expect(
            evaluateProactiveEligibility({
                policy: basePolicy,
                nowMs: noonTaipeiMs,
                timezone: 'Asia/Taipei',
                isBusy: false,
                lastUserMessageAtMs: noonTaipeiMs - 60 * 60_000,
                lastBotReplyAtMs: noonTaipeiMs - 55 * 60_000,
                lastProactiveAtMs: 0,
                lastProactiveCooldownAtMs: noonTaipeiMs - 30 * 60_000,
                proactiveCountToday: 0,
                maxFreshHours: 24,
            }),
        ).toEqual({ eligible: false, reason: 'proactive_cooldown' });
    });

    it('ProactiveScheduler hydrates SQLite activity across restarts, archives proactive messages, and enforces cross-restart no-monologue', async () => {
        let nowMs = Date.parse('2026-11-29T04:00:00Z'); // 12:00 Asia/Taipei
        const scope = makeChannelScope('600000000000000010', '610000000000000010');

        // Session 1: Normal chat ending with bot reply + enable proactive
        const codex1 = new MockProvider({ id: 'codex', responder: () => '好呀，有空再聊！' });
        const h1 = createTestHarness({
            providers: [codex1],
            primaryProvider: 'codex',
            fallbackOrder: ['codex'],
            now: () => nowMs,
            rng: () => 0.1,
        });
        const out1 = createMemoryAdapter();
        h1.runtime.conversation.proactive.setChannelProactive(scope, true);
        await h1.runtime.conversation.handleIncomingMessage({
            messageId: 'pro-user-1',
            scope,
            authorId: 'user-A',
            authorName: '阿明',
            authorIsBot: false,
            content: '@小光 等等先去忙囉',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            nowMs,
            adapter: out1.adapter,
        });
        expect(out1.sent.length).toBe(1);
        const sharedTmpDir = h1.tmpDir;
        await h1.runtime.stop();
        h1.db.close();

        // Session 2 (simulated process restart): empty in-memory chatter & scopeAdapters!
        nowMs += 50 * 60_000; // 12:50 Taipei (50m idle >= 45m)
        let adapterReady = false;
        const out2 = createMemoryAdapter('pro2-sent');
        const codex2 = new MockProvider({ id: 'codex', responder: () => '大家下午忙完了嗎？' });
        const h2 = createTestHarness({
            tmpDir: sharedTmpDir,
            providers: [codex2],
            primaryProvider: 'codex',
            fallbackOrder: ['codex'],
            now: () => nowMs,
            rng: () => 0.1,
            onProactiveAdapter: async () => (adapterReady ? out2.adapter : null),
        });

        // When adapter is unavailable yet, sweep skips without burning quota/cooldown
        const skippedSweep = await h2.runtime.conversation.proactive.sweep(nowMs);
        expect(skippedSweep).toBeNull();
        expect(out2.sent.length).toBe(0);

        // Once Discord adapter is ready, sweep hydrates DB history and fires proactive turn!
        adapterReady = true;
        const firedScope = await h2.runtime.conversation.proactive.sweep(nowMs);
        expect(firedScope).toBe(scope.scopeKey);
        expect(out2.sent.length).toBe(1);
        expect(out2.sent[0]!.text).toContain('大家下午忙完了嗎');

        // Verify proactive message was archived with author_id = 'bot:proactive'
        const recentAfterProactive = h2.runtime.archive.getRecentByScope(scope.scopeKey, 5);
        expect(recentAfterProactive.some(m => m.role === 'assistant' && m.authorId === 'bot:proactive')).toBe(true);

        await h2.runtime.stop();
        h2.db.close();

        // Session 3 (another restart 3 hours later, still NO human message): blocked by persisted no_monologue_guard!
        nowMs += 180 * 60_000; // 15:50 Taipei (cooldown 120m elapsed, but no human replied!)
        const out3 = createMemoryAdapter('pro3-sent');
        const codex3 = new MockProvider({ id: 'codex', responder: () => '不該發出的第二則自言自語' });
        const h3 = createTestHarness({
            tmpDir: sharedTmpDir,
            providers: [codex3],
            primaryProvider: 'codex',
            fallbackOrder: ['codex'],
            now: () => nowMs,
            rng: () => 0.1,
            onProactiveAdapter: async () => out3.adapter,
        });
        const blockedSecond = await h3.runtime.conversation.proactive.sweep(nowMs);
        expect(blockedSecond).toBeNull();
        expect(out3.sent.length).toBe(0);
        expect(codex3.calls.length).toBe(0);

        // Clean up shared temp directory manually since h3 did not own tmpDir
        await h3.cleanup();
        const fs = await import('node:fs');
        fs.rmSync(sharedTmpDir, { recursive: true, force: true });
    });

    it('Same-user rapid burst messages within 1:1 follow-up window coalesce without self-breaking interposition', async () => {
        let nowMs = 1_700_000_100_000;
        const codex = new MockProvider({ id: 'codex' });
        const h = createTestHarness({
            providers: [codex],
            primaryProvider: 'codex',
            fallbackOrder: ['codex'],
            coalesceWindowMs: 40,
            now: () => nowMs,
            rng: () => 0.99,
        });
        const scope = makeChannelScope('600000000000000011', '610000000000000011');
        const out = createMemoryAdapter();

        await h.runtime.conversation.handleIncomingMessage({
            messageId: 'burst-1',
            scope,
            authorId: 'user-A',
            authorName: '阿明',
            authorIsBot: false,
            content: '@小光 你推薦哪家咖啡廳？',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            nowMs,
            adapter: out.adapter,
        });
        await new Promise(resolve => setTimeout(resolve, 100));
        expect(codex.calls.length).toBe(1);

        // 10s later, same user sends TWO unmentioned messages back-to-back inside coalesce window
        nowMs += 10_000;
        const rA1 = await h.runtime.conversation.handleIncomingMessage({
            messageId: 'burst-2a',
            scope,
            authorId: 'user-A',
            authorName: '阿明',
            authorIsBot: false,
            content: '對了',
            mentionsBot: false,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: [],
            nowMs,
            adapter: out.adapter,
        });
        const rA2 = await h.runtime.conversation.handleIncomingMessage({
            messageId: 'burst-2b',
            scope,
            authorId: 'user-A',
            authorName: '阿明',
            authorIsBot: false,
            content: '那家店幾點關門？',
            mentionsBot: false,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: [],
            nowMs: nowMs + 5,
            adapter: out.adapter,
        });
        expect(rA1.action).toBe('reply');
        expect(rA1.reason).toBe('active_followup_window');
        expect(rA2.action).toBe('reply');
        expect(rA2.reason).toBe('active_followup_window');

        await new Promise(resolve => setTimeout(resolve, 100));
        expect(codex.calls.length).toBe(2);
        expect(codex.calls[1]!.request.userPrompt).toContain('對了');
        expect(codex.calls[1]!.request.userPrompt).toContain('那家店幾點關門');

        await h.cleanup();
    });

    it('Unmentioned messages clearly addressed to the bot trigger implicit replies while avoiding human-to-human false positives', async () => {
        // Pure unit verification of detectImplicitBotAddress
        expect(detectImplicitBotAddress({ text: '機器人 你今天怎麼不說話', botSpokeRecently: false })).toEqual({
            matched: true,
            reason: 'generic_bot_address',
        });
        expect(detectImplicitBotAddress({ text: 'bot 幫我查一下明天台北天氣', botSpokeRecently: false })).toEqual({
            matched: true,
            reason: 'generic_bot_address',
        });
        expect(detectImplicitBotAddress({ text: 'AI 幫我翻譯這句日文', botSpokeRecently: false })).toEqual({
            matched: true,
            reason: 'generic_bot_address',
        });
        expect(detectImplicitBotAddress({ text: '你覺得呢，機器人？', botSpokeRecently: false })).toEqual({
            matched: true,
            reason: 'generic_bot_address',
        });
        expect(detectImplicitBotAddress({ text: '幫我查一下明天台北天氣', botSpokeRecently: false })).toEqual({
            matched: true,
            reason: 'implicit_bot_request',
        });
        expect(detectImplicitBotAddress({ text: '幫我記住我討厭香菜', botSpokeRecently: false })).toEqual({
            matched: true,
            reason: 'implicit_bot_request',
        });

        // Third-person talk about AI/bots, physical favors, plural group questions, and cold-channel pronouns MUST NOT match
        for (const negative of [
            '我昨天用 AI 寫了一個小工具',
            '最近機器人新聞好多',
            '我買了一台掃地機器人',
            '我寫了一個 Discord bot',
            'AI 畫圖最近變超強',
            '幫我拿一下水',
            '等一下幫我買便當',
            '請問明天幾點集合？',
            '你明天有空嗎？',
            '你們覺得呢？',
            '大家幫我看看這張圖',
            '有人知道這首叫什麼嗎？',
        ]) {
            expect(detectImplicitBotAddress({ text: negative, botSpokeRecently: false }).matched).toBe(false);
        }

        // Trigger analysis: replying to another human with Ping OFF sets repliesToOtherHuman
        const replyHumanNoPing = analyzeIncomingTriggers({
            content: '你覺得呢？',
            botId: '999999999999999999',
            mentionedUserIds: [],
            mentionedHumanIds: [],
            replyToMessageId: 'human-msg-1',
            replyAuthorId: 'user-B',
            isOwnedOutboundMessage: () => false,
        });
        expect(replyHumanNoPing.repliesToOtherHuman).toBe(true);
        expect(replyHumanNoPing.repliesToOwnedAi).toBe(false);

        // End-to-end conversation test covering warm follow-up after interposition, human-name exclusion, [SILENT] valve, and foreign-bot suppression
        let nowMs = 1_700_000_200_000;
        let nextResponse = '我覺得這家拉麵湯頭很讚！';
        const codex = new MockProvider({ id: 'codex', responder: () => nextResponse });
        const h = createTestHarness({
            providers: [codex],
            primaryProvider: 'codex',
            fallbackOrder: ['codex'],
            now: () => nowMs,
            rng: () => 0.99,
        });
        const scope = makeChannelScope('600000000000000012', '610000000000000012');
        const out = createMemoryAdapter();

        // 1. User A @mentions bot -> bot replies
        await h.runtime.conversation.handleIncomingMessage({
            messageId: 'imp-1',
            scope,
            authorId: 'user-A',
            authorName: '阿明',
            authorIsBot: false,
            content: '@小光 推薦一下晚餐吃什麼',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            nowMs,
            adapter: out.adapter,
        });
        expect(codex.calls.length).toBe(1);

        // 2. User B sends a brief ambient reaction (breaks 1:1 follow-up for User A)
        nowMs += 10_000;
        const rInterpose = await h.runtime.conversation.handleIncomingMessage({
            messageId: 'imp-2',
            scope,
            authorId: 'user-B',
            authorName: '小華',
            authorIsBot: false,
            content: '好餓喔',
            mentionsBot: false,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: [],
            nowMs,
            adapter: out.adapter,
        });
        expect(rInterpose.action).toBe('silent');

        // 3. User C asks User B a casual question (NOT bot back-reference, bot not immediate prev) -> MUST stay silent
        nowMs += 5_000;
        const rHumanChat = await h.runtime.conversation.handleIncomingMessage({
            messageId: 'imp-3',
            scope,
            authorId: 'user-C',
            authorName: '小美',
            authorIsBot: false,
            content: '你晚上想吃什麼？',
            mentionsBot: false,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: [],
            nowMs,
            adapter: out.adapter,
        });
        expect(rHumanChat.action).toBe('silent');

        // 4. User A continues talking clearly to the bot without @ -> MUST reply via implicit_bot_followup!
        nowMs += 6_000;
        nextResponse = '對呀，我剛剛說的就是那家！';
        const rImplicitA = await h.runtime.conversation.handleIncomingMessage({
            messageId: 'imp-4',
            scope,
            authorId: 'user-A',
            authorName: '阿明',
            authorIsBot: false,
            content: '你剛剛說的那家拉麵有開到幾點？',
            mentionsBot: false,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: [],
            nowMs,
            adapter: out.adapter,
        });
        expect(rImplicitA.action).toBe('reply');
        expect(rImplicitA.reason).toBe('implicit_bot_followup');
        expect(codex.calls.length).toBe(2);
        expect(codex.calls[1]!.request.userPrompt).toContain('[SILENT]');

        // 5. User B speaks right after bot asking about User A as topic ("你記得阿明...") -> MUST reply!
        nowMs += 8_000;
        nextResponse = '記得呀，阿明平常很愛吃拉麵。';
        const rTopicMention = await h.runtime.conversation.handleIncomingMessage({
            messageId: 'imp-5',
            scope,
            authorId: 'user-B',
            authorName: '小華',
            authorIsBot: false,
            content: '你記得阿明喜歡吃什麼嗎？',
            mentionsBot: false,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: [],
            nowMs,
            adapter: out.adapter,
        });
        expect(rTopicMention.action).toBe('reply');
        expect(rTopicMention.reason).toBe('implicit_bot_followup');
        expect(codex.calls.length).toBe(3);

        // 6. User B addresses User A by vocative name ("阿明幫我查一下這個") -> MUST stay silent!
        nowMs += 8_000;
        const rVocativeHuman = await h.runtime.conversation.handleIncomingMessage({
            messageId: 'imp-6',
            scope,
            authorId: 'user-B',
            authorName: '小華',
            authorIsBot: false,
            content: '阿明幫我查一下明天班表',
            mentionsBot: false,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: [],
            nowMs,
            adapter: out.adapter,
        });
        expect(rVocativeHuman.action).toBe('silent');

        // 7. User B replies to User A's message with Ping OFF -> MUST stay silent even if phrasing has "你覺得呢"
        nowMs += 8_000;
        const rReplyHuman = await h.runtime.conversation.handleIncomingMessage({
            messageId: 'imp-7',
            scope,
            authorId: 'user-B',
            authorName: '小華',
            authorIsBot: false,
            content: '你覺得呢？',
            mentionsBot: false,
            mentionsOtherHumans: false,
            repliesToBot: false,
            repliesToOtherHuman: true,
            mentionedUserIds: [],
            nowMs,
            adapter: out.adapter,
        });
        expect(rReplyHuman.action).toBe('silent');
        expect(rReplyHuman.reason).toBe('replies_to_other_human');

        // 8. Replying to a foreign shared-token backend suppresses even generic bot requests
        nowMs += 8_000;
        const rForeign = await h.runtime.conversation.handleIncomingMessage({
            messageId: 'imp-8',
            scope,
            authorId: 'user-B',
            authorName: '小華',
            authorIsBot: false,
            content: '機器人幫我查一下這首歌',
            mentionsBot: false,
            mentionsOtherHumans: false,
            repliesToBot: false,
            suppressImplicitTrigger: true,
            mentionedUserIds: [],
            nowMs,
            adapter: out.adapter,
        });
        expect(rForeign.action).toBe('silent');
        expect(rForeign.reason).toBe('reply_to_foreign_backend');

        // 9. Safety valve: if model outputs [SILENT] on an implicit turn, nothing is sent to Discord
        nowMs += 8_000;
        const sentBeforeSilent = out.sent.length;
        nextResponse = '[SILENT]';
        const rSilentValve = await h.runtime.conversation.handleIncomingMessage({
            messageId: 'imp-9',
            scope,
            authorId: 'user-C',
            authorName: '小美',
            authorIsBot: false,
            content: '那你覺得呢？',
            mentionsBot: false,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: [],
            nowMs,
            adapter: out.adapter,
        });
        expect(rSilentValve.action).toBe('reply');
        expect(out.sent.length).toBe(sentBeforeSilent);

        await h.cleanup();
    });

    it('Optional enableModelDecisionGate evaluates context-only unmentioned messages with recent transcript', async () => {
        let nowMs = 1_700_000_300_000;
        let gateDecision = 'YES';
        const codex = new MockProvider({
            id: 'codex',
            responder: req => (req.purpose === 'decision_gate' ? gateDecision : '明天台北大概會下雨喔！'),
        });
        const h = createTestHarness({
            providers: [codex],
            primaryProvider: 'codex',
            fallbackOrder: ['codex'],
            groupChatOverrides: { enableModelDecisionGate: true },
            now: () => nowMs,
            rng: () => 0.99,
        });
        const scope = makeChannelScope('600000000000000013', '610000000000000013');
        const out = createMemoryAdapter();

        // Warm up conversation with bot
        await h.runtime.conversation.handleIncomingMessage({
            messageId: 'mg-1',
            scope,
            authorId: 'user-A',
            authorName: '阿明',
            authorIsBot: false,
            content: '@小光 今天台北天氣好嗎？',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            nowMs,
            adapter: out.adapter,
        });

        // User B follows up with a purely contextual question containing no "你" / "幫我" / bot name
        nowMs += 15_000;
        gateDecision = 'YES';
        const rYes = await h.runtime.conversation.handleIncomingMessage({
            messageId: 'mg-2',
            scope,
            authorId: 'user-B',
            authorName: '小華',
            authorIsBot: false,
            content: '那明天會下雨嗎？',
            mentionsBot: false,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: [],
            nowMs,
            adapter: out.adapter,
        });
        expect(rYes.action).toBe('reply');
        expect(rYes.reason).toBe('model_gate_addressed');
        const gateCall = codex.calls.find(c => c.request.purpose === 'decision_gate');
        expect(gateCall).toBeDefined();
        expect(gateCall!.request.userPrompt).toContain('近期對話');
        expect(gateCall!.request.userPrompt).toContain('今天台北天氣好嗎');

        // When gate declines with NO, bot stays silent
        nowMs += 15_000;
        gateDecision = 'NO';
        const sentBefore = out.sent.length;
        const rNo = await h.runtime.conversation.handleIncomingMessage({
            messageId: 'mg-3',
            scope,
            authorId: 'user-A',
            authorName: '阿明',
            authorIsBot: false,
            content: '我等等出門買傘好了',
            mentionsBot: false,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: [],
            nowMs,
            adapter: out.adapter,
        });
        expect(rNo.action).toBe('silent');
        expect(out.sent.length).toBe(sentBefore);

        await h.cleanup();
    });

    it('executeProactiveTurn preserves webSearch in systemPrompt and never hijacks activeProvider on [SILENT] fallback', async () => {
        let agyFail = false;
        const agy = new MockProvider({
            id: 'antigravity',
            failWith: () => (agyFail ? new ProviderError('antigravity', 'INTERNAL_ERROR', 'transient error') : null),
            responder: () => '安安，我在喔！',
        });
        const claude = new MockProvider({
            id: 'claude',
            responder: () => '[SILENT]',
        });
        const h = createTestHarness({
            providers: [agy, claude],
            primaryProvider: 'antigravity',
            fallbackOrder: ['antigravity', 'claude'],
            toolsOverrides: { webSearch: true },
        });
        const scope = makeChannelScope('600000000000000014', '610000000000000014');
        const out = createMemoryAdapter('pro-reg');

        // Turn 1 establishes active antigravity session
        await h.runtime.conversation.handleIncomingMessage({
            messageId: 'preg-1',
            scope,
            authorId: 'user-A',
            authorName: '阿明',
            authorIsBot: false,
            content: '@小光 你好呀',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            nowMs: Date.now(),
            adapter: out.adapter,
        });
        const beforeSession = h.runtime.sessions.get(scope.scopeKey)!;
        expect(beforeSession.activeProvider).toBe('antigravity');
        expect(beforeSession.providerSessionId).toBeTruthy();

        // Proactive turn hits transient antigravity failure -> falls back to claude -> returns [SILENT]
        agyFail = true;
        const sent = await h.runtime.conversation.executeProactiveTurn(scope, out.adapter);
        expect(sent).toBe(false);
        expect(claude.calls).toHaveLength(1);
        expect(claude.calls[0]!.request.allowWebSearch).toBe(false);
        expect(claude.calls[0]!.request.systemPrompt).toContain('即時上網搜尋（已開啟）');
        expect(claude.calls[0]!.request.systemPrompt).not.toContain('即時上網搜尋（已關閉）');

        await h.runtime.providerManager.flushPendingRetirements();
        // Original antigravity session MUST remain active; temporary [SILENT] claude session MUST be retired!
        const afterSession = h.runtime.sessions.get(scope.scopeKey)!;
        expect(afterSession.activeProvider).toBe('antigravity');
        expect(afterSession.providerSessionId).toBe(beforeSession.providerSessionId);
        expect(claude.terminatedSessions).toContain(claude.calls[0]!.sessionId);

        await h.cleanup();
    });
});
