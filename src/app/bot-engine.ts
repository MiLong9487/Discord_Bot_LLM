import type { AppConfig, ProviderId, ReasoningEffort } from '../config/schema.js';
import type { BotDatabase } from '../db/database.js';
import type { Logger } from '../logger/index.js';
import {
  formatDiscordReply,
  formatRelativeTime,
  GroupChatterState,
  MessageCoalescer,
  ProactiveScheduler,
  ResponseDecisionEngine,
  type CoalescedBatch,
  type IncomingChatEvent,
} from '../chat/index.js';
import { DreamingWorker } from '../dreaming/index.js';
import {
  extractMemoryCandidates,
  MemoryRetriever,
  MemoryStore,
  UserProfileStore,
} from '../memory/index.js';
import { PersonaManager, type PersonaFileName } from '../persona/index.js';
import { ProviderError, ProviderManager, type AgentProvider } from '../providers/index.js';
import {
  isGlobalAdmin,
  isGuildOrGlobalAdmin,
  type CommandAuthContext,
} from '../security/index.js';
import type { ConversationScope } from '../security/scope.js';
import {
  ConversationArchive,
  SessionCoordinator,
  SessionStore,
} from '../sessions/index.js';

export interface OutboundReplyAdapter {
  startTyping?: () => () => void;
  sendBubble: (text: string, options: { replyToMessageId?: string }) => Promise<string | void>;
}

export interface IncomingMessageContext extends IncomingChatEvent {
  guildName?: string;
  channelName?: string;
  replyToMessageId?: string;
  replyToSummary?: string;
  adapter: OutboundReplyAdapter;
}

export interface BotEngineOptions {
  config: AppConfig;
  db: BotDatabase;
  logger: Logger;
  providers: AgentProvider[];
  now?: () => number;
  rng?: () => number;
  useLlmDreaming?: boolean;
  onProactiveAdapter?: (scope: ConversationScope) => OutboundReplyAdapter | null;
}

export class BotEngine {
  public readonly config: AppConfig;
  public readonly db: BotDatabase;
  public readonly logger: Logger;
  public readonly persona: PersonaManager;
  public readonly providerManager: ProviderManager;
  public readonly archive: ConversationArchive;
  public readonly sessions: SessionStore;
  public readonly coordinator: SessionCoordinator;
  public readonly profiles: UserProfileStore;
  public readonly memoryStore: MemoryStore;
  public readonly retriever: MemoryRetriever;
  public readonly dreaming: DreamingWorker;
  public readonly chatter: GroupChatterState;
  public readonly decisionEngine: ResponseDecisionEngine;
  public readonly coalescer: MessageCoalescer;
  public readonly proactive: ProactiveScheduler;

  private readonly now: () => number;
  private readonly scopeAdapters = new Map<string, OutboundReplyAdapter>();
  private readonly scopeMeta = new Map<string, { guildName?: string; channelName?: string }>();
  private readonly startedAtMs: number;

