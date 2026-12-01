import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
    MemoryRetriever,
    MemoryStore,
    UserProfileStore,
    extractMemoryCandidates,
    hashNormalized,
    resolveMemoryTargetScope,
    resolveQueryTargetUsers,
} from '../src/features/memory/api.js';
import { MockProvider } from '../src/features/providers/api.js';
import { buildCjkBigramIndexText, buildCjkBigramTokens } from '../src/shared/db/cjkBigram.js';
import { ALL_MIGRATIONS, BotDatabase } from '../src/shared/db/database.js';
import { MIGRATION_001_INITIAL } from '../src/shared/db/migrations/001_initial.js';
import {
    makeChannelScope,
    makeDmScope,
    makeThreadScope,
} from '../src/shared/security/scope.js';
import { createMemoryAdapter, createTestHarness } from './helpers.js';

describe('v0.4 P0-A: Dreaming Scope Unification, Legacy Duplicate Forget, InvalidateIds, Authorized Merges & Profile Lineage', () => {
    it('resolveMemoryTargetScope unifies Online Extraction and Dreaming without elevating DM, unowned, or channel-bound explicit items', () => {
        const dm = makeDmScope('u1');
        const chan = makeChannelScope('g1', 'c1');
        const thread = makeThreadScope('g1', 't1', 'c1');

        // DM NEVER widens regardless of category
        expect(
            resolveMemoryTargetScope(dm, { tier: 'semantic', category: 'explicit', ownerUserId: 'u1' }),
        ).toEqual({ targetScopeKey: 'dm:u1', targetScopeType: 'dm' });

        // User-owned semantic personal facts/preferences/explicit in Guild share guild:<G>
        for (const category of ['fact', 'preference', 'explicit'] as const) {
            expect(
                resolveMemoryTargetScope(chan, { tier: 'semantic', category, ownerUserId: 'u1' }),
            ).toEqual({ targetScopeKey: 'guild:g1', targetScopeType: 'guild' });
        }

        // Unowned or channelBound explicit NEVER gets promoted to guild scope
        expect(
            resolveMemoryTargetScope(chan, { tier: 'semantic', category: 'explicit' }),
        ).toEqual({ targetScopeKey: 'guild:g1:channel:c1', targetScopeType: 'channel' });
        expect(
            resolveMemoryTargetScope(thread, {
                tier: 'semantic',
                category: 'explicit',
                ownerUserId: 'u1',
                channelBound: true,
            }),
        ).toEqual({ targetScopeKey: 'guild:g1:thread:t1', targetScopeType: 'thread' });

        // Episodic / self memories remain strictly in origin channel/thread
        expect(
            resolveMemoryTargetScope(chan, { tier: 'episodic', category: 'event', ownerUserId: 'u1' }),
        ).toEqual({ targetScopeKey: 'guild:g1:channel:c1', targetScopeType: 'channel' });
    });

    it('Prevents Online Extraction + Dreaming from duplicating explicit memories across scopes and cleans verifiable legacy cross-scope twins on forget(memoryId)', async () => {
        const h = createTestHarness({ useLlmDreaming: false });
        const chanScope = makeChannelScope('g-p0a', 'c-1');
        const otherUser = 'u-other';

        // 1. Online extraction + offline dreaming on the same explicit message MUST NOT create a channel duplicate!
        h.runtime.archive.append({
            discordMessageId: 'msg-exp-1',
            scope: chanScope,
            authorId: 'u-alice',
            authorName: 'Alice',
            role: 'user',
            content: '請幫我記住我的舊識別證編號是綠卡7742',
            createdAt: '2026-10-01T10:00:00.000Z',
        });
        h.runtime.profiles.touchUser(chanScope, 'u-alice', 'Alice');
        for (const c of extractMemoryCandidates({
            scope: chanScope,
            messageId: 'msg-exp-1',
            authorId: 'u-alice',
            authorName: 'Alice',
            content: '請幫我記住我的舊識別證編號是綠卡7742',
        })) {
            h.runtime.memoryStore.ingestCandidate(chanScope, c);
        }
        await h.runtime.dreaming.consolidateScope(chanScope, 'manual');

        const activeExplicit = h.runtime.memoryStore
            .listVisible(chanScope, { limit: 50 })
            .filter((m) => m.content.includes('綠卡7742'));
        expect(activeExplicit).toHaveLength(1);
        expect(activeExplicit[0]!.scopeKey).toBe('guild:g-p0a');

        // 2. Simulate a pre-existing legacy DB that ALREADY had a cross-scope channel twin from older v0.3 Dreaming
        //    PLUS an unrelated user's memory with identical wording (different owner & different source) that MUST NOT be deleted!
        const legacyContent = 'Alice 明確要求記住：我的舊置物櫃號碼是8899';
        const legacyHash = hashNormalized(legacyContent);
        const nowIso = '2026-10-02T10:00:00.000Z';

        // Guild copy (original online extract)
        h.db.sqlite
            .prepare(
                `INSERT INTO memories
                 (id, tier, category, content, normalized_hash, scope_key, scope_type, guild_id, channel_id, owner_user_id,
                  related_user_ids, topics, source_message_ids, source_fingerprint, epistemic_status, status,
                  importance, confidence, created_at, updated_at)
                 VALUES (?, 'semantic', 'explicit', ?, ?, 'guild:g-p0a', 'guild', 'g-p0a', 'c-1', 'u-alice',
                  '["u-alice"]', '["手動記憶"]', '["msg-legacy-1"]', 'fp-g', 'explicit', 'active', 0.92, 0.96, ?, ?)`,
            )
            .run('legacy-guild-id', legacyContent, legacyHash, nowIso, nowIso);
        // Channel twin from older Dreaming bug (same guild, same owner, same hash, same source_message_id!)
        h.db.sqlite
            .prepare(
                `INSERT INTO memories
                 (id, tier, category, content, normalized_hash, scope_key, scope_type, guild_id, channel_id, owner_user_id,
                  related_user_ids, topics, source_message_ids, source_fingerprint, epistemic_status, status,
                  importance, confidence, created_at, updated_at)
                 VALUES (?, 'semantic', 'explicit', ?, ?, 'guild:g-p0a:channel:c-1', 'channel', 'g-p0a', 'c-1', 'u-alice',
                  '["u-alice"]', '["手動記憶"]', '["msg-legacy-1"]', 'fp-c', 'explicit', 'active', 0.92, 0.96, ?, ?)`,
            )
            .run('legacy-chan-twin-id', legacyContent, legacyHash, nowIso, nowIso);
        // Different user / different source with same text — MUST NEVER be deleted!
        h.db.sqlite
            .prepare(
                `INSERT INTO memories
                 (id, tier, category, content, normalized_hash, scope_key, scope_type, guild_id, channel_id, owner_user_id,
                  related_user_ids, topics, source_message_ids, source_fingerprint, epistemic_status, status,
                  importance, confidence, created_at, updated_at)
                 VALUES (?, 'semantic', 'explicit', ?, ?, 'guild:g-p0a:channel:c-1', 'channel', 'g-p0a', 'c-1', ?,
                  '["u-other"]', '["手動記憶"]', '["msg-other-99"]', 'fp-o', 'explicit', 'active', 0.92, 0.96, ?, ?)`,
            )
            .run('other-user-same-text', legacyContent, legacyHash, otherUser, nowIso, nowIso);

        // Forget by memoryId on the guild copy MUST tombstone the verifiable channel twin too, while sparing otherUser!
        const forgetRes = h.runtime.memoryStore.forget({
            viewerScope: chanScope,
            actorUserId: 'u-alice',
            isAdmin: false,
            memoryId: 'legacy-guild-id',
        });
        expect(forgetRes.forgottenMemoryIds).toContain('legacy-guild-id');
        expect(forgetRes.forgottenMemoryIds).toContain('legacy-chan-twin-id');
        expect(forgetRes.forgottenMemoryIds).not.toContain('other-user-same-text');
        expect(h.runtime.memoryStore.getById('legacy-chan-twin-id')?.status).toBe('forgotten');
        expect(h.runtime.memoryStore.getById('other-user-same-text')?.status).toBe('active');

        await h.cleanup();
    });

    it('Dreaming invalidateIds enforces strict authorization, preserves archive vs forget semantics, and rebuilds linked profiles', async () => {
        let proposalPayload = '';
        const llm = new MockProvider({
            id: 'antigravity',
            responder: () => proposalPayload,
        });
        const h = createTestHarness({
            providers: [llm],
            primaryProvider: 'antigravity',
            fallbackOrder: ['antigravity'],
            useLlmDreaming: true,
        });

        const chan1 = makeChannelScope('g-inv', 'c-1');
        const chan2 = makeChannelScope('g-inv', 'c-2');
        const dmBob = makeDmScope('u-bob');

        // Seed Alice's old location (guild scope + profile slot), Bob's guild memory, Bob's DM memory, and chan2 memory
        const aliceOld = h.runtime.memoryStore.ingestCandidate(chan1, {
            tier: 'semantic',
            category: 'fact',
            content: 'Alice：我住在桃園',
            targetScopeKey: 'guild:g-inv',
            targetScopeType: 'guild',
            guildId: 'g-inv',
            channelId: 'c-1',
            ownerUserId: 'u-alice',
            relatedUserIds: ['u-alice'],
            topics: ['location'],
            sourceMessageIds: ['m-old-a'],
            epistemicStatus: 'confirmed',
            profileSlot: { userId: 'u-alice', displayName: 'Alice', slotKey: 'location', value: '桃園' },
            importance: 0.78,
            confidence: 0.85,
        }).memory!;

        const bobGuild = h.runtime.memoryStore.ingestCandidate(chan1, {
            tier: 'semantic',
            category: 'fact',
            content: 'Bob：我住在新竹',
            targetScopeKey: 'guild:g-inv',
            targetScopeType: 'guild',
            guildId: 'g-inv',
            channelId: 'c-1',
            ownerUserId: 'u-bob',
            relatedUserIds: ['u-bob'],
            topics: ['location'],
            sourceMessageIds: ['m-old-b'],
            epistemicStatus: 'confirmed',
            importance: 0.78,
            confidence: 0.85,
        }).memory!;

        const bobDm = h.runtime.memoryStore.ingestCandidate(dmBob, {
            tier: 'semantic',
            category: 'fact',
            content: 'Bob 私訊：我的私人醫療筆記',
            targetScopeKey: 'dm:u-bob',
            targetScopeType: 'dm',
            ownerUserId: 'u-bob',
            relatedUserIds: ['u-bob'],
            topics: ['private'],
            sourceMessageIds: ['m-dm-b'],
            epistemicStatus: 'confirmed',
            importance: 0.9,
            confidence: 0.9,
        }).memory!;

        const chan2Mem = h.runtime.memoryStore.ingestCandidate(chan2, {
            tier: 'episodic',
            category: 'event',
            content: 'Alice：在二號頻道的專屬活動紀錄',
            targetScopeKey: 'guild:g-inv:channel:c-2',
            targetScopeType: 'channel',
            guildId: 'g-inv',
            channelId: 'c-2',
            ownerUserId: 'u-alice',
            relatedUserIds: ['u-alice'],
            topics: ['事件'],
            sourceMessageIds: ['m-c2'],
            epistemicStatus: 'confirmed',
            importance: 0.7,
            confidence: 0.8,
        }).memory!;

        // Archive ONLY Alice speaking in chan1 (Bob did NOT speak!)
        h.runtime.archive.append({
            discordMessageId: 'm-old-a',
            scope: chan1,
            authorId: 'u-alice',
            authorName: 'Alice',
            role: 'user',
            content: '以前我住在桃園',
            createdAt: '2026-09-01T10:00:00.000Z',
        });
        h.runtime.archive.markDreamed([1]);
        h.runtime.archive.append({
            discordMessageId: 'm-new-a',
            scope: chan1,
            authorId: 'u-alice',
            authorName: 'Alice',
            role: 'user',
            content: '我這個月剛搬去宜蘭礁溪住了',
            createdAt: '2026-10-05T10:00:00.000Z',
        });
        h.runtime.profiles.touchUser(chan1, 'u-alice', 'Alice');

        // Malicious/noisy LLM proposal attempts to invalidate Alice's old memory (VALID),
        // PLUS Bob's guild memory (UNAUTHORIZED - Bob not in batch), Bob's DM (UNAUTHORIZED - DM), and chan2 (UNAUTHORIZED - sibling channel!)
        proposalPayload = JSON.stringify({
            memoriesToAdd: [
                {
                    tier: 'semantic',
                    category: 'fact',
                    content: 'Alice：剛搬去宜蘭礁溪居住',
                    ownerUserId: 'u-alice',
                    relatedUserIds: ['u-alice'],
                    topics: ['location'],
                    sourceMessageIds: ['m-new-a'],
                    epistemicStatus: 'confirmed',
                    importance: 0.85,
                    confidence: 0.9,
                },
            ],
            profileUpdates: [
                { userId: 'u-alice', displayName: 'Alice', slotKey: 'location', value: '宜蘭礁溪' },
                // Unauthorized profile update for Bob who did NOT speak in this batch!
                { userId: 'u-bob', displayName: 'Bob', slotKey: 'location', value: '被竄改的地點' },
            ],
            merges: [],
            invalidateIds: [aliceOld.id, bobGuild.id, bobDm.id, chan2Mem.id],
        });

        const report = await h.runtime.dreaming.consolidateScope(chan1, 'manual');
        expect(report.status).toBe('completed');
        expect(report.memoriesSuperseded).toBe(1);

        // Alice's old fact was SUPERSEDED (NOT forgotten!), purged from FTS, while archive remains intact!
        expect(h.runtime.memoryStore.getById(aliceOld.id)?.status).toBe('superseded');
        const oldFtsHit = h.db.sqlite
            .prepare('SELECT memory_id FROM memories_fts_trigram WHERE memory_id = ?')
            .all(aliceOld.id);
        expect(oldFtsHit).toHaveLength(0);
        const archiveRow = h.db.sqlite
            .prepare("SELECT content, deleted_at FROM messages WHERE discord_message_id = 'm-old-a'")
            .get() as { content: string; deleted_at: string | null };
        expect(archiveRow.deleted_at).toBeNull();
        expect(archiveRow.content).toContain('桃園');

        // Unauthorized targets MUST remain 100% ACTIVE and untouched!
        expect(h.runtime.memoryStore.getById(bobGuild.id)?.status).toBe('active');
        expect(h.runtime.memoryStore.getById(bobDm.id)?.status).toBe('active');
        expect(h.runtime.memoryStore.getById(chan2Mem.id)?.status).toBe('active');

        // Alice's profile updated AND linked to the new memory ID -> forgetting new memory cleans profile!
        expect(h.runtime.profiles.getForUser(chan1, 'u-alice')?.summary).toContain('宜蘭礁溪');
        expect(h.runtime.profiles.getForUser(chan1, 'u-alice')?.summary).not.toContain('桃園');
        expect(h.runtime.profiles.getForUser(chan1, 'u-bob')?.summary ?? '').not.toContain('被竄改');

        const newAliceMem = h.runtime.memoryStore
            .listVisible(chan1, { ownerUserId: 'u-alice' })
            .find((m) => m.content.includes('宜蘭礁溪'))!;
        expect(newAliceMem).toBeDefined();
        h.runtime.memoryStore.forget({
            viewerScope: chan1,
            actorUserId: 'u-alice',
            isAdmin: false,
            memoryId: newAliceMem.id,
        });
        expect(h.runtime.profiles.getForUser(chan1, 'u-alice')?.summary).not.toContain('宜蘭礁溪');

        await h.cleanup();
    });

    it('Dreaming merges permits authorized same-owner Guild semantic merges while rejecting thread->parentChannel and cross-owner merges', async () => {
        const h = createTestHarness({ useLlmDreaming: false });
        const parentChan = makeChannelScope('g-mrg', 'c-parent');
        const threadScope = makeThreadScope('g-mrg', 't-child', 'c-parent');

        // 1. Authorized guild semantic merge (same owner Alice who spoke in batch)
        const a1 = h.runtime.memoryStore.ingestCandidate(parentChan, {
            tier: 'semantic',
            category: 'preference',
            content: 'Alice 喜歡喝淺焙手沖咖啡',
            targetScopeKey: 'guild:g-mrg',
            targetScopeType: 'guild',
            guildId: 'g-mrg',
            ownerUserId: 'u-alice',
            relatedUserIds: ['u-alice'],
            topics: ['飲料'],
            sourceMessageIds: ['m-a1'],
            epistemicStatus: 'confirmed',
            importance: 0.75,
            confidence: 0.85,
        }).memory!;
        const a2 = h.runtime.memoryStore.ingestCandidate(parentChan, {
            tier: 'semantic',
            category: 'preference',
            content: 'Alice 特別偏好耶加雪菲手沖咖啡',
            targetScopeKey: 'guild:g-mrg',
            targetScopeType: 'guild',
            guildId: 'g-mrg',
            ownerUserId: 'u-alice',
            relatedUserIds: ['u-alice'],
            topics: ['飲料'],
            sourceMessageIds: ['m-a2'],
            epistemicStatus: 'confirmed',
            profileSlot: { userId: 'u-alice', displayName: 'Alice', slotKey: 'pref:drink', value: '耶加雪菲手沖' },
            importance: 0.78,
            confidence: 0.88,
        }).memory!;
        // Different owner Bob in same guild scope
        const b1 = h.runtime.memoryStore.ingestCandidate(parentChan, {
            tier: 'semantic',
            category: 'preference',
            content: 'Bob 喜歡喝冰美式咖啡',
            targetScopeKey: 'guild:g-mrg',
            targetScopeType: 'guild',
            guildId: 'g-mrg',
            ownerUserId: 'u-bob',
            relatedUserIds: ['u-bob'],
            topics: ['飲料'],
            sourceMessageIds: ['m-b1'],
            epistemicStatus: 'confirmed',
            importance: 0.75,
            confidence: 0.85,
        }).memory!;
        // Parent channel episodic memories (readable from thread, NOT writable from thread!)
        const p1 = h.runtime.memoryStore.ingestCandidate(parentChan, {
            tier: 'episodic',
            category: 'event',
            content: '父頻道活動一：週五線下桌遊聚會',
            targetScopeKey: parentChan.scopeKey,
            targetScopeType: 'channel',
            guildId: 'g-mrg',
            channelId: 'c-parent',
            ownerUserId: 'u-alice',
            relatedUserIds: ['u-alice'],
            topics: ['事件'],
            sourceMessageIds: ['m-p1'],
            epistemicStatus: 'confirmed',
            importance: 0.7,
            confidence: 0.8,
        }).memory!;
        const p2 = h.runtime.memoryStore.ingestCandidate(parentChan, {
            tier: 'episodic',
            category: 'event',
            content: '父頻道活動二：週五聚會改在東區桌遊店',
            targetScopeKey: parentChan.scopeKey,
            targetScopeType: 'channel',
            guildId: 'g-mrg',
            channelId: 'c-parent',
            ownerUserId: 'u-alice',
            relatedUserIds: ['u-alice'],
            topics: ['事件'],
            sourceMessageIds: ['m-p2'],
            epistemicStatus: 'confirmed',
            importance: 0.7,
            confidence: 0.8,
        }).memory!;

        // Thread attempting to merge parentChannel episodic memories MUST BE REJECTED (Readable != Writable!)
        const threadMerge = h.runtime.memoryStore.mergeByDreaming({
            originScope: threadScope,
            keepId: p1.id,
            mergeIds: [p2.id],
            mergedContent: '合併父頻道桌遊活動',
            batchAuthorIds: new Set(['u-alice']),
        });
        expect(threadMerge.mergedCount).toBe(0);
        expect(h.runtime.memoryStore.getById(p2.id)?.status).toBe('active');

        // Guild semantic merge with Alice in batch merges a2 into a1, REJECTS Bob's b1 (cross-owner!),
        // preserves BOTH source_message_ids, and re-points profile fact to a1!
        const guildMerge = h.runtime.memoryStore.mergeByDreaming({
            originScope: parentChan,
            keepId: a1.id,
            mergeIds: [a2.id, b1.id],
            mergedContent: 'Alice 喜歡喝淺焙耶加雪菲手沖咖啡',
            batchAuthorIds: new Set(['u-alice']),
        });
        expect(guildMerge.mergedCount).toBe(1);
        expect(guildMerge.mergedIds).toEqual([a2.id]);
        expect(h.runtime.memoryStore.getById(b1.id)?.status).toBe('active');
        expect(h.runtime.memoryStore.getById(a2.id)?.status).toBe('superseded');
        const updatedKeep = h.runtime.memoryStore.getById(a1.id)!;
        expect(updatedKeep.sourceMessageIds).toEqual(expect.arrayContaining(['m-a1', 'm-a2']));

        // Forgetting merged keepId a1 cascades to the profile fact that originally came from a2!
        h.runtime.memoryStore.forget({
            viewerScope: parentChan,
            actorUserId: 'u-alice',
            isAdmin: false,
            memoryId: a1.id,
        });
        expect(h.runtime.profiles.getForUser(parentChan, 'u-alice')?.summary ?? '').not.toContain('耶加雪菲');

        await h.cleanup();
    });

    it('Handles repeated Dreaming proposals idempotently and aborts cleanly on mid-flight cancellation without applying invalidations', async () => {
        let resolveSlow!: () => void;
        let callIdx = 0;
        const llm = new MockProvider({
            id: 'antigravity',
            responder: async (_req, _cb, signal) => {
                callIdx++;
                if (callIdx === 2) {
                    await new Promise<void>((res, rej) => {
                        resolveSlow = res;
                        signal?.addEventListener('abort', () => rej(new Error('aborted')), { once: true });
                    });
                }
                return JSON.stringify({
                    memoriesToAdd: [
                        {
                            tier: 'semantic',
                            category: 'explicit',
                            content: 'Alice 明確要求記住：偏好週三晚上開黑',
                            ownerUserId: 'u-alice',
                            relatedUserIds: ['u-alice'],
                            topics: ['遊戲'],
                            sourceMessageIds: ['m-dup-1'],
                            epistemicStatus: 'explicit',
                            importance: 0.9,
                            confidence: 0.95,
                        },
                    ],
                    profileUpdates: [],
                    merges: [],
                    invalidateIds: [],
                });
            },
        });
        const h = createTestHarness({
            providers: [llm],
            primaryProvider: 'antigravity',
            fallbackOrder: ['antigravity'],
            useLlmDreaming: true,
        });
        const scope = makeChannelScope('g-idem', 'c-1');
        h.runtime.profiles.touchUser(scope, 'u-alice', 'Alice');
        h.runtime.archive.append({
            discordMessageId: 'm-dup-1',
            scope,
            authorId: 'u-alice',
            authorName: 'Alice',
            role: 'user',
            content: '請幫我記住偏好週三晚上開黑',
            createdAt: '2026-10-01T10:00:00.000Z',
        });

        // 1. First dreaming inserts 1 explicit guild memory; re-running same proposal via direct ingest dedupes cleanly
        const r1 = await h.runtime.dreaming.consolidateScope(scope, 'manual');
        expect(r1.status).toBe('completed');
        const dupAttempt = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'explicit',
            content: 'Alice 明確要求記住：偏好週三晚上開黑',
            targetScopeKey: 'guild:g-idem',
            targetScopeType: 'guild',
            guildId: 'g-idem',
            channelId: 'c-1',
            ownerUserId: 'u-alice',
            relatedUserIds: ['u-alice'],
            topics: ['遊戲'],
            sourceMessageIds: ['m-dup-1'],
            epistemicStatus: 'explicit',
            importance: 0.9,
            confidence: 0.95,
        });
        expect(dupAttempt.action).toBe('deduped');

        // 2. Mid-flight cancellation skips applying stale proposal
        h.runtime.archive.append({
            discordMessageId: 'm-cancel-2',
            scope,
            authorId: 'u-alice',
            authorName: 'Alice',
            role: 'user',
            content: '這條在整理中途被取消',
            createdAt: '2026-10-02T10:00:00.000Z',
        });
        const pending = h.runtime.dreaming.consolidateScope(scope, 'manual');
        await new Promise((r) => setTimeout(r, 20));
        h.runtime.dreaming.cancelScope(scope.scopeKey);
        resolveSlow?.();
        const r2 = await pending;
        expect(r2.status).toBe('skipped');
        expect(r2.errorMessage).toBe('cancelled_or_stopped');

        await h.cleanup();
    });
});

