import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { executeStatusAction } from '../src/commands/status/index.js';
import {
    AntigravityProvider,
    classifyProviderError,
    CodexProvider,
    MockProvider,
    ProviderError,
} from '../src/features/providers/api.js';
import { createSilentLogger } from '../src/shared/logging/index.js';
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
        expect(
            classifyProviderError(
                'antigravity',
                'invalid model selection (--model "gemini-3.8-flash-medium"): model gemini-3.8-flash-medium is not recognized as a known model',
            ).code,
        ).toBe('INVALID_MODEL');
        expect(classifyProviderError('codex', 'model_not_found: deprecated-model').code).toBe('INVALID_MODEL');
    });

    it('Captures Antigravity result.error, cools down INVALID_MODEL immediately without mutating defaultModel, and shows active fallback backend in /status', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-bot-llm-invalid-model-'));
        try {
            // Fake `agy` binary emitting structured stream-json result.error with empty stderr/response
            const fakeAgy = path.join(tmpDir, 'fake-agy.mjs');
            fs.writeFileSync(
                fakeAgy,
                `#!/usr/bin/env node
console.log(JSON.stringify({
  event: 'result',
  result: {
    conversation_id: '',
    status: 'ERROR',
    response: '',
    error: 'invalid model selection (--model "retired-model"): model retired-model is not recognized as a known model',
  },
}));
process.exit(1);
`,
                { mode: 0o755 },
            );

            let nowMs = 1_700_000_000_000;
            const claude = new MockProvider({
                id: 'claude',
                responder: () => '由 Claude 接手回覆！',
            });
            const h = createTestHarness({
                providers: [claude],
                primaryProvider: 'antigravity',
                fallbackOrder: ['antigravity', 'claude'],
                now: () => nowMs,
            });
            h.config.providers.antigravity.binary = fakeAgy;
            h.config.providers.antigravity.defaultModel = 'retired-model';
            h.config.providers.claude.defaultModel = 'sonnet';

            const agy = new AntigravityProvider(h.config, createSilentLogger());
            await agy.init();
            h.runtime.providerManager.register(agy);

            const scope = makeChannelScope('g-inv', 'c-inv');
            const out = createMemoryAdapter();

            await h.runtime.conversation.handleIncomingMessage({
                messageId: 'inv-1',
                scope,
                authorId: 'u1',
                authorName: '阿明',
                authorIsBot: false,
                content: '@小光 測試模型下架回退',
                mentionsBot: true,
                mentionsOtherHumans: false,
                repliesToBot: false,
                mentionedUserIds: ['bot'],
                nowMs,
                adapter: out.adapter,
            });

            expect(out.sent[0]!.text).toContain('由 Claude 接手回覆');
            // Immediate cooldown prevents repeating the 4-5s failure on next turn
            expect(h.runtime.providerManager.isCoolingDown('antigravity')).toBe(true);
            // MUST NOT mutate user's configured defaultModel
            expect(h.config.providers.antigravity.defaultModel).toBe('retired-model');

            const errLogs = h.db.sqlite
                .prepare("SELECT provider_name, error_code FROM provider_usage_logs WHERE status = 'error'")
                .all() as Array<{ provider_name: string; error_code: string }>;
            expect(errLogs).toEqual([{ provider_name: 'antigravity', error_code: 'INVALID_MODEL' }]);

            // /status clearly reveals the actual active fallback provider & model for this scope
            const statusText = executeStatusAction(h.runtime, scope);
            expect(statusText).toContain('主 Provider：`antigravity`');
            expect(statusText).toContain('本 Scope 實際後端：`claude` / `sonnet`（Fallback 中）');

            await h.cleanup();
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('Codex app-server passes systemPrompt via developerInstructions and does NOT duplicate persona in turn/start.input', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-bot-llm-codex-rpc-'));
        const recordFile = path.join(tmpDir, 'rpc-log.jsonl');
        try {
            const fakeCodex = path.join(tmpDir, 'fake-codex.mjs');
            fs.writeFileSync(
                fakeCodex,
                `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

const logPath = ${JSON.stringify(recordFile)};
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  fs.appendFileSync(logPath, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n');
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
  } else if (msg.method === 'thread/start') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-1' } } }) + '\\n');
  } else if (msg.method === 'thread/resume') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: msg.params.threadId } } }) + '\\n');
  } else if (msg.method === 'turn/start') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-1' } } }) + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: msg.params.threadId, delta: 'OK' } }) + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: msg.params.threadId } }) + '\\n');
  }
});
`,
                { mode: 0o755 },
            );

            const h = createTestHarness({
                providers: [],
                primaryProvider: 'codex',
                fallbackOrder: ['codex'],
            });
            h.config.providers.codex.binary = fakeCodex;
            h.config.providers.codex.mode = 'app-server';
            h.config.providers.codex.defaultModel = 'gpt-6.2-sol';

            const codex = new CodexProvider(h.config, createSilentLogger());
            await codex.init();

            // Turn 1 (thread/start)
            const r1 = await codex.sendMessage({
                scopeKey: 'guild:1:channel:1',
                systemPrompt: 'UNIQUE_PERSONA_SYSTEM_BLOCK',
                resumeSystemPrompt: 'UNIQUE_RESUME_PERSONA_BLOCK',
                userPrompt: 'USER_TURN_1_PAYLOAD',
                purpose: 'chat',
            });
            expect(r1.providerSessionId).toBe('thr-1');
            expect(r1.text).toBe('OK');

            // Turn 2 (thread/resume)
            const r2 = await codex.sendMessage({
                scopeKey: 'guild:1:channel:1',
                providerSessionId: 'thr-1',
                systemPrompt: 'UNIQUE_PERSONA_SYSTEM_BLOCK',
                resumeSystemPrompt: 'UNIQUE_RESUME_PERSONA_BLOCK',
                userPrompt: 'USER_TURN_2_PAYLOAD',
                purpose: 'chat',
            });
            expect(r2.providerSessionId).toBe('thr-1');

            const records = fs
                .readFileSync(recordFile, 'utf8')
                .trim()
                .split('\n')
                .map(line => JSON.parse(line) as { method: string; params: Record<string, unknown> });

            const startCall = records.find(r => r.method === 'thread/start')!;
            const resumeCall = records.find(r => r.method === 'thread/resume')!;
            const turnCalls = records.filter(r => r.method === 'turn/start');

            expect(startCall.params.developerInstructions).toBe('UNIQUE_PERSONA_SYSTEM_BLOCK');
            expect(resumeCall.params.developerInstructions).toBe('UNIQUE_PERSONA_SYSTEM_BLOCK');
            expect(turnCalls).toHaveLength(2);

            const turn1Text = String(((turnCalls[0]!.params.input as Array<{ text?: string }>)[0])?.text ?? '');
            const turn2Text = String(((turnCalls[1]!.params.input as Array<{ text?: string }>)[0])?.text ?? '');

            expect(turn1Text).toBe('USER_TURN_1_PAYLOAD');
            expect(turn1Text).not.toContain('UNIQUE_PERSONA_SYSTEM_BLOCK');
            expect(turn2Text).toBe('USER_TURN_2_PAYLOAD');
            expect(turn2Text).not.toContain('UNIQUE_PERSONA_SYSTEM_BLOCK');
            expect(turn2Text).not.toContain('UNIQUE_RESUME_PERSONA_BLOCK');

            await h.cleanup();
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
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