  constructor(options: BotEngineOptions) {
    this.config = options.config;
    this.db = options.db;
    this.logger = options.logger;
    this.now = options.now ?? (() => Date.now());
    this.startedAtMs = this.now();

    this.db.migrate();
    this.persona = new PersonaManager(this.config.paths.personaDir, this.logger.child({ mod: 'persona' }));
    this.providerManager = new ProviderManager(
      this.config,
      this.db,
      this.logger.child({ mod: 'providers' }),
      this.now,
    );
    for (const p of options.providers) {
      this.providerManager.register(p);
    }

    this.archive = new ConversationArchive(this.db, this.config.memory.archiveRetentionDays);
    this.sessions = new SessionStore(this.db);
    this.coordinator = new SessionCoordinator(this.config.security.maxConcurrentTurns);
    this.profiles = new UserProfileStore(this.db);
    this.memoryStore = new MemoryStore(
      this.db,
      this.profiles,
      this.archive,
      this.logger.child({ mod: 'memory' }),
    );
    this.retriever = new MemoryRetriever(this.db, this.memoryStore, this.profiles, {
      topK: this.config.memory.recallTopK,
      budgetChars: this.config.memory.contextBudgetChars,
      minRelevanceScore: this.config.memory.minRelevanceScore,
      enableDeltaLedger: this.config.memory.enableDeltaLedger,
    });

    this.dreaming = new DreamingWorker(
      this.config,
      this.db,
      this.archive,
      this.memoryStore,
      this.profiles,
      this.providerManager,
      this.logger.child({ mod: 'dreaming' }),
      options.useLlmDreaming ?? true,
    );

    this.chatter = new GroupChatterState({
      hotChatWindowMs: this.config.groupChat.hotChatWindowMs,
      hotChatMinMessages: this.config.groupChat.hotChatMinMessages,
      hotChatMinSpeakers: this.config.groupChat.hotChatMinSpeakers,
      followUpWindowMs: this.config.groupChat.followUpWindowMs,
      followUpMaxTurns: this.config.groupChat.followUpMaxTurns,
    });

    const fastModelGate = this.config.groupChat.enableModelDecisionGate
      ? async (input: {
          scope: ConversationScope;
          authorName: string;
          content: string;
          activeTopic?: string;
        }): Promise<boolean> => {
          const gateProvider = (this.config.groupChat.decisionGateProvider ||
            this.providerManager.getPrimaryProviderId()) as ProviderId;
          try {
            const res = await this.providerManager.sendWithFallback({
              preferredProvider: gateProvider,
              request: {
                scopeKey: `gate:${input.scope.scopeKey}`,
                systemPrompt:
                  '你是群聊插話判斷器。只需回答 YES 或 NO：若群友的這句話適合 AI 群友自然簡短接一句，回答 YES；否則回答 NO。',
                userPrompt: `話題：${input.activeTopic ?? '無'}\n${input.authorName}: ${input.content}`,
                model: this.config.groupChat.decisionGateModel || undefined,
                effort: 'low',
                timeoutMs: 12_000,
                purpose: 'decision_gate',
              },
            });
            return /^\s*YES\b/i.test(res.text);
          } catch {
            return false;
          }
        }
      : undefined;

    this.decisionEngine = new ResponseDecisionEngine(
      this.config,
      this.chatter,
      options.rng ?? (() => Math.random()),
      fastModelGate,
    );

    this.coalescer = new MessageCoalescer(
      {
        coalesceWindowMs: this.config.groupChat.coalesceWindowMs,
        coalesceMaxWaitMs: this.config.groupChat.coalesceMaxWaitMs,
        hotChatBatchScale: this.config.groupChat.hotChatBatchScale,
      },
      (scopeKey) => this.coordinator.isBusy(scopeKey),
      (scopeKey, nowMs) => this.chatter.isHot(scopeKey, nowMs),
      async (batch) => {
        const adapter = this.scopeAdapters.get(batch.scope.scopeKey);
        if (!adapter) return;
        await this.executeBatchTurn(batch, adapter);
      },
    );

    this.proactive = new ProactiveScheduler(
      this.config,
      this.db,
      this.chatter,
      (scopeKey) => this.coordinator.isBusy(scopeKey),
      async (scope) => {
        const adapter =
          options.onProactiveAdapter?.(scope) ?? this.scopeAdapters.get(scope.scopeKey) ?? null;
        if (!adapter) return;
        await this.executeProactiveTurn(scope, adapter);
      },
      this.logger.child({ mod: 'proactive' }),
      options.rng ?? (() => Math.random()),
    );
  }

  public async start(): Promise<void> {
    await this.providerManager.initAll();
    this.dreaming.start();
    this.proactive.start();
  }

  public async stop(): Promise<void> {
    this.proactive.stop();
    this.dreaming.stop();
    this.coalescer.clearAll();
    this.coordinator.cancelAll();
    await this.providerManager.disposeAll();
  }

