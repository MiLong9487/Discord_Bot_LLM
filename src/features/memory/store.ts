import crypto from 'node:crypto';
import { buildCjkBigramIndexText } from '../../shared/db/cjkBigram.js';
import type { BotDatabase } from '../../shared/db/database.js';
import type { AppLogger as Logger } from '../../shared/logging/index.js';
import {
  assertScopeReadable,
  assertScopeWritable,
  detectSensitiveContent,
  resolveReadableScopes,
  type ConversationScope,
} from '../../shared/security/index.js';
import type { ConversationArchive } from '../sessions/api.js';
import { computeSourceFingerprint, hashNormalized, MemoryGate, normalizeMemoryText } from './gate.js';
import {
  buildFactKeyCandidateLookup,
  extractAbandonedSubjects,
  inferExplicitFactSlot,
  parseFactKey,
  resolveSupersededMemoriesForCandidate,
} from './factSlots.js';
import type { UserProfileStore } from './profiles.js';
import { resolveMemoryTargetScope } from './scopeTarget.js';
import type {
  MemoryCandidate,
  MemoryEventRecord,
  MemoryRecord,
  MemoryTier,
} from './types.js';

export interface IngestResult {
  action: 'inserted' | 'deduped' | 'superseded' | 'rejected';
  reason?: string;
  memory?: MemoryRecord;
  supersededIds?: string[];
}

export interface DreamingInvalidateResult {
  invalidatedIds: string[];
  rebuiltProfileIds: string[];
}

export interface DreamingMergeResult {
  mergedCount: number;
  mergedIds: string[];
}

export interface ForgetResult {
  forgottenMemoryIds: string[];
  forgottenSummaryIds: string[];
  forgottenEventIds: string[];
  rebuiltProfileIds: string[];
  redactedMessageCount: number;
  affectedScopeKeys: string[];
  affectedGuildIds: string[];
}

export class MemoryStore {
  public readonly gate: MemoryGate;

  constructor(
    private readonly db: BotDatabase,
    private readonly profiles: UserProfileStore,
    private readonly archive: ConversationArchive,
    private readonly logger: Logger,
  ) {
    this.gate = new MemoryGate(profiles);
  }