describe('v0.4 P0-B: Eligibility/Ranking Separation, Target Person Resolution & Relevant Profile Injection', () => {
    it('Returns empty results for unrelated trivia/chatter even when speaker has explicit high-importance memories', async () => {
        const h = createTestHarness({ useLlmDreaming: false });
        const scope = makeChannelScope('g-p0b', 'c-1');
        h.runtime.profiles.touchUser(scope, 'u-alice', 'Alice');
        h.runtime.memoryStore.addExplicitMemory({
            scope,
            actorUserId: 'u-alice',
            actorName: 'Alice',
            content: 'Alice 明確要求記住：每週五晚上去健身房重訓',
            topics: ['健身'],
        });
        h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'preference',
            content: 'Alice：超愛喝衣索比亞水洗咖啡',
            targetScopeKey: 'guild:g-p0b',
            targetScopeType: 'guild',
            guildId: 'g-p0b',
            ownerUserId: 'u-alice',
            relatedUserIds: ['u-alice'],
            topics: ['飲料'],
            sourceMessageIds: ['m-1'],
            epistemicStatus: 'confirmed',
            importance: 0.85,
            confidence: 0.9,
        });

        const trivia = h.runtime.retriever.retrieve({
            scope,
            queryText: '欸大家知道光速每秒大概幾公里嗎？',
            askerUserIds: ['u-alice'],
            useDeltaLedger: false,
        });
        expect(trivia).toHaveLength(0);

        const weather = h.runtime.retriever.retrieve({
            scope,
            queryText: '今天下午會不會突然下大雨，好懶得出門',
            askerUserIds: ['u-alice'],
            useDeltaLedger: false,
        });
        expect(weather).toHaveLength(0);

        await h.cleanup();
    });

    it('Resolves target users via displayName/alias/@mention, excludes bot self-mention, guards ambiguous aliases, and prevents asker bias', async () => {
        const h = createTestHarness({ useLlmDreaming: false });
        const scope = makeChannelScope('g-p0b2', 'c-1');
        const dmAlice = makeDmScope('u-alice');

        h.runtime.profiles.upsertFact({
            scope,
            userId: 'u-alice',
            displayName: '愛麗絲',
            slotKey: 'pref:drink',
            value: '冰美式',
        });
        h.runtime.profiles.upsertFact({
            scope,
            userId: 'u-bob',
            displayName: '鮑伯',
            slotKey: 'nickname',
            value: '阿鮑',
        });
        h.runtime.profiles.upsertFact({
            scope,
            userId: 'u-bob',
            displayName: '鮑伯',
            slotKey: 'pref:drink',
            value: '焙茶拿鐵',
        });
        // Two distinct users sharing an ambiguous alias "小王"
        h.runtime.profiles.upsertFact({
            scope,
            userId: 'u-w1',
            displayName: '王大明',
            slotKey: 'nickname',
            value: '小王',
        });
        h.runtime.profiles.upsertFact({
            scope,
            userId: 'u-w2',
            displayName: '王志豪',
            slotKey: 'nickname',
            value: '小王',
        });

        // Bot mention MUST be ignored; alias "阿鮑" resolves unambiguously to u-bob (NOT asker u-alice!)
        const guildProfiles = h.runtime.profiles.listActiveProfilesInScope(scope);
        const resBob = resolveQueryTargetUsers({
            queryText: '<@999999999> 阿鮑平常愛喝什麼飲料？',
            scope,
            askerUserIds: ['u-alice'],
            mentionedUserIds: ['999999999'],
            botUserId: '999999999',
            profilesInScope: guildProfiles,
        });
        expect(resBob.targetUserIds).toEqual(['u-bob']);
        expect(resBob.ambiguousUserIds).toEqual([]);

        // Ambiguous alias "小王" MUST NOT collapse to one user or merge profiles
        const resAmb = resolveQueryTargetUsers({
            queryText: '小王今天有來嗎？',
            scope,
            askerUserIds: ['u-alice'],
            profilesInScope: guildProfiles,
        });
        expect(resAmb.targetUserIds).toEqual([]);
        expect(resAmb.ambiguousUserIds.sort()).toEqual(['u-w1', 'u-w2']);

        // DM profile listing MUST strictly isolate to DM user only (never sees guild members!)
        const dmProfiles = h.runtime.profiles.listActiveProfilesInScope(dmAlice);
        expect(dmProfiles.every((p) => p.userId === 'u-alice')).toBe(true);

        // Retrieval test: Alice asks about 阿鮑's drink -> Bob's 焙茶拿鐵 MUST outrank Alice's 冰美式!
        h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'preference',
            content: '愛麗絲：超愛喝冰美式咖啡',
            targetScopeKey: 'guild:g-p0b2',
            targetScopeType: 'guild',
            guildId: 'g-p0b2',
            ownerUserId: 'u-alice',
            relatedUserIds: ['u-alice'],
            topics: ['飲料'],
            sourceMessageIds: ['m-a'],
            epistemicStatus: 'confirmed',
            importance: 0.85,
            confidence: 0.9,
        });
        h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'preference',
            content: '鮑伯：超愛喝熱焙茶拿鐵',
            targetScopeKey: 'guild:g-p0b2',
            targetScopeType: 'guild',
            guildId: 'g-p0b2',
            ownerUserId: 'u-bob',
            relatedUserIds: ['u-bob'],
            topics: ['飲料'],
            sourceMessageIds: ['m-b'],
            epistemicStatus: 'confirmed',
            importance: 0.78,
            confidence: 0.85,
        });

        const recalled = h.runtime.retriever.retrieve({
            scope,
            queryText: '阿鮑平常愛喝什麼飲料？',
            askerUserIds: ['u-alice'],
            useDeltaLedger: false,
        });
        expect(recalled.length).toBeGreaterThanOrEqual(1);
        const topByScore = [...recalled].sort((a, b) => b.score - a.score)[0]!;
        expect(topByScore.memory.content).toContain('焙茶拿鐵');
        expect(recalled.some((r) => r.memory.content.includes('冰美式'))).toBe(false);

        await h.cleanup();
    });

    it('ConversationService injects target user profile instead of unrelated asker profile on third-party questions and omits profiles on unrelated trivia', async () => {
        const mock = new MockProvider({ id: 'antigravity', responder: () => '收到！' });
        const h = createTestHarness({
            providers: [mock],
            primaryProvider: 'antigravity',
            fallbackOrder: ['antigravity'],
            useLlmDreaming: false,
        });
        const scope = makeChannelScope('g-prof', 'c-1');
        const out = createMemoryAdapter();

        h.runtime.profiles.upsertFact({
            scope,
            userId: 'u-alice',
            displayName: '愛麗絲',
            slotKey: 'location',
            value: '基隆',
        });
        h.runtime.profiles.upsertFact({
            scope,
            userId: 'u-bob',
            displayName: '鮑伯',
            slotKey: 'location',
            value: '屏東',
        });

        // 1. Alice asks about Bob -> Bob's profile injected, NOT Alice's unrelated profile!
        await h.runtime.conversation.handleIncomingMessage({
            messageId: 'cp-1',
            scope,
            authorId: 'u-alice',
            authorName: '愛麗絲',
            authorIsBot: false,
            content: '<@bot> 鮑伯住在哪裡？',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            botUserId: 'bot',
            nowMs: 1_700_000_000_000,
            adapter: out.adapter,
        });
        const prompt1 = mock.calls[0]!.request.userPrompt;
        expect(prompt1).toContain('屏東');
        expect(prompt1).not.toContain('基隆');

        // 2. Unrelated trivia -> NO participant_profiles noise injected!
        await h.runtime.conversation.handleIncomingMessage({
            messageId: 'cp-2',
            scope,
            authorId: 'u-alice',
            authorName: '愛麗絲',
            authorIsBot: false,
            content: '<@bot> 光速每秒大概幾公里？',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            botUserId: 'bot',
            nowMs: 1_700_000_010_000,
            adapter: out.adapter,
        });
        const prompt2 = mock.calls[1]!.request.userPrompt;
        expect(prompt2).not.toContain('<participant_profiles');

        await h.cleanup();
    });
});