  /**
   * Main inbound Discord message entry point.
   * Returns decision metadata for observability & deterministic testing.
   */
  public async handleIncomingMessage(
    ctx: IncomingMessageContext,
  ): Promise<{ accepted: boolean; action: 'reply' | 'wait' | 'silent'; reason: string }> {
    if (ctx.authorIsBot) {
      return { accepted: false, action: 'silent', reason: 'author_is_bot' };
    }

    if (!this.coordinator.isNewMessage(ctx.messageId)) {
      return { accepted: false, action: 'silent', reason: 'duplicate_message' };
    }

    const content = ctx.content.slice(0, this.config.security.maxMessageChars);
    this.scopeAdapters.set(ctx.scope.scopeKey, ctx.adapter);
    this.scopeMeta.set(ctx.scope.scopeKey, {
      guildName: ctx.guildName,
      channelName: ctx.channelName,
    });

    // 1. Always archive user message (respecting retention) & touch scoped user profile
    const createdAtIso = new Date(ctx.nowMs).toISOString();
    this.archive.append({
      discordMessageId: ctx.messageId,
      scope: ctx.scope,
      authorId: ctx.authorId,
      authorName: ctx.authorName,
      role: 'user',
      content,
      replyToMessageId: ctx.replyToMessageId,
      mentionedUserIds: ctx.mentionedUserIds,
      wasAddressed: ctx.mentionsBot || ctx.repliesToBot || ctx.scope.scopeType === 'dm',
      createdAt: createdAtIso,
    });
    this.profiles.touchUser(ctx.scope, ctx.authorId, ctx.authorName);

    // 2. Zero-token online candidate extraction (explicit remember / preference correction / profile facts)
    const candidates = extractMemoryCandidates({
      scope: ctx.scope,
      messageId: ctx.messageId,
      authorId: ctx.authorId,
      authorName: ctx.authorName,
      content,
      mentionedUserIds: ctx.mentionedUserIds,
      botAliases: this.config.bot.aliases,
    });
    for (const c of candidates) {
      this.memoryStore.ingestCandidate(ctx.scope, c);
    }

    // 3. Notify background Dreaming worker (strictly non-blocking)
    this.dreaming.notifyMessage(ctx.scope);

    // 4. Record in group chatter three-ledger state
    const seqState = this.chatter.recordUserMessage(ctx.scope.scopeKey, {
      userId: ctx.authorId,
      displayName: ctx.authorName,
      content,
      nowMs: ctx.nowMs,
    });

    // 5. Run low-cost Response Decision Engine
    const decision = await this.decisionEngine.decide({
      ...ctx,
      content,
    });

    if (decision.action === 'silent') {
      return { accepted: true, action: 'silent', reason: decision.reason };
    }

    const intent = decision.intent ?? 'addressed';
    const queued = {
      messageId: ctx.messageId,
      authorId: ctx.authorId,
      authorName: ctx.authorName,
      content,
      atMs: ctx.nowMs,
      anchorSeq: seqState.anchorSeq,
      replyToSummary: ctx.replyToSummary,
      intent,
    };

    if (this.config.groupChat.coalesceWindowMs === 0 && decision.action === 'reply') {
      // Immediate synchronous execution path (great for zero-latency DM/tests)
      await this.executeBatchTurn(
        {
          scope: ctx.scope,
          messages: [queued],
          intent,
          primaryMessageId: queued.messageId,
          primaryAuthorId: queued.authorId,
          primaryAnchorSeq: queued.anchorSeq,
          foldedCount: 0,
        },
        ctx.adapter,
      );
    } else {
      this.coalescer.enqueue(ctx.scope, queued, decision.waitMs);
    }

    return { accepted: true, action: decision.action, reason: decision.reason };
  }