  public ingestCandidate(
    originScope: ConversationScope,
    candidate: MemoryCandidate,
  ): IngestResult {
    const decision = this.gate.evaluate(originScope, candidate);
    if (!decision.accepted || !decision.normalizedContent || !decision.normalizedHash) {
      if (decision.reason?.startsWith('sensitive_content:')) {
        this.db.recordAudit({
          actorUserId: candidate.ownerUserId ?? 'system',
          action: 'memory_secret_blocked',
          scopeKey: candidate.targetScopeKey,
          details: { reason: decision.reason },
        });
      }
      return { action: 'rejected', reason: decision.reason };
    }

    const content = decision.normalizedContent;
    const normalizedHash = decision.normalizedHash;
    const sourceFingerprint = decision.sourceFingerprint ?? computeSourceFingerprint(
      candidate.targetScopeKey,
      candidate.sourceMessageIds,
      content,
    );

    return this.db.transaction(() => {
      // 1. Check if this exact source_fingerprint was explicitly forgotten before (prevent resurrection!)
      const tombstoned = this.db.sqlite
        .prepare(
          `SELECT id FROM memories
           WHERE scope_key = ? AND source_fingerprint = ? AND status = 'forgotten'
           LIMIT 1`,
        )
        .get(candidate.targetScopeKey, sourceFingerprint) as { id?: string } | undefined;
      if (tombstoned?.id) {
        return { action: 'rejected', reason: 'previously_forgotten_fingerprint' } as IngestResult;
      }

      // 1b. Prevent delayed Dreaming / re-extraction from resurrecting a memory from the exact same
      //     source utterance that was already superseded by a newer update. (Genuine future
      //     re-affirmation from a brand-new message ID has a new fingerprint/sourceMessageIds and succeeds.)
      const supersededFp = this.db.sqlite
        .prepare(
          `SELECT id FROM memories
           WHERE scope_key = ? AND source_fingerprint = ? AND status = 'superseded'
           LIMIT 1`,
        )
        .get(candidate.targetScopeKey, sourceFingerprint) as { id?: string } | undefined;
      if (supersededFp?.id) {
        return { action: 'rejected', reason: 'previously_superseded_source' } as IngestResult;
      }
      if (candidate.sourceMessageIds.length > 0) {
        const incomingSrcSet = new Set(candidate.sourceMessageIds);
        const supersededSameHashRows = this.db.sqlite
          .prepare(
            `SELECT source_message_ids FROM memories
             WHERE scope_key = ? AND normalized_hash = ? AND status = 'superseded'`,
          )
          .all(candidate.targetScopeKey, normalizedHash) as Array<{ source_message_ids: string }>;
        for (const row of supersededSameHashRows) {
          const prevSources = parseJsonStrArray(row.source_message_ids);
          if (prevSources.some((mid) => incomingSrcSet.has(mid))) {
            return { action: 'rejected', reason: 'previously_superseded_source' } as IngestResult;
          }
        }
      }

      // 2. Exact normalized hash deduplication within target scope (plus verifiable provenance-matched
      //    legacy cross-scope twins within readable guild scopes: same owner + same hash + shared sourceMessageId)
      let duplicate = this.db.sqlite
        .prepare(
          `SELECT * FROM memories
           WHERE scope_key = ? AND normalized_hash = ? AND status = 'active'
           LIMIT 1`,
        )
        .get(candidate.targetScopeKey, normalizedHash) as Record<string, unknown> | undefined;

      if (!duplicate && originScope.scopeType !== 'dm' && candidate.sourceMessageIds.length > 0) {
        const readable = resolveReadableScopes(originScope);
        const rPh = readable.map(() => '?').join(',');
        const sameHashRows = this.db.sqlite
          .prepare(
            `SELECT * FROM memories
             WHERE scope_key IN (${rPh}) AND normalized_hash = ? AND status = 'active'`,
          )
          .all(...readable, normalizedHash) as Array<Record<string, unknown>>;
        const incomingSrcSet = new Set(candidate.sourceMessageIds);
        const incomingOwner = candidate.ownerUserId ?? null;
        for (const row of sameHashRows) {
          const rec = mapMemoryRow(row);
          if ((rec.ownerUserId ?? null) !== incomingOwner) continue;
          if (rec.sourceMessageIds.some((mid) => incomingSrcSet.has(mid))) {
            duplicate = row;
            break;
          }
        }
      }

      if (duplicate) {
        const existing = mapMemoryRow(duplicate);
        const mergedSources = Array.from(new Set([...existing.sourceMessageIds, ...candidate.sourceMessageIds]));
        const mergedTopics = Array.from(new Set([...existing.topics, ...candidate.topics]));
        const mergedUsers = Array.from(new Set([...existing.relatedUserIds, ...candidate.relatedUserIds]));
        const now = new Date().toISOString();
        const boostedConfidence = Math.min(1, Math.max(existing.confidence, candidate.confidence) + 0.03);
        const boostedImportance = Math.min(1, Math.max(existing.importance, candidate.importance));

        this.db.sqlite
          .prepare(
            `UPDATE memories
             SET source_message_ids = ?, topics = ?, related_user_ids = ?,
                 confidence = ?, importance = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            JSON.stringify(mergedSources),
            JSON.stringify(mergedTopics),
            JSON.stringify(mergedUsers),
            boostedConfidence,
            boostedImportance,
            now,
            existing.id,
          );
        this.linkSources(existing.id, candidate.sourceMessageIds);
        this.upsertFts(existing.id, existing.scopeKey, existing.content, mergedTopics);
        return { action: 'deduped', memory: this.getById(existing.id)! };
      }

      // 3. Contradiction / slot-update resolution via shared factSlots semantics
      //    (respects single vs multi-value slots, cross-polarity updates, epistemic guards,
      //     birthday stability, and legacy coarse FactKey compatibility)
      const newId = crypto.randomUUID();
      const now = new Date().toISOString();
      let supersededIds: string[] = [];
      let skipProfileUpdate =
        candidate.epistemicStatus !== 'confirmed' && candidate.epistemicStatus !== 'explicit';

      if (candidate.factKey) {
        const incomingTsMs = this.resolveSourceTimestampMs(
          candidate.sourceMessageIds,
          candidate.sourceTimestamp,
        );
        const activeMemories = this.findActiveFactKeyCandidates(
          candidate.targetScopeKey,
          candidate.ownerUserId ?? null,
          candidate.factKey,
          content,
          incomingTsMs !== null,
        );
        const resolution = resolveSupersededMemoriesForCandidate(candidate, activeMemories);
        if (resolution.blockOverwriteReason) {
          return { action: 'rejected', reason: resolution.blockOverwriteReason } as IngestResult;
        }

        // 3b. Out-of-order source-timestamp guard: delayed Dreaming processing an older message
        //     MUST NEVER overwrite or resurrect a fact contradicted by a strictly newer active memory!
        if (incomingTsMs !== null) {
          const supersededSet = new Set(resolution.supersededIds);
          let syntheticIncoming: MemoryRecord | null = null;
          for (const old of activeMemories) {
            const oldTsMs = this.resolveMemoryTimestampMs(old);
            if (oldTsMs === null || oldTsMs <= incomingTsMs) continue;

            // Direction 1: older delayed candidate tries to supersede a newer active memory
            if (supersededSet.has(old.id)) {
              return { action: 'rejected', reason: 'stale_out_of_order_source' } as IngestResult;
            }

            // Direction 2: newer active memory already supersedes this older delayed candidate
            // (e.g. active newer "改喝燕麥拿鐵，戒掉珍奶" vs delayed older rephrased "愛喝珍珠奶茶")
            if (!syntheticIncoming) {
              syntheticIncoming = {
                id: '__incoming__',
                tier: candidate.tier,
                category: candidate.category,
                content,
                normalizedHash,
                scopeKey: candidate.targetScopeKey,
                scopeType: candidate.targetScopeType,
                guildId: candidate.guildId ?? null,
                channelId: candidate.channelId ?? null,
                ownerUserId: candidate.ownerUserId ?? null,
                relatedUserIds: candidate.relatedUserIds,
                topics: candidate.topics,
                sourceMessageIds: candidate.sourceMessageIds,
                sourceFingerprint,
                epistemicStatus: candidate.epistemicStatus,
                status: 'active',
                supersededBy: null,
                factKey: candidate.factKey ?? null,
                importance: candidate.importance,
                confidence: candidate.confidence,
                recallCount: 0,
                lastRecalledAt: null,
                expiresAt: candidate.expiresAt ?? null,
                createdAt: now,
                updatedAt: now,
              };
            }
            const reverseRes = resolveSupersededMemoriesForCandidate(
              memoryRecordToCandidate(old),
              [syntheticIncoming],
            );
            if (reverseRes.supersededIds.includes('__incoming__')) {
              return { action: 'rejected', reason: 'stale_out_of_order_source' } as IngestResult;
            }
          }
        }

        supersededIds = resolution.supersededIds;
        if (resolution.skipProfileUpdate) {
          skipProfileUpdate = true;
        }
      }

      // 4. Insert new memory record
      this.db.sqlite
        .prepare(
          `INSERT INTO memories
           (id, tier, category, content, normalized_hash, scope_key, scope_type, guild_id, channel_id, owner_user_id,
            related_user_ids, topics, source_message_ids, source_fingerprint, epistemic_status, status, superseded_by,
            fact_key, importance, confidence, recall_count, last_recalled_at, expires_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?, ?, 0, NULL, ?, ?, ?)`,
        )
        .run(
          newId,
          candidate.tier,
          candidate.category,
          content,
          normalizedHash,
          candidate.targetScopeKey,
          candidate.targetScopeType,
          candidate.guildId ?? null,
          candidate.channelId ?? null,
          candidate.ownerUserId ?? null,
          JSON.stringify(candidate.relatedUserIds),
          JSON.stringify(candidate.topics),
          JSON.stringify(candidate.sourceMessageIds),
          sourceFingerprint,
          candidate.epistemicStatus,
          candidate.factKey ?? null,
          candidate.importance,
          candidate.confidence,
          candidate.expiresAt ?? null,
          now,
          now,
        );

      // 5. Mark superseded memories, purge them from FTS5, and cascade-supersede linked profile facts
      const profilesToRebuild = new Set<string>();
      for (const oldId of supersededIds) {
        this.db.sqlite
          .prepare(
            `UPDATE memories
             SET status = 'superseded', superseded_by = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(newId, now, oldId);
        this.deleteFts(oldId);

        const linkedProfileFacts = this.db.sqlite
          .prepare(
            `SELECT id, profile_id FROM user_profile_facts
             WHERE source_memory_id = ? AND status = 'active'`,
          )
          .all(oldId) as Array<{ id: string; profile_id: string }>;
        for (const lf of linkedProfileFacts) {
          this.db.sqlite
            .prepare(
              `UPDATE user_profile_facts
               SET status = 'superseded', updated_at = ?
               WHERE id = ?`,
            )
            .run(now, lf.id);
          profilesToRebuild.add(lf.profile_id);
        }
      }

      this.linkSources(newId, candidate.sourceMessageIds);
      this.upsertFts(newId, candidate.targetScopeKey, content, candidate.topics, { isNew: true });

      // 6. Sync structured User Profile slot ONLY for confirmed/explicit memories
      if (candidate.profileSlot && !skipProfileUpdate) {
        this.profiles.upsertFact({
          scope: originScope,
          userId: candidate.profileSlot.userId,
          displayName: candidate.profileSlot.displayName,
          slotKey: candidate.profileSlot.slotKey,
          value: candidate.profileSlot.value,
          sourceMemoryId: newId,
          confidence: candidate.confidence,
        });
      } else if (profilesToRebuild.size > 0) {
        for (const pid of profilesToRebuild) {
          this.profiles.rebuildProfileSummary(pid);
        }
      }

      return {
        action: supersededIds.length > 0 ? 'superseded' : 'inserted',
        memory: this.getById(newId)!,
        supersededIds,
      };
    });
  }

  public addExplicitMemory(input: {
    scope: ConversationScope;
    actorUserId: string;
    actorName: string;
    content: string;
    tier?: MemoryTier;
    topics?: string[];
    factKey?: string;
    profileSlotKey?: string;
    channelBound?: boolean;
  }): IngestResult {
    const tier = input.tier ?? 'semantic';
    const { targetScopeKey, targetScopeType } = resolveMemoryTargetScope(input.scope, {
      tier,
      category: 'explicit',
      ownerUserId: input.actorUserId,
      channelBound: input.channelBound,
    });

    const inferredSlot =
      !input.factKey && !input.profileSlotKey
        ? inferExplicitFactSlot(input.actorUserId, input.content)
        : null;
    const effectiveFactKey = input.factKey ?? inferredSlot?.factKey;
    const effectiveProfileSlotKey = input.profileSlotKey ?? inferredSlot?.profileSlotKey;
    const effectiveProfileValue = input.profileSlotKey
      ? input.content
      : (inferredSlot?.profileValue ?? input.content);
    const effectiveTopics =
      input.topics ?? (inferredSlot && inferredSlot.topics.length > 0 ? inferredSlot.topics : ['手動記憶']);

    const result = this.ingestCandidate(input.scope, {
      tier,
      category: 'explicit',
      content: input.content,
      targetScopeKey,
      targetScopeType,
      guildId: input.scope.guildId,
      channelId: input.scope.channelId,
      ownerUserId: input.actorUserId,
      relatedUserIds: [input.actorUserId],
      topics: effectiveTopics,
      sourceMessageIds: [],
      epistemicStatus: 'explicit',
      factKey: effectiveFactKey,
      profileSlot: effectiveProfileSlotKey
        ? {
            userId: input.actorUserId,
            displayName: input.actorName,
            slotKey: effectiveProfileSlotKey,
            value: effectiveProfileValue,
          }
        : undefined,
      importance: 0.95,
      confidence: 1.0,
    });

    if (result.memory) {
      this.db.recordAudit({
        actorUserId: input.actorUserId,
        action: 'memory_add_explicit',
        scopeKey: targetScopeKey,
        targetId: result.memory.id,
      });
    }
    return result;
  }

  public getById(id: string): MemoryRecord | null {
    const row = this.db.sqlite
      .prepare('SELECT * FROM memories WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapMemoryRow(row) : null;
  }

  public listVisible(
    viewerScope: ConversationScope,
    options: { limit?: number; tier?: MemoryTier; ownerUserId?: string; nowIso?: string } = {},
  ): MemoryRecord[] {
    const allowedScopes = resolveReadableScopes(viewerScope);
    const placeholders = allowedScopes.map(() => '?').join(',');
    const nowIso = options.nowIso ?? new Date().toISOString();
    const params: Array<string | number> = [...allowedScopes, nowIso];
    let sql = `
      SELECT m.* FROM memories m
      WHERE m.scope_key IN (${placeholders})
        AND m.status = 'active'
        AND (m.expires_at IS NULL OR m.expires_at > ?)
    `;
    if (options.tier) {
      sql += ' AND m.tier = ?';
      params.push(options.tier);
    }
    if (options.ownerUserId) {
      sql += ' AND m.owner_user_id = ?';
      params.push(options.ownerUserId);
    }
    sql += ' ORDER BY m.importance DESC, m.updated_at DESC LIMIT ?';
    params.push(options.limit ?? 30);

    const rows = this.db.sqlite.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    return rows.map(mapMemoryRow).filter((m) => {
      if (m.ownerUserId && this.profiles.isMemoryDisabled(viewerScope, m.ownerUserId)) {
        return false;
      }
      return true;
    });
  }

  public markRecalled(memoryIds: string[]): void {
    if (memoryIds.length === 0) return;
    const now = new Date().toISOString();
    const stmt = this.db.sqlite.prepare(
      `UPDATE memories
       SET recall_count = recall_count + 1, last_recalled_at = ?
       WHERE id = ?`,
    );
    for (const id of memoryIds) {
      stmt.run(now, id);
    }
  }

  public createEvent(input: {
    scope: ConversationScope;
    eventType: MemoryEventRecord['eventType'];
    title: string;
    summary: string;
    participants: string[];
    sourceMemoryIds?: string[];
    sourceMessageIds?: string[];
    occurredAt?: string;
  }): MemoryEventRecord {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db.sqlite
      .prepare(
        `INSERT INTO memory_events
         (id, scope_key, guild_id, event_type, title, summary, participants, source_memory_ids, source_message_ids, status, occurred_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
      )
      .run(
        id,
        input.scope.scopeKey,
        input.scope.guildId ?? null,
        input.eventType,
        input.title.slice(0, 120),
        input.summary.slice(0, 500),
        JSON.stringify(input.participants),
        JSON.stringify(input.sourceMemoryIds ?? []),
        JSON.stringify(input.sourceMessageIds ?? []),
        input.occurredAt ?? now,
        now,
      );
    return this.getEventById(id)!;
  }

  public listActiveEvents(viewerScope: ConversationScope, limit = 10): MemoryEventRecord[] {
    const allowedScopes = resolveReadableScopes(viewerScope);
    const placeholders = allowedScopes.map(() => '?').join(',');
    const rows = this.db.sqlite
      .prepare(
        `SELECT * FROM memory_events
         WHERE scope_key IN (${placeholders}) AND status = 'active'
         ORDER BY occurred_at DESC
         LIMIT ?`,
      )
      .all(...allowedScopes, limit) as Array<Record<string, unknown>>;
    return rows.map(mapEventRow);
  }

  /**
   * Cascading Forget:
   * Deletes/tombstones matching memories, purges FTS5 indexes, removes/recomputes derived
   * user profile facts & summaries, invalidates derived episodic summaries & events referencing
   * the same source messages or content, and redacts source archive rows.
   */
  public forget(input: {
    viewerScope: ConversationScope;
    actorUserId: string;
    isAdmin: boolean;
    memoryId?: string;
    keyword?: string;
    redactArchive?: boolean;
  }): ForgetResult {
    const allowedScopes = resolveReadableScopes(input.viewerScope);
    const targets: MemoryRecord[] = [];

    if (input.memoryId) {
      const mem = this.getById(input.memoryId);
      if (mem && mem.status !== 'forgotten') {
        assertScopeReadable(input.viewerScope, mem.scopeKey);
        if (!input.isAdmin && mem.ownerUserId && mem.ownerUserId !== input.actorUserId) {
          throw new Error('Permission denied: cannot forget another user memory.');
        }
        targets.push(mem);
      }
    } else if (input.keyword && input.keyword.trim().length >= 2) {
      const kw = input.keyword.trim().toLowerCase();
      const visible = this.listVisible(input.viewerScope, { limit: 200 });
      for (const m of visible) {
        const canDelete = input.isAdmin || !m.ownerUserId || m.ownerUserId === input.actorUserId;
        if (canDelete && m.content.toLowerCase().includes(kw)) {
          targets.push(m);
        }
      }
    }

    const forgottenMemoryIds: string[] = [];
    const forgottenSummaryIds: string[] = [];
    const forgottenEventIds: string[] = [];
    const rebuiltProfiles = new Set<string>();
    const linkedMessageIds = new Set<string>();
    const sensitiveTerms = new Set<string>();
    const affectedScopeKeys = new Set<string>([input.viewerScope.scopeKey]);
    const affectedGuildIds = new Set<string>();

    if (input.keyword && input.keyword.trim().length >= 2) {
      sensitiveTerms.add(input.keyword.trim().toLowerCase());
    }

    let redactedMessageCount = 0;

    this.db.transaction(() => {
      const now = new Date().toISOString();

      const tombstoneMemoryAndLinkedFacts = (m: MemoryRecord): void => {
        if (forgottenMemoryIds.includes(m.id)) return;
        forgottenMemoryIds.push(m.id);
        affectedScopeKeys.add(m.scopeKey);
        if (m.scopeType === 'guild' && m.guildId) {
          affectedGuildIds.add(m.guildId);
        }
        for (const msgId of m.sourceMessageIds) linkedMessageIds.add(msgId);
        // Extract meaningful phrase tokens from forgotten memory for summary cascade check
        const cleaned = normalizeMemoryText(m.content).toLowerCase();
        if (cleaned.length >= 4) sensitiveTerms.add(cleaned);

        // Tombstone memory content so source_fingerprint blocks resurrection while removing raw data
        this.db.sqlite
          .prepare(
            `UPDATE memories
             SET status = 'forgotten', content = '[forgotten]', normalized_hash = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(hashNormalized(`forgotten:${m.id}`), now, m.id);
        this.deleteFts(m.id);

        // Cascade to user_profile_facts linked to this memory
        const affectedFacts = this.db.sqlite
          .prepare(
            `SELECT id, profile_id FROM user_profile_facts
             WHERE source_memory_id = ? AND status != 'forgotten'`,
          )
          .all(m.id) as Array<{ id: string; profile_id: string }>;
        for (const af of affectedFacts) {
          this.db.sqlite
            .prepare(
              `UPDATE user_profile_facts
               SET status = 'forgotten', value = '[forgotten]', updated_at = ?
               WHERE id = ?`,
            )
            .run(now, af.id);
          rebuiltProfiles.add(af.profile_id);
          if (input.viewerScope.guildId) {
            affectedGuildIds.add(input.viewerScope.guildId);
          }
        }
      };

      for (const m of targets) {
        tombstoneMemoryAndLinkedFacts(m);

        // Verifiable legacy cross-scope duplicate cleanup (strictly same guild, same owner,
        // same normalized_hash, AND overlapping source_message_id — never text similarity, never crosses DM/guild!)
        if (m.scopeType !== 'dm' && m.guildId && m.sourceMessageIds.length > 0) {
          const srcSet = new Set(m.sourceMessageIds);
          const legacyTwinRows = this.db.sqlite
            .prepare(
              `SELECT * FROM memories
               WHERE guild_id = ? AND scope_type != 'dm' AND status = 'active'
                 AND normalized_hash = ? AND id != ?`,
            )
            .all(m.guildId, m.normalizedHash, m.id) as Array<Record<string, unknown>>;
          for (const twinRow of legacyTwinRows) {
            const twin = mapMemoryRow(twinRow);
            if ((twin.ownerUserId ?? null) !== (m.ownerUserId ?? null)) continue;
            const canDeleteTwin = input.isAdmin || !twin.ownerUserId || twin.ownerUserId === input.actorUserId;
            if (!canDeleteTwin) continue;
            const sharesExactSource = twin.sourceMessageIds.some((mid) => srcSet.has(mid));
            if (sharesExactSource) {
              tombstoneMemoryAndLinkedFacts(twin);
            }
          }
        }
      }

      // Also check any active user_profile_facts matching the explicit forgotten keyword in allowed scopes
      if (input.keyword && input.keyword.trim().length >= 2) {
        const kwLower = input.keyword.trim().toLowerCase();
        const profileScopePrefix =
          input.viewerScope.scopeType === 'dm'
            ? input.viewerScope.scopeKey
            : `guild:${input.viewerScope.guildId}`;
        const factRows = this.db.sqlite
          .prepare(
            `SELECT f.id, f.profile_id, f.value, p.user_id
             FROM user_profile_facts f
             JOIN user_profiles p ON p.id = f.profile_id
             WHERE p.profile_scope = ? AND f.status = 'active'`,
          )
          .all(profileScopePrefix) as Array<{
          id: string;
          profile_id: string;
          value: string;
          user_id: string;
        }>;
        for (const fr of factRows) {
          const canDelete = input.isAdmin || fr.user_id === input.actorUserId;
          if (canDelete && fr.value.toLowerCase().includes(kwLower)) {
            this.db.sqlite
              .prepare(
                `UPDATE user_profile_facts
                 SET status = 'forgotten', value = '[forgotten]', updated_at = ?
                 WHERE id = ?`,
              )
              .run(now, fr.id);
            rebuiltProfiles.add(fr.profile_id);
            if (input.viewerScope.guildId) {
              affectedGuildIds.add(input.viewerScope.guildId);
            }
          }
        }
      }

      // Cascade to derived episodic summaries & other memories referencing the same source messages or terms
      const placeholders = allowedScopes.map(() => '?').join(',');
      const remainingActive = this.db.sqlite
        .prepare(
          `SELECT * FROM memories
           WHERE scope_key IN (${placeholders}) AND status = 'active'`,
        )
        .all(...allowedScopes) as Array<Record<string, unknown>>;

      for (const row of remainingActive) {
        const mem = mapMemoryRow(row);
        const sharesSource = mem.sourceMessageIds.some((id) => linkedMessageIds.has(id));
        const contentLower = mem.content.toLowerCase();
        const matchesTerm =
          mem.category === 'summary' &&
          [...sensitiveTerms].some((t) => t.length >= 2 && contentLower.includes(t));

        if ((mem.category === 'summary' && sharesSource) || matchesTerm) {
          forgottenSummaryIds.push(mem.id);
          affectedScopeKeys.add(mem.scopeKey);
          if (mem.scopeType === 'guild' && mem.guildId) {
            affectedGuildIds.add(mem.guildId);
          }
          this.db.sqlite
            .prepare(
              `UPDATE memories
               SET status = 'forgotten', content = '[forgotten]', normalized_hash = ?, updated_at = ?
               WHERE id = ?`,
            )
            .run(hashNormalized(`forgotten:${mem.id}`), now, mem.id);
          this.deleteFts(mem.id);
        }
      }

      // Cascade to memory_events
      const activeEvents = this.db.sqlite
        .prepare(
          `SELECT * FROM memory_events
           WHERE scope_key IN (${placeholders}) AND status = 'active'`,
        )
        .all(...allowedScopes) as Array<Record<string, unknown>>;
      const forgottenMemSet = new Set([...forgottenMemoryIds, ...forgottenSummaryIds]);
      for (const row of activeEvents) {
        const ev = mapEventRow(row);
        const touchesMem = ev.sourceMemoryIds.some((id) => forgottenMemSet.has(id));
        const touchesMsg = ev.sourceMessageIds.some((id) => linkedMessageIds.has(id));
        const evText = `${ev.title} ${ev.summary}`.toLowerCase();
        const touchesTerm = [...sensitiveTerms].some((t) => t.length >= 2 && evText.includes(t));
        if (touchesMem || touchesMsg || touchesTerm) {
          forgottenEventIds.push(ev.id);
          affectedScopeKeys.add(ev.scopeKey);
          if (ev.guildId) {
            affectedGuildIds.add(ev.guildId);
          }
          this.db.sqlite
            .prepare(
              `UPDATE memory_events
               SET status = 'forgotten', title = '[forgotten]', summary = '[forgotten]', updated_at = ?
               WHERE id = ?`,
            )
            .run(now, ev.id);
        }
      }

      // Rebuild affected user profile summaries cleanly from remaining active facts
      for (const pid of rebuiltProfiles) {
        this.profiles.rebuildProfileSummary(pid);
      }

      if (input.redactArchive !== false && linkedMessageIds.size > 0) {
        redactedMessageCount = this.archive.redactByDiscordMessageIds([...linkedMessageIds]);
      }

      this.db.recordAudit({
        actorUserId: input.actorUserId,
        action: 'memory_forget',
        scopeKey: input.viewerScope.scopeKey,
        details: {
          forgottenMemoryCount: forgottenMemoryIds.length,
          forgottenSummaryCount: forgottenSummaryIds.length,
          forgottenEventCount: forgottenEventIds.length,
          rebuiltProfileCount: rebuiltProfiles.size,
          redactedMessageCount,
        },
      });
    });

    this.logger.info('Memory forget cascade completed', {
      scopeKey: input.viewerScope.scopeKey,
      forgottenMemoryIds: forgottenMemoryIds.length,
      forgottenSummaryIds: forgottenSummaryIds.length,
      forgottenEventIds: forgottenEventIds.length,
      rebuiltProfiles: rebuiltProfiles.size,
      redactedMessageCount,
    });

    return {
      forgottenMemoryIds,
      forgottenSummaryIds,
      forgottenEventIds,
      rebuiltProfileIds: [...rebuiltProfiles],
      redactedMessageCount,
      affectedScopeKeys: [...affectedScopeKeys],
      affectedGuildIds: [...affectedGuildIds],
    };
  }

