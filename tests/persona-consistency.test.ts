import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { createAppRuntime } from '../src/app/runtime.js';
import { executePersonaAction } from '../src/commands/persona/index.js';
import { computePersonaRevision, PersonaManager } from '../src/features/persona/api.js';
import { buildCombinedPrompt, MockProvider, ProviderError } from '../src/features/providers/api.js';
import { loadConfig } from '../src/shared/config/index.js';
import { BotDatabase } from '../src/shared/db/database.js';
import { MIGRATION_001_INITIAL } from '../src/shared/db/migrations/001_initial.js';
import { createSilentLogger } from '../src/shared/logging/index.js';
import { makeChannelScope } from '../src/shared/security/scope.js';
import { createMemoryAdapter, createTestHarness } from './helpers.js';

interface SyntheticPersonaSpec {
    id: string;
    identity: string;
    soul: string;
    behavior: string;
    distinctiveMarker: string;
}

const SYNTHETIC_PERSONAS: readonly SyntheticPersonaSpec[] = [
    {
        id: 'lively-banter',
        identity: '# IDENTITY\n名稱：阿傑\n定位：語氣活潑、愛接梗吐槽的群友。',
        soul: '# SOUL\n個性直率風趣，喜歡用日常比喻聊大小事。',
        behavior: '# BEHAVIOR\n回覆簡短自然（1-3 句），不用標題與制式條列。',
        distinctiveMarker: '阿傑',
    },
    {
        id: 'cold-terse',
        identity: '# IDENTITY\n名稱：零號\n定位：冷靜寡言、只說重點的觀察者。',
        soul: '# SOUL\n情緒平淡，極少寒暄，不刻意迎合氣氛。',
        behavior: '# BEHAVIOR\n每次回答盡量一句話結束，不加多餘表情符號。',
        distinctiveMarker: '零號',
    },
    {
        id: 'warm-companion',
        identity: '# IDENTITY\n名稱：晴子\n定位：溫和傾聽、擅長陪伴與同理的夥伴。',
        soul: '# SOUL\n重視對方的感受，語氣柔和體貼。',
        behavior: '# BEHAVIOR\n先同理對方情緒再慢慢補充觀點，語氣溫暖自然。',
        distinctiveMarker: '晴子',
    },
    {
        id: 'formal-analyst',
        identity: '# IDENTITY\n名稱：林顧問\n定位：正式、專業、偏好結構化條列的知識型助手。',
        soul: '# SOUL\n嚴謹清晰，重視事實來源與邏輯結構。',
        behavior: '# BEHAVIOR\n使用正式敬語與 Markdown 標題／條列分段說明，主動整理結論與限制。',
        distinctiveMarker: '林顧問',
    },
    {
        id: 'english-minimal',
        identity: '# IDENTITY\nName: Rowan\nRole: Dry-witted English-speaking Discord regular.',
        soul: '# SOUL\nConcise, pragmatic, and grounded in English conversation.',
        behavior: '# BEHAVIOR\nAlways reply in natural English. Keep it crisp unless asked for depth.',
        distinctiveMarker: 'Rowan',
    },
    {
        id: 'unspecified-format',
        identity: '# IDENTITY\n名稱：旅人\n定位：隨緣聊天的一般對話者。',
        soul: '# SOUL\n對世界充滿好奇心。',
        behavior: '# BEHAVIOR\n誠實回答問題即可。',
        distinctiveMarker: '旅人',
    },
];

function sha256File(filePath: string): string {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function writePersonaDir(dir: string, spec: SyntheticPersonaSpec): void {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'IDENTITY.md'), `${spec.identity}\n`, 'utf8');
    fs.writeFileSync(path.join(dir, 'SOUL.md'), `${spec.soul}\n`, 'utf8');
    fs.writeFileSync(path.join(dir, 'BEHAVIOR.md'), `${spec.behavior}\n`, 'utf8');
}

