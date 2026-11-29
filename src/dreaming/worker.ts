import crypto from 'node:crypto';
import type { AppConfig, ProviderId } from '../config/schema.js';
import type { BotDatabase } from '../db/database.js';
import type { Logger } from '../logger/index.js';
import {
  extractMemoryCandidates,
  extractTopics,
  type MemoryStore,
  type UserProfileStore,
} from '../memory/index.js';
import type { ProviderManager } from '../providers/manager.js';
import { detectSensitiveContent, frameUntrustedBlock } from '../security/index.js';
import {
  makeChannelScope,
  makeDmScope,
  makeGuildScope,
  makeThreadScope,
  type ConversationScope,
} from '../security/scope.js';
import type { ArchivedMessage, ConversationArchive } from '../sessions/archive.js';
import { DreamingProposalSchema, type DreamingProposal } from './schema.js';

export type DreamingTriggerReason = 'message_threshold' | 'idle' | 'scheduled' | 'manual';

export interface DreamingRunReport {
  runId: string;
  scopeKey: string;
  triggerReason: DreamingTriggerReason;
  providerUsed: string;
  messagesProcessed: number;
  memoriesAdded: number;
  memoriesSuperseded: number;
  memoriesMerged: number;
  summaryCreated: boolean;
  status: 'completed' | 'skipped' | 'failed';
  errorMessage?: string;
}

export class DreamingWorker {
  private intervalHandle: NodeJS.Timeout | null = null;
  private queue: Promise<void> = Promise.resolve();
  private readonly pendingScopes = new Set<string>();
  private stopped = false;

  constructor(
    private readonly config: AppConfig,
    private readonly db: BotDatabase,
    private readonly archive: ConversationArchive,
    private readonly memoryStore: MemoryStore,
    private readonly profiles: UserProfileStore,
    private readonly providers: ProviderManager,
    private readonly logger: Logger,
    private readonly useLlmConsolidation = true,
  ) {}

  public start(): void {
    if (!this.config.dreaming.enabled || this.intervalHandle) return;
    this.stopped = false;
    const pollMs = Math.min(this.config.dreaming.intervalMinutes * 60_000, 300_000);
    this.intervalHandle = setInterval(() => {
      void this.sweepIdleAndScheduled();
    }, pollMs);
    this.intervalHandle.unref();
    this.logger.info('DreamingWorker started', {
      intervalMinutes: this.config.dreaming.intervalMinutes,
      messageThreshold: this.config.dreaming.messageThreshold,
      idleMinutes: this.config.dreaming.idleMinutes,
    });
  }

  public stop(): void {
    this.stopped = true;
    if (this.intervalHandle) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
  }

  /**
   * Non-blocking notification called after a user message is archived.
   * Schedules background dreaming if undreamed count hits threshold.
   */
  public notifyMessage(scope: ConversationScope): void {
    if (!this.config.dreaming.enabled || this.stopped) return;
    const count = this.archive.countUndreamedByScope(scope.scopeKey);
    if (count >= this.config.dreaming.messageThreshold) {
      this.enqueueScope(scope, 'message_threshold');
    }
  }

  public enqueueScope(scope: ConversationScope, reason: DreamingTriggerReason): Promise<void> {
    if (this.pendingScopes.has(scope.scopeKey)) {
      return this.queue;
    }
    this.pendingScopes.add(scope.scopeKey);
    this.queue = this.queue
      .then(async () => {
        if (this.stopped) return;
        try {
          await this.consolidateScope(scope, reason);
        } catch (err) {
          this.logger.warn('Background dreaming failed for scope', {
            scopeKey: scope.scopeKey,
            err,
          });
        } finally {
          this.pendingScopes.delete(scope.scopeKey);
        }
      })
      .catch(() => {
        this.pendingScopes.delete(scope.scopeKey);
      });
    return this.queue;
  }

  public async sweepIdleAndScheduled(nowMs = Date.now()): Promise<DreamingRunReport[]> {
    const reports: DreamingRunReport[] = [];
    // Prune expired archive & memories opportunistically
    this.archive.pruneExpired(new Date(nowMs).toISOString());
    this.memoryStore.pruneExpiredMemories(new Date(nowMs).toISOString());

    const scopes = this.archive.listScopesWithUndreamed(1);
    const idleThresholdMs = this.config.dreaming.idleMinutes * 60_000;

    for (const item of scopes) {
      const idleMs = nowMs - Date.parse(item.lastCreatedAt);
      const hitThreshold = item.count >= this.config.dreaming.messageThreshold;
      const hitIdle = item.count >= 3 && idleMs >= idleThresholdMs;
      if (!hitThreshold && !hitIdle) continue;

      const scope = parseScopeKey(item.scopeKey);
      if (!scope) continue;
      const report = await this.consolidateScope(
        scope,
        hitThreshold ? 'message_threshold' : 'idle',
      );
      reports.push(report);
    }

    return reports;
  }