  /**
   * Authorized contradiction invalidation proposed by Dreaming Consolidation.
   * Semantically DISTINCT from user-requested `forget()`:
   * - Marks target memories `status = 'superseded'` (NOT `'forgotten'`), preserves archive rows,
   *   and does NOT create forget-resurrection tombstones.
   * - Never treats an LLM proposal as blanket write authorization: verifies writable scope,
   *   active status, batch speaker ownership, and replacement evidence in the same batch.
   */
  public invalidateByDreaming(input: {
    originScope: ConversationScope;
    memoryIds: string[];
    batchAuthorIds: ReadonlySet<string>;
    addedByOwner: ReadonlyMap<string, string[]>;
  }): DreamingInvalidateResult {
    if (input.memoryIds.length === 0) {
      return { invalidatedIds: [], rebuiltProfileIds: [] };
    }

    const uniqueIds = Array.from(new Set(input.memoryIds));
    const invalidatedIds: string[] = [];
    const rebuiltProfiles = new Set<string>();
    const guildScopeKey = input.originScope.guildId ? `guild:${input.originScope.guildId}` : null;

    // Resolve candidate replacement MemoryRecords once so we verify slot / update / provenance
    // relatedness instead of blindly accepting any arbitrary memory added by the same user.
    const replacementsByOwner = new Map<string, MemoryRecord[]>();
    const originScopeReplacements: MemoryRecord[] = [];
    for (const [ownerKey, repIds] of input.addedByOwner.entries()) {
      const records: MemoryRecord[] = [];
      for (const repId of repIds) {
        const rec = this.getById(repId);
        if (rec && rec.status === 'active') {
          records.push(rec);
          if (rec.scopeKey === input.originScope.scopeKey) {
            originScopeReplacements.push(rec);
          }
        }
      }
      if (records.length > 0) {
        replacementsByOwner.set(ownerKey, records);
      }
    }

    this.db.transaction(() => {
      const now = new Date().toISOString();

      for (const id of uniqueIds) {
        const mem = this.getById(id);
        if (!mem || mem.status !== 'active') continue;

        // 1. Strict writable scope authorization (never cross DM/guild or sibling/parent channels)
        try {
          assertScopeWritable(input.originScope, mem.scopeKey);
        } catch {
          continue;
        }
        const inExactOrigin = mem.scopeKey === input.originScope.scopeKey;
        const inAuthorizedGuildPersonal =
          input.originScope.scopeType !== 'dm' &&
          guildScopeKey !== null &&
          mem.scopeKey === guildScopeKey &&
          mem.tier === 'semantic' &&
          Boolean(mem.ownerUserId);
        if (!inExactOrigin && !inAuthorizedGuildPersonal) {
          continue;
        }

        // 2. Owner & verifiable replacement evidence check (conservative: adding an unrelated fact
        //    such as a game preference MUST NEVER authorize invalidating allergy/location/occupation,
        //    and an older delayed source MUST NEVER invalidate a newer active memory).
        const isRepNotOlder = (oldMem: MemoryRecord, rep: MemoryRecord): boolean => {
          const oldTs = this.resolveMemoryTimestampMs(oldMem);
          const repTs = this.resolveMemoryTimestampMs(rep);
          if (oldTs !== null && repTs !== null && repTs < oldTs) {
            return false;
          }
          return true;
        };

        let verifiedReplacement: MemoryRecord | null = null;
        if (mem.ownerUserId) {
          if (!input.batchAuthorIds.has(mem.ownerUserId)) continue;
          const ownerCandidates = replacementsByOwner.get(mem.ownerUserId) ?? [];
          verifiedReplacement = findVerifiedReplacement(mem, ownerCandidates, isRepNotOlder);
        } else {
          // Unowned fact: must live strictly in originScope and match a verified replacement in originScope
          if (!inExactOrigin) continue;
          verifiedReplacement = findVerifiedReplacement(mem, originScopeReplacements, isRepNotOlder);
        }

        if (!verifiedReplacement || verifiedReplacement.id === mem.id) continue;
        const supersededBy = verifiedReplacement.id;

        this.db.sqlite
          .prepare(
            `UPDATE memories
             SET status = 'superseded', superseded_by = ?, updated_at = ?
             WHERE id = ? AND status = 'active'`,
          )
          .run(supersededBy, now, mem.id);
        this.deleteFts(mem.id);
        invalidatedIds.push(mem.id);

        // Supersede linked profile facts & schedule profile summary rebuild
        const linkedFacts = this.db.sqlite
          .prepare(
            `SELECT id, profile_id FROM user_profile_facts
             WHERE source_memory_id = ? AND status = 'active'`,
          )
          .all(mem.id) as Array<{ id: string; profile_id: string }>;
        for (const lf of linkedFacts) {
          this.db.sqlite
            .prepare(
              `UPDATE user_profile_facts
               SET status = 'superseded', updated_at = ?
               WHERE id = ?`,
            )
            .run(now, lf.id);
          rebuiltProfiles.add(lf.profile_id);
        }
      }

      for (const pid of rebuiltProfiles) {
        this.profiles.rebuildProfileSummary(pid);
      }

      if (invalidatedIds.length > 0) {
        this.db.recordAudit({
          actorUserId: 'dreaming',
          action: 'memory_dreaming_invalidate',
          scopeKey: input.originScope.scopeKey,
          details: {
            invalidatedIds,
            rebuiltProfileCount: rebuiltProfiles.size,
          },
        });
      }
    });

    return {
      invalidatedIds,
      rebuiltProfileIds: [...rebuiltProfiles],
    };
  }

