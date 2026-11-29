import { describe, expect, it } from 'vitest';
import { MockProvider } from '../src/providers/index.js';
import { makeChannelScope, makeDmScope } from '../src/security/scope.js';
import { createMemoryAdapter, createTestHarness } from './helpers.js';

describe('Acceptance Criteria: Persistence, Reset, Cross-Provider & Concurrency', () => {
  it('Criterion #1: Recalls important events after full Bot restart (new DB & Engine instance)', async () => {
    const first = createTestHarness();
    const scope = makeChannelScope('100000000000000001', '200000000000000001');
    const out1 = createMemoryAdapter();

    await first.engine.handleIncomingMessage({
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

    // Simulate complete process shutdown (keeping tmpDir + SQLite file)
    await first.engine.stop();
    first.db.close();

    // Boot a brand-new engine pointing at the same SQLite file
    const restartedCodex = new MockProvider({
      id: 'codex',
      responder: (req) => {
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
    await second.engine.handleIncomingMessage({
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

    await h.engine.handleIncomingMessage({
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

    const beforeReset = h.engine.sessions.get(scope.scopeKey)!;
    expect(beforeReset.generation).toBe(1);
    expect(beforeReset.providerSessionId).toBeTruthy();

    // Execute /reset
    const resetRes = h.engine.cmdReset(scope, '400000000000000002');
    expect(resetRes.ok).toBe(true);

    const afterReset = h.engine.sessions.get(scope.scopeKey)!;
    expect(afterReset.generation).toBe(2);
    expect(afterReset.providerSessionId).toBeNull();

    // Next turn after /reset gets a NEW provider session, STILL receives full persona + long-term memory!
    await h.engine.handleIncomingMessage({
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
    const secondCall = codex.calls[1]!;
    expect(secondCall.request.providerSessionId).toBeUndefined();
    expect(secondCall.request.systemPrompt).toContain('SOUL');
    expect(secondCall.request.systemPrompt).toContain('小光');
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

    // Turn 1 on Codex: store memorable event
    await h.engine.handleIncomingMessage({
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

    // Switch to Claude Code
    const sw1 = h.engine.cmdProvider(adminAuth, scope, 'claude');
    expect(sw1.ok).toBe(true);

    await h.engine.handleIncomingMessage({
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

    // Switch to Antigravity
    const sw2 = h.engine.cmdProvider(adminAuth, scope, 'antigravity');
    expect(sw2.ok).toBe(true);

    await h.engine.handleIncomingMessage({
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
      responder: async (req) => {
        const cur = (activeByScope.get(req.scopeKey) ?? 0) + 1;
        activeByScope.set(req.scopeKey, cur);
        if (cur > maxOverlapInSameScope) maxOverlapInSameScope = cur;
        await new Promise((r) => setTimeout(r, 25));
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

    // Fire 4 concurrent messages across 3 scopes (including 2 concurrent in the same channel!)
    await Promise.all([
      h.engine.handleIncomingMessage({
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
      h.engine.handleIncomingMessage({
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
      h.engine.handleIncomingMessage({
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
      h.engine.handleIncomingMessage({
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

    // Same-scope turns were strictly serialized (zero race!)
    expect(maxOverlapInSameScope).toBe(1);
    // Replies routed strictly to their own adapters with zero cross-contamination
    expect(outA.sent.every((s) => s.text.includes(scopeA.scopeKey))).toBe(true);
    expect(outB.sent.every((s) => s.text.includes(scopeB.scopeKey))).toBe(true);
    expect(outChan.sent.length).toBe(2);
    expect(outChan.sent.every((s) => s.text.includes(scopeChan.scopeKey))).toBe(true);

    // Distinct provider session IDs per scope
    const sessA = h.engine.sessions.get(scopeA.scopeKey)!;
    const sessB = h.engine.sessions.get(scopeB.scopeKey)!;
    const sessChan = h.engine.sessions.get(scopeChan.scopeKey)!;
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

    const turnPromise = h.engine.handleIncomingMessage({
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

    await new Promise((r) => setTimeout(r, 30));
    const stopRes = h.engine.cmdStop(scope);
    expect(stopRes.ok).toBe(true);
    expect(stopRes.message).toContain('已停止');

    await turnPromise;
    expect(out.sent.length).toBe(0);
    await h.cleanup();
  });
});
