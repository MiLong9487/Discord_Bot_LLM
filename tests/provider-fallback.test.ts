import { describe, expect, it } from 'vitest';
import {
    classifyProviderError,
    MockProvider,
    ProviderError,
} from '../src/features/providers/api.js';
import { makeChannelScope } from '../src/shared/security/scope.js';
import { createMemoryAdapter, createTestHarness } from './helpers.js';

describe('Provider Fallback, Quota Exhaustion Circuit Breaker & Error Recovery', () => {
    it('Criterion #9: Safely degrades to fallback provider when primary exhausts quota and caches cooldown', async () => {
        let nowMs = 1_700_000_000_000;
        let primaryAttempts = 0;

        const codex = new MockProvider({
            id: 'codex',
            failWith: () => {
                primaryAttempts++;
                return new ProviderError('codex', 'QUOTA_EXHAUSTED', 'insufficient_quota');
            },
        });
        const claude = new MockProvider({
            id: 'claude',
            available: false,
        });
        const antigravity = new MockProvider({
            id: 'antigravity',
            responder: () => '由 Antigravity 備援回覆成功！',
        });

        const h = createTestHarness({
            providers: [codex, claude, antigravity],
            primaryProvider: 'codex',
            fallbackOrder: ['codex', 'claude', 'antigravity'],
            now: () => nowMs,
        });
        await h.runtime.providerManager.initAll();

        const scope = makeChannelScope('900000000000000010', '910000000000000010');
        const out = createMemoryAdapter();

        await h.runtime.conversation.handleIncomingMessage({
            messageId: 'fb-1',
            scope,
            authorId: 'u1',
            authorName: '阿杰',
            authorIsBot: false,
            content: '@小光 測試額度降級',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            nowMs,
            adapter: out.adapter,
        });

        expect(primaryAttempts).toBe(1);
        expect(antigravity.calls.length).toBe(1);
        expect(out.sent[0]!.text).toContain('Antigravity 備援回覆成功');
        expect(h.runtime.providerManager.isCoolingDown('codex')).toBe(true);

        nowMs += 60_000;
        const directRes = await h.runtime.providerManager.sendWithFallback({
            preferredProvider: 'codex',
            request: {
                scopeKey: scope.scopeKey,
                systemPrompt: 'sys',
                userPrompt: 'hello again',
            },
        });
        expect(directRes.provider).toBe('antigravity');
        expect(primaryAttempts).toBe(1);

        const logs = h.db.sqlite
            .prepare('SELECT provider_name, status FROM provider_usage_logs ORDER BY id ASC')
            .all() as Array<{ provider_name: string; status: string }>;
        expect(logs.some(l => l.provider_name === 'codex' && l.status === 'quota_exhausted')).toBe(true);
        expect(logs.some(l => l.provider_name === 'antigravity' && l.status === 'ok')).toBe(true);

        await h.cleanup();
    });

    it('Retries cleanly on SESSION_EXPIRED on the same provider and never falls back on user CANCELLED', async () => {
        let calls = 0;
        const codex = new MockProvider({
            id: 'codex',
            failWith: () => {
                calls++;
                if (calls === 1) {
                    return new ProviderError('codex', 'SESSION_EXPIRED', 'no rollout found', true);
                }
                return null;
            },
        });
        const backup = new MockProvider({ id: 'claude' });
        const h = createTestHarness({
            providers: [codex, backup],
            primaryProvider: 'codex',
            fallbackOrder: ['codex', 'claude'],
        });

        const res = await h.runtime.providerManager.sendWithFallback({
            preferredProvider: 'codex',
            request: {
                scopeKey: 'dm:u1',
                providerSessionId: 'stale-sess-id',
                systemPrompt: 'sys',
                userPrompt: 'hi',
            },
        });
        expect(res.provider).toBe('codex');
        expect(backup.calls.length).toBe(0);
        expect(codex.calls[0]!.request.providerSessionId).toBeUndefined();

        const ctrl = new AbortController();
        ctrl.abort();
        await expect(
            h.runtime.providerManager.sendWithFallback({
                preferredProvider: 'codex',
                request: { scopeKey: 'dm:u1', systemPrompt: 'sys', userPrompt: 'hi' },
                signal: ctrl.signal,
            }),
        ).rejects.toMatchObject({ code: 'CANCELLED' });
        expect(backup.calls.length).toBe(0);

        await h.cleanup();
    });

    it('Classifies provider error banners accurately (quota, rate limit, auth, expired session)', () => {
        expect(classifyProviderError('antigravity', 'RESOURCE_EXHAUSTED: quota exceeded').code).toBe(
            'QUOTA_EXHAUSTED',
        );
        expect(classifyProviderError('claude', 'HTTP 429 rate_limit_error').code).toBe('RATE_LIMITED');
        expect(classifyProviderError('codex', 'JSON-RPC -32002: no rollout found').code).toBe(
            'SESSION_EXPIRED',
        );
        expect(classifyProviderError('antigravity', 'Authentication login required (-32000)').code).toBe(
            'AUTH_ERROR',
        );
    });

    it('Dreaming uses each provider dreamingModel and dreamingEffort during quota fallback (agy -> claude -> codex)', async () => {
        const agy = new MockProvider({
            id: 'antigravity',
            failWith: () => new ProviderError('antigravity', 'QUOTA_EXHAUSTED', 'quota exhausted'),
        });
        const claude = new MockProvider({
            id: 'claude',
            failWith: () => new ProviderError('claude', 'QUOTA_EXHAUSTED', 'credit balance exhausted'),
        });
        const codex = new MockProvider({
            id: 'codex',
            responder: () => JSON.stringify({ memoriesToAdd: [], profileUpdates: [] }),
        });

        const h = createTestHarness({
            providers: [agy, claude, codex],
            primaryProvider: 'antigravity',
            fallbackOrder: ['antigravity', 'claude', 'codex'],
            useLlmDreaming: true,
        });
        h.config.providers.antigravity.dreamingModel = 'gemini-4-hydrogen-low';
        h.config.providers.antigravity.dreamingEffort = 'low';
        h.config.providers.claude.dreamingModel = 'haiku';
        h.config.providers.claude.dreamingEffort = 'low';
        h.config.providers.codex.dreamingModel = 'gpt-6-luna';
        h.config.providers.codex.dreamingEffort = 'low';

        const scope = makeChannelScope('g-dream-fb', 'c-1');
        h.runtime.archive.append({
            discordMessageId: 'df-1',
            scope,
            authorId: 'u1',
            authorName: '阿明',
            role: 'user',
            content: '我明天要去台南出差',
            createdAt: new Date(1_700_000_000_000).toISOString(),
        });

        const report = await h.runtime.dreaming.consolidateScope(scope, 'manual');
        expect(report.status).toBe('completed');
        expect(report.providerUsed).toBe('codex');
        expect(codex.calls).toHaveLength(1);
        expect(codex.calls[0]!.request.model).toBe('gpt-6-luna');
        expect(codex.calls[0]!.request.effort).toBe('low');

        expect(h.runtime.providerManager.getDreamingModelFor('antigravity')).toBe('gemini-4-hydrogen-low');
        expect(h.runtime.providerManager.getDreamingModelFor('claude')).toBe('haiku');
        expect(h.runtime.providerManager.getDreamingModelFor('codex')).toBe('gpt-6-luna');
        await h.cleanup();
    });
});
