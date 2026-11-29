import { describe, expect, it } from 'vitest';
import { MockProvider } from '../src/providers/index.js';
import { makeChannelScope, makeDmScope } from '../src/security/scope.js';
import { createMemoryAdapter, createTestHarness } from './helpers.js';

describe('Long-Term Memory Lifecycle, Contradiction Updates & Cascading Forget', () => {
  it('Criterion #6: User preference correction supersedes old memory & updates derived user profile', async () => {
    const h = createTestHarness();
    const scope = makeChannelScope('111111111111111111', '222222222222222222');
    const userId = '333333333333333333';
    const out = createMemoryAdapter();

    // 1. Original preference
    await h.engine.handleIncomingMessage({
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

    const initialRecalled = h.engine.retriever.retrieve({
      scope,
      queryText: '小宇平常喜歡喝什麼飲料咖啡？',
      participantUserIds: [userId],
      useDeltaLedger: false,
    });
    expect(initialRecalled.some((r) => r.memory.content.includes('拿鐵咖啡'))).toBe(true);

    // 2. User corrects preference
    await h.engine.handleIncomingMessage({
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

    // 3. Verify old memory is superseded & NOT recalled; new preference IS recalled
    const afterUpdate = h.engine.retriever.retrieve({
      scope,
      queryText: '小宇現在喝咖啡還是烏龍茶？',
      participantUserIds: [userId],
      useDeltaLedger: false,
    });
    expect(afterUpdate.some((r) => r.memory.content.includes('無糖烏龍茶'))).toBe(true);
    expect(afterUpdate.some((r) => r.memory.content.includes('拿鐵咖啡'))).toBe(false);

    // 4. Verify derived user profile summary reflects ONLY the updated drink preference
    const profile = h.engine.profiles.getForUser(scope, userId)!;
    expect(profile.summary).toContain('無糖烏龍茶');
    expect(profile.summary).not.toContain('拿鐵咖啡');

    await h.cleanup();
  });

  it('Criterion #7: Forgetting info cascades to FTS5, user profile summary, dreaming episodic summaries & events', async () => {
    const h = createTestHarness();
    const scope = makeChannelScope('111111111111111112', '222222222222222223');
    const userId = '333333333333333334';
    const out = createMemoryAdapter();

    // Feed messages including a sensitive/personal topic (allergies + restaurant) so Dreaming creates summary + event + profile
    const msgs = [
      '今天我們去吃了超好吃的壽司，但我對花生嚴重過敏差點誤食',
      '幫我記住我對花生嚴重過敏，聚餐千萬不能點花生醬料理',
      '下週五大家再約去吃另一家迴轉壽司好了',
    ];

    for (let i = 0; i < msgs.length; i++) {
      await h.engine.handleIncomingMessage({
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

    // Run Dreaming consolidation to produce derived episodic summary & memory_events
    const dreamReport = await h.engine.dreaming.consolidateScope(scope, 'manual');
    expect(dreamReport.status).toBe('completed');
    expect(dreamReport.summaryCreated).toBe(true);

    // Sanity check: before forget, "花生過敏" exists in recalled memories & summaries & events
    const beforeForget = h.engine.retriever.retrieve({
      scope,
      queryText: '花生過敏聚餐注意事項',
      participantUserIds: [userId],
      useDeltaLedger: false,
    });
    expect(beforeForget.some((r) => r.memory.content.includes('花生'))).toBe(true);
    expect(beforeForget.some((r) => r.memory.category === 'summary')).toBe(true);

    // Execute /memory forget 花生
    const forgetCmd = h.engine.cmdMemoryForget(
      { userId, isGuildAdmin: false, adminUserIds: [] },
      scope,
      '花生',
    );
    expect(forgetCmd.ok).toBe(true);

    // Verify ZERO traces remain in retrieval, visible memories, derived summaries, events, or profile summary!
    const afterForget = h.engine.retriever.retrieve({
      scope,
      queryText: '花生過敏聚餐注意事項',
      participantUserIds: [userId],
      useDeltaLedger: false,
    });
    expect(afterForget.some((r) => r.memory.content.includes('花生'))).toBe(false);

    const visible = h.engine.memoryStore.listVisible(scope, { limit: 100 });
    expect(visible.some((m) => m.content.includes('花生'))).toBe(false);

    const events = h.engine.memoryStore.listActiveEvents(scope, 20);
    expect(events.some((e) => e.summary.includes('花生') || e.title.includes('花生'))).toBe(false);

    const profile = h.engine.profiles.getForUser(scope, userId);
    expect(profile?.summary ?? '').not.toContain('花生');

    await h.cleanup();
  });

  it('Gates out jokes/speculation/noise, deduplicates repeated facts, and enforces Context Budget + Delta Ledger', async () => {
    const h = createTestHarness();
    const scope = makeDmScope('333333333333333399');
    const out = createMemoryAdapter();

    // Joke & noise should NOT be stored as confirmed semantic facts
    await h.engine.handleIncomingMessage({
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

    await h.engine.handleIncomingMessage({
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

    expect(h.engine.memoryStore.listVisible(scope)).toHaveLength(0);

    // Exact deduplication
    const r1 = h.engine.memoryStore.addExplicitMemory({
      scope,
      actorUserId: '333333333333333399',
      actorName: '阿哲',
      content: '每週二晚上要上日文課',
    });
    const r2 = h.engine.memoryStore.addExplicitMemory({
      scope,
      actorUserId: '333333333333333399',
      actorName: '阿哲',
      content: '每週二晚上要上日文課！',
    });
    expect(r1.action).toBe('inserted');
    expect(r2.action).toBe('deduped');

    // Delta ledger suppresses re-injecting the exact same memory within the same session generation
    const firstTurnRecall = h.engine.retriever.retrieve({
      scope,
      queryText: '週二日文課',
      participantUserIds: ['333333333333333399'],
      sessionGeneration: 1,
      useDeltaLedger: true,
    });
    expect(firstTurnRecall.length).toBe(1);

    const secondTurnSameGen = h.engine.retriever.retrieve({
      scope,
      queryText: '週二日文課',
      participantUserIds: ['333333333333333399'],
      sessionGeneration: 1,
      useDeltaLedger: true,
    });
    expect(secondTurnSameGen.length).toBe(0);

    // After session generation bumps (e.g. /reset), delta ledger injects baseline again!
    const afterResetGen = h.engine.retriever.retrieve({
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
              // Malicious/accidental secret proposed by LLM -> MUST be blocked by MemoryGate!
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
    // Route dreaming to antigravity while main chat uses codex
    h.config.dreaming.provider = 'antigravity';

    const scope = makeChannelScope('900000000000000001', '900000000000000002');
    h.engine.archive.append({
      discordMessageId: 'd-msg-1',
      scope,
      authorId: 'u1',
      authorName: '阿Ken',
      role: 'user',
      content: '以後我們半夜吃宵夜就叫靈魂充電吧',
    });
    h.engine.archive.append({
      discordMessageId: 'd-msg-2',
      scope,
      authorId: 'u1',
      authorName: '阿Ken',
      role: 'user',
      content: '對了這句不要亂存密碼',
    });

    const report = await h.engine.dreaming.consolidateScope(scope, 'manual');
    expect(report.status).toBe('completed');
    expect(report.providerUsed).toBe('antigravity');
    expect(dreamingProvider.calls.length).toBe(1);
    expect(mainChat.calls.length).toBe(0);

    // Valid group lore was persisted; secret password proposal was REJECTED by MemoryGate!
    const visible = h.engine.memoryStore.listVisible(scope);
    expect(visible.some((m) => m.content.includes('靈魂充電'))).toBe(true);
    expect(visible.some((m) => m.content.includes('SuperSecretPassword123'))).toBe(false);

    await h.cleanup();
  });
});