describe('v0.4 P0-C: Native SQLite FTS5 CJK Bigram Index, Migration 006 Backfill & Bounded Recall', () => {
    it('buildCjkBigramTokens handles 2-char CJK, Kana, Hangul, mixed Latin, and Extension-B surrogate pairs safely', () => {
        expect(buildCjkBigramTokens('高雄拉麵')).toEqual(['高雄', '雄拉', '拉麵']);
        expect(buildCjkBigramTokens('對花生過敏，不吃香菜')).toEqual([
            '對花',
            '花生',
            '生過',
            '過敏',
            '不吃',
            '吃香',
            '香菜',
        ]);
        // Japanese Kana & Korean Hangul
        expect(buildCjkBigramTokens('ラーメンが好き')).toEqual(['ラー', 'ーメ', 'メン', 'ンが', 'が好', '好き']);
        expect(buildCjkBigramTokens('서울 라면')).toEqual(['서울', '라면']);
        // Mixed English + 2-char CJK (Latin runs do not merge into CJK bigrams)
        expect(buildCjkBigramIndexText('VSCode 高雄 Rust 貓')).toBe('高雄 貓');
        // Unicode Extension-B surrogate pair (U+20000 𠀀) MUST NOT split into lone UTF-16 surrogates
        const extTokens = buildCjkBigramTokens('測試𠀀字');
        expect(extTokens).toEqual(['測試', '試𠀀', '𠀀字']);
        for (const tok of extTokens) {
            expect(Array.from(tok)).toHaveLength(2);
            expect(tok.isWellFormed()).toBe(true);
        }
    });

    it('Migration 006 atomically backfills active memories only and unlocks 2-char CJK recall buried past 150 higher-importance distractors', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-bot-llm-p0c-mig-'));
        const dbPath = path.join(tmpDir, 'legacy-v1-cjk.sqlite');
        try {
            // 1. Seed a genuine v1 database BEFORE Migration 006 existed
            const legacy = new DatabaseSync(dbPath);
            legacy.exec(MIGRATION_001_INITIAL.sql);
            legacy
                .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (1, ?, ?)')
                .run('001_initial', '2026-10-01T00:00:00.000Z');

            const insertMem = legacy.prepare(
                `INSERT INTO memories (
                    id, tier, category, content, normalized_hash,
                    scope_key, scope_type, guild_id, channel_id, owner_user_id,
                    related_user_ids, topics, source_message_ids, source_fingerprint,
                    epistemic_status, status, superseded_by, fact_key,
                    importance, confidence, recall_count, last_recalled_at,
                    expires_at, created_at, updated_at
                ) VALUES (?, 'semantic', 'fact', ?, ?, 'guild:g-mig', 'guild', 'g-mig', 'c-1', ?, ?, ?, '[]', NULL, 'confirmed', ?, NULL, NULL, ?, 0.9, 0, NULL, NULL, ?, ?)`,
            );

            // Insert 3 low-importance active 2-char CJK targets + 2 non-active rows that MUST NOT be backfilled
            insertMem.run(
                'mem-kaohsiung',
                '搬家後目前定居高雄',
                hashNormalized('搬家後目前定居高雄'),
                'u-1',
                '["u-1"]',
                '["生活"]',
                'active',
                0.55,
                '2026-10-01T01:00:00.000Z',
                '2026-10-01T01:00:00.000Z',
            );
            insertMem.run(
                'mem-ramen',
                '宵夜最常點濃郁拉麵',
                hashNormalized('宵夜最常點濃郁拉麵'),
                'u-2',
                '["u-2"]',
                '["美食"]',
                'active',
                0.55,
                '2026-10-01T01:01:00.000Z',
                '2026-10-01T01:01:00.000Z',
            );
            insertMem.run(
                'mem-peanut',
                '對花生嚴重過敏不能碰',
                hashNormalized('對花生嚴重過敏不能碰'),
                'u-3',
                '["u-3"]',
                '["過敏"]',
                'active',
                0.55,
                '2026-10-01T01:02:00.000Z',
                '2026-10-01T01:02:00.000Z',
            );
            insertMem.run(
                'mem-forgotten',
                '這筆已經遺忘的芒果記憶不該進索引',
                hashNormalized('這筆已經遺忘的芒果記憶不該進索引'),
                'u-4',
                '["u-4"]',
                '["美食"]',
                'forgotten',
                0.95,
                '2026-10-01T01:03:00.000Z',
                '2026-10-01T01:03:00.000Z',
            );
            insertMem.run(
                'mem-superseded',
                '這筆已被取代的榴槤舊記憶不該進索引',
                hashNormalized('這筆已被取代的榴槤舊記憶不該進索引'),
                'u-4',
                '["u-4"]',
                '["美食"]',
                'superseded',
                0.95,
                '2026-10-01T01:04:00.000Z',
                '2026-10-01T01:04:00.000Z',
            );

            // Bury the 3 active targets beneath 150 higher-importance distractors (exceeding LIMIT 120)
            for (let i = 0; i < 150; i++) {
                const content = `日常伺服器紀錄編號${i}：今天大家在測試新版本伺服器設定與網路延遲數據`;
                insertMem.run(
                    `mem-dist-${i}`,
                    content,
                    hashNormalized(content),
                    `u-dist-${i % 10}`,
                    '[]',
                    '["技術"]',
                    'active',
                    0.85,
                    '2026-10-02T00:00:00.000Z',
                    '2026-10-02T00:00:00.000Z',
                );
            }
            legacy.close();

            // 2. Run BotDatabase.migrate() -> upgrades v1 -> v6 & backfills memories_fts_cjk
            const db = new BotDatabase(dbPath);
            const applied = db.migrate();
            expect(applied).toEqual([2, 3, 4, 5, 6]);
            expect(db.checkFts5()).toBe(true);

            // Verify only active rows were backfilled (153 active, 0 forgotten/superseded)
            const cjkCount = db.sqlite
                .prepare('SELECT COUNT(*) AS cnt FROM memories_fts_cjk')
                .get() as { cnt: number };
            expect(cjkCount.cnt).toBe(153);
            const ghostRows = db.sqlite
                .prepare("SELECT memory_id FROM memories_fts_cjk WHERE memory_id IN ('mem-forgotten', 'mem-superseded')")
                .all();
            expect(ghostRows).toHaveLength(0);

            // 3. Query 2-char CJK terms via MemoryRetriever — ALL 3 buried targets MUST be recalled!
            const profiles = new UserProfileStore(db);
            const store = new MemoryStore(db, profiles);
            const retriever = new MemoryRetriever(db, store, profiles, {
                topK: 5,
                budgetChars: 1200,
                minRelevanceScore: 0.25,
                enableDeltaLedger: false,
            });
            const scope = makeChannelScope('g-mig', 'c-1');

            const rKaohsiung = retriever.retrieve({ scope, queryText: '誰住高雄？', useDeltaLedger: false });
            expect(rKaohsiung.some((r) => r.memory.id === 'mem-kaohsiung')).toBe(true);

            const rRamen = retriever.retrieve({ scope, queryText: '拉麵誰最常吃？', useDeltaLedger: false });
            expect(rRamen.some((r) => r.memory.id === 'mem-ramen')).toBe(true);

            const rPeanut = retriever.retrieve({ scope, queryText: '花生過敏是誰？', useDeltaLedger: false });
            expect(rPeanut.some((r) => r.memory.id === 'mem-peanut')).toBe(true);

            // Forgotten / superseded rows MUST NOT leak
            const rForgotten = retriever.retrieve({ scope, queryText: '芒果 榴槤', useDeltaLedger: false });
            expect(rForgotten).toHaveLength(0);

            db.close();
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('Keeps memories_fts_cjk, memories_fts_trigram, and memories_fts_unicode synchronized across insert, supersede, merge, invalidate, forget, and expire', async () => {
        const h = createTestHarness({ useLlmDreaming: false });
        const scope = makeChannelScope('g-sync', 'c-1');

        const ftsRowCounts = (id: string) => ({
            cjk: (h.runtime.db.sqlite.prepare('SELECT COUNT(*) AS c FROM memories_fts_cjk WHERE memory_id = ?').get(id) as { c: number }).c,
            trigram: (h.runtime.db.sqlite.prepare('SELECT COUNT(*) AS c FROM memories_fts_trigram WHERE memory_id = ?').get(id) as { c: number }).c,
            unicode: (h.runtime.db.sqlite.prepare('SELECT COUNT(*) AS c FROM memories_fts_unicode WHERE memory_id = ?').get(id) as { c: number }).c,
        });

        // 1. Insert & factKey supersede
        const oldLoc = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'fact',
            content: '阿明目前住在台南',
            targetScopeKey: 'guild:g-sync',
            targetScopeType: 'guild',
            guildId: 'g-sync',
            ownerUserId: 'u-1',
            relatedUserIds: ['u-1'],
            topics: ['居住'],
            sourceMessageIds: ['s-1'],
            epistemicStatus: 'confirmed',
            factKey: 'u-1:location',
            importance: 0.8,
            confidence: 0.9,
        });
        expect(ftsRowCounts(oldLoc.memory!.id)).toEqual({ cjk: 1, trigram: 1, unicode: 1 });

        const newLoc = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'fact',
            content: '阿明已經搬家去台中',
            targetScopeKey: 'guild:g-sync',
            targetScopeType: 'guild',
            guildId: 'g-sync',
            ownerUserId: 'u-1',
            relatedUserIds: ['u-1'],
            topics: ['居住'],
            sourceMessageIds: ['s-2'],
            epistemicStatus: 'confirmed',
            factKey: 'u-1:location',
            importance: 0.85,
            confidence: 0.9,
        });
        expect(ftsRowCounts(oldLoc.memory!.id)).toEqual({ cjk: 0, trigram: 0, unicode: 0 });
        expect(ftsRowCounts(newLoc.memory!.id)).toEqual({ cjk: 1, trigram: 1, unicode: 1 });

        // 2. mergeByDreaming updates keepId's bigrams and removes mergedId from all 3 FTS5 tables
        const m1 = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'preference',
            content: '阿明喜歡吃炒飯',
            targetScopeKey: 'guild:g-sync',
            targetScopeType: 'guild',
            guildId: 'g-sync',
            ownerUserId: 'u-1',
            relatedUserIds: ['u-1'],
            topics: ['美食'],
            sourceMessageIds: ['s-3'],
            epistemicStatus: 'confirmed',
            importance: 0.75,
            confidence: 0.85,
        });
        const m2 = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'preference',
            content: '阿明也超愛吃鍋貼',
            targetScopeKey: 'guild:g-sync',
            targetScopeType: 'guild',
            guildId: 'g-sync',
            ownerUserId: 'u-1',
            relatedUserIds: ['u-1'],
            topics: ['美食'],
            sourceMessageIds: ['s-4'],
            epistemicStatus: 'confirmed',
            importance: 0.75,
            confidence: 0.85,
        });
        h.runtime.memoryStore.mergeByDreaming({
            originScope: scope,
            keepId: m1.memory!.id,
            mergeIds: [m2.memory!.id],
            mergedContent: '阿明喜歡吃炒飯和壽司',
            batchAuthorIds: new Set(['u-1']),
        });
        expect(ftsRowCounts(m2.memory!.id)).toEqual({ cjk: 0, trigram: 0, unicode: 0 });
        expect(ftsRowCounts(m1.memory!.id)).toEqual({ cjk: 1, trigram: 1, unicode: 1 });
        const sushiHit = h.runtime.db.sqlite
            .prepare('SELECT memory_id FROM memories_fts_cjk WHERE memories_fts_cjk MATCH \'"壽司"\'')
            .all() as Array<{ memory_id: string }>;
        expect(sushiHit.map((r) => r.memory_id)).toEqual([m1.memory!.id]);

        // 3. invalidateByDreaming removes invalidated row from all 3 FTS5 tables (requires verified same-family replacement)
        const replacement = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'fact',
            content: '阿明已經搬家改定居新竹',
            targetScopeKey: 'guild:g-sync',
            targetScopeType: 'guild',
            guildId: 'g-sync',
            ownerUserId: 'u-1',
            relatedUserIds: ['u-1'],
            topics: ['居住'],
            sourceMessageIds: ['s-5'],
            epistemicStatus: 'confirmed',
            importance: 0.8,
            confidence: 0.9,
        });
        h.runtime.memoryStore.invalidateByDreaming({
            originScope: scope,
            memoryIds: [newLoc.memory!.id],
            batchAuthorIds: new Set(['u-1']),
            addedByOwner: new Map([['u-1', [replacement.memory!.id]]]),
        });
        expect(ftsRowCounts(newLoc.memory!.id)).toEqual({ cjk: 0, trigram: 0, unicode: 0 });

        // 4. forget removes row from all 3 FTS5 tables
        h.runtime.memoryStore.forget({
            viewerScope: scope,
            actorUserId: 'u-1',
            isAdmin: false,
            memoryId: m1.memory!.id,
        });
        expect(ftsRowCounts(m1.memory!.id)).toEqual({ cjk: 0, trigram: 0, unicode: 0 });

        // 5. pruneExpiredMemories removes expired row from all 3 FTS5 tables
        const expiring = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'episodic',
            category: 'event',
            content: '今晚十點開團打副本',
            targetScopeKey: scope.scopeKey,
            targetScopeType: 'channel',
            guildId: 'g-sync',
            channelId: 'c-1',
            ownerUserId: 'u-1',
            relatedUserIds: ['u-1'],
            topics: ['遊戲'],
            sourceMessageIds: ['s-6'],
            epistemicStatus: 'confirmed',
            importance: 0.7,
            confidence: 0.85,
            expiresAt: '2026-01-01T00:00:00.000Z',
        });
        expect(ftsRowCounts(expiring.memory!.id)).toEqual({ cjk: 1, trigram: 1, unicode: 1 });
        expect(h.runtime.memoryStore.pruneExpiredMemories('2026-06-01T00:00:00.000Z')).toBe(1);
        expect(ftsRowCounts(expiring.memory!.id)).toEqual({ cjk: 0, trigram: 0, unicode: 0 });

        await h.cleanup();
    });
});