  public async executeBatchTurn(
    batch: CoalescedBatch,
    adapter: OutboundReplyAdapter,
  ): Promise<{ sentBubbles: string[]; provider?: ProviderId; silent?: boolean }> {
    const result = await this.coordinator.runExclusive(batch.scope.scopeKey, async (signal) => {
      const stopTyping = adapter.startTyping?.();
      try {
        const defaultProvider = this.providerManager.getPrimaryProviderId();
        const session = this.sessions.getOrCreate(batch.scope, {
          provider: defaultProvider,
          model: this.providerManager.getDefaultModelFor(defaultProvider),
          effort: this.providerManager.getDefaultEffortFor(defaultProvider),
        });

        const participantIds = Array.from(new Set(batch.messages.map((m) => m.authorId)));
        const queryText = batch.messages.map((m) => m.content).join('\n');
        const ledger = this.chatter.getOrCreate(batch.scope.scopeKey);
        const recent = this.archive.getRecentByScope(
          batch.scope.scopeKey,
          this.config.memory.workingWindowSize,
        );
        const batchMsgIds = new Set(batch.messages.map((m) => m.messageId));
        const recentAmbient = recent
          .filter((m) => !batchMsgIds.has(m.discordMessageId))
          .slice(-8);

        // Retrieve scoped memories (strictly pre-filtered by scope in SQL!)
        // When session needs handoff (e.g. after /reset or provider switch), send full baseline (useDeltaLedger=false).
        const recalled = this.retriever.retrieve({
          scope: batch.scope,
          queryText,
          participantUserIds: participantIds,
          activeTopics: ledger.activeTopic ? [ledger.activeTopic] : [],
          excludeMessageIds: recentAmbient.map((m) => m.discordMessageId),
          sessionGeneration: session.generation,
          useDeltaLedger: !session.needsHandoff && this.config.memory.enableDeltaLedger,
          nowMs: this.now(),
        });

        const profiles = this.profiles.getProfilesForUsers(batch.scope, participantIds);
        const handoffSummary = session.needsHandoff
          ? session.handoffSummary || this.buildHandoffSummary(batch.scope)
          : undefined;

        const meta = this.scopeMeta.get(batch.scope.scopeKey);
        const nowMs = this.now();
        const systemPrompt = this.persona.buildSystemPrompt();
        const buildUserPrompt = (extraHandoff?: string): string =>
          this.persona.buildTurnUserPrompt({
            scope: batch.scope,
            nowIso: new Date(nowMs).toISOString(),
            timezone: this.config.bot.timezone,
            guildName: meta?.guildName,
            channelName: meta?.channelName,
            activeTopic: ledger.activeTopic,
            intent: batch.intent,
            participants: profiles.map((p) => ({
              userId: p.userId,
              displayName: p.displayName,
              summary: p.summary,
            })),
            recalledMemories: recalled.map((r) => ({
              id: r.memory.id,
              tier: r.memory.tier,
              category: r.memory.category,
              content: r.memory.content,
              epistemicStatus: r.memory.epistemicStatus,
              updatedAt: r.memory.updatedAt,
            })),
            handoffSummary: extraHandoff ?? handoffSummary,
            recentContextLines: recentAmbient.map(
              (m) => `${m.authorName}: ${m.content.slice(0, 200)}`,
            ),
            incomingMessages: batch.messages.map((m) => ({
              messageId: m.messageId,
              authorName: m.authorName,
              authorId: m.authorId,
              content: m.content,
              relativeTime:
                batch.intent === 'backlog' ? formatRelativeTime(nowMs - m.atMs) : undefined,
              replyToSummary: m.replyToSummary,
            })),
          });

        const sendRes = await this.providerManager.sendWithFallback({
          preferredProvider: session.activeProvider,
          request: {
            scopeKey: batch.scope.scopeKey,
            providerSessionId: session.providerSessionId ?? undefined,
            systemPrompt,
            userPrompt: buildUserPrompt(),
            model: session.model ?? this.providerManager.getDefaultModelFor(session.activeProvider),
            effort: session.effort ?? this.providerManager.getDefaultEffortFor(session.activeProvider),
            purpose: 'chat',
          },
          signal,
          onFallbackSwitch: (nextProvider) => ({
            providerSessionId: undefined,
            model: this.providerManager.getDefaultModelFor(nextProvider),
            effort: this.providerManager.getDefaultEffortFor(nextProvider),
            userPrompt: buildUserPrompt(this.buildHandoffSummary(batch.scope)),
          }),
        });

        // Persist updated session state
        this.sessions.updateAfterTurn({
          scopeKey: batch.scope.scopeKey,
          activeProvider: sendRes.provider,
          providerSessionId: sendRes.providerSessionId,
          model: sendRes.model,
        });

        const formatted = formatDiscordReply(sendRes.text, {
          maxBubbles: this.config.groupChat.maxBubblesPerReply,
          previousReply: ledger.lastBotReplyText,
          targetUserId: batch.primaryAuthorId,
          nowMs: this.now(),
        });

        if (formatted.silent) {
          this.logger.debug('Reply suppressed by formatter', {
            scopeKey: batch.scope.scopeKey,
            reason: formatted.reason,
          });
          return { sentBubbles: [], provider: sendRes.provider, silent: true };
        }

        const shouldQuote =
          batch.intent === 'addressed' &&
          this.chatter.shouldQuoteTarget(batch.scope.scopeKey, batch.primaryAnchorSeq);

        const sentBubbles: string[] = [];
        for (let i = 0; i < formatted.bubbles.length; i++) {
          if (signal.aborted) break;
          const bubble = formatted.bubbles[i]!;
          const sentId = await adapter.sendBubble(bubble, {
            replyToMessageId: i === 0 && shouldQuote ? batch.primaryMessageId : undefined,
          });
          sentBubbles.push(bubble);

          // Archive assistant message
          this.archive.append({
            discordMessageId:
              typeof sentId === 'string' && sentId.length > 0
                ? sentId
                : `bot-${batch.primaryMessageId}-${i}-${this.now()}`,
            scope: batch.scope,
            authorId: 'bot',
            authorName: this.config.bot.name,
            role: 'assistant',
            content: bubble,
            replyToMessageId: i === 0 ? batch.primaryMessageId : undefined,
            createdAt: new Date(this.now()).toISOString(),
          });

          if (i < formatted.bubbles.length - 1 && this.config.groupChat.bubbleDelayMs > 0) {
            await sleep(this.config.groupChat.bubbleDelayMs);
          }
        }

        if (sentBubbles.length > 0) {
          this.chatter.recordBotReply(batch.scope.scopeKey, {
            replyText: formatted.rawClean,
            targetUserId: batch.primaryAuthorId,
            intent: batch.intent,
            nowMs: this.now(),
          });
        }

        return { sentBubbles, provider: sendRes.provider, silent: false };
      } catch (err) {
        if (err instanceof ProviderError && err.code === 'CANCELLED') {
          this.logger.info('Turn cancelled by user', { scopeKey: batch.scope.scopeKey });
          return { sentBubbles: [], silent: true };
        }
        this.logger.error('Turn execution failed', { scopeKey: batch.scope.scopeKey, err });
        // Only apologize on direct/addressed turns; stay quiet on implicit interjections!
        if (batch.intent === 'direct' || batch.intent === 'addressed') {
          await adapter.sendBubble('剛剛腦袋突然斷線了一下，晚點再試或請管理員看一下 `/status` 狀態。', {
            replyToMessageId: batch.primaryMessageId,
          });
        }
        return { sentBubbles: [], silent: true };
      } finally {
        stopTyping?.();
      }
    });

    // Flush any messages that arrived while this scope was busy
    this.coalescer.flushIfHeld(batch.scope.scopeKey);
    return result;
  }

