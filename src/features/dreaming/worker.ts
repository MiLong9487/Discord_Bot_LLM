import crypto from 'node:crypto';
import type { AppConfig, ProviderId } from '../../shared/config/schema.js';
import type { BotDatabase } from '../../shared/db/database.js';
import type { AppLogger as Logger } from '../../shared/logging/index.js';
import {
  extractMemoryCandidates,
  extractTopics,
  resolveMemoryTargetScope,
  type MemoryRecord,
  type MemoryStore,
  type UserProfileStore,
} from '../memory/api.js';
import type { ProviderManager } from '../providers/api.js';
import {
  detectSensitiveContent,
  evaluateScopePolicy,
  frameUntrustedBlock,
  parseScopeKey,
  type ConversationScope,
} from '../../shared/security/index.js';
import type { ArchivedMessage, ConversationArchive } from '../sessions/api.js';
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
  private readonly activeScopes = new Set<string>();
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly inFlightRuns = new Set<Promise<unknown>>();
  private sweepRunning = false;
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
      void this.sweepIdleAndScheduled().catch((err) => {
        this.logger.warn('Dreaming scheduled sweep failed', { err });
      });
    }, pollMs);
    this.intervalHandle.unref();
    this.logger.info('DreamingWorker started', {
      intervalMinutes: this.config.dreaming.intervalMinutes,
      messageThreshold: this.config.dreaming.messageThreshold,
      idleMinutes: this.config.dreaming.idleMinutes,
    });
  }

  /**
   * Cancels any in-flight dreaming consolidation for a specific scope (or guild prefix).
   */
  public cancelScope(scopeKeyOrGuildPrefix: string, matchPrefix = false): void {
    for (const [key, controller] of this.activeControllers.entries()) {
      if (key === scopeKeyOrGuildPrefix || (matchPrefix && key.startsWith(scopeKeyOrGuildPrefix))) {
        controller.abort();
      }
    }
  }

  /**
   * Stops scheduling, aborts in-flight dreaming LLM calls, and waits for all active runs
   * to unwind cleanly so SQLite is never closed underneath a live consolidation.
   */
  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.intervalHandle) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
    for (const controller of this.activeControllers.values()) {
      controller.abort();
    }
    const pending = [...this.inFlightRuns];
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }
    await this.queue.catch(() => {});
  }

  /**
   * Non-blocking notification called after a user message is archived.
   * Schedules background dreaming if undreamed count hits threshold.
   */
  public notifyMessage(scope: ConversationScope): void {
    if (!this.config.dreaming.enabled || this.stopped) return;
    if (!evaluateScopePolicy(scope, this.config.discord, this.config.security).allowed) return;
    const count = this.archive.countUndreamedByScope(scope.scopeKey);
    if (count >= this.config.dreaming.messageThreshold) {
      void this.enqueueScope(scope, 'message_threshold');
    }
  }

  public enqueueScope(scope: ConversationScope, reason: DreamingTriggerReason): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (!evaluateScopePolicy(scope, this.config.discord, this.config.security).allowed) {
      return Promise.resolve();
    }
    if (this.pendingScopes.has(scope.scopeKey) || this.activeScopes.has(scope.scopeKey)) {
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
    if (this.stopped || this.sweepRunning) return [];
    this.sweepRunning = true;

    const run = (async (): Promise<DreamingRunReport[]> => {
      const reports: DreamingRunReport[] = [];
      // Prune expired archive & memories opportunistically
      this.archive.pruneExpired(new Date(nowMs).toISOString());
      this.memoryStore.pruneExpiredMemories(new Date(nowMs).toISOString());

      const scopes = this.archive.listScopesWithUndreamed(1);
      const idleThresholdMs = this.config.dreaming.idleMinutes * 60_000;

      for (const item of scopes) {
        if (this.stopped) break;
        const idleMs = nowMs - Date.parse(item.lastCreatedAt);
        const hitThreshold = item.count >= this.config.dreaming.messageThreshold;
        const hitIdle = item.count >= 3 && idleMs >= idleThresholdMs;
        if (!hitThreshold && !hitIdle) continue;

        const scope = parseScopeKey(item.scopeKey);
        if (!scope) continue;
        if (!evaluateScopePolicy(scope, this.config.discord, this.config.security).allowed) continue;
        if (this.activeScopes.has(scope.scopeKey)) continue;

        const report = await this.consolidateScope(
          scope,
          hitThreshold ? 'message_threshold' : 'idle',
        );
        reports.push(report);
      }

      return reports;
    })();

    this.inFlightRuns.add(run);
    try {
      return await run;
    } finally {
      this.inFlightRuns.delete(run);
      this.sweepRunning = false;
    }
  }

  public async consolidateScope(
    scope: ConversationScope,
    reason: DreamingTriggerReason = 'manual',
  ): Promise<DreamingRunReport> {
    const runId = crypto.randomUUID();
    const skippedReport = (): DreamingRunReport => ({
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
    });

    if (this.stopped) return skippedReport();
    if (!evaluateScopePolicy(scope, this.config.discord, this.config.security).allowed) {
      return skippedReport();
    }

    // Strict per-scope single-flight lock shared across notifyMessage, sweep, and manual triggers
    if (this.activeScopes.has(scope.scopeKey)) {
      return skippedReport();
    }
    this.activeScopes.add(scope.scopeKey);
    const controller = new AbortController();
    this.activeControllers.set(scope.scopeKey, controller);

    const exec = this.executeScopeConsolidation(runId, scope, reason, controller.signal);
    this.inFlightRuns.add(exec);
    try {
      return await exec;
    } finally {
      this.inFlightRuns.delete(exec);
      if (this.activeControllers.get(scope.scopeKey) === controller) {
        this.activeControllers.delete(scope.scopeKey);
      }
      this.activeScopes.delete(scope.scopeKey);
    }
  }

  private async executeScopeConsolidation(
    runId: string,
    scope: ConversationScope,
    reason: DreamingTriggerReason,
    signal: AbortSignal,
  ): Promise<DreamingRunReport> {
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
    const modelName = this.providers.getDreamingModelFor(preferredProvider);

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
        const llmAttempt = await this.tryLlmProposal(scope, messages, preferredProvider, modelName, signal);
        if (llmAttempt) {
          proposal = llmAttempt.proposal;
          providerUsed = llmAttempt.providerUsed;
        }
      }

      // Re-validate cancellation & shutdown AFTER slow external LLM inference (before touching SQLite!)
      if (signal.aborted || this.stopped) {
        this.markRunAborted(runId, 'cancelled_or_stopped');
        return {
          runId,
          scopeKey: scope.scopeKey,
          triggerReason: reason,
          providerUsed,
          messagesProcessed: 0,
          memoriesAdded: 0,
          memoriesSuperseded: 0,
          memoriesMerged: 0,
          summaryCreated: false,
          status: 'skipped',
          errorMessage: 'cancelled_or_stopped',
        };
      }

      // Re-verify that source messages were not deleted or forgotten while LLM was running
      const validLiveMessages = this.filterStillValidMessages(messages);
      if (validLiveMessages.length === 0) {
        this.markRunAborted(runId, 'source_messages_invalidated');
        return {
          runId,
          scopeKey: scope.scopeKey,
          triggerReason: reason,
          providerUsed,
          messagesProcessed: 0,
          memoriesAdded: 0,
          memoriesSuperseded: 0,
          memoriesMerged: 0,
          summaryCreated: false,
          status: 'skipped',
          errorMessage: 'source_messages_invalidated',
        };
      }

      // If any source message was forgotten mid-flight, discard stale LLM proposal and fall back to live valid messages
      if (validLiveMessages.length < messages.length) {
        proposal = this.buildRuleBasedProposal(scope, validLiveMessages);
        providerUsed = 'rule-based';
      }

      if (!proposal) {
        proposal = this.buildRuleBasedProposal(scope, validLiveMessages);
        providerUsed = 'rule-based';
      }

      // Atomic SQLite transaction: apply memories/profiles/events + mark messages dreamed + mark run completed
      const applied = this.db.transaction(() => {
        const res = this.applyValidatedProposal(scope, validLiveMessages, proposal!);
        this.archive.markDreamed(validLiveMessages.map((m) => m.id));
        const watermarkId = validLiveMessages[validLiveMessages.length - 1]?.id ?? null;
        this.db.sqlite
          .prepare(
            `UPDATE dreaming_runs
             SET provider_name = ?,
                 messages_processed = ?,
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
            validLiveMessages.length,
            res.memoriesAdded,
            res.memoriesSuperseded,
            res.memoriesMerged,
            watermarkId,
            new Date().toISOString(),
            runId,
          );
        return res;
      });

      return {
        runId,
        scopeKey: scope.scopeKey,
        triggerReason: reason,
        providerUsed,
        messagesProcessed: validLiveMessages.length,
        memoriesAdded: applied.memoriesAdded,
        memoriesSuperseded: applied.memoriesSuperseded,
        memoriesMerged: applied.memoriesMerged,
        summaryCreated: applied.summaryCreated,
        status: 'completed',
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.markRunAborted(runId, msg);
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

  private markRunAborted(runId: string, reason: string): void {
    try {
      this.db.sqlite
        .prepare(`UPDATE dreaming_runs SET status = 'failed', error_message = ?, finished_at = ? WHERE id = ?`)
        .run(reason.slice(0, 500), new Date().toISOString(), runId);
    } catch {
      // Ignore if DB already closed during shutdown
    }
  }

  private filterStillValidMessages(messages: ArchivedMessage[]): ArchivedMessage[] {
    if (messages.length === 0) return [];
    const ids = messages.map((m) => m.id);
    const ph = ids.map(() => '?').join(',');
    const liveRows = this.db.sqlite
      .prepare(
        `SELECT id FROM messages
         WHERE id IN (${ph}) AND deleted_at IS NULL AND dreamed_at IS NULL`,
      )
      .all(...ids) as Array<{ id: number }>;
    const liveSet = new Set(liveRows.map((r) => Number(r.id)));
    return messages.filter((m) => liveSet.has(m.id));
  }

  private async tryLlmProposal(
    scope: ConversationScope,
    messages: ArchivedMessage[],
    preferredProvider: ProviderId,
    model?: string,
    signal?: AbortSignal,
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
      '5. 輸出格式必須嚴格符合 JSON Schema：',
      '   { "memoriesToAdd": [{ "tier": "episodic"|"semantic"|"self", "category": "fact"|"preference"|"event"|"relationship"|"inside_joke"|"group_lore"|"commitment"|"summary"|"self_experience", "content": "記憶內容", "ownerUserId": "可選uid", "relatedUserIds": [], "topics": [], "sourceMessageIds": ["msgId"], "factKey": "可選key", "epistemicStatus": "confirmed"|"hearsay"|"speculation"|"joke", "importance": 0.65, "confidence": 0.75 }], "profileUpdates": [{ "userId": "uid", "displayName": "暱稱", "slotKey": "欄位名", "value": "內容" }], "episodeSummary": { "title": "標題", "summary": "摘要", "participants": [], "topics": [], "sourceMessageIds": ["msgId"] } | null, "merges": [], "invalidateIds": [] }',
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
          effort: this.providers.getDreamingEffortFor(preferredProvider),
          timeoutMs: 45_000,
          purpose: 'dreaming',
          allowWebSearch: false,
        },
        signal,
        onFallbackSwitch: (nextProvider) => ({
          providerSessionId: undefined,
          model: this.providers.getDreamingModelFor(nextProvider),
          effort: this.providers.getDreamingEffortFor(nextProvider),
        }),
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
          channelBound:
            scope.scopeType !== 'dm' &&
            (c.targetScopeType === 'channel' || c.targetScopeType === 'thread'),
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
    const batchAuthorIds = new Set(messages.map((m) => m.authorId));
    // All memories verified in this batch (inserted, superseded, or deduped) for accurate profile lineage
    const batchResolvedMemories: MemoryRecord[] = [];
    // Newly written memories only (inserted / superseded) as replacement evidence for invalidateByDreaming
    const addedByOwner = new Map<string, string[]>();

    // 1. Apply proposed memories via shared resolveMemoryTargetScope + MemoryStore + MemoryGate
    for (const item of proposal.memoriesToAdd) {
      if (scope.scopeType === 'dm' && scope.userId && item.ownerUserId && item.ownerUserId !== scope.userId) {
        continue;
      }
      const filteredMsgIds = item.sourceMessageIds.filter((id) => validMsgIds.has(id));
      const { targetScopeKey, targetScopeType } = resolveMemoryTargetScope(scope, {
        tier: item.tier,
        category: item.category,
        ownerUserId: item.ownerUserId,
        channelBound: item.channelBound,
      });

      const res = this.memoryStore.ingestCandidate(scope, {
        tier: item.tier,
        category: item.category,
        content: item.content,
        targetScopeKey,
        targetScopeType,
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

      if (
        res.memory &&
        (res.action === 'inserted' || res.action === 'superseded' || res.action === 'deduped')
      ) {
        batchResolvedMemories.push(res.memory);
      }

      if (res.memory && (res.action === 'inserted' || res.action === 'superseded')) {
        const ownerKey = res.memory.ownerUserId ?? '__unowned__';
        const list = addedByOwner.get(ownerKey) ?? [];
        list.push(res.memory.id);
        addedByOwner.set(ownerKey, list);
      }

      if (res.action === 'inserted') memoriesAdded++;
      else if (res.action === 'superseded') {
        memoriesAdded++;
        memoriesSuperseded += res.supersededIds?.length ?? 1;
      }
    }

    // 2. Apply validated profile updates (blocked if sensitive, memory_disabled, user not in batch,
    //    or lacking a verifiable sourceMemoryId in this batch — NEVER fall back to an arbitrary
    //    unrelated semantic memory, which would corrupt forget lineage!)
    for (const pu of proposal.profileUpdates) {
      if (!batchAuthorIds.has(pu.userId)) continue;
      if (detectSensitiveContent(pu.value).hasSecret) continue;
      if (this.profiles.isMemoryDisabled(scope, pu.userId)) continue;
      if (scope.scopeType === 'dm' && scope.userId && scope.userId !== pu.userId) continue;

      const valueLower = pu.value.trim().toLowerCase();
      const slotSuffix = `:${pu.slotKey.toLowerCase()}`;
      const matchedSource = batchResolvedMemories.find((m) => {
        if (m.ownerUserId !== pu.userId) return false;
        const fkLower = (m.factKey ?? '').toLowerCase();
        if (fkLower) {
          return fkLower.endsWith(slotSuffix);
        }
        return valueLower.length >= 2 && m.content.toLowerCase().includes(valueLower);
      });

      if (!matchedSource) {
        this.logger.debug('Conservatively deferring Dreaming profileUpdate without verifiable source memory', {
          scopeKey: scope.scopeKey,
          userId: pu.userId,
          slotKey: pu.slotKey,
        });
        continue;
      }

      this.profiles.upsertFact({
        scope,
        userId: pu.userId,
        displayName: pu.displayName,
        slotKey: pu.slotKey,
        value: pu.value,
        sourceMemoryId: matchedSource.id,
      });
      if (pu.interactionHabits && !detectSensitiveContent(pu.interactionHabits).hasSecret) {
        this.profiles.setInteractionHabits(scope, pu.userId, pu.displayName, pu.interactionHabits);
      }
    }

    // 3. Apply authorized merges via MemoryStore (Writable Scope != Readable Scope; same owner invariant)
    for (const merge of proposal.merges) {
      const merged = this.memoryStore.mergeByDreaming({
        originScope: scope,
        keepId: merge.keepId,
        mergeIds: merge.mergeIds,
        mergedContent: merge.mergedContent,
        batchAuthorIds,
      });
      memoriesMerged += merged.mergedCount;
    }

    // 4. Apply authorized contradiction invalidations (semantically superseded, never forget/redact)
    if (proposal.invalidateIds.length > 0) {
      const inv = this.memoryStore.invalidateByDreaming({
        originScope: scope,
        memoryIds: proposal.invalidateIds,
        batchAuthorIds,
        addedByOwner,
      });
      memoriesSuperseded += inv.invalidatedIds.length;
    }

    // 5. Create episodic summary & memory_event (preserving sourceMessageIds lineage for cascading forget!)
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

function extractFirstJsonObject(text: string): string | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = fenced?.[1]?.trim() ?? text.trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  return candidate.slice(start, end + 1);
}