describe('v0.4 P0-D: Delta Ledger Ordering Fix (Filter Before Top-K/Budget, Commit Only Packed Items)', () => {
    it('Surfaces updated/lower-ranked eligible memories under saturated topK without prematurely committing truncated items or backfilling unrelated noise', async () => {
        const h = createTestHarness({ useLlmDreaming: false });
        const scope = makeChannelScope('g-p0d', 'c-1');
        h.runtime.profiles.touchUser(scope, 'u-lin', '小林');

        // Seed 5 relevant coffee/drink memories for 小林 with descending importance (topK will be 3)
        const drinkItems = [
            { text: '小林：每天早上一定喝無糖黑咖啡提神', imp: 0.95, msg: 'd-1' },
            { text: '小林：最近很愛買衣索比亞淺焙咖啡豆自己手沖', imp: 0.90, msg: 'd-2' },
            { text: '小林：下午寫程式通常會泡冰美式咖啡', imp: 0.85, msg: 'd-3' },
            { text: '小林：週末會去巷口咖啡廳點燕麥拿鐵咖啡', imp: 0.70, msg: 'd-4' },
            { text: '小林：不加糖的冰滴咖啡也偶爾會喝', imp: 0.65, msg: 'd-5' },
        ];
        const drinkIds: string[] = [];
        for (const item of drinkItems) {
            const res = h.runtime.memoryStore.ingestCandidate(scope, {
                tier: 'semantic',
                category: 'preference',
                content: item.text,
                targetScopeKey: 'guild:g-p0d',
                targetScopeType: 'guild',
                guildId: 'g-p0d',
                ownerUserId: 'u-lin',
                relatedUserIds: ['u-lin'],
                topics: ['飲料'],
                sourceMessageIds: [item.msg],
                epistemicStatus: 'confirmed',
                importance: item.imp,
                confidence: 0.9,
            });
            drinkIds.push(res.memory!.id);
        }

        // Seed 5 completely unrelated high-importance memories that MUST NEVER backfill topK!
        for (let i = 0; i < 5; i++) {
            h.runtime.memoryStore.ingestCandidate(scope, {
                tier: 'semantic',
                category: 'fact',
                content: `其他群友紀錄${i}：討論天文望遠鏡赤道儀與觀星腳架品牌`,
                targetScopeKey: 'guild:g-p0d',
                targetScopeType: 'guild',
                guildId: 'g-p0d',
                ownerUserId: `u-other-${i}`,
                relatedUserIds: [`u-other-${i}`],
                topics: ['天文'],
                sourceMessageIds: [`u-msg-${i}`],
                epistemicStatus: 'explicit',
                importance: 0.98,
                confidence: 0.98,
            });
        }

        // Turn 1 (gen=1, topK=3): injects top 3 relevant coffee memories ONLY
        const t1 = h.runtime.retriever.retrieve({
            scope,
            queryText: '小林平常都喝什麼咖啡？',
            askerUserIds: ['u-asker'],
            topK: 3,
            sessionGeneration: 1,
            useDeltaLedger: true,
        });
        expect(t1).toHaveLength(3);
        expect(t1.every((r) => drinkIds.includes(r.memory.id))).toBe(true);
        const t1Ids = new Set(t1.map((r) => r.memory.id));

        // Update #4 (lower-ranked memory outside Turn 1's topK!) with a fresher updated_at
        h.runtime.db.sqlite
            .prepare('UPDATE memories SET content = ?, updated_at = ? WHERE id = ?')
            .run('小林：週末改成去新開的咖啡廳點西西里檸檬咖啡', '2026-10-20T12:00:00.000Z', drinkIds[3]!);

        // Turn 2 (same gen=1, topK=3): MUST surface the updated #4 and unseen #5 (NEVER blocked by already-seen #1-#3!)
        // and MUST NOT backfill any unrelated astronomy memories!
        const t2 = h.runtime.retriever.retrieve({
            scope,
            queryText: '小林平常都喝什麼咖啡？',
            askerUserIds: ['u-asker'],
            topK: 3,
            sessionGeneration: 1,
            useDeltaLedger: true,
        });
        expect(t2).toHaveLength(2);
        expect(t2.some((r) => r.memory.id === drinkIds[3])).toBe(true);
        expect(t2.every((r) => drinkIds.includes(r.memory.id) && !t1Ids.has(r.memory.id))).toBe(true);

        // Turn 3 (same gen=1): all 5 relevant memories are now committed -> MUST return [] (zero unrelated backfill!)
        const t3 = h.runtime.retriever.retrieve({
            scope,
            queryText: '小林平常都喝什麼咖啡？',
            askerUserIds: ['u-asker'],
            topK: 3,
            sessionGeneration: 1,
            useDeltaLedger: true,
        });
        expect(t3).toHaveLength(0);

        await h.cleanup();
    });

    it('Respects budgetChars truncation without falsely marking omitted items seen, and honors deferLedgerCommit & generation reset', async () => {
        const h = createTestHarness({ useLlmDreaming: false });
        const scope = makeChannelScope('g-p0d2', 'c-1');
        h.runtime.profiles.touchUser(scope, 'u-mei', '小美');

        for (let i = 1; i <= 3; i++) {
            h.runtime.memoryStore.ingestCandidate(scope, {
                tier: 'semantic',
                category: 'preference',
                content: `小美旅遊備忘第${i}項：安排大阪京都五天四夜自由行美食與地鐵行程`,
                targetScopeKey: 'guild:g-p0d2',
                targetScopeType: 'guild',
                guildId: 'g-p0d2',
                ownerUserId: 'u-mei',
                relatedUserIds: ['u-mei'],
                topics: ['旅遊'],
                sourceMessageIds: [`b-${i}`],
                epistemicStatus: 'confirmed',
                importance: 0.9 - i * 0.05,
                confidence: 0.9,
            });
        }

        // Tight budgetChars=95 fits ONLY 1 item per turn (overhead 40 + ~35 chars = 75 <= 95, 2 items = 150 > 95)
        // 1. deferLedgerCommit=true MUST NOT mutate the ledger
        const deferred1 = h.runtime.retriever.retrieve({
            scope,
            queryText: '小美大阪旅遊行程安排了什麼？',
            budgetChars: 95,
            topK: 5,
            sessionGeneration: 1,
            useDeltaLedger: true,
            deferLedgerCommit: true,
        });
        expect(deferred1).toHaveLength(1);
        const deferred2 = h.runtime.retriever.retrieve({
            scope,
            queryText: '小美大阪旅遊行程安排了什麼？',
            budgetChars: 95,
            topK: 5,
            sessionGeneration: 1,
            useDeltaLedger: true,
            deferLedgerCommit: true,
        });
        expect(deferred2.map((r) => r.memory.id)).toEqual(deferred1.map((r) => r.memory.id));

        // 2. Commit Turn 1 explicitly -> Turn 2 gets item #2, Turn 3 gets item #3, Turn 4 gets []
        h.runtime.retriever.ledger.commit(scope.scopeKey, 1, deferred1);
        const turn2 = h.runtime.retriever.retrieve({
            scope,
            queryText: '小美大阪旅遊行程安排了什麼？',
            budgetChars: 95,
            topK: 5,
            sessionGeneration: 1,
            useDeltaLedger: true,
        });
        expect(turn2).toHaveLength(1);
        expect(turn2[0]!.memory.id).not.toBe(deferred1[0]!.memory.id);

        const turn3 = h.runtime.retriever.retrieve({
            scope,
            queryText: '小美大阪旅遊行程安排了什麼？',
            budgetChars: 95,
            topK: 5,
            sessionGeneration: 1,
            useDeltaLedger: true,
        });
        expect(turn3).toHaveLength(1);
        expect(new Set([deferred1[0]!.memory.id, turn2[0]!.memory.id, turn3[0]!.memory.id]).size).toBe(3);

        const turn4 = h.runtime.retriever.retrieve({
            scope,
            queryText: '小美大阪旅遊行程安排了什麼？',
            budgetChars: 95,
            topK: 5,
            sessionGeneration: 1,
            useDeltaLedger: true,
        });
        expect(turn4).toHaveLength(0);

        // 3. Session generation increment (e.g. /reset, provider fallback, persona revision) re-injects all 3 cleanly
        const afterReset = h.runtime.retriever.retrieve({
            scope,
            queryText: '小美大阪旅遊行程安排了什麼？',
            budgetChars: 1000,
            topK: 5,
            sessionGeneration: 2,
            useDeltaLedger: true,
        });
        expect(afterReset).toHaveLength(3);

        await h.cleanup();
    });
});