  public async executeProactiveTurn(
    scope: ConversationScope,
    adapter: OutboundReplyAdapter,
  ): Promise<boolean> {
    if (this.coordinator.isBusy(scope.scopeKey)) return false;

    const sent = await this.coordinator.runExclusive(scope.scopeKey, async (signal) => {
      const defaultProvider = this.providerManager.getPrimaryProviderId();
      const session = this.sessions.getOrCreate(scope, {
        provider: defaultProvider,
        model: this.providerManager.getDefaultModelFor(defaultProvider),
        effort: this.providerManager.getDefaultEffortFor(defaultProvider),
      });
      const recent = this.archive.getRecentByScope(scope.scopeKey, 10);
      if (recent.length === 0) return false;

      const ledger = this.chatter.getOrCreate(scope.scopeKey);
      const queryText = recent.map((m) => m.content).join('\n');
      const recalled = this.retriever.retrieve({
        scope,
        queryText,
        activeTopics: ledger.activeTopic ? [ledger.activeTopic] : [],
        topK: 4,
        useDeltaLedger: false,
        nowMs: this.now(),
      });

      const meta = this.scopeMeta.get(scope.scopeKey);
      const userPrompt = this.persona.buildTurnUserPrompt({
        scope,
        nowIso: new Date(this.now()).toISOString(),
        timezone: this.config.bot.timezone,
        guildName: meta?.guildName,
        channelName: meta?.channelName,
        activeTopic: ledger.activeTopic,
        intent: 'proactive',
        recalledMemories: recalled.map((r) => ({
          id: r.memory.id,
          tier: r.memory.tier,
          category: r.memory.category,
          content: r.memory.content,
          epistemicStatus: r.memory.epistemicStatus,
          updatedAt: r.memory.updatedAt,
        })),
        recentContextLines: recent.map((m) => `${m.authorName}: ${m.content.slice(0, 160)}`),
        incomingMessages: [
          {
            messageId: 'proactive',
            authorName: '系統提示',
            authorId: 'system',
            content: '頻道安靜了一段時間，可視氣氛輕鬆接續先前的話題，若不適合則回覆 [SILENT]。',
          },
        ],
      });

      const res = await this.providerManager.sendWithFallback({
        preferredProvider: session.activeProvider,
        request: {
          scopeKey: scope.scopeKey,
          providerSessionId: session.providerSessionId ?? undefined,
          systemPrompt: this.persona.buildSystemPrompt(),
          userPrompt,
          model: session.model ?? this.providerManager.getDefaultModelFor(session.activeProvider),
          effort: session.effort ?? this.providerManager.getDefaultEffortFor(session.activeProvider),
          purpose: 'chat',
        },
        signal,
      });

      this.sessions.updateAfterTurn({
        scopeKey: scope.scopeKey,
        activeProvider: res.provider,
        providerSessionId: res.providerSessionId,
        model: res.model,
      });

      const formatted = formatDiscordReply(res.text, { maxBubbles: 2 });
      if (formatted.silent || formatted.bubbles.length === 0) return false;

      for (const bubble of formatted.bubbles) {
        await adapter.sendBubble(bubble, {});
      }
      this.chatter.recordBotReply(scope.scopeKey, {
        replyText: formatted.rawClean,
        intent: 'proactive',
        nowMs: this.now(),
      });
      return true;
    });

    return sent;
  }

