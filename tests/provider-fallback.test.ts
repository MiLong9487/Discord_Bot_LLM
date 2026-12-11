import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { executeProviderAction } from '../src/commands/provider/index.js';
import { executeResetAction } from '../src/commands/reset/index.js';
import { executeStatusAction } from '../src/commands/status/index.js';
import {
    AntigravityProvider,
    buildAgyCleanArgs,
    buildClaudeSessionArgs,
    buildCodexDeleteArgs,
    ClaudeCodeProvider,
    classifyProviderError,
    CodexProvider,
    encodeClaudeProjectDirName,
    isEphemeralPurpose,
    MockProvider,
    ProviderError,
    resolveClaudeSessionPaths,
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

    it('Session cleanup helpers validate IDs strictly and configure ephemeral flags across Antigravity, Codex, and Claude', () => {
        expect(isEphemeralPurpose('dreaming')).toBe(true);
        expect(isEphemeralPurpose('decision_gate')).toBe(true);
        expect(isEphemeralPurpose('probe')).toBe(true);
        expect(isEphemeralPurpose('chat')).toBe(false);
        expect(isEphemeralPurpose(undefined)).toBe(false);

        const validUuid = '11111111-2222-4333-8444-555555555555';
        expect(buildAgyCleanArgs(validUuid)).toEqual(['conversations', 'clean', '--yes', validUuid]);
        expect(buildAgyCleanArgs('--all')).toBeNull();
        expect(buildAgyCleanArgs('../escape')).toBeNull();
        expect(buildAgyCleanArgs('')).toBeNull();

        expect(buildCodexDeleteArgs(validUuid)).toEqual(['delete', '--force', validUuid]);
        expect(buildCodexDeleteArgs('--all')).toBeNull();
        expect(buildCodexDeleteArgs('human-session-name')).toBeNull();
        expect(buildCodexDeleteArgs('')).toBeNull();

        expect(buildClaudeSessionArgs({ purpose: 'dreaming' })).toEqual(['--no-session-persistence']);
        expect(buildClaudeSessionArgs({ purpose: 'decision_gate' })).toEqual(['--no-session-persistence']);
        expect(buildClaudeSessionArgs({ purpose: 'probe' })).toEqual(['--no-session-persistence']);
        expect(buildClaudeSessionArgs({ purpose: 'chat' })).toEqual([]);
        expect(buildClaudeSessionArgs({ purpose: 'chat', providerSessionId: validUuid })).toEqual([
            '--resume',
            validUuid,
        ]);

        expect(encodeClaudeProjectDirName('/home/milong/Discord_Bot_LLM/runtime/sandbox-cwd')).toBe(
            '-home-milong-Discord-Bot-LLM-runtime-sandbox-cwd',
        );
        expect(resolveClaudeSessionPaths('/tmp/sandbox', '../bad-id')).toBeNull();
        expect(resolveClaudeSessionPaths('/tmp/sandbox', 'not-a-uuid')).toBeNull();
    });

    it('All three providers clean up ephemeral one-shot turns and retired sessions cleanly', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-bot-llm-cleanup-3p-'));
        const prevClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
        try {
            const h = createTestHarness({ tmpDir: path.join(tmpDir, 'harness') });
            const agyUuid = '11111111-1111-4111-8111-111111111111';
            const codexUuid = '22222222-2222-4222-8222-222222222222';
            const claudeUuid = '33333333-3333-4333-8333-333333333333';
            const keepClaudeUuid = '44444444-4444-4444-8444-444444444444';

            // 1. Antigravity: ephemeral dreaming turn cleans itself immediately; chat turn persists until terminateSession
            const agyLogPath = path.join(tmpDir, 'agy-calls.jsonl');
            const fakeAgyBin = path.join(tmpDir, 'fake-agy.mjs');
            fs.writeFileSync(
                fakeAgyBin,
                `#!${process.execPath}\n` +
                    `import fs from 'node:fs';\n` +
                    `const args = process.argv.slice(2);\n` +
                    `fs.appendFileSync(${JSON.stringify(agyLogPath)}, JSON.stringify(args) + '\\n');\n` +
                    `if (args[0] === 'conversations' && args[1] === 'clean') { process.exit(0); }\n` +
                    `process.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: ${JSON.stringify(agyUuid)}, status: 'SUCCESS', response: 'ok' } }) + '\\n');\n`,
                { mode: 0o755 },
            );
            h.config.providers.antigravity.binary = fakeAgyBin;
            h.config.providers.antigravity.mode = 'headless';
            const agyProvider = new AntigravityProvider(h.config, createSilentLogger());

            const agyDream = await agyProvider.sendMessage({
                scopeKey: 'dream:1',
                systemPrompt: 'sys',
                userPrompt: 'dream',
                purpose: 'dreaming',
            });
            expect(agyDream.providerSessionId).toBe('');
            const agyCallsAfterDream = fs
                .readFileSync(agyLogPath, 'utf8')
                .trim()
                .split('\n')
                .map(l => JSON.parse(l) as string[]);
            expect(agyCallsAfterDream).toHaveLength(2);
            expect(agyCallsAfterDream[1]).toEqual(['conversations', 'clean', '--yes', agyUuid]);

            const agyChat = await agyProvider.sendMessage({
                scopeKey: 'chat:1',
                systemPrompt: 'sys',
                userPrompt: 'hello',
                purpose: 'chat',
            });
            expect(agyChat.providerSessionId).toBe(agyUuid);
            const agyCallsAfterChat = fs
                .readFileSync(agyLogPath, 'utf8')
                .trim()
                .split('\n')
                .map(l => JSON.parse(l) as string[]);
            expect(agyCallsAfterChat).toHaveLength(3);

            await agyProvider.terminateSession(agyUuid);
            const agyCallsAfterTerm = fs
                .readFileSync(agyLogPath, 'utf8')
                .trim()
                .split('\n')
                .map(l => JSON.parse(l) as string[]);
            expect(agyCallsAfterTerm).toHaveLength(4);
            expect(agyCallsAfterTerm[3]).toEqual(['conversations', 'clean', '--yes', agyUuid]);

            // 2. Codex: app-server uses ephemeral:true for dreaming, exec uses --ephemeral for probe, terminateSession uses delete --force
            const codexLogPath = path.join(tmpDir, 'codex-calls.jsonl');
            const fakeCodexBin = path.join(tmpDir, 'fake-codex.mjs');
            fs.writeFileSync(
                fakeCodexBin,
                `#!${process.execPath}\n` +
                    `import fs from 'node:fs';\n` +
                    `import readline from 'node:readline';\n` +
                    `const args = process.argv.slice(2);\n` +
                    `if (args[0] === 'delete') {\n` +
                    `  fs.appendFileSync(${JSON.stringify(codexLogPath)}, JSON.stringify({ mode: 'delete', args }) + '\\n');\n` +
                    `  process.exit(0);\n` +
                    `}\n` +
                    `if (args[0] === 'exec') {\n` +
                    `  fs.appendFileSync(${JSON.stringify(codexLogPath)}, JSON.stringify({ mode: 'exec', args }) + '\\n');\n` +
                    `  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: ${JSON.stringify(codexUuid)} }) + '\\n');\n` +
                    `  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'exec-ok' } }) + '\\n');\n` +
                    `  process.exit(0);\n` +
                    `}\n` +
                    `const rl = readline.createInterface({ input: process.stdin });\n` +
                    `rl.on('line', line => {\n` +
                    `  if (!line.trim()) return;\n` +
                    `  const msg = JSON.parse(line);\n` +
                    `  if (msg.method === 'initialize') { process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n'); return; }\n` +
                    `  if (msg.method === 'thread/start') {\n` +
                    `    fs.appendFileSync(${JSON.stringify(codexLogPath)}, JSON.stringify({ mode: 'app-server', ephemeral: msg.params.ephemeral }) + '\\n');\n` +
                    `    process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: ${JSON.stringify(codexUuid)} } } }) + '\\n');\n` +
                    `    return;\n` +
                    `  }\n` +
                    `  if (msg.method === 'turn/start') {\n` +
                    `    process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: 't1' } } }) + '\\n');\n` +
                    `    process.stdout.write(JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId: ${JSON.stringify(codexUuid)}, delta: 'as-ok' } }) + '\\n');\n` +
                    `    process.stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId: ${JSON.stringify(codexUuid)} } }) + '\\n');\n` +
                    `  }\n` +
                    `});\n`,
                { mode: 0o755 },
            );
            h.config.providers.codex.binary = fakeCodexBin;
            h.config.providers.codex.mode = 'app-server';
            const codexProvider = new CodexProvider(h.config, createSilentLogger());

            const codexDream = await codexProvider.sendMessage({
                scopeKey: 'dream:2',
                systemPrompt: 'sys',
                userPrompt: 'dream',
                purpose: 'dreaming',
            });
            expect(codexDream.providerSessionId).toBe('');

            const codexChat = await codexProvider.sendMessage({
                scopeKey: 'chat:2',
                systemPrompt: 'sys',
                userPrompt: 'chat',
                purpose: 'chat',
            });
            expect(codexChat.providerSessionId).toBe(codexUuid);

            h.config.providers.codex.mode = 'exec';
            const codexProbe = await codexProvider.sendMessage({
                scopeKey: 'probe:2',
                systemPrompt: 'sys',
                userPrompt: 'probe',
                purpose: 'probe',
            });
            expect(codexProbe.providerSessionId).toBe('');

            await codexProvider.terminateSession(codexUuid);

            const codexRecords = fs
                .readFileSync(codexLogPath, 'utf8')
                .trim()
                .split('\n')
                .map(l => JSON.parse(l) as { mode: string; ephemeral?: boolean; args?: string[] });
            expect(codexRecords[0]).toEqual({ mode: 'app-server', ephemeral: true });
            expect(codexRecords[1]).toEqual({ mode: 'app-server', ephemeral: false });
            expect(codexRecords[2]!.mode).toBe('exec');
            expect(codexRecords[2]!.args).toContain('--ephemeral');
            expect(codexRecords[3]).toEqual({ mode: 'delete', args: ['delete', '--force', codexUuid] });

            // 3. Claude Code: --no-session-persistence for dreaming, surgical single-UUID file removal on terminateSession
            const fakeClaudeConfigDir = path.join(tmpDir, 'claude-home');
            process.env.CLAUDE_CONFIG_DIR = fakeClaudeConfigDir;
            const claudeLogPath = path.join(tmpDir, 'claude-calls.jsonl');
            const fakeClaudeBin = path.join(tmpDir, 'fake-claude.mjs');
            fs.writeFileSync(
                fakeClaudeBin,
                `#!${process.execPath}\n` +
                    `import fs from 'node:fs';\n` +
                    `const args = process.argv.slice(2);\n` +
                    `fs.appendFileSync(${JSON.stringify(claudeLogPath)}, JSON.stringify(args) + '\\n');\n` +
                    `process.stdout.write(JSON.stringify({ type: 'result', session_id: ${JSON.stringify(claudeUuid)}, result: 'claude-ok' }) + '\\n');\n`,
                { mode: 0o755 },
            );
            h.config.providers.claude.binary = fakeClaudeBin;
            const claudeProvider = new ClaudeCodeProvider(h.config, createSilentLogger());

            const claudeDream = await claudeProvider.sendMessage({
                scopeKey: 'dream:3',
                systemPrompt: 'sys',
                userPrompt: 'dream',
                purpose: 'dreaming',
            });
            expect(claudeDream.providerSessionId).toBe('');

            const claudeChat = await claudeProvider.sendMessage({
                scopeKey: 'chat:3',
                systemPrompt: 'sys',
                userPrompt: 'chat',
                purpose: 'chat',
            });
            expect(claudeChat.providerSessionId).toBe(claudeUuid);

            const claudeArgsLog = fs
                .readFileSync(claudeLogPath, 'utf8')
                .trim()
                .split('\n')
                .map(l => JSON.parse(l) as string[]);
            expect(claudeArgsLog[0]).toContain('--no-session-persistence');
            expect(claudeArgsLog[1]).not.toContain('--no-session-persistence');
            const snapIdx = claudeArgsLog[1]!.indexOf('--system-prompt-snapshot');
            expect(snapIdx).toBeGreaterThan(-1);
            expect(claudeArgsLog[1]![snapIdx + 1]).toBe('off');

            // Seed two Claude session files + sessions-index.json in the isolated sandbox project folder
            const targetPaths = resolveClaudeSessionPaths(h.config.paths.sandboxCwd, claudeUuid, process.env)!;
            const keepPaths = resolveClaudeSessionPaths(h.config.paths.sandboxCwd, keepClaudeUuid, process.env)!;
            fs.mkdirSync(targetPaths.sessionDir, { recursive: true });
            fs.writeFileSync(targetPaths.transcriptFile, '{"type":"user"}\n', 'utf8');
            fs.writeFileSync(keepPaths.transcriptFile, '{"type":"user"}\n', 'utf8');
            const indexPath = path.join(targetPaths.projectDir, 'sessions-index.json');
            fs.writeFileSync(
                indexPath,
                JSON.stringify({
                    version: 1,
                    entries: [{ sessionId: claudeUuid }, { sessionId: keepClaudeUuid }],
                }),
                'utf8',
            );

            await claudeProvider.terminateSession(claudeUuid);
            expect(fs.existsSync(targetPaths.transcriptFile)).toBe(false);
            expect(fs.existsSync(targetPaths.sessionDir)).toBe(false);
            expect(fs.existsSync(keepPaths.transcriptFile)).toBe(true);
            const updatedIndex = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as {
                entries: Array<{ sessionId: string }>;
            };
            expect(updatedIndex.entries.map(e => e.sessionId)).toEqual([keepClaudeUuid]);

            await h.cleanup();
        } finally {
            if (prevClaudeConfigDir === undefined) {
                delete process.env.CLAUDE_CONFIG_DIR;
            } else {
                process.env.CLAUDE_CONFIG_DIR = prevClaudeConfigDir;
            }
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('SessionStore & ConversationService automatically retire replaced/reset/switched/invalidated sessions across providers', async () => {
        let claudeShouldFail = false;
        const agy = new MockProvider({ id: 'antigravity', responder: () => 'agy-reply' });
        const claude = new MockProvider({
            id: 'claude',
            failWith: () => (claudeShouldFail ? new ProviderError('claude', 'QUOTA_EXHAUSTED', 'quota') : null),
            responder: () => 'claude-reply',
        });
        const codex = new MockProvider({ id: 'codex', responder: () => 'codex-reply' });

        const h = createTestHarness({
            providers: [agy, claude, codex],
            primaryProvider: 'antigravity',
            fallbackOrder: ['antigravity', 'claude', 'codex'],
            adminUserIds: ['admin-1'],
        });
        const scope = makeChannelScope('g-retire', 'c-retire');
        const out = createMemoryAdapter();
        const sendTurn = async (id: string, text: string) =>
            h.runtime.conversation.handleIncomingMessage({
                messageId: id,
                scope,
                authorId: 'u1',
                authorName: '阿明',
                authorIsBot: false,
                content: text,
                mentionsBot: true,
                mentionsOtherHumans: false,
                repliesToBot: false,
                mentionedUserIds: ['bot'],
                nowMs: Date.now(),
                adapter: out.adapter,
            });

        // 1. First turn on antigravity -> reset retires sess1
        await sendTurn('ret-1', '@小光 你好');
        const sess1 = h.runtime.sessions.get(scope.scopeKey)!.providerSessionId!;
        expect(sess1).toBeTruthy();

        executeResetAction(h.runtime, scope, 'admin-1');
        await h.runtime.providerManager.flushPendingRetirements();
        expect(agy.terminatedSessions).toContain(sess1);

        // 2. Second turn on antigravity -> /provider switch to claude retires sess2
        await sendTurn('ret-2', '@小光 再聊一下');
        const sess2 = h.runtime.sessions.get(scope.scopeKey)!.providerSessionId!;
        expect(sess2).not.toBe(sess1);

        executeProviderAction(
            h.runtime,
            { userId: 'admin-1', hasGuildAdminPermission: true, adminUserIds: ['admin-1'] },
            scope,
            'claude',
            false,
        );
        await h.runtime.providerManager.flushPendingRetirements();
        expect(agy.terminatedSessions).toContain(sess2);

        // 3. Third turn on claude -> persona invalidation retires sess3
        await sendTurn('ret-3', '@小光 換 Claude 測試');
        const sess3 = h.runtime.sessions.get(scope.scopeKey)!.providerSessionId!;
        expect(sess3).toContain('claude-sess-');

        h.runtime.sessions.invalidateStalePersonaSessions('brand-new-persona-rev');
        await h.runtime.providerManager.flushPendingRetirements();
        expect(claude.terminatedSessions).toContain(sess3);

        // 4. Fourth turn on claude -> /memory forget scope invalidation retires sess4
        await sendTurn('ret-4', '@小光 幫我記一下');
        const sess4 = h.runtime.sessions.get(scope.scopeKey)!.providerSessionId!;
        h.runtime.sessions.invalidateScope(scope.scopeKey);
        await h.runtime.providerManager.flushPendingRetirements();
        expect(claude.terminatedSessions).toContain(sess4);

        // 5. Fifth turn on claude -> automatic fallback to primary (antigravity) retires sess5
        await sendTurn('ret-5', '@小光 繼續');
        const sess5 = h.runtime.sessions.get(scope.scopeKey)!.providerSessionId!;
        claudeShouldFail = true;
        await sendTurn('ret-6', '@小光 切到備援');
        await h.runtime.providerManager.flushPendingRetirements();
        expect(claude.terminatedSessions).toContain(sess5);
        expect(h.runtime.sessions.get(scope.scopeKey)!.activeProvider).toBe('antigravity');

        await h.cleanup();
    });
});