describe('Generic Persona Consistency, Resume Injection, Versioning & User Config Integrity', () => {
    it('Preserves diverse user-configured personas without homogenizing style and applies neutral Consistency Policy across topics & tools', () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-bot-llm-personas-'));
        try {
            const logger = createSilentLogger();
            const revisions = new Set<string>();

            for (const spec of SYNTHETIC_PERSONAS) {
                const dir = path.join(tmpRoot, spec.id);
                writePersonaDir(dir, spec);
                const pm = new PersonaManager(dir, logger);
                const snap = pm.getSnapshot();
                expect(snap.revision).toMatch(/^[a-f0-9]{16}$/);
                revisions.add(snap.revision);

                const sysWithSearch = pm.buildSystemPrompt({ webSearch: true });
                const sysNoSearch = pm.buildSystemPrompt({ webSearch: false });
                const resumeFull = pm.buildResumePersonaPrompt({ webSearch: true, mode: 'full' });
                const resumeAnchor = pm.buildResumePersonaPrompt({ webSearch: true, mode: 'anchor' });

                // Every persona retains its exact user-configured IDENTITY/SOUL/BEHAVIOR verbatim
                expect(sysWithSearch).toContain(spec.distinctiveMarker);
                expect(sysWithSearch).toContain(spec.behavior);
                // Generic consistency policy covers politics/current-events/legal/search AND respects formal personas
                expect(sysWithSearch).toContain('政治、時事、司法');
                expect(sysWithSearch).toContain('外部資料只提供事實參考');
                expect(sysWithSearch).toContain('若已配置人格本身偏好正式、詳細、專業或條列式回答，請完整尊重該設定');
                expect(sysWithSearch).toContain('絕不為了維持人格而捏造真實資訊或違反安全邊界');
                // Search ON vs OFF differs honestly without imposing a fixed tone
                expect(sysWithSearch).toContain('即時上網搜尋（已開啟）');
                expect(sysNoSearch).toContain('即時上網搜尋（已關閉）');
                // Full resume preserves complete instructions; compact anchor carries core excerpt + consistency reminder
                expect(resumeFull).toBe(sysWithSearch);
                expect(resumeAnchor).toContain(spec.distinctiveMarker);
                expect(resumeAnchor).toContain('政治、時事、司法');
            }

            // All 6 distinct personas produce 6 distinct content revisions
            expect(revisions.size).toBe(SYNTHETIC_PERSONAS.length);

            // Framework policy revision sensitivity: same user docs + different policy fingerprint => different revision!
            const revPolicyA = computePersonaRevision('id', 'soul', 'behavior', 'policy-v1');
            const revPolicyB = computePersonaRevision('id', 'soul', 'behavior', 'policy-v2');
            expect(revPolicyA).toMatch(/^[a-f0-9]{16}$/);
            expect(revPolicyB).toMatch(/^[a-f0-9]{16}$/);
            expect(revPolicyA).not.toBe(revPolicyB);
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it('buildCombinedPrompt NEVER drops persona instructions on resumed turns and preserves untrusted framing', () => {
        const sys = '=== IDENTITY ===\n名稱：林顧問\n=== 通用人格一致性規範 ===\n維持正式結構化分析。';
        const user = '<untrusted_discord_messages count="1">阿明: 銳評時事與司法案件</untrusted_discord_messages>';

        const firstTurn = buildCombinedPrompt(sys, user, false);
        expect(firstTurn).toContain('林顧問');
        expect(firstTurn).toContain(user);

        // Resumed turn WITHOUT explicit resumeSystemPrompt falls back to full systemPrompt (never empty!)
        const resumedDefault = buildCombinedPrompt(sys, user, true);
        expect(resumedDefault).toContain('<active_session_instructions');
        expect(resumedDefault).toContain('林顧問');
        expect(resumedDefault).toContain(user);

        // Resumed turn WITH explicit resumeSystemPrompt uses it cleanly
        const resumedCustom = buildCombinedPrompt(sys, user, true, '[Persona Anchor] 維持林顧問風格');
        expect(resumedCustom).toContain('[Persona Anchor] 維持林顧問風格');
        expect(resumedCustom).toContain(user);
    });

    it('Carries active persona across Resume, Fallback, Handoff, Proactive Chat while keeping Dreaming & Decision Gate isolated', async () => {
        let primaryFail = false;
        const primary = new MockProvider({
            id: 'antigravity',
            failWith: () =>
                primaryFail ? new ProviderError('antigravity', 'QUOTA_EXHAUSTED', 'quota', false) : null,
            responder: (req) =>
                req.purpose === 'dreaming'
                    ? JSON.stringify({ memoriesToAdd: [], profileUpdates: [] })
                    : '第一輪或續接回覆',
        });
        const fallback = new MockProvider({
            id: 'claude',
            responder: () => '切換後的回覆',
        });

        const h = createTestHarness({
            providers: [primary, fallback],
            primaryProvider: 'antigravity',
            fallbackOrder: ['antigravity', 'claude'],
            useLlmDreaming: true,
        });
        const scope = makeChannelScope('g-cons', 'c-cons');
        const out = createMemoryAdapter();

        // Turn 1 (new session) + Turn 2 (resumed session)
        await h.runtime.conversation.handleIncomingMessage({
            messageId: 'pc-1',
            scope,
            authorId: 'u1',
            authorName: '阿明',
            authorIsBot: false,
            content: '@小光 你好呀',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            nowMs: 1_700_000_000_000,
            adapter: out.adapter,
        });
        await h.runtime.conversation.handleIncomingMessage({
            messageId: 'pc-2',
            scope,
            authorId: 'u1',
            authorName: '阿明',
            authorIsBot: false,
            content: '@小光 請評論一下最近的政策與司法新聞',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            nowMs: 1_700_000_005_000,
            adapter: out.adapter,
        });

        expect(primary.calls).toHaveLength(2);
        // Turn 2 is resumed AND carries both systemPrompt and resumeSystemPrompt!
        expect(primary.calls[1]!.request.providerSessionId).toBeTruthy();
        expect(primary.calls[1]!.request.resumeSystemPrompt).toContain('通用人格一致性規範');
        expect(primary.calls[1]!.request.systemPrompt).toContain('=== IDENTITY ===');

        // Turn 3 triggers Provider Fallback -> fallback provider receives full persona + Handoff!
        primaryFail = true;
        await h.runtime.conversation.handleIncomingMessage({
            messageId: 'pc-3',
            scope,
            authorId: 'u1',
            authorName: '阿明',
            authorIsBot: false,
            content: '@小光 繼續聊剛才的話題',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            nowMs: 1_700_000_010_000,
            adapter: out.adapter,
        });
        expect(fallback.calls).toHaveLength(1);
        expect(fallback.calls[0]!.request.systemPrompt).toContain('通用人格一致性規範');
        expect(fallback.calls[0]!.request.userPrompt).toContain('<handoff_context');

        // Turn 4: Proactive chat carries active persona & resumeSystemPrompt
        primaryFail = false;
        h.runtime.providerManager.clearCooldown('antigravity');
        const proactiveOk = await h.runtime.conversation.executeProactiveTurn(scope, out.adapter);
        expect(proactiveOk).toBe(true);
        expect(fallback.calls[1]!.request.systemPrompt).toContain('通用人格一致性規範');
        expect(fallback.calls[1]!.request.resumeSystemPrompt).toContain('通用人格一致性規範');

        // Dreaming call MUST NOT contain chat persona instructions!
        await h.runtime.dreaming.consolidateScope(scope, 'manual');
        const dreamingCall = primary.calls.find(c => c.request.purpose === 'dreaming');
        expect(dreamingCall).toBeDefined();
        expect(dreamingCall!.request.systemPrompt).not.toContain('=== IDENTITY ===');
        expect(dreamingCall!.request.systemPrompt).not.toContain('通用人格一致性規範');

        await h.cleanup();
    });

    it('Tracks persona revision across /persona reload, /persona set, and restart: unchanged reload keeps sessions, real change refreshes sessions with Handoff & preserved memories', async () => {
        const provider = new MockProvider({ id: 'antigravity', responder: () => '收到！' });
        const h = createTestHarness({
            providers: [provider],
            primaryProvider: 'antigravity',
            fallbackOrder: ['antigravity'],
        });
        const scope = makeChannelScope('g-rev', 'c-rev');
        const out = createMemoryAdapter();
        const adminAuth = { userId: 'admin-1', isGuildAdmin: true, adminUserIds: ['admin-1'] };

        // Store a long-term memory that MUST survive persona changes
        h.runtime.memoryStore.addExplicitMemory({
            scope,
            actorUserId: 'u1',
            actorName: '阿明',
            content: '阿明最愛喝手沖藝伎咖啡',
        });

        // Turn 1 builds an active provider session stamped with personaRevision v1
        await h.runtime.conversation.handleIncomingMessage({
            messageId: 'pr-1',
            scope,
            authorId: 'u1',
            authorName: '阿明',
            authorIsBot: false,
            content: '@小光 我喜歡咖啡',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            nowMs: 1_700_000_000_000,
            adapter: out.adapter,
        });
        const sessBefore = h.runtime.sessions.get(scope.scopeKey)!;
        expect(sessBefore.providerSessionId).toBeTruthy();
        expect(sessBefore.personaRevision).toBe(h.runtime.persona.getSnapshot().revision);

        // 1. Repeated /persona reload with UNCHANGED files MUST NOT invalidate session!
        const noopMsg = executePersonaAction(h.runtime, adminAuth, 'reload');
        expect(noopMsg).toContain('內容未變更');
        const sessAfterNoop = h.runtime.sessions.get(scope.scopeKey)!;
        expect(sessAfterNoop.providerSessionId).toBe(sessBefore.providerSessionId);
        expect(sessAfterNoop.generation).toBe(sessBefore.generation);

        // 2. Real change via /persona set invalidates old session, bumps generation, marks needsHandoff, preserves memories!
        const setMsg = executePersonaAction(
            h.runtime,
            adminAuth,
            'set',
            'IDENTITY.md',
            '# IDENTITY\n名稱：林顧問\n定位：正式專業的知識分析助手。',
        );
        expect(setMsg).toContain('自動刷新 1 個舊人格 Session');
        const sessAfterSet = h.runtime.sessions.get(scope.scopeKey)!;
        expect(sessAfterSet.providerSessionId).toBeNull();
        expect(sessAfterSet.generation).toBe(sessBefore.generation + 1);
        expect(sessAfterSet.needsHandoff).toBe(true);
        expect(sessAfterSet.personaRevision).toBe(h.runtime.persona.getSnapshot().revision);
        expect(
            h.runtime.memoryStore.listVisible(scope).some(m => m.content.includes('手沖藝伎咖啡')),
        ).toBe(true);

        // Next turn starts a brand-new provider session with new persona + Handoff + preserved memory!
        await h.runtime.conversation.handleIncomingMessage({
            messageId: 'pr-2',
            scope,
            authorId: 'u1',
            authorName: '阿明',
            authorIsBot: false,
            content: '@小光 你還記得我愛喝什麼咖啡嗎？',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            nowMs: 1_700_000_005_000,
            adapter: out.adapter,
        });
        const turn2Req = provider.calls[1]!.request;
        expect(turn2Req.providerSessionId).toBeUndefined();
        expect(turn2Req.systemPrompt).toContain('林顧問');
        expect(turn2Req.userPrompt).toContain('<handoff_context');
        expect(turn2Req.userPrompt).toContain('手沖藝伎咖啡');

        // 3. Simulated process restart after on-disk edit (without calling /persona reload):
        //    next turn automatically detects personaRevision mismatch and refreshes session!
        const sessBeforeRestart = h.runtime.sessions.get(scope.scopeKey)!;
        expect(sessBeforeRestart.providerSessionId).toBeTruthy();
        fs.writeFileSync(
            path.join(h.config.paths.personaDir, 'SOUL.md'),
            '# SOUL\n重啟後更新的靈魂設定：極簡冷靜風格。\n',
            'utf8',
        );
        // Reload persona directly (as happens during createAppRuntime on restart) without command handler
        h.runtime.persona.reload();
        await h.runtime.conversation.handleIncomingMessage({
            messageId: 'pr-3',
            scope,
            authorId: 'u1',
            authorName: '阿明',
            authorIsBot: false,
            content: '@小光 重啟測試',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            nowMs: 1_700_000_010_000,
            adapter: out.adapter,
        });
        const turn3Req = provider.calls[2]!.request;
        expect(turn3Req.providerSessionId).toBeUndefined();
        expect(turn3Req.systemPrompt).toContain('重啟後更新的靈魂設定');
        expect(h.runtime.sessions.get(scope.scopeKey)!.personaRevision).toBe(
            h.runtime.persona.getSnapshot().revision,
        );

        await h.cleanup();
    });

    it('User config integrity: upgrading legacy DB, starting runtime, reloading persona, and chatting NEVER modify user persona files, .env, or config.json (verified via SHA-256)', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-bot-llm-user-integrity-'));
        const personaDir = path.join(tmpDir, 'config', 'persona');
        const dbPath = path.join(tmpDir, 'data', 'bot.sqlite');
        const envPath = path.join(tmpDir, '.env');
        const configJsonPath = path.join(tmpDir, 'config.json');

        try {
            fs.mkdirSync(personaDir, { recursive: true });
            fs.mkdirSync(path.dirname(dbPath), { recursive: true });

            // Seed legacy user files with custom formatting and ZERO new fields
            const identityPath = path.join(personaDir, 'IDENTITY.md');
            const soulPath = path.join(personaDir, 'SOUL.md');
            const behaviorPath = path.join(personaDir, 'BEHAVIOR.md');
            fs.writeFileSync(identityPath, '# My Custom Identity\nName: CustomBot\nKeep formatting exact!\n', 'utf8');
            fs.writeFileSync(soulPath, '# My Custom Soul\nDry humor, never modified by upgrades.\n', 'utf8');
            fs.writeFileSync(behaviorPath, '# My Custom Behavior\nShort replies.\n', 'utf8');
            fs.writeFileSync(envPath, '# user custom env\nDISCORD_TOKEN=synthetic-token\nLOG_TO_FILE=false\n', 'utf8');
            fs.writeFileSync(
                configJsonPath,
                JSON.stringify({ bot: { name: 'CustomBot' }, providers: { primary: 'mock' } }, null, 2) + '\n',
                'utf8',
            );

            // Seed a legacy v1 SQLite database containing an old session (pre-persona_revision!)
            const legacy = new DatabaseSync(dbPath);
            legacy.exec(MIGRATION_001_INITIAL.sql);
            legacy
                .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (1, ?, ?)')
                .run('001_initial', '2026-11-29T00:00:00.000Z');
            legacy
                .prepare(
                    `INSERT INTO sessions
                     (scope_key, scope_type, guild_id, channel_id, generation, active_provider, provider_session_id, last_active_at, created_at, updated_at)
                     VALUES ('guild:9:channel:9', 'channel', '9', '9', 2, 'mock', 'legacy-old-sess', '2026-11-29T00:00:00.000Z', '2026-11-29T00:00:00.000Z', '2026-11-29T00:00:00.000Z')`,
                )
                .run();
            legacy.close();

            // Record exact SHA-256 of ALL 5 user files BEFORE upgrade & runtime execution
            const watchedFiles = [identityPath, soulPath, behaviorPath, envPath, configJsonPath];
            const beforeHashes = Object.fromEntries(watchedFiles.map(f => [f, sha256File(f)]));

            const config = loadConfig({
                cwd: tmpDir,
                loadDotenv: false,
                env: {
                    DISCORD_TOKEN: 'synthetic-token',
                    DATA_DIR: path.join(tmpDir, 'data'),
                    SQLITE_PATH: dbPath,
                    PERSONA_DIR: personaDir,
                    SANDBOX_CWD: path.join(tmpDir, 'sandbox'),
                    LOG_DIR: path.join(tmpDir, 'logs'),
                    DEFAULT_PROVIDER: 'mock',
                    LOG_TO_FILE: 'false',
                },
            });
            config.groupChat.coalesceWindowMs = 0;

            const provider = new MockProvider({ id: 'mock', responder: () => 'Custom reply' });
            const runtime = createAppRuntime({
                config,
                logger: createSilentLogger(),
                providers: [provider],
                useLlmDreaming: false,
            });
            await runtime.start();

            // Verify legacy DB migrated cleanly to v6 and original persona loaded
            expect(runtime.db.getAppliedMigrationVersions()).toEqual([1, 2, 3, 4, 5, 6]);
            expect(runtime.persona.getSnapshot().identity).toContain('CustomBot');

            // Legacy session (persona_revision = '') automatically refreshes on first turn with new Consistency Policy!
            const scope = makeChannelScope('9', '9');
            const out = createMemoryAdapter();
            await runtime.conversation.handleIncomingMessage({
                messageId: 'ui-1',
                scope,
                authorId: 'u1',
                authorName: 'Alice',
                authorIsBot: false,
                content: '@CustomBot hello',
                mentionsBot: true,
                mentionsOtherHumans: false,
                repliesToBot: false,
                mentionedUserIds: ['bot'],
                nowMs: 1_700_000_000_000,
                adapter: out.adapter,
            });
            expect(provider.calls[0]!.request.providerSessionId).toBeUndefined();
            expect(provider.calls[0]!.request.systemPrompt).toContain('CustomBot');
            expect(provider.calls[0]!.request.systemPrompt).toContain('通用人格一致性規範');

            // Reload persona works without touching any files
            runtime.persona.reload();
            await runtime.stop();

            // Verify EVERY user file's SHA-256 is 100% bit-for-bit UNCHANGED!
            for (const f of watchedFiles) {
                expect(sha256File(f)).toBe(beforeHashes[f]);
            }
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});