  public buildHandoffSummary(scope: ConversationScope): string {
    const recent = this.archive.getRecentByScope(scope.scopeKey, 8);
    if (recent.length === 0) return '';
    return recent
      .map((m) => `[${m.createdAt.slice(11, 16)}] ${m.authorName}: ${m.content.slice(0, 180)}`)
      .join('\n')
      .slice(0, 2400);
  }

  // ==================== Command Handlers (with RBAC) ====================

  public cmdProvider(
    auth: CommandAuthContext,
    scope: ConversationScope,
    targetProvider?: ProviderId,
    globalSwitch = false,
  ): { ok: boolean; message: string } {
    if (!targetProvider) {
      const states = this.providerManager.getStatusSnapshot();
      const session = this.sessions.get(scope.scopeKey);
      const lines = [
        `全域主 Provider：\`${this.providerManager.getPrimaryProviderId()}\``,
        `本頻道 Provider：\`${session?.activeProvider ?? this.providerManager.getPrimaryProviderId()}\`（模型：\`${session?.model ?? 'default'}\`）`,
        '',
        ...states.map((s) => {
          const badge = !s.availability.available
            ? '❌ 不可用'
            : s.cooldownUntilMs > this.now()
              ? `⏳ 冷卻中 (${s.cooldownReason})`
              : '✅ 就緒';
          return `- **${s.displayName}** (\`${s.id}\`): ${badge}${s.availability.version ? ` v${s.availability.version}` : ''}`;
        }),
      ];
      return { ok: true, message: lines.join('\n') };
    }

    if (globalSwitch ? !isGlobalAdmin(auth) : !isGuildOrGlobalAdmin(auth)) {
      return { ok: false, message: '權限不足：需要管理員權限才能切換 Provider。' };
    }

    if (!this.providerManager.get(targetProvider)) {
      return { ok: false, message: `找不到 Provider：\`${targetProvider}\`。` };
    }

    if (globalSwitch) {
      this.providerManager.setPrimaryProvider(targetProvider);
    }

    const handoff = this.buildHandoffSummary(scope);
    this.sessions.switchProvider(scope, targetProvider, {
      model: this.providerManager.getDefaultModelFor(targetProvider),
      effort: this.providerManager.getDefaultEffortFor(targetProvider),
      handoffSummary: handoff,
    });
    this.retriever.ledger.clearScope(scope.scopeKey);
    this.db.recordAudit({
      actorUserId: auth.userId,
      action: 'provider_switch',
      scopeKey: scope.scopeKey,
      details: { targetProvider, globalSwitch },
    });

    return {
      ok: true,
      message: `已切換至 \`${targetProvider}\`${globalSwitch ? '（全域預設）' : '（本對話範圍）'}，長期記憶與人格已無縫保留。`,
    };
  }

  public async cmdModel(
    auth: CommandAuthContext,
    scope: ConversationScope,
    model?: string,
    effort?: ReasoningEffort,
  ): Promise<{ ok: boolean; message: string }> {
    const currentProvider =
      this.sessions.get(scope.scopeKey)?.activeProvider ??
      this.providerManager.getPrimaryProviderId();

    if (!model && !effort) {
      const models = await this.providerManager.listModels(currentProvider);
      const session = this.sessions.get(scope.scopeKey);
      const list = models.slice(0, 15).map((m) => `- \`${m.id}\` — ${m.label}`).join('\n');
      return {
        ok: true,
        message: `目前 Provider：\`${currentProvider}\` | 模型：\`${session?.model ?? 'default'}\` | 推理強度：\`${session?.effort ?? 'medium'}\`\n可用模型：\n${list}`,
      };
    }

    if (!isGuildOrGlobalAdmin(auth)) {
      return { ok: false, message: '權限不足：需要管理員權限才能變更模型或推理強度。' };
    }

    this.sessions.setModelAndEffort(scope, currentProvider, model, effort);
    this.db.recordAudit({
      actorUserId: auth.userId,
      action: 'model_update',
      scopeKey: scope.scopeKey,
      details: { model, effort },
    });
    return {
      ok: true,
      message: `已更新本對話設定：模型=\`${model ?? '維持不變'}\`，推理強度=\`${effort ?? '維持不變'}\`。`,
    };
  }

