import { describe, expect, it } from 'vitest';
import {
    extractMemoryCandidates,
    hashNormalized,
    resolveMemoryTargetScope,
    resolveQueryTargetUsers,
} from '../src/features/memory/api.js';
import { MockProvider } from '../src/features/providers/api.js';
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