describe('v0.4 P0 Final Acceptance Guards: Dreaming Replacement Evidence, Profile Lineage, ChannelBound & v5->v6 Backup/Restore', () => {
    it('Rejects Dreaming invalidateIds when batch only adds unrelated facts (e.g. gaming preference vs allergy/occupation/location) and blocks unrelated merges', async () => {
        let proposalPayload = '';
        const llm = new MockProvider({
            id: 'antigravity',
            responder: () => proposalPayload,
        });
        const h = createTestHarness({
            providers: [llm],
            primaryProvider: 'antigravity',
            fallbackOrder: ['antigravity'],
            useLlmDreaming: true,
        });

        const scope = makeChannelScope('g-acc1', 'c-1');
        const allergy = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'fact',
            content: 'Alice：對花生嚴重過敏，絕對不能碰',
            targetScopeKey: 'guild:g-acc1',
            targetScopeType: 'guild',
            guildId: 'g-acc1',
            ownerUserId: 'u-alice',
            relatedUserIds: ['u-alice'],
            topics: ['過敏'],
            sourceMessageIds: ['m-old-1'],
            epistemicStatus: 'confirmed',
            factKey: 'user:u-alice:allergy:peanut',
            importance: 0.92,
            confidence: 0.95,
        }).memory!;
        const occupation = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'fact',
            content: 'Alice：目前擔任後端工程師',
            targetScopeKey: 'guild:g-acc1',
            targetScopeType: 'guild',
            guildId: 'g-acc1',
            ownerUserId: 'u-alice',
            relatedUserIds: ['u-alice'],
            topics: ['技術與工作'],
            sourceMessageIds: ['m-old-2'],
            epistemicStatus: 'confirmed',
            factKey: 'user:u-alice:occupation',
            importance: 0.85,
            confidence: 0.9,
        }).memory!;
        const location = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'fact',
            content: 'Alice：目前住在桃園中壢',
            targetScopeKey: 'guild:g-acc1',
            targetScopeType: 'guild',
            guildId: 'g-acc1',
            ownerUserId: 'u-alice',
            relatedUserIds: ['u-alice'],
            topics: ['location'],
            sourceMessageIds: ['m-old-3'],
            epistemicStatus: 'confirmed',
            factKey: 'user:u-alice:location',
            importance: 0.82,
            confidence: 0.9,
        }).memory!;
        const therapy = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'fact',
            content: 'Alice：每週四要去復健診所做物理治療',
            targetScopeKey: 'guild:g-acc1',
            targetScopeType: 'guild',
            guildId: 'g-acc1',
            ownerUserId: 'u-alice',
            relatedUserIds: ['u-alice'],
            topics: ['健康'],
            sourceMessageIds: ['m-old-4'],
            epistemicStatus: 'confirmed',
            importance: 0.8,
            confidence: 0.88,
        }).memory!;
        const novel = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'preference',
            content: 'Alice：平常喜歡閱讀硬科幻長篇小說',
            targetScopeKey: 'guild:g-acc1',
            targetScopeType: 'guild',
            guildId: 'g-acc1',
            ownerUserId: 'u-alice',
            relatedUserIds: ['u-alice'],
            topics: ['閱讀'],
            sourceMessageIds: ['m-old-5'],
            epistemicStatus: 'confirmed',
            importance: 0.72,
            confidence: 0.85,
        }).memory!;

        // Batch: Alice adds a gaming preference (even with update wording "改玩") + genuinely ends physical therapy
        h.runtime.archive.append({
            discordMessageId: 'm-batch-1',
            scope,
            authorId: 'u-alice',
            authorName: 'Alice',
            role: 'user',
            content: '我現在改玩薩爾達傳說了，另外復健診所物理治療已經康復結案不再去了',
            createdAt: '2026-10-10T10:00:00.000Z',
        });

        proposalPayload = JSON.stringify({
            memoriesToAdd: [
                {
                    tier: 'semantic',
                    category: 'preference',
                    content: 'Alice：現在改玩薩爾達傳說遊戲',
                    ownerUserId: 'u-alice',
                    relatedUserIds: ['u-alice'],
                    topics: ['遊戲'],
                    sourceMessageIds: ['m-batch-1'],
                    factKey: 'user:u-alice:pref:game',
                    epistemicStatus: 'confirmed',
                    importance: 0.78,
                    confidence: 0.9,
                },
                {
                    tier: 'semantic',
                    category: 'fact',
                    content: 'Alice：復健診所物理治療已經康復結案不再去了',
                    ownerUserId: 'u-alice',
                    relatedUserIds: ['u-alice'],
                    topics: ['健康'],
                    sourceMessageIds: ['m-batch-1'],
                    epistemicStatus: 'confirmed',
                    importance: 0.82,
                    confidence: 0.92,
                },
            ],
            profileUpdates: [],
            merges: [
                // Unrelated merge attempt: allergy + occupation MUST be rejected!
                {
                    keepId: allergy.id,
                    mergeIds: [occupation.id, novel.id],
                    mergedContent: 'Alice 對花生過敏且是後端工程師又愛看小說',
                },
            ],
            // Over-broad hallucinated invalidateIds: allergy, occupation, location, novel MUST stay active;
            // ONLY therapy has verifiable update + topical/entity replacement evidence!
            invalidateIds: [allergy.id, occupation.id, location.id, novel.id, therapy.id],
        });

        const report = await h.runtime.dreaming.consolidateScope(scope, 'manual');
        expect(report.status).toBe('completed');
        expect(report.memoriesMerged).toBe(0);
        expect(report.memoriesSuperseded).toBe(1);

        // Unrelated core memories MUST remain 100% ACTIVE!
        expect(h.runtime.memoryStore.getById(allergy.id)?.status).toBe('active');
        expect(h.runtime.memoryStore.getById(occupation.id)?.status).toBe('active');
        expect(h.runtime.memoryStore.getById(location.id)?.status).toBe('active');
        expect(h.runtime.memoryStore.getById(novel.id)?.status).toBe('active');
        // Verified replacement superseded ONLY therapy, linked to the exact therapy-update memory!
        const updatedTherapy = h.runtime.memoryStore.getById(therapy.id)!;
        expect(updatedTherapy.status).toBe('superseded');
        const supersedingRec = h.runtime.memoryStore.getById(updatedTherapy.supersededBy!)!;
        expect(supersedingRec.content).toContain('物理治療');

        // Direct mergeByDreaming guard: allergy + game preference MUST be rejected!
        const gameMem = h.runtime.memoryStore
            .listVisible(scope, { ownerUserId: 'u-alice' })
            .find((m) => m.content.includes('薩爾達'))!;
        const unrelatedMerge = h.runtime.memoryStore.mergeByDreaming({
            originScope: scope,
            keepId: allergy.id,
            mergeIds: [gameMem.id],
            mergedContent: 'Alice 花生過敏且玩薩爾達',
            batchAuthorIds: new Set(['u-alice']),
        });
        expect(unrelatedMerge.mergedCount).toBe(0);
        expect(h.runtime.memoryStore.getById(gameMem.id)?.status).toBe('active');

        await h.cleanup();
    });

    it('Defers ungrounded Dreaming profileUpdates instead of falling back to unrelated semantic memories, and links deduped true sources cleanly for forget cascade', async () => {
        let proposalPayload = '';
        const llm = new MockProvider({
            id: 'antigravity',
            responder: () => proposalPayload,
        });
        const h = createTestHarness({
            providers: [llm],
            primaryProvider: 'antigravity',
            fallbackOrder: ['antigravity'],
            useLlmDreaming: true,
        });

        const scope = makeChannelScope('g-acc2', 'c-1');

        // 1. Seed Alice's existing verified location memory + profile fact
        const origLoc = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'fact',
            content: 'Alice：目前定居台南安平',
            targetScopeKey: 'guild:g-acc2',
            targetScopeType: 'guild',
            guildId: 'g-acc2',
            ownerUserId: 'u-alice',
            relatedUserIds: ['u-alice'],
            topics: ['location'],
            sourceMessageIds: ['m-loc-1'],
            epistemicStatus: 'confirmed',
            factKey: 'user:u-alice:location',
            profileSlot: { userId: 'u-alice', displayName: 'Alice', slotKey: 'location', value: '台南安平' },
            importance: 0.85,
            confidence: 0.9,
        }).memory!;

        // 2. Batch 1: Dreaming adds ONLY a badminton memory, plus an ungrounded profileUpdate for `occupation`
        //    (and an ungrounded `location` change without any location memory!).
        //    Neither may fall back to attaching `badmintonMem.id`!
        h.runtime.archive.append({
            discordMessageId: 'm-bad-1',
            scope,
            authorId: 'u-alice',
            authorName: 'Alice',
            role: 'user',
            content: '我每個禮拜二都會去打羽球',
            createdAt: '2026-10-11T10:00:00.000Z',
        });
        proposalPayload = JSON.stringify({
            memoriesToAdd: [
                {
                    tier: 'semantic',
                    category: 'preference',
                    content: 'Alice：每週二固定去打羽球',
                    ownerUserId: 'u-alice',
                    relatedUserIds: ['u-alice'],
                    topics: ['運動'],
                    sourceMessageIds: ['m-bad-1'],
                    epistemicStatus: 'confirmed',
                    importance: 0.76,
                    confidence: 0.88,
                },
            ],
            profileUpdates: [
                // No matching memory in batch -> MUST be conservatively deferred!
                { userId: 'u-alice', displayName: 'Alice', slotKey: 'occupation', value: '虛構職業' },
                { userId: 'u-alice', displayName: 'Alice', slotKey: 'location', value: '未經證實的新城市' },
            ],
            merges: [],
            invalidateIds: [],
        });
        await h.runtime.dreaming.consolidateScope(scope, 'manual');

        const profileAfterBatch1 = h.runtime.profiles.getForUser(scope, 'u-alice')!;
        expect(profileAfterBatch1.summary).toContain('台南安平');
        expect(profileAfterBatch1.summary).not.toContain('虛構職業');
        expect(profileAfterBatch1.summary).not.toContain('未經證實');

        // Forgetting the badminton memory MUST NOT touch Alice's unrelated `location = 台南安平` profile fact!
        const badMem = h.runtime.memoryStore
            .listVisible(scope, { ownerUserId: 'u-alice' })
            .find((m) => m.content.includes('羽球'))!;
        h.runtime.memoryStore.forget({
            viewerScope: scope,
            actorUserId: 'u-alice',
            isAdmin: false,
            memoryId: badMem.id,
        });
        expect(h.runtime.profiles.getForUser(scope, 'u-alice')?.summary).toContain('台南安平');

        // 3. Batch 2: Online extraction already inserted a pet memory (`deduped` during Dreaming) ->
        //    Dreaming profileUpdate MUST still bind to that exact deduped memory so forget cleans it!
        const preExtractedPet = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'fact',
            content: 'Alice：養了一隻三花貓叫布丁',
            targetScopeKey: 'guild:g-acc2',
            targetScopeType: 'guild',
            guildId: 'g-acc2',
            ownerUserId: 'u-alice',
            relatedUserIds: ['u-alice'],
            topics: ['pet'],
            sourceMessageIds: ['m-pet-1'],
            epistemicStatus: 'confirmed',
            factKey: 'user:u-alice:pet',
            importance: 0.8,
            confidence: 0.9,
        }).memory!;
        h.runtime.archive.append({
            discordMessageId: 'm-pet-1',
            scope,
            authorId: 'u-alice',
            authorName: 'Alice',
            role: 'user',
            content: '我養了一隻三花貓叫布丁',
            createdAt: '2026-10-12T10:00:00.000Z',
        });
        proposalPayload = JSON.stringify({
            memoriesToAdd: [
                {
                    tier: 'semantic',
                    category: 'fact',
                    content: 'Alice：養了一隻三花貓叫布丁',
                    ownerUserId: 'u-alice',
                    relatedUserIds: ['u-alice'],
                    topics: ['pet'],
                    sourceMessageIds: ['m-pet-1'],
                    factKey: 'user:u-alice:pet',
                    epistemicStatus: 'confirmed',
                    importance: 0.8,
                    confidence: 0.9,
                },
            ],
            profileUpdates: [
                { userId: 'u-alice', displayName: 'Alice', slotKey: 'pet', value: '三花貓叫布丁' },
            ],
            merges: [],
            invalidateIds: [],
        });
        await h.runtime.dreaming.consolidateScope(scope, 'manual');
        expect(h.runtime.profiles.getForUser(scope, 'u-alice')?.summary).toContain('布丁');

        // Forgetting `preExtractedPet.id` cleanly cascades to remove `pet` while preserving `origLoc` (`台南安平`)!
        h.runtime.memoryStore.forget({
            viewerScope: scope,
            actorUserId: 'u-alice',
            isAdmin: false,
            memoryId: preExtractedPet.id,
        });
        const finalSummary = h.runtime.profiles.getForUser(scope, 'u-alice')?.summary ?? '';
        expect(finalSummary).not.toContain('布丁');
        expect(finalSummary).toContain('台南安平');
        expect(h.runtime.memoryStore.getById(origLoc.id)?.status).toBe('active');

        await h.cleanup();
    });

    it('Forwards channelBound semantics across Online Extraction, addExplicitMemory, and Dreaming without breaking Guild-wide personal memories', async () => {
        let proposalPayload = '';
        const llm = new MockProvider({
            id: 'antigravity',
            responder: () => proposalPayload,
        });
        const h = createTestHarness({
            providers: [llm],
            primaryProvider: 'antigravity',
            fallbackOrder: ['antigravity'],
            useLlmDreaming: true,
        });

        const opsChan = makeChannelScope('g-cb', 'c-ops');
        const generalChan = makeChannelScope('g-cb', 'c-general');
        const threadScope = makeThreadScope('g-cb', 't-sub', 'c-ops');

        // 1. Online Extraction: channel-bound explicit stays in channel/thread, personal explicit stays in guild!
        const cbCands = extractMemoryCandidates({
            scope: opsChan,
            messageId: 'cb-1',
            authorId: 'u-alice',
            authorName: 'Alice',
            content: '幫我記住這個頻道每週五晚上十點跑例行備份',
        });
        expect(cbCands).toHaveLength(1);
        expect(cbCands[0]!.targetScopeKey).toBe(opsChan.scopeKey);
        expect(cbCands[0]!.targetScopeType).toBe('channel');

        const guildCands = extractMemoryCandidates({
            scope: opsChan,
            messageId: 'cb-2',
            authorId: 'u-alice',
            authorName: 'Alice',
            content: '幫我記住我每週三晚上固定去重訓',
        });
        expect(guildCands).toHaveLength(1);
        expect(guildCands[0]!.targetScopeKey).toBe('guild:g-cb');
        expect(guildCands[0]!.targetScopeType).toBe('guild');

        // 2. addExplicitMemory with channelBound=true stays strictly inside threadScope (invisible to generalChan)
        const threadExplicit = h.runtime.memoryStore.addExplicitMemory({
            scope: threadScope,
            actorUserId: 'u-alice',
            actorName: 'Alice',
            content: '本討論串限定規格：API 回傳欄位用 camelCase',
            channelBound: true,
        });
        expect(threadExplicit.memory?.scopeKey).toBe(threadScope.scopeKey);
        expect(
            h.runtime.memoryStore
                .listVisible(generalChan, { limit: 50 })
                .some((m) => m.id === threadExplicit.memory?.id),
        ).toBe(false);

        // 3. Dreaming memoriesToAdd with channelBound=true stays in opsChan (never elevated to guild:g-cb)
        h.runtime.archive.append({
            discordMessageId: 'cb-3',
            scope: opsChan,
            authorId: 'u-alice',
            authorName: 'Alice',
            role: 'user',
            content: '這個頻道限定只討論維運告警',
            createdAt: '2026-10-13T10:00:00.000Z',
        });
        proposalPayload = JSON.stringify({
            memoriesToAdd: [
                {
                    tier: 'semantic',
                    category: 'explicit',
                    content: '本頻道限定只討論維運告警',
                    ownerUserId: 'u-alice',
                    relatedUserIds: ['u-alice'],
                    topics: ['技術與工作'],
                    sourceMessageIds: ['cb-3'],
                    epistemicStatus: 'explicit',
                    importance: 0.9,
                    confidence: 0.95,
                    channelBound: true,
                },
            ],
            profileUpdates: [],
            merges: [],
            invalidateIds: [],
        });
        await h.runtime.dreaming.consolidateScope(opsChan, 'manual');

        const opsVisible = h.runtime.memoryStore.listVisible(opsChan, { limit: 50 });
        const genVisible = h.runtime.memoryStore.listVisible(generalChan, { limit: 50 });
        const opsOnlyMem = opsVisible.find((m) => m.content.includes('維運告警'));
        expect(opsOnlyMem?.scopeKey).toBe(opsChan.scopeKey);
        expect(genVisible.some((m) => m.content.includes('維運告警'))).toBe(false);

        await h.cleanup();
    });

    it('Upgrades a real v5 SQLite WAL DB to v6 cleanly after consistent VACUUM INTO backup and restores pre-v6 snapshot intact', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-bot-llm-v5-v6-'));
        const dbPath = path.join(tmpDir, 'prod-sim.sqlite');
        const backupPath = path.join(tmpDir, 'prod-sim.v5.backup.sqlite');
        try {
            // 1. Seed a genuine v5 WAL database with existing sessions + active 2-char CJK memories
            const v5 = new DatabaseSync(dbPath);
            v5.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
            for (const m of ALL_MIGRATIONS.filter((x) => x.version <= 5)) {
                v5.exec(m.sql);
                v5.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
                    m.version,
                    m.name,
                    '2026-10-01T00:00:00.000Z',
                );
            }
            v5.prepare(
                `INSERT INTO sessions
                 (scope_key, scope_type, guild_id, channel_id, generation, active_provider, persona_revision, last_active_at, created_at, updated_at)
                 VALUES ('guild:g5:channel:c5', 'channel', 'g5', 'c5', 2, 'antigravity', 'rev-v5', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z')`,
            ).run();
            v5.prepare(
                `INSERT INTO memories (
                    id, tier, category, content, normalized_hash,
                    scope_key, scope_type, guild_id, channel_id, owner_user_id,
                    related_user_ids, topics, source_message_ids, source_fingerprint,
                    epistemic_status, status, superseded_by, fact_key,
                    importance, confidence, recall_count, last_recalled_at,
                    expires_at, created_at, updated_at
                ) VALUES ('m-v5-1', 'semantic', 'fact', '阿宇定居高雄愛吃壽司', ?, 'guild:g5', 'guild', 'g5', 'c5', 'u-1', '["u-1"]', '["美食"]', '[]', NULL, 'confirmed', 'active', NULL, NULL, 0.8, 0.9, 0, NULL, NULL, '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z')`,
            ).run(hashNormalized('阿宇定居高雄愛吃壽司'));

            // 2. Consistent atomic SQLite backup via VACUUM INTO (WAL-safe online snapshot)
            v5.prepare('VACUUM INTO ?').run(backupPath);
            v5.close();

            // 3. Upgrade v5 -> v6 via BotDatabase.migrate()
            const upgraded = new BotDatabase(dbPath);
            expect(upgraded.migrate()).toEqual([6]);
            expect(upgraded.getAppliedMigrationVersions()).toEqual([1, 2, 3, 4, 5, 6]);
            expect(upgraded.checkFts5()).toBe(true);
            const cjkHit = upgraded.sqlite
                .prepare('SELECT memory_id FROM memories_fts_cjk WHERE memories_fts_cjk MATCH \'"高雄" OR "壽司"\'')
                .all() as Array<{ memory_id: string }>;
            expect(cjkHit.map((r) => r.memory_id)).toEqual(['m-v5-1']);
            upgraded.close();

            // 4. Simulate rollback: remove v6 DB (+ WAL/SHM) and restore consistent v5 backup snapshot
            for (const suffix of ['', '-wal', '-shm']) {
                const p = `${dbPath}${suffix}`;
                if (fs.existsSync(p)) fs.unlinkSync(p);
            }
            fs.copyFileSync(backupPath, dbPath);

            const restored = new DatabaseSync(dbPath);
            const versions = (
                restored.prepare('SELECT version FROM schema_migrations ORDER BY version ASC').all() as Array<{
                    version: number;
                }>
            ).map((r) => r.version);
            expect(versions).toEqual([1, 2, 3, 4, 5]);
            const restoredMem = restored
                .prepare("SELECT content FROM memories WHERE id = 'm-v5-1'")
                .get() as { content: string };
            expect(restoredMem.content).toBe('阿宇定居高雄愛吃壽司');
            const restoredSession = restored
                .prepare("SELECT persona_revision FROM sessions WHERE scope_key = 'guild:g5:channel:c5'")
                .get() as { persona_revision: string };
            expect(restoredSession.persona_revision).toBe('rev-v5');
            restored.close();
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});