  public cmdReset(scope: ConversationScope, actorUserId: string): { ok: boolean; message: string } {
    this.coordinator.cancelScope(scope.scopeKey);
    this.coalescer.clearScope(scope.scopeKey);
    const updated = this.sessions.resetSession(
      scope,
      this.providerManager.getPrimaryProviderId(),
    );
    this.retriever.ledger.clearScope(scope.scopeKey);
    this.chatter.clearScope(scope.scopeKey);
    this.db.recordAudit({
      actorUserId,
      action: 'session_reset',
      scopeKey: scope.scopeKey,
      details: { generation: updated.generation },
    });
    return {
      ok: true,
      message: `已重建目前對話 Session（第 ${updated.generation} 代），人格設定與所有長期記憶皆完整保留。`,
    };
  }

  public cmdStop(scope: ConversationScope): { ok: boolean; message: string } {
    const cancelled = this.coordinator.cancelScope(scope.scopeKey);
    return {
      ok: true,
      message: cancelled ? '已停止目前的回覆生成。' : '目前沒有正在執行中的生成任務。',
    };
  }

  public cmdStatus(scope: ConversationScope): { ok: boolean; message: string } {
    const uptimeSec = Math.floor((this.now() - this.startedAtMs) / 1000);
    const session = this.sessions.get(scope.scopeKey);
    const visibleMemories = this.memoryStore.listVisible(scope, { limit: 500 });
    const undreamed = this.archive.countUndreamedByScope(scope.scopeKey);
    const providers = this.providerManager.getStatusSnapshot();

    const lines = [
      `**系統狀態**（已運行 ${uptimeSec}s）`,
      `- 主 Provider：\`${this.providerManager.getPrimaryProviderId()}\`（Fallback：\`${this.config.providers.fallbackOrder.join(' -> ')}\`）`,
      `- 本 Scope：\`${scope.scopeKey}\` | Session 世代：${session?.generation ?? 0} | 回合數：${session?.turnCount ?? 0}`,
      `- 可見長期記憶：${visibleMemories.length} 筆 | 待背景整理訊息：${undreamed} 條`,
      `- SQLite FTS5：${this.db.checkFts5() ? '✅ 啟用（trigram + unicode61）' : '❌ 異常'}`,
      `- Provider 健康：${providers.map((p) => `${p.id}:${p.availability.available ? (p.cooldownUntilMs > this.now() ? 'cooldown' : 'ok') : 'down'}`).join(', ')}`,
    ];
    return { ok: true, message: lines.join('\n') };
  }

  public cmdMemoryShow(scope: ConversationScope, limit = 15): { ok: boolean; message: string } {
    const items = this.memoryStore.listVisible(scope, { limit });
    if (items.length === 0) {
      return { ok: true, message: '目前此範圍內還沒有可供檢視的長期記憶。' };
    }
    const lines = items.map(
      (m) => `- \`${m.id.slice(0, 8)}\` [${m.tier}/${m.category}] (${m.updatedAt.slice(0, 10)}) ${m.content}`,
    );
    return { ok: true, message: `**本範圍可見記憶（共 ${items.length} 筆）**\n${lines.join('\n')}` };
  }

  public cmdMemoryAdd(
    scope: ConversationScope,
    userId: string,
    userName: string,
    content: string,
  ): { ok: boolean; message: string } {
    const res = this.memoryStore.addExplicitMemory({
      scope,
      actorUserId: userId,
      actorName: userName,
      content,
    });
    if (res.action === 'rejected') {
      return { ok: false, message: `無法寫入記憶（原因：\`${res.reason}\`）。請勿存入密碼、Token 或敏感憑證。` };
    }
    return {
      ok: true,
      message: `已記住（ID：\`${res.memory?.id.slice(0, 8)}\`，動作：${res.action}）：${res.memory?.content}`,
    };
  }

  public cmdMemoryForget(
    auth: CommandAuthContext,
    scope: ConversationScope,
    target: string,
  ): { ok: boolean; message: string } {
    const isAdmin = isGuildOrGlobalAdmin(auth);
    // Support either full UUID, 8-char UUID prefix, or keyword
    const visible = this.memoryStore.listVisible(scope, { limit: 200 });
    const exactIdMatch = visible.find((m) => m.id === target || m.id.startsWith(target));

    const result = this.memoryStore.forget({
      viewerScope: scope,
      actorUserId: auth.userId,
      isAdmin,
      memoryId: exactIdMatch?.id,
      keyword: exactIdMatch ? undefined : target,
      redactArchive: true,
    });

    this.retriever.ledger.clearScope(scope.scopeKey);
    const total = result.forgottenMemoryIds.length + result.forgottenSummaryIds.length;
    if (total === 0 && result.rebuiltProfileIds.length === 0) {
      return { ok: false, message: `找不到符合「${target}」且您有權刪除的記憶。` };
    }
    return {
      ok: true,
      message: `已遺忘 ${result.forgottenMemoryIds.length} 筆記憶、${result.forgottenSummaryIds.length} 筆衍生摘要、${result.forgottenEventIds.length} 筆事件，並同步更新 ${result.rebuiltProfileIds.length} 份人物檔案與索引。`,
    };
  }

