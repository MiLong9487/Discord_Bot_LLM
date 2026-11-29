import { describe, expect, it } from 'vitest';
import {
  evaluateProactiveEligibility,
  formatDiscordReply,
  partitionBacklog,
} from '../src/chat/index.js';
import { MockProvider } from '../src/providers/index.js';
import { makeChannelScope } from '../src/security/scope.js';
import { createMemoryAdapter, createTestHarness } from './helpers.js';

describe('Group Chat Behavior, Response Decision Engine & Proactive Controls', () => {
  it('Criterion #8: Meaningless group chatter triggers ZERO expensive Agent inferences', async () => {
    const codex = new MockProvider({ id: 'codex' });
    const h = createTestHarness({
      providers: [codex],
      primaryProvider: 'codex',
      fallbackOrder: ['codex'],
      rng: () => 0.99, // Never wins random interjection roll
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
      const res = await h.engine.handleIncomingMessage({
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

    // Zero expensive Coding Agent calls made!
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

    // 1. User A @mentions bot -> replies & opens 1:1 follow-up window
    const r1 = await h.engine.handleIncomingMessage({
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

    // 2. User A follows up 10s later WITHOUT @mention -> bot naturally continues!
    t += 10_000;
    const r2 = await h.engine.handleIncomingMessage({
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

    // 3. Another human (User B) interposes -> breaks 1:1 window!
    t += 6_000;
    const r3 = await h.engine.handleIncomingMessage({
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

    // 4. User A responds to User B without @mention -> bot stays silent due to interposition!
    t += 6_000;
    const r4 = await h.engine.handleIncomingMessage({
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

    // Send 3 rapid messages within 20ms
    await h.engine.handleIncomingMessage({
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
    await h.engine.handleIncomingMessage({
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
    await h.engine.handleIncomingMessage({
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

    // Wait for debounce window to flush once
    await new Promise((r) => setTimeout(r, 120));

    // All 3 rapid messages coalesced into ONE single provider call!
    expect(codex.calls.length).toBe(1);
    expect(codex.calls[0]!.request.userPrompt).toContain('新鍵盤');
    expect(codex.calls[0]!.request.userPrompt).toContain('超順手');

    // Pure backlog partitioning preserves origin 2 + newest tail and reports folded count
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
    // [SILENT]
    expect(formatDiscordReply('[SILENT]').silent).toBe(true);
    expect(formatDiscordReply('SKIP - not relevant').silent).toBe(true);

    // Runaway repetition loop
    expect(formatDiscordReply('這句話重複了'.repeat(40)).silent).toBe(true);

    // Natural casual segmentation
    const casual = formatDiscordReply('真的假的！感覺超讚欸。\n那你週末要再去一次嗎？', { maxBubbles: 3 });
    expect(casual.silent).toBe(false);
    expect(casual.bubbles.length).toBeGreaterThanOrEqual(2);
    expect(casual.bubbles.length).toBeLessThanOrEqual(3);

    // Code blocks stay intact (not shattered by sentence splitting)
    const code = '```ts\nconst x = 1;\nconsole.log("hello! world.");\n```';
    const formattedCode = formatDiscordReply(code, { maxBubbles: 3 });
    expect(formattedCode.bubbles).toEqual([code]);

    // Proactive policy checks
    const basePolicy = {
      scopeKey: 'guild:1:channel:2',
      enabled: true,
      idleMinutes: 45,
      cooldownMinutes: 120,
      dailyMax: 3,
      activeStartHour: 9,
      activeEndHour: 23,
    };
    const noonTaipeiMs = Date.parse('2026-11-29T04:00:00Z'); // 12:00 Asia/Taipei

    // Default disabled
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

    // No-monologue guard (bot spoke last)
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
    ).toEqual({ eligible: false, reason: 'no_monologue_guard' });

    // Valid eligible window
    expect(
      evaluateProactiveEligibility({
        policy: basePolicy,
        nowMs: noonTaipeiMs,
        timezone: 'Asia/Taipei',
        isBusy: false,
        lastUserMessageAtMs: noonTaipeiMs - 60 * 60_000,
        lastBotReplyAtMs: noonTaipeiMs - 90 * 60_000,
        lastProactiveAtMs: 0,
        proactiveCountToday: 0,
        maxFreshHours: 24,
      }).eligible,
    ).toBe(true);
  });
});