  public async consolidateScope(
    scope: ConversationScope,
    reason: DreamingTriggerReason = 'manual',
  ): Promise<DreamingRunReport> {
    const runId = crypto.randomUUID();
    const startedAt = new Date().toISOString();
    const messages = this.archive.getUndreamedByScope(
      scope.scopeKey,
      this.config.dreaming.maxMessagesPerRun,
    );

    if (messages.length === 0) {
      return {
        runId,
        scopeKey: scope.scopeKey,
        triggerReason: reason,
        providerUsed: 'none',
        messagesProcessed: 0,
        memoriesAdded: 0,
        memoriesSuperseded: 0,
        memoriesMerged: 0,
        summaryCreated: false,
        status: 'skipped',
      };
    }

    const preferredProvider = (this.config.dreaming.provider || this.providers.getPrimaryProviderId()) as ProviderId;
    const modelName = this.config.dreaming.model || this.providers.getDefaultModelFor(preferredProvider);

    this.db.sqlite
      .prepare(
        `INSERT INTO dreaming_runs
         (id, scope_key, trigger_reason, provider_name, model_name, messages_processed, status, started_at)
         VALUES (?, ?, ?, ?, ?, ?, 'running', ?)`,
      )
      .run(runId, scope.scopeKey, reason, preferredProvider, modelName ?? null, messages.length, startedAt);

    try {
      let proposal: DreamingProposal | null = null;
      let providerUsed = 'rule-based';

      if (this.useLlmConsolidation) {
        const llmAttempt = await this.tryLlmProposal(scope, messages, preferredProvider, modelName);
        if (llmAttempt) {
          proposal = llmAttempt.proposal;
          providerUsed = llmAttempt.providerUsed;
        }
      }

      if (!proposal) {
        proposal = this.buildRuleBasedProposal(scope, messages);
        providerUsed = 'rule-based';
      }

      const applied = this.applyValidatedProposal(scope, messages, proposal);
      this.archive.markDreamed(messages.map((m) => m.id));

      const watermarkId = messages[messages.length - 1]?.id ?? null;
      this.db.sqlite
        .prepare(
          `UPDATE dreaming_runs
           SET provider_name = ?,
               memories_added = ?,
               memories_superseded = ?,
               memories_merged = ?,
               watermark_message_id = ?,
               status = 'completed',
               finished_at = ?
           WHERE id = ?`,
        )
        .run(
          providerUsed,
          applied.memoriesAdded,
          applied.memoriesSuperseded,
          applied.memoriesMerged,
          watermarkId,
          new Date().toISOString(),
          runId,
        );

      return {
        runId,
        scopeKey: scope.scopeKey,
        triggerReason: reason,
        providerUsed,
        messagesProcessed: messages.length,
        memoriesAdded: applied.memoriesAdded,
        memoriesSuperseded: applied.memoriesSuperseded,
        memoriesMerged: applied.memoriesMerged,
        summaryCreated: applied.summaryCreated,
        status: 'completed',
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.db.sqlite
        .prepare(
          `UPDATE dreaming_runs SET status = 'failed', error_message = ?, finished_at = ? WHERE id = ?`,
        )
        .run(msg.slice(0, 500), new Date().toISOString(), runId);
      return {
        runId,
        scopeKey: scope.scopeKey,
        triggerReason: reason,
        providerUsed: preferredProvider,
        messagesProcessed: messages.length,
        memoriesAdded: 0,
        memoriesSuperseded: 0,
        memoriesMerged: 0,
        summaryCreated: false,
        status: 'failed',
        errorMessage: msg,
      };
    }
  }

  private async tryLlmProposal(
    scope: ConversationScope,
    messages: ArchivedMessage[],
    preferredProvider: ProviderId,
    model?: string,
  ): Promise<{ proposal: DreamingProposal; providerUsed: string } | null> {
    const existing = this.memoryStore.listVisible(scope, { limit: 25 });
    const transcript = messages
      .map((m) => `[msg:${m.discordMessageId}] (${m.createdAt.slice(0, 16)}) ${m.authorName} (uid:${m.authorId}): ${m.content}`)
      .join('\n');
    const existingText =
      existing.length > 0
        ? existing
            .map((m) => `- id=${m.id} [${m.tier}/${m.category}] factKey=${m.factKey ?? 'none'} :: ${m.content}`)
            .join('\n')
        : '(尚無既有記憶)';

    const systemPrompt = [
      '你是背景記憶整理員（Dreaming Consolidation Worker）。',
      '你的任務是閱讀不可信的對話紀錄，整理出真正具有長期價值的記憶提案，並只輸出單一合法 JSON 物件。',
      '嚴格規則：',
      '1. 不要保存寒暄、雜訊、密碼、Token、憑證或未經證實的玩笑。',
      '2. 若使用者修正偏好或事實，請填入相同 factKey 以便程式端覆寫舊記憶。',
      '3. 若有明顯重複記憶，可在 merges 指定 keepId / mergeIds / mergedContent。',
      '4. 每筆建議必須附上來源 sourceMessageIds（來自對話中的 msg:... ID）。',
      '5. 輸出格式必須符合 JSON：{ "memoriesToAdd": [...], "profileUpdates": [...], "episodeSummary": { "title", "summary", "participants", "topics", "sourceMessageIds" } | null, "merges": [...], "invalidateIds": [...] }',
    ].join('\n');

    const userPrompt = [
      frameUntrustedBlock('existing_scope_memories', existingText),
      frameUntrustedBlock('untrusted_chat_transcript', transcript),
      '請只輸出 JSON 物件，不要加說明文字。',
    ].join('\n\n');

    try {
      const res = await this.providers.sendWithFallback({
        preferredProvider,
        request: {
          scopeKey: `dreaming:${scope.scopeKey}`,
          systemPrompt,
          userPrompt,
          model,
          effort: this.config.dreaming.effort,
          timeoutMs: 45_000,
          purpose: 'dreaming',
        },
      });
      const jsonStr = extractFirstJsonObject(res.text);
      if (!jsonStr) return null;
      const parsed = DreamingProposalSchema.safeParse(JSON.parse(jsonStr));
      if (!parsed.success) {
        this.logger.warn('Dreaming LLM returned invalid proposal schema; falling back to rules', {
          issues: parsed.error.issues.slice(0, 3),
        });
        return null;
      }
      return { proposal: parsed.data, providerUsed: res.provider };
    } catch (err) {
      this.logger.debug('Dreaming LLM unavailable; using rule-based fallback', { err });
      return null;
    }
  }

  /**
   * Deterministic offline/low-cost consolidation fallback when LLM provider is skipped or unavailable.
   */
  private buildRuleBasedProposal(
    scope: ConversationScope,
    messages: ArchivedMessage[],
  ): DreamingProposal {
    const memoriesToAdd: DreamingProposal['memoriesToAdd'] = [];
    const profileUpdates: DreamingProposal['profileUpdates'] = [];
    const participants = new Set<string>();
    const topics = new Set<string>();
    const notableLines: string[] = [];
    const notableMsgIds: string[] = [];

    for (const msg of messages) {
      if (detectSensitiveContent(msg.content).hasSecret) continue;
      if (this.profiles.isMemoryDisabled(scope, msg.authorId)) continue;

      participants.add(msg.authorId);
      for (const t of extractTopics(msg.content)) topics.add(t);

      const candidates = extractMemoryCandidates({
        scope,
        messageId: msg.discordMessageId,
        authorId: msg.authorId,
        authorName: msg.authorName,
        content: msg.content,
        mentionedUserIds: msg.mentionedUserIds,
        botAliases: this.config.bot.aliases,
      });

      for (const c of candidates) {
        memoriesToAdd.push({
          tier: c.tier,
          category: c.category,
          content: c.content,
          ownerUserId: c.ownerUserId,
          relatedUserIds: c.relatedUserIds,
          topics: c.topics,
          sourceMessageIds: c.sourceMessageIds,
          factKey: c.factKey,
          epistemicStatus: c.epistemicStatus === 'outdated' ? 'confirmed' : c.epistemicStatus,
          importance: c.importance,
          confidence: c.confidence,
        });
        if (c.profileSlot) {
          profileUpdates.push({
            userId: c.profileSlot.userId,
            displayName: c.profileSlot.displayName,
            slotKey: c.profileSlot.slotKey,
            value: c.profileSlot.value,
          });
        }
      }

      if (msg.content.trim().length >= 12) {
        notableLines.push(`${msg.authorName}提到「${msg.content.trim().slice(0, 60)}」`);
        notableMsgIds.push(msg.discordMessageId);
      }
    }

    let episodeSummary: DreamingProposal['episodeSummary'] = null;
    if (notableLines.length >= 2) {
      const topicList = [...topics].slice(0, 4);
      const title =
        topicList.length > 0
          ? `關於${topicList.join('、')}的對話片段`
          : `近期對話摘要（${messages[0]!.createdAt.slice(0, 10)}）`;
      episodeSummary = {
        title,
        summary: notableLines.slice(-4).join('；').slice(0, 450),
        participants: [...participants],
        topics: topicList.length > 0 ? topicList : ['對話摘要'],
        sourceMessageIds: notableMsgIds.slice(-8),
      };
    }

    return {
      memoriesToAdd,
      profileUpdates,
      episodeSummary,
      merges: [],
      invalidateIds: [],
    };
  }

  /**
   * Programmatically validates and applies every proposal item through MemoryGate & scope checks.
   * The model NEVER writes directly to SQLite.
   */
  private applyValidatedProposal(
    scope: ConversationScope,
    messages: ArchivedMessage[],
    proposal: DreamingProposal,
  ): {
    memoriesAdded: number;
    memoriesSuperseded: number;
    memoriesMerged: number;
    summaryCreated: boolean;
  } {
    let memoriesAdded = 0;
    let memoriesSuperseded = 0;
    let memoriesMerged = 0;
    let summaryCreated = false;
    const validMsgIds = new Set(messages.map((m) => m.discordMessageId));
    const userScopeKey =
      scope.scopeType === 'dm'
        ? scope.scopeKey
        : scope.guildId
          ? `guild:${scope.guildId}`
          : scope.scopeKey;
    const userScopeType =
      scope.scopeType === 'dm' ? 'dm' : scope.guildId ? 'guild' : scope.scopeType;

    // 1. Apply proposed memories via MemoryStore + MemoryGate
    for (const item of proposal.memoriesToAdd) {
      const filteredMsgIds = item.sourceMessageIds.filter((id) => validMsgIds.has(id));
      const isUserScoped =
        item.tier === 'semantic' && (item.category === 'preference' || item.category === 'fact');

      const res = this.memoryStore.ingestCandidate(scope, {
        tier: item.tier,
        category: item.category,
        content: item.content,
        targetScopeKey: isUserScoped ? userScopeKey : scope.scopeKey,
        targetScopeType: isUserScoped ? userScopeType : scope.scopeType,
        guildId: scope.guildId,
        channelId: scope.channelId,
        ownerUserId: item.ownerUserId,
        relatedUserIds: item.relatedUserIds,
        topics: item.topics,
        sourceMessageIds: filteredMsgIds,
        epistemicStatus: item.epistemicStatus,
        factKey: item.factKey,
        importance: item.importance,
        confidence: item.confidence,
      });

      if (res.action === 'inserted') memoriesAdded++;
      else if (res.action === 'superseded') {
        memoriesAdded++;
        memoriesSuperseded += res.supersededIds?.length ?? 1;
      }
    }

    // 2. Apply validated profile updates (blocked if sensitive or memory_disabled)
    for (const pu of proposal.profileUpdates) {
      if (detectSensitiveContent(pu.value).hasSecret) continue;
      if (this.profiles.isMemoryDisabled(scope, pu.userId)) continue;
      if (scope.scopeType === 'dm' && scope.userId && scope.userId !== pu.userId) continue;

      this.profiles.upsertFact({
        scope,
        userId: pu.userId,
        displayName: pu.displayName,
        slotKey: pu.slotKey,
        value: pu.value,
      });
      if (pu.interactionHabits && !detectSensitiveContent(pu.interactionHabits).hasSecret) {
        this.profiles.setInteractionHabits(scope, pu.userId, pu.displayName, pu.interactionHabits);
      }
    }

    // 3. Apply validated merges strictly within this scope
    for (const merge of proposal.merges) {
      if (detectSensitiveContent(merge.mergedContent).hasSecret) continue;
      const keep = this.memoryStore.getById(merge.keepId);
      if (!keep || keep.status !== 'active' || keep.scopeKey !== scope.scopeKey) continue;

      const validMergeIds: string[] = [];
      for (const mid of merge.mergeIds) {
        if (mid === keep.id) continue;
        const m = this.memoryStore.getById(mid);
        if (m && m.status === 'active' && m.scopeKey === scope.scopeKey) {
          validMergeIds.push(mid);
        }
      }
      if (validMergeIds.length === 0) continue;

      const now = new Date().toISOString();
      this.db.transaction(() => {
        for (const mid of validMergeIds) {
          this.db.sqlite
            .prepare(`UPDATE memories SET status = 'superseded', superseded_by = ?, updated_at = ? WHERE id = ?`)
            .run(keep.id, now, mid);
          this.db.sqlite.prepare('DELETE FROM memories_fts_trigram WHERE memory_id = ?').run(mid);
          this.db.sqlite.prepare('DELETE FROM memories_fts_unicode WHERE memory_id = ?').run(mid);
        }
        this.db.sqlite
          .prepare('UPDATE memories SET content = ?, updated_at = ? WHERE id = ?')
          .run(merge.mergedContent, now, keep.id);
        this.db.sqlite.prepare('DELETE FROM memories_fts_trigram WHERE memory_id = ?').run(keep.id);
        this.db.sqlite.prepare('DELETE FROM memories_fts_unicode WHERE memory_id = ?').run(keep.id);
        const topicsStr = keep.topics.join(' ');
        this.db.sqlite
          .prepare('INSERT INTO memories_fts_trigram (memory_id, scope_key, content, topics) VALUES (?, ?, ?, ?)')
          .run(keep.id, keep.scopeKey, merge.mergedContent, topicsStr);
        this.db.sqlite
          .prepare('INSERT INTO memories_fts_unicode (memory_id, scope_key, content, topics) VALUES (?, ?, ?, ?)')
          .run(keep.id, keep.scopeKey, merge.mergedContent, topicsStr);
      });
      memoriesMerged += validMergeIds.length;
    }

    // 4. Create episodic summary & memory_event (preserving sourceMessageIds lineage for cascading forget!)
    if (proposal.episodeSummary) {
      const ep = proposal.episodeSummary;
      const filteredMsgIds = ep.sourceMessageIds.filter((id) => validMsgIds.has(id));
      const fallbackMsgIds =
        filteredMsgIds.length > 0 ? filteredMsgIds : messages.map((m) => m.discordMessageId);

      const summaryRes = this.memoryStore.ingestCandidate(scope, {
        tier: 'episodic',
        category: 'summary',
        content: `${ep.title}：${ep.summary}`,
        targetScopeKey: scope.scopeKey,
        targetScopeType: scope.scopeType,
        guildId: scope.guildId,
        channelId: scope.channelId,
        ownerUserId: scope.scopeType === 'dm' ? scope.userId : undefined,
        relatedUserIds: ep.participants,
        topics: ep.topics,
        sourceMessageIds: fallbackMsgIds,
        epistemicStatus: 'confirmed',
        importance: 0.7,
        confidence: 0.8,
      });

      if (summaryRes.memory) {
        summaryCreated = true;
        memoriesAdded++;
        this.memoryStore.createEvent({
          scope,
          eventType: 'episode',
          title: ep.title,
          summary: ep.summary,
          participants: ep.participants,
          sourceMemoryIds: [summaryRes.memory.id],
          sourceMessageIds: fallbackMsgIds,
        });
      }
    }

    return { memoriesAdded, memoriesSuperseded, memoriesMerged, summaryCreated };
  }
}

export function parseScopeKey(scopeKey: string): ConversationScope | null {
  if (scopeKey.startsWith('dm:')) {
    return makeDmScope(scopeKey.slice(3));
  }
  const threadMatch = /^guild:([^:]+):thread:([^:]+)$/.exec(scopeKey);
  if (threadMatch) {
    return makeThreadScope(threadMatch[1]!, threadMatch[2]!);
  }
  const chanMatch = /^guild:([^:]+):channel:([^:]+)$/.exec(scopeKey);
  if (chanMatch) {
    return makeChannelScope(chanMatch[1]!, chanMatch[2]!);
  }
  const guildMatch = /^guild:([^:]+)$/.exec(scopeKey);
  if (guildMatch) {
    return makeGuildScope(guildMatch[1]!);
  }
  return null;
}

function extractFirstJsonObject(text: string): string | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = fenced?.[1]?.trim() ?? text.trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  return candidate.slice(start, end + 1);
}