  public cmdMemoryTogglePersonal(
    scope: ConversationScope,
    userId: string,
    userName: string,
    disabled: boolean,
  ): { ok: boolean; message: string } {
    this.profiles.setMemoryDisabled(scope, userId, userName, disabled);
    this.retriever.ledger.clearScope(scope.scopeKey);
    this.db.recordAudit({
      actorUserId: userId,
      action: disabled ? 'memory_disable_personal' : 'memory_enable_personal',
      scopeKey: scope.scopeKey,
    });
    return {
      ok: true,
      message: disabled
        ? '已停用您在此範圍的個人長期記憶提取與召回（可用 `/memory enable` 重新開啟）。'
        : '已重新啟用您在此範圍的個人長期記憶。',
    };
  }

  public cmdPersona(
    auth: CommandAuthContext,
    action: 'show' | 'reload' | 'set',
    file?: PersonaFileName,
    content?: string,
  ): { ok: boolean; message: string } {
    if (action === 'show') {
      const snap = this.persona.getSnapshot();
      return {
        ok: true,
        message: [
          `**目前人格設定**（載入於 ${snap.loadedAt}）`,
          `### IDENTITY.md\n${snap.identity.slice(0, 450)}`,
          `### SOUL.md\n${snap.soul.slice(0, 450)}`,
          `### BEHAVIOR.md\n${snap.behavior.slice(0, 450)}`,
          snap.warnings.length > 0 ? `\n⚠️ 警告：${snap.warnings.join(' | ')}` : '',
        ]
          .filter(Boolean)
          .join('\n\n'),
      };
    }

    if (!isGlobalAdmin(auth)) {
      return { ok: false, message: '權限不足：僅全域管理員可重載或修改人格設定。' };
    }

    if (action === 'reload') {
      const snap = this.persona.reload();
      return {
        ok: true,
        message: `已重新載入人格設定檔${snap.warnings.length > 0 ? `（警告：${snap.warnings.join('; ')}）` : '（無警告）'}。`,
      };
    }

    if (!file || !content) {
      return { ok: false, message: '請提供欲更新的人格檔案名稱（SOUL.md / IDENTITY.md / BEHAVIOR.md）與內容。' };
    }
    const snap = this.persona.updateFile(file, content);
    this.db.recordAudit({
      actorUserId: auth.userId,
      action: 'persona_update',
      targetId: file,
    });
    return {
      ok: true,
      message: `已更新 \`${file}\` 並重新載入${snap.warnings.length > 0 ? `（警告：${snap.warnings.join('; ')}）` : ''}。`,
    };
  }

  public cmdProactive(
    auth: CommandAuthContext,
    scope: ConversationScope,
    action: 'status' | 'on' | 'off',
  ): { ok: boolean; message: string } {
    if (scope.scopeType === 'dm') {
      return { ok: false, message: '主動發言僅支援伺服器公開頻道與討論串，不支援私訊。' };
    }
    if (action === 'status') {
      const enabled = this.proactive.listEnabledPolicies().find((p) => p.scopeKey === scope.scopeKey);
      return {
        ok: true,
        message: enabled
          ? `本頻道主動發言：**開啟**（閒置 ${enabled.idleMinutes}m / 冷卻 ${enabled.cooldownMinutes}m / 每日上限 ${enabled.dailyMax} 次 / 時段 ${enabled.activeStartHour}:00-${enabled.activeEndHour}:00）`
          : '本頻道主動發言：**關閉**（預設關閉，管理員可用 `/proactive on` 開啟）。',
      };
    }
    if (!isGuildOrGlobalAdmin(auth)) {
      return { ok: false, message: '權限不足：需要管理員權限才能設定主動發言。' };
    }
    const policy = this.proactive.setChannelProactive(scope, action === 'on');
    this.db.recordAudit({
      actorUserId: auth.userId,
      action: 'proactive_toggle',
      scopeKey: scope.scopeKey,
      details: { enabled: policy.enabled },
    });
    return {
      ok: true,
      message: `已將本頻道主動發言設為：**${policy.enabled ? '開啟' : '關閉'}**。`,
    };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref();
  });
}