  /**
   * Authorized consolidation merge proposed by Dreaming.
   * Distinguishes Writable Scope from Readable Scope (a thread NEVER merges parent-channel memories;
   * different users' memories are NEVER merged together) and keeps FTS5 + source provenance in sync.
   */
  public mergeByDreaming(input: {
    originScope: ConversationScope;
    keepId: string;
    mergeIds: string[];
    mergedContent: string;
    batchAuthorIds: ReadonlySet<string>;
  }): DreamingMergeResult {
    const normalizedMerged = normalizeMemoryText(input.mergedContent);
    if (normalizedMerged.length < 4 || normalizedMerged.length > 600) {
      return { mergedCount: 0, mergedIds: [] };
    }
    if (detectSensitiveContent(normalizedMerged).hasSecret) {
      return { mergedCount: 0, mergedIds: [] };
    }

    const keep = this.getById(input.keepId);
    if (!keep || keep.status !== 'active') {
      return { mergedCount: 0, mergedIds: [] };
    }

    try {
      assertScopeWritable(input.originScope, keep.scopeKey);
    } catch {
      return { mergedCount: 0, mergedIds: [] };
    }

    const guildScopeKey = input.originScope.guildId ? `guild:${input.originScope.guildId}` : null;
    const isExactOrigin = keep.scopeKey === input.originScope.scopeKey;
    const isAuthorizedGuildPersonal =
      input.originScope.scopeType !== 'dm' &&
      guildScopeKey !== null &&
      keep.scopeKey === guildScopeKey &&
      keep.tier === 'semantic' &&
      Boolean(keep.ownerUserId) &&
      input.batchAuthorIds.has(keep.ownerUserId!);

    if (!isExactOrigin && !isAuthorizedGuildPersonal) {
      return { mergedCount: 0, mergedIds: [] };
    }
    if (keep.ownerUserId && !input.batchAuthorIds.has(keep.ownerUserId)) {
      return { mergedCount: 0, mergedIds: [] };
    }

    const validTargets: MemoryRecord[] = [];
    const seen = new Set<string>([keep.id]);
    for (const mid of input.mergeIds) {
      if (seen.has(mid)) continue;
      seen.add(mid);
      const m = this.getById(mid);
      if (!m || m.status !== 'active') continue;
      // Strict same-scope, same-owner, and verifiable relatedness invariant
      // (never merge across scopes, owners, tiers, distinct fact slots, or unrelated topics!)
      if (m.scopeKey !== keep.scopeKey) continue;
      if ((m.ownerUserId ?? null) !== (keep.ownerUserId ?? null)) continue;
      if (!areMemoriesMergeRelated(keep, m)) continue;
      validTargets.push(m);
    }

    if (validTargets.length === 0) {
      return { mergedCount: 0, mergedIds: [] };
    }

    const mergedSources = Array.from(
      new Set([...keep.sourceMessageIds, ...validTargets.flatMap((m) => m.sourceMessageIds)]),
    );
    const mergedRelatedUsers = Array.from(
      new Set([...keep.relatedUserIds, ...validTargets.flatMap((m) => m.relatedUserIds)]),
    );
    const mergedTopics = Array.from(
      new Set([...keep.topics, ...validTargets.flatMap((m) => m.topics)]),
    );
    const mergedHash = hashNormalized(normalizedMerged);
    const mergedIds = validTargets.map((m) => m.id);

    this.db.transaction(() => {
      const now = new Date().toISOString();
      for (const mid of mergedIds) {
        this.db.sqlite
          .prepare(
            `UPDATE memories
             SET status = 'superseded', superseded_by = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(keep.id, now, mid);
        this.db.sqlite
          .prepare(
            `UPDATE user_profile_facts
             SET source_memory_id = ?, updated_at = ?
             WHERE source_memory_id = ? AND status = 'active'`,
          )
          .run(keep.id, now, mid);
        this.deleteFts(mid);
      }

      this.db.sqlite
        .prepare(
          `UPDATE memories
           SET content = ?,
               normalized_hash = ?,
               source_message_ids = ?,
               related_user_ids = ?,
               topics = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          normalizedMerged,
          mergedHash,
          JSON.stringify(mergedSources),
          JSON.stringify(mergedRelatedUsers),
          JSON.stringify(mergedTopics),
          now,
          keep.id,
        );
      this.linkSources(keep.id, mergedSources);
      this.upsertFts(keep.id, keep.scopeKey, normalizedMerged, mergedTopics);
    });

    return { mergedCount: mergedIds.length, mergedIds };
  }

  public pruneExpiredMemories(nowIso = new Date().toISOString()): number {
    const expired = this.db.sqlite
      .prepare(
        `SELECT id FROM memories
         WHERE status = 'active' AND expires_at IS NOT NULL AND expires_at < ?`,
      )
      .all(nowIso) as Array<{ id: string }>;
    if (expired.length === 0) return 0;

    this.db.transaction(() => {
      for (const row of expired) {
        this.db.sqlite
          .prepare(`UPDATE memories SET status = 'expired', updated_at = ? WHERE id = ?`)
          .run(nowIso, row.id);
        this.deleteFts(row.id);
      }
    });
    return expired.length;
  }

  public isMemoryOlderThan(olderMemoryId: string, newerMemoryId: string): boolean {
    if (olderMemoryId === newerMemoryId) return false;
    const older = this.getById(olderMemoryId);
    const newer = this.getById(newerMemoryId);
    if (!older || !newer) return false;
    const olderTs = this.resolveMemoryTimestampMs(older);
    const newerTs = this.resolveMemoryTimestampMs(newer);
    return olderTs !== null && newerTs !== null && olderTs < newerTs;
  }

  /**
   * Fetches active contradiction/supersede candidates for `(scopeKey, ownerUserId, factKey)` using
   * the existing partial B-tree index `idx_memories_fact_key (scope_key, fact_key) WHERE status = 'active'`.
   * - Exact keys (current key, legacy coarse key, cross-polarity & abandoned exact keys) have ZERO row cutoff.
   * - Family prefix ranges (`fact_key >= start AND fact_key < end`) scan ONLY that user's single family
   *   (bounded at LIMIT 500 per range), avoiding both the global LIMIT 200 cliff and full-table scans.
   */
  private findActiveFactKeyCandidates(
    scopeKey: string,
    ownerUserId: string | null,
    factKey: string,
    content: string,
    hasIncomingTimestamp: boolean,
  ): MemoryRecord[] {
    const spec = buildFactKeyCandidateLookup(factKey, content);
    const byId = new Map<string, MemoryRecord>();

    const collectRows = (rows: Array<Record<string, unknown>>): void => {
      for (const row of rows) {
        const mem = mapMemoryRow(row);
        if ((mem.ownerUserId ?? null) !== ownerUserId) continue;
        byId.set(mem.id, mem);
      }
    };

    // 1. Exact fact_key seeks via `idx_memories_fact_key` (no cutoff even at 10,000+ rows/owner!)
    if (spec.exactKeys.length > 0) {
      const ph = spec.exactKeys.map(() => '?').join(',');
      const exactRows = this.db.sqlite
        .prepare(
          `SELECT * FROM memories
           WHERE scope_key = ? AND fact_key IN (${ph}) AND status = 'active'`,
        )
        .all(scopeKey, ...spec.exactKeys) as Array<Record<string, unknown>>;
      collectRows(exactRows);
    }

    // 2. Bounded single-family prefix range scans via `idx_memories_fact_key`
    //    For multi-value `pref:<domain>`, skip unnecessary prefix scans on pure additive inserts
    //    that have no abandoned subjects, no legacy coarse key, no CJK contraction target, and no timestamp.
    const parsed = parseFactKey(factKey);
    const isPrefFamily = Boolean(parsed?.family.startsWith('pref:'));
    const hasCjkContractionSlug =
      Boolean(parsed?.subjectSlug) &&
      /^[\u4e00-\u9fff]+$/.test(parsed!.subjectSlug!) &&
      (Array.from(parsed!.subjectSlug!).length === 2 || Array.from(parsed!.subjectSlug!).length === 4);
    const shouldScanPrefRanges =
      !isPrefFamily ||
      Boolean(parsed?.isLegacyCoarse) ||
      hasIncomingTimestamp ||
      hasCjkContractionSlug ||
      extractAbandonedSubjects(content).length > 0;

    if (shouldScanPrefRanges && spec.prefixRanges.length > 0) {
      const rangeStmt = this.db.sqlite.prepare(
        `SELECT * FROM memories
         WHERE scope_key = ? AND fact_key >= ? AND fact_key < ? AND status = 'active'
         LIMIT 500`,
      );
      for (const range of spec.prefixRanges) {
        const rows = rangeStmt.all(scopeKey, range.start, range.end) as Array<Record<string, unknown>>;
        collectRows(rows);
      }
    }

    return [...byId.values()];
  }

  private resolveSourceTimestampMs(
    sourceMessageIds: readonly string[],
    explicitIso?: string,
  ): number | null {
    const cleanIds = sourceMessageIds.filter(Boolean);
    if (cleanIds.length > 0) {
      const ph = cleanIds.map(() => '?').join(',');
      const row = this.db.sqlite
        .prepare(`SELECT MAX(created_at) AS max_ts FROM messages WHERE discord_message_id IN (${ph})`)
        .get(...cleanIds) as { max_ts?: string | null } | undefined;
      if (row?.max_ts) {
        const parsed = Date.parse(row.max_ts);
        if (!Number.isNaN(parsed)) return parsed;
      }
    }
    if (explicitIso) {
      const parsed = Date.parse(explicitIso);
      if (!Number.isNaN(parsed)) return parsed;
    }
    return null;
  }

  private resolveMemoryTimestampMs(mem: MemoryRecord): number | null {
    if (mem.sourceMessageIds.length > 0) {
      return this.resolveSourceTimestampMs(mem.sourceMessageIds);
    }
    if (mem.epistemicStatus === 'explicit') {
      const parsed = Date.parse(mem.createdAt);
      return Number.isNaN(parsed) ? null : parsed;
    }
    return null;
  }

  private linkSources(memoryId: string, sourceMessageIds: string[]): void {
    const stmt = this.db.sqlite.prepare(
      'INSERT OR IGNORE INTO memory_sources (memory_id, discord_message_id) VALUES (?, ?)',
    );
    for (const msgId of sourceMessageIds) {
      if (msgId) stmt.run(memoryId, msgId);
    }
  }

  private upsertFts(
    memoryId: string,
    scopeKey: string,
    content: string,
    topics: string[],
    options?: { isNew?: boolean },
  ): void {
    if (!options?.isNew) {
      this.deleteFts(memoryId);
    }
    const topicsStr = topics.join(' ');
    this.db.sqlite
      .prepare('INSERT INTO memories_fts_trigram (memory_id, scope_key, content, topics) VALUES (?, ?, ?, ?)')
      .run(memoryId, scopeKey, content, topicsStr);
    this.db.sqlite
      .prepare('INSERT INTO memories_fts_unicode (memory_id, scope_key, content, topics) VALUES (?, ?, ?, ?)')
      .run(memoryId, scopeKey, content, topicsStr);
    const cjkBigrams = buildCjkBigramIndexText(`${content} ${topicsStr}`);
    if (cjkBigrams.length > 0) {
      this.db.sqlite
        .prepare('INSERT INTO memories_fts_cjk (memory_id, scope_key, bigrams) VALUES (?, ?, ?)')
        .run(memoryId, scopeKey, cjkBigrams);
    }
  }

  private deleteFts(memoryId: string): void {
    this.db.sqlite.prepare('DELETE FROM memories_fts_trigram WHERE memory_id = ?').run(memoryId);
    this.db.sqlite.prepare('DELETE FROM memories_fts_unicode WHERE memory_id = ?').run(memoryId);
    this.db.sqlite.prepare('DELETE FROM memories_fts_cjk WHERE memory_id = ?').run(memoryId);
  }

  private getEventById(id: string): MemoryEventRecord | null {
    const row = this.db.sqlite
      .prepare('SELECT * FROM memory_events WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapEventRow(row) : null;
  }
}

export function mapMemoryRow(row: Record<string, unknown>): MemoryRecord {
  return {
    id: String(row.id),
    tier: String(row.tier) as MemoryRecord['tier'],
    category: String(row.category) as MemoryRecord['category'],
    content: String(row.content),
    normalizedHash: String(row.normalized_hash),
    scopeKey: String(row.scope_key),
    scopeType: String(row.scope_type) as MemoryRecord['scopeType'],
    guildId: row.guild_id ? String(row.guild_id) : null,
    channelId: row.channel_id ? String(row.channel_id) : null,
    ownerUserId: row.owner_user_id ? String(row.owner_user_id) : null,
    relatedUserIds: parseJsonStrArray(row.related_user_ids),
    topics: parseJsonStrArray(row.topics),
    sourceMessageIds: parseJsonStrArray(row.source_message_ids),
    sourceFingerprint: row.source_fingerprint ? String(row.source_fingerprint) : null,
    epistemicStatus: String(row.epistemic_status) as MemoryRecord['epistemicStatus'],
    status: String(row.status) as MemoryRecord['status'],
    supersededBy: row.superseded_by ? String(row.superseded_by) : null,
    factKey: row.fact_key ? String(row.fact_key) : null,
    importance: Number(row.importance),
    confidence: Number(row.confidence),
    recallCount: Number(row.recall_count ?? 0),
    lastRecalledAt: row.last_recalled_at ? String(row.last_recalled_at) : null,
    expiresAt: row.expires_at ? String(row.expires_at) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapEventRow(row: Record<string, unknown>): MemoryEventRecord {
  return {
    id: String(row.id),
    scopeKey: String(row.scope_key),
    guildId: row.guild_id ? String(row.guild_id) : null,
    eventType: String(row.event_type) as MemoryEventRecord['eventType'],
    title: String(row.title),
    summary: String(row.summary),
    participants: parseJsonStrArray(row.participants),
    sourceMemoryIds: parseJsonStrArray(row.source_memory_ids),
    sourceMessageIds: parseJsonStrArray(row.source_message_ids),
    status: String(row.status) as MemoryEventRecord['status'],
    occurredAt: String(row.occurred_at),
    updatedAt: String(row.updated_at),
  };
}

function parseJsonStrArray(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

const GENERIC_TOPICS = new Set<string>(['手動記憶', '日常', '對話摘要', '事件', '偏好']);

const UPDATE_SEMANTIC_RE =
  /(?:搬到|搬去|遷到|遷去|定居|改喝|改吃|改用|改玩|改叫|改住|改成|轉職|離職|換成|不再|戒掉|退坑|沒在|取消|已改|變成|\b(?:moved|switched|quit|stopped|no longer|changed to|replaced)\b)/i;

const RELATEDNESS_STOP_TOKENS = new Set<string>([
  '明確', '要求', '記住', '現在', '最近', '以前', '之前', '目前', '已經', '沒有', '不是',
  '可以', '這個', '那個', '大家', '喜歡', '討厭', '平常', '通常', '每天', '週末', '一下',
  '非常', '特別', '一直', '其實', '應該', '可能', '大概', '我們', '自己', '剛剛', '後來',
]);

function inferMemoryFactFamilies(mem: MemoryRecord): Set<string> {
  const families = new Set<string>();
  const parsed = parseFactKey(mem.factKey);
  if (parsed) {
    families.add(parsed.family);
    return families;
  }
  const fk = (mem.factKey ?? '').toLowerCase();
  if (fk) {
    if (fk.includes(':allergy')) families.add('allergy');
    else if (fk.includes(':location')) families.add('location');
    else if (fk.includes(':occupation')) families.add('occupation');
    else if (fk.includes(':birthday')) families.add('birthday');
    else if (fk.includes(':nickname')) families.add('nickname');
    else if (fk.includes(':pet')) families.add('pet');
    else if (fk.includes(':pref:drink') || fk.includes(':avoid:drink')) families.add('pref:drink');
    else if (fk.includes(':pref:food') || fk.includes(':avoid:food')) families.add('pref:food');
    else if (fk.includes(':pref:game') || fk.includes(':avoid:game')) families.add('pref:game');
    else if (fk.includes(':pref:editor') || fk.includes(':avoid:editor')) families.add('pref:editor');
    else if (fk.includes(':pref:music')) families.add('pref:music');
    else if (fk.includes(':pref:media')) families.add('pref:media');
    if (families.size > 0) return families;
  }

  const text = `${mem.content} ${mem.topics.join(' ')}`;
  if (/(?:過敏|不能碰|allerg)/i.test(text) || mem.topics.includes('過敏')) {
    families.add('allergy');
  }
  if (/(?:住在|搬到|搬去|定居|居住|住處|\blives?\s+in\b|\bmoved\s+to\b)/i.test(text) || mem.topics.includes('location') || mem.topics.includes('居住')) {
    families.add('location');
  }
  if (/(?:工程師|架構師|設計師|職業|工作|上班|轉職|離職|職務|\bengineer\b|\bdeveloper\b|\bjob\b|\boccupation\b)/i.test(text) || mem.topics.includes('occupation')) {
    families.add('occupation');
  }
  if (/(?:生日|\bbirthday\b)/i.test(text) || mem.topics.includes('birthday')) {
    families.add('birthday');
  }
  if (/(?:稱呼|綽號|暱稱|\bnickname\b)/i.test(text) || mem.topics.includes('稱呼')) {
    families.add('nickname');
  }
  if (/(?:養了|有養|寵物|三花貓|黃金獵犬|毛孩|\bpet\b|\bcat\b|\bdog\b)/i.test(text) || mem.topics.includes('pet') || mem.topics.includes('寵物')) {
    families.add('pet');
  }
  if (/(?:咖啡|拿鐵|美式|抹茶|奶茶|珍奶|紅茶|綠茶|烏龍茶|飲料|手沖|espresso|\bcoffee\b|\btea\b|\bdrink\b)/i.test(text) || mem.topics.includes('飲料')) {
    families.add('pref:drink');
  }
  if (!families.has('allergy') && (/(?:拉麵|壽司|炒飯|鍋貼|火鍋|燒肉|牛排|香菜|料理|美食|愛吃|不吃|\bfood\b|\bramen\b|\bsushi\b)/i.test(text) || mem.topics.includes('美食'))) {
    families.add('pref:food');
  }
  if (/(?:遊戲|薩爾達|原神|魔物獵人|排位|Steam|Switch|PS5|Minecraft|Valorant|\bgame\b|\bgaming\b)/i.test(text) || mem.topics.includes('遊戲')) {
    families.add('pref:game');
  }
  if (/(?:編輯器|Neovim|VSCode|Vim|Atom|Zed|Emacs|\beditor\b|\bide\b)/i.test(text)) {
    families.add('pref:editor');
  }
  return families;
}

function hasSetIntersection<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
  for (const item of a) {
    if (b.has(item)) return true;
  }
  return false;
}

function extractSubstantiveTokens(text: string): Set<string> {
  const out = new Set<string>();
  const lower = text.toLowerCase();
  for (const m of lower.matchAll(/[a-z0-9_]{3,}/g)) {
    out.add(m[0]);
  }
  const cjk = buildCjkBigramIndexText(lower).split(' ').filter(Boolean);
  for (const tok of cjk) {
    if (Array.from(tok).length < 2) continue;
    if (RELATEDNESS_STOP_TOKENS.has(tok)) continue;
    out.add(tok);
  }
  return out;
}

function countTokenOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let count = 0;
  for (const tok of a) {
    if (b.has(tok)) count++;
  }
  return count;
}

function shareSpecificTopic(a: MemoryRecord, b: MemoryRecord): boolean {
  const aTopics = new Set(a.topics.filter((t) => !GENERIC_TOPICS.has(t)));
  return b.topics.some((t) => !GENERIC_TOPICS.has(t) && aTopics.has(t));
}

function shareSourceProvenance(a: MemoryRecord, b: MemoryRecord): boolean {
  if (a.sourceMessageIds.length === 0 || b.sourceMessageIds.length === 0) return false;
  const aSet = new Set(a.sourceMessageIds);
  return b.sourceMessageIds.some((id) => aSet.has(id));
}

function memoryRecordToCandidate(mem: MemoryRecord): MemoryCandidate {
  return {
    tier: mem.tier,
    category: mem.category,
    content: mem.content,
    targetScopeKey: mem.scopeKey,
    targetScopeType: mem.scopeType,
    guildId: mem.guildId ?? undefined,
    channelId: mem.channelId ?? undefined,
    ownerUserId: mem.ownerUserId ?? undefined,
    relatedUserIds: mem.relatedUserIds,
    topics: mem.topics,
    sourceMessageIds: mem.sourceMessageIds,
    epistemicStatus: mem.epistemicStatus,
    factKey: mem.factKey ?? undefined,
    importance: mem.importance,
    confidence: mem.confidence,
    expiresAt: mem.expiresAt ?? undefined,
  };
}

/**
 * Verifies whether any newly added memory in the current Dreaming batch provides concrete
 * replacement evidence for `oldMem` (same factKey/family, P1 slot-supersede approval, shared
 * provenance, or explicit update semantics with topical/content overlap). Conservative: returns
 * null when ambiguous or when the candidate is older than `oldMem`, so unrelated or newer facts
 * are never invalidated.
 */
function findVerifiedReplacement(
  oldMem: MemoryRecord,
  candidates: readonly MemoryRecord[],
  isRepNotOlder: (oldMem: MemoryRecord, rep: MemoryRecord) => boolean = () => true,
): MemoryRecord | null {
  if (candidates.length === 0) return null;

  const eligible = candidates.filter(
    (c) =>
      c.id !== oldMem.id &&
      (c.epistemicStatus === 'confirmed' || c.epistemicStatus === 'explicit') &&
      isRepNotOlder(oldMem, c),
  );
  if (eligible.length === 0) return null;

  // 1. Exact factKey match (except protected stable birthday without correction)
  if (oldMem.factKey) {
    const exactKey = eligible.find((c) => {
      if (c.factKey !== oldMem.factKey) return false;
      const check = resolveSupersededMemoriesForCandidate(memoryRecordToCandidate(c), [oldMem]);
      return !check.blockOverwriteReason;
    });
    if (exactKey) return exactKey;
  }

  // 2. Shared P1 factSlots supersede authorization (handles fine-grained <-> legacy coarse keys,
  //    cross-polarity updates, abandoned-subject switches, and career transitions cleanly!)
  for (const rep of eligible) {
    if (!rep.factKey) continue;
    const slotRes = resolveSupersededMemoriesForCandidate(memoryRecordToCandidate(rep), [oldMem]);
    if (slotRes.supersededIds.includes(oldMem.id)) {
      return rep;
    }
  }

  const parsedOld = parseFactKey(oldMem.factKey);
  const oldFamilies = inferMemoryFactFamilies(oldMem);
  const oldTokens = extractSubstantiveTokens(oldMem.content);

  for (const rep of eligible) {
    const parsedRep = parseFactKey(rep.factKey);

    // If BOTH memories carry structured P1 FactKeys, enforce strict family & multi-value isolation:
    // adding a second coexisting food/game/allergy/pet/temp-location MUST NEVER invalidate another!
    if (parsedOld && parsedRep) {
      if (parsedOld.family !== parsedRep.family) continue;
      if (
        parsedOld.family === 'allergy' ||
        parsedOld.family === 'pet' ||
        parsedOld.family.startsWith('pref:')
      ) {
        // Multi-value family already evaluated by Step 2 above; if not approved there, do NOT invalidate!
        continue;
      }
      if (parsedOld.family === 'location' && (parsedRep.subtype === 'temp' || parsedRep.subtype === 'past')) {
        continue;
      }
      if (parsedOld.family === 'birthday') {
        continue;
      }
    }

    // Unparsed distinct explicit factKeys NEVER supersede each other
    if (oldMem.factKey && rep.factKey && !parsedOld && !parsedRep && oldMem.factKey !== rep.factKey) {
      continue;
    }

    const repFamilies = inferMemoryFactFamilies(rep);
    // Distinct known attribute families NEVER supersede each other
    if (oldFamilies.size > 0 && repFamilies.size > 0 && !hasSetIntersection(oldFamilies, repFamilies)) {
      continue;
    }

    // Verified evidence A: same inferred single-value attribute family when at least one side lacks structured factKey
    if (
      oldFamilies.size > 0 &&
      repFamilies.size > 0 &&
      hasSetIntersection(oldFamilies, repFamilies) &&
      !oldFamilies.has('allergy') &&
      !oldFamilies.has('pet') &&
      ![...oldFamilies].some((f) => f.startsWith('pref:'))
    ) {
      return rep;
    }

    // Verified evidence B: shared source message provenance (same utterance re-extracted/refined)
    if (shareSourceProvenance(oldMem, rep)) {
      return rep;
    }

    // Verified evidence C: explicit update semantics + topical or substantive entity overlap
    if (UPDATE_SEMANTIC_RE.test(rep.content)) {
      if (shareSpecificTopic(oldMem, rep)) return rep;
      const repTokens = extractSubstantiveTokens(rep.content);
      if (countTokenOverlap(oldTokens, repTokens) >= 2) return rep;
    }
  }

  return null;
}

/**
 * Conservative relatedness guard for Dreaming merges: prevents combining unrelated facts
 * (e.g. allergy + gaming preference, distinct multi-value preferences, or current + temp location)
 * even when owned by the same user.
 */
function areMemoriesMergeRelated(keep: MemoryRecord, target: MemoryRecord): boolean {
  if (keep.tier !== target.tier) return false;
  if (keep.factKey && target.factKey) {
    if (keep.factKey === target.factKey) return true;
    const pKeep = parseFactKey(keep.factKey);
    const pTarget = parseFactKey(target.factKey);
    if (pKeep && pTarget && pKeep.family === pTarget.family) {
      // Allow merging legacy coarse key with fine-grained key ONLY when subtype/stance are compatible
      if (pKeep.isLegacyCoarse || pTarget.isLegacyCoarse) {
        if (pKeep.family === 'location') {
          return (pKeep.subtype ?? 'current') === (pTarget.subtype ?? 'current');
        }
        if (pKeep.family === 'occupation') {
          return (pKeep.subtype ?? 'primary') === (pTarget.subtype ?? 'primary');
        }
        if (pKeep.family.startsWith('pref:')) {
          const keepTokens = extractSubstantiveTokens(keep.content);
          const targetTokens = extractSubstantiveTokens(target.content);
          return countTokenOverlap(keepTokens, targetTokens) >= 1;
        }
        return true;
      }
    }
    return false;
  }

  const keepFamilies = inferMemoryFactFamilies(keep);
  const targetFamilies = inferMemoryFactFamilies(target);
  if (keepFamilies.size > 0 && targetFamilies.size > 0) {
    return hasSetIntersection(keepFamilies, targetFamilies);
  }

  if (shareSourceProvenance(keep, target)) return true;
  if (keep.category === target.category && shareSpecificTopic(keep, target)) return true;

  const keepTokens = extractSubstantiveTokens(keep.content);
  const targetTokens = extractSubstantiveTokens(target.content);
  return countTokenOverlap(keepTokens, targetTokens) >= 2;
}
