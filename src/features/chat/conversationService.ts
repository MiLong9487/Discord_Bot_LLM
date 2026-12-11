import type { AppConfig, ProviderId } from '../../shared/config/schema.js';
import type { AppLogger } from '../../shared/logging/index.js';
import type { ConversationScope, HostnameLookupFn } from '../../shared/security/index.js';
import type { DreamingWorker } from '../dreaming/api.js';
import {
    extractMemoryCandidates,
    resolveQueryTargetUsers,
    type MemoryRetriever,
    type MemoryStore,
    type UserProfileStore,
} from '../memory/api.js';
import type { OutboundMessageStore } from '../multiBackend/api.js';
import type { PersonaManager } from '../persona/api.js';
import { ProviderError, type ProviderManager } from '../providers/api.js';
import type { ConversationArchive, SessionCoordinator, SessionStore } from '../sessions/api.js';
import type { GroupChatterState } from './chatterState.js';
import {
    formatRelativeTime,
    MessageCoalescer,
    type CoalescedBatch,
} from './coalescer.js';
import { ResponseDecisionEngine, type IncomingChatEvent } from './decisionEngine.js';
import {
    fetchSafeDiscordImages,
    type ImageAttachmentRef,
    type LoadedImageInput,
} from './imageLoader.js';
import {
    fetchSafeDiscordMedia,
    type LoadedMediaInput,
    type MediaAttachmentRef,
} from './mediaLoader.js';
import {
    extractHttpUrls,
    fetchSafeLinkedPages,
    type FetchLike,
    type LinkedPageSummary,
} from './linkReader.js';
import {
    compileMessageIgnoreRules,
    evaluateScopePolicy,
    shouldIgnoreNonChatMessage,
    type CompiledMessageIgnoreRules,
} from './messageFilter.js';
import { ProactiveScheduler } from './proactive.js';
import { formatDiscordReply } from './replyFormatter.js';

export interface OutboundReplyAdapter {
    startTyping?: () => () => void;
    sendBubble: (text: string, options: { replyToMessageId?: string }) => Promise<string | void>;
}

export interface IncomingMessageContext extends IncomingChatEvent {
    guildName?: string;
    channelName?: string;
    botUserId?: string;
    replyToMessageId?: string;
    replyToSummary?: string;
    imageAttachments?: ImageAttachmentRef[];
    mediaAttachments?: MediaAttachmentRef[];
    adapter: OutboundReplyAdapter;
}

export interface ConversationServiceDependencies {
    config: AppConfig;
    logger: AppLogger;
    persona: PersonaManager;
    providerManager: ProviderManager;
    archive: ConversationArchive;
    sessions: SessionStore;
    coordinator: SessionCoordinator;
    profiles: UserProfileStore;
    memoryStore: MemoryStore;
    retriever: MemoryRetriever;
    dreaming: DreamingWorker;
    outboundMessages: OutboundMessageStore;
    chatter: GroupChatterState;
    db: import('../../shared/db/database.js').BotDatabase;
    now?: () => number;
    rng?: () => number;
    fetchImpl?: FetchLike;
    urlLookup?: HostnameLookupFn;
    onProactiveAdapter?: (
        scope: ConversationScope,
    ) => Promise<OutboundReplyAdapter | null> | OutboundReplyAdapter | null;
}

/**
 * Focused orchestration service solely responsible for chat turns, coalescing,
 * proactive speaking, handoff summaries, and outbound message ownership persistence.
 * Command handlers live separately under `src/commands/<name>/index.ts`.
 */
export class ConversationService {
    public readonly decisionEngine: ResponseDecisionEngine;
    public readonly coalescer: MessageCoalescer;
    public readonly proactive: ProactiveScheduler;

    private readonly now: () => number;
    private readonly ignoreRules: CompiledMessageIgnoreRules;
    private readonly scopeAdapters = new Map<string, OutboundReplyAdapter>();
    private readonly scopeMeta = new Map<string, { guildName?: string; channelName?: string }>();
    private stopped = false;

    constructor(private readonly deps: ConversationServiceDependencies) {
        this.now = deps.now ?? (() => Date.now());
        this.ignoreRules = compileMessageIgnoreRules(
            deps.config.discord.ignoreMessagePrefixes,
            deps.config.discord.ignoreMessagePatterns,
        );

        const fastModelGate = deps.config.groupChat.enableModelDecisionGate
            ? async (input: {
                scope: ConversationScope;
                authorName: string;
                content: string;
                activeTopic?: string;
                mode?: 'addressed_check' | 'interject';
            }): Promise<boolean> => {
                const gateProvider = (deps.config.groupChat.decisionGateProvider ||
                    deps.providerManager.getPrimaryProviderId()) as ProviderId;
                const recent = deps.archive.getRecentByScope(input.scope.scopeKey, 6);
                const recentLines = recent
                    .map(m => `${m.authorName}: ${m.content.slice(0, 140)}`)
                    .join('\n');
                const botIdentity = [deps.config.bot.name, ...deps.config.bot.aliases].join(' / ');
                const isAddressedCheck = input.mode === 'addressed_check';
                const systemPrompt = isAddressedCheck
                    ? `你是群聊對象判斷器。AI 群友名稱為「${botIdentity}」。請根據近期對話脈絡，判斷最新這則訊息是否「明確是在對 AI 說話或延續與 AI 的對話」，而不是群友之間在互相聊天。只需回答 YES 或 NO。`
                    : `你是群聊插話判斷器。AI 群友名稱為「${botIdentity}」。只需回答 YES 或 NO：若群友的這句話適合 AI 群友自然簡短接一句，回答 YES；否則回答 NO。`;
                const userPrompt = [
                    `話題：${input.activeTopic ?? '無'}`,
                    recentLines ? `近期對話：\n${recentLines}` : '',
                    `最新訊息：\n${input.authorName}: ${input.content}`,
                ]
                    .filter(Boolean)
                    .join('\n\n');
                try {
                    const res = await deps.providerManager.sendWithFallback({
                        preferredProvider: gateProvider,
                        request: {
                            scopeKey: `gate:${input.scope.scopeKey}`,
                            systemPrompt,
                            userPrompt,
                            model: deps.config.groupChat.decisionGateModel || undefined,
                            effort: 'low',
                            timeoutMs: 12_000,
                            purpose: 'decision_gate',
                            allowWebSearch: false,
                        },
                    });
                    return /^\s*YES\b/i.test(res.text);
                } catch {
                    return false;
                }
            }
            : undefined;

        this.decisionEngine = new ResponseDecisionEngine(
            deps.config,
            deps.chatter,
            deps.rng ?? (() => Math.random()),
            fastModelGate,
        );

        this.coalescer = new MessageCoalescer(
            {
                coalesceWindowMs: deps.config.groupChat.coalesceWindowMs,
                coalesceMaxWaitMs: deps.config.groupChat.coalesceMaxWaitMs,
                hotChatBatchScale: deps.config.groupChat.hotChatBatchScale,
            },
            scopeKey => deps.coordinator.isBusy(scopeKey),
            (scopeKey, nowMs) => deps.chatter.isHot(scopeKey, nowMs),
            async batch => {
                if (this.stopped) return;
                const adapter = this.scopeAdapters.get(batch.scope.scopeKey);
                if (!adapter) return;
                await this.executeBatchTurn(batch, adapter);
            },
        );

        this.proactive = new ProactiveScheduler(
            deps.config,
            deps.db,
            deps.chatter,
            scopeKey => deps.coordinator.isBusy(scopeKey),
            async scope => {
                if (this.stopped || deps.coordinator.isBusy(scope.scopeKey)) return 'skipped';
                const adapter =
                    (await deps.onProactiveAdapter?.(scope)) ?? this.scopeAdapters.get(scope.scopeKey) ?? null;
                if (!adapter) return 'skipped';
                const sent = await this.executeProactiveTurn(scope, adapter);
                return sent ? 'sent' : 'silent';
            },
            deps.logger.child({ mod: 'proactive' }),
            deps.rng ?? (() => Math.random()),
        );
    }

    public start(): void {
        this.stopped = false;
        this.proactive.start();
    }

    public async stop(): Promise<void> {
        this.stopped = true;
        this.coalescer.clearAll();
        await this.proactive.stop();
        await this.deps.coordinator.shutdown();
        this.scopeAdapters.clear();
        this.scopeMeta.clear();
    }

    public buildHandoffSummary(scope: ConversationScope): string {
        const recent = this.deps.archive.getRecentByScope(scope.scopeKey, 8);
        if (recent.length === 0) return '';
        return recent
            .map(m => `[${m.createdAt.slice(11, 16)}] ${m.authorName}: ${m.content.slice(0, 180)}`)
            .join('\n')
            .slice(0, 2400);
    }

    /**
     * Main inbound message pipeline.
     * Scope allowlist & configurable non-chat message filters execute BEFORE archiving,
     * user profiling, memory extraction, or LLM inference.
     */
    public async handleIncomingMessage(
        ctx: IncomingMessageContext,
    ): Promise<{ accepted: boolean; action: 'reply' | 'wait' | 'silent'; reason: string }> {
        if (this.stopped) {
            return { accepted: false, action: 'silent', reason: 'service_stopped' };
        }
        if (ctx.authorIsBot) {
            return { accepted: false, action: 'silent', reason: 'author_is_bot' };
        }

        // 1. Pre-archive Guild / Channel Allowlist check
        const policy = evaluateScopePolicy(ctx.scope, this.deps.config.discord, this.deps.config.security);
        if (!policy.allowed) {
            return { accepted: false, action: 'silent', reason: policy.reason ?? 'scope_not_allowed' };
        }

        // 2. Configurable non-chat message filter (before archive / memory / inference)
        const content = ctx.content.slice(0, this.deps.config.security.maxMessageChars);
        const ignoreCheck = shouldIgnoreNonChatMessage(content, this.ignoreRules);
        if (ignoreCheck.ignored) {
            return { accepted: false, action: 'silent', reason: ignoreCheck.reason ?? 'ignored_non_chat' };
        }

        // 3. Deduplicate message ID
        if (!this.deps.coordinator.isNewMessage(ctx.messageId)) {
            return { accepted: false, action: 'silent', reason: 'duplicate_message' };
        }

        this.scopeAdapters.set(ctx.scope.scopeKey, ctx.adapter);
        this.scopeMeta.set(ctx.scope.scopeKey, {
            guildName: ctx.guildName,
            channelName: ctx.channelName,
        });

        // 4. Archive user message & update scoped user profile
        const createdAtIso = new Date(ctx.nowMs).toISOString();
        this.deps.archive.append({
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
        this.deps.profiles.touchUser(ctx.scope, ctx.authorId, ctx.authorName);

        // 5. Online candidate extraction & MemoryGate ingestion
        const candidates = extractMemoryCandidates({
            scope: ctx.scope,
            messageId: ctx.messageId,
            authorId: ctx.authorId,
            authorName: ctx.authorName,
            content,
            mentionedUserIds: ctx.mentionedUserIds,
            botAliases: this.deps.config.bot.aliases,
        });
        for (const candidate of candidates) {
            this.deps.memoryStore.ingestCandidate(ctx.scope, candidate);
        }

        // 6. Notify background Dreaming worker (non-blocking)
        this.deps.dreaming.notifyMessage(ctx.scope);

        // 7. Record in three-ledger group chatter state
        const seqState = this.deps.chatter.recordUserMessage(ctx.scope.scopeKey, {
            userId: ctx.authorId,
            displayName: ctx.authorName,
            content,
            nowMs: ctx.nowMs,
        });

        // 8. Run low-cost Response Decision Engine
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
            mentionedUserIds: ctx.mentionedUserIds,
            botUserId: ctx.botUserId,
            atMs: ctx.nowMs,
            anchorSeq: seqState.anchorSeq,
            replyToSummary: ctx.replyToSummary,
            imageAttachments: ctx.imageAttachments,
            mediaAttachments: ctx.mediaAttachments,
            intent,
        };

        if (this.deps.config.groupChat.coalesceWindowMs === 0 && decision.action === 'reply') {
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
        let result: { sentBubbles: string[]; provider?: ProviderId; silent?: boolean };
        try {
            result = await this.deps.coordinator.runExclusive(batch.scope.scopeKey, async signal => {
            const stopTyping = adapter.startTyping?.();
            try {
                // Re-verify queued batch messages were not forgotten/redacted while waiting in queue
                const redactedBatchIds = this.deps.archive.getRedactedDiscordMessageIds(
                    batch.messages.map(m => m.messageId),
                );
                const liveMessages =
                    redactedBatchIds.size > 0
                        ? batch.messages.filter(m => !redactedBatchIds.has(m.messageId))
                        : batch.messages;
                if (liveMessages.length === 0) {
                    return { sentBubbles: [], silent: true };
                }
                const sourceMessageIds = liveMessages.map(m => m.messageId);

                const defaultProvider = this.deps.providerManager.getPrimaryProviderId();
                const personaRevision = this.deps.persona.getSnapshot().revision;
                let session = this.deps.sessions.getOrCreate(batch.scope, {
                    provider: defaultProvider,
                    model: this.deps.providerManager.getDefaultModelFor(defaultProvider),
                    effort: this.deps.providerManager.getDefaultEffortFor(defaultProvider),
                    personaRevision,
                });
                const personaSync = this.deps.sessions.syncScopePersonaRevision(
                    batch.scope.scopeKey,
                    personaRevision,
                );
                if (personaSync.session) {
                    session = personaSync.session;
                }
                if (personaSync.invalidated) {
                    this.deps.retriever.ledger.clearScope(batch.scope.scopeKey);
                }
                const turnGeneration = session.generation;

                const askerIds = Array.from(new Set(liveMessages.map(m => m.authorId)));
                const mentionedIds = Array.from(
                    new Set(liveMessages.flatMap(m => m.mentionedUserIds ?? [])),
                );
                const botUserId =
                    liveMessages.find(m => m.botUserId)?.botUserId ??
                    (this.deps.config.discord.clientId || undefined);
                const queryText = liveMessages.map(m => m.content).join('\n');
                const profilesInScope = this.deps.profiles.listActiveProfilesInScope(batch.scope);
                const targetResolution = resolveQueryTargetUsers({
                    queryText,
                    scope: batch.scope,
                    askerUserIds: askerIds,
                    mentionedUserIds: mentionedIds,
                    botUserId,
                    profilesInScope,
                });

                const ledger = this.deps.chatter.getOrCreate(batch.scope.scopeKey);
                const recent = this.deps.archive.getRecentByScope(
                    batch.scope.scopeKey,
                    this.deps.config.memory.workingWindowSize,
                );
                const batchMsgIds = new Set(sourceMessageIds);
                const recentAmbient = recent
                    .filter(m => !batchMsgIds.has(m.discordMessageId))
                    .slice(-8);

                const useDeltaForPrimary = !session.needsHandoff && this.deps.config.memory.enableDeltaLedger;
                const recallBaseOptions = {
                    scope: batch.scope,
                    queryText,
                    participantUserIds: askerIds,
                    askerUserIds: askerIds,
                    targetUserIds: targetResolution.targetUserIds,
                    mentionedUserIds: mentionedIds,
                    botUserId,
                    activeTopics: ledger.activeTopic ? [ledger.activeTopic] : [],
                    excludeMessageIds: recentAmbient.map(m => m.discordMessageId),
                    sessionGeneration: turnGeneration,
                    deferLedgerCommit: true,
                    nowMs: this.now(),
                };
                let activeRecalled = this.deps.retriever.retrieve({
                    ...recallBaseOptions,
                    useDeltaLedger: useDeltaForPrimary,
                });
                let switchedOrRefreshed = false;

                // Inject User Profiles strictly by query relevance & scope authorization:
                // prefer explicitly targeted users (capped at 4), avoiding dumping unrelated asker profiles.
                const relevantProfileUserIds =
                    targetResolution.targetUserIds.length > 0
                        ? targetResolution.targetUserIds.slice(0, 4)
                        : activeRecalled.length > 0
                            ? Array.from(
                                  new Set(
                                      activeRecalled
                                          .map(r => r.memory.ownerUserId)
                                          .filter((u): u is string => Boolean(u)),
                                  ),
                              ).slice(0, 3)
                            : batch.scope.scopeType === 'dm'
                                ? askerIds.slice(0, 1)
                                : [];
                const profiles =
                    relevantProfileUserIds.length > 0
                        ? this.deps.profiles.getProfilesForUsers(batch.scope, relevantProfileUserIds)
                        : [];
                const handoffSummary = session.needsHandoff
                    ? session.handoffSummary || this.buildHandoffSummary(batch.scope)
                    : undefined;

                const meta = this.scopeMeta.get(batch.scope.scopeKey);
                const nowMs = this.now();
                const promptOptions = {
                    webSearch: this.deps.config.tools.webSearch,
                    readLinks: this.deps.config.tools.readLinks,
                    readImages: this.deps.config.tools.readImages,
                    readAudio: this.deps.config.tools.readAudio,
                    readVideo: this.deps.config.tools.readVideo,
                };
                const systemPrompt = this.deps.persona.buildSystemPrompt(promptOptions);
                const resumeSystemPrompt = this.deps.persona.buildResumePersonaPrompt(promptOptions);

                let linkedPages: LinkedPageSummary[] = [];
                if (this.deps.config.tools.readLinks) {
                    const urls = extractHttpUrls(queryText, this.deps.config.tools.maxLinksPerTurn);
                    if (urls.length > 0) {
                        linkedPages = await fetchSafeLinkedPages(urls, {
                            timeoutMs: this.deps.config.tools.linkTimeoutMs,
                            maxChars: this.deps.config.tools.linkMaxChars,
                            allowedDomains: this.deps.config.tools.allowedLinkDomains,
                            blockedDomains: this.deps.config.tools.blockedLinkDomains,
                            fetchImpl: this.deps.fetchImpl,
                            lookup: this.deps.urlLookup,
                            logger: this.deps.logger.child({ mod: 'linkReader' }),
                            signal,
                        });
                    }
                }

                let loadedImages: LoadedImageInput[] = [];
                if (this.deps.config.tools.readImages) {
                    const imageRefs = liveMessages.flatMap(m => m.imageAttachments ?? []);
                    if (imageRefs.length > 0) {
                        loadedImages = await fetchSafeDiscordImages(imageRefs, {
                            maxImages: this.deps.config.tools.maxImagesPerTurn,
                            maxBytes: this.deps.config.tools.imageMaxBytes,
                            timeoutMs: this.deps.config.tools.imageTimeoutMs,
                            fetchImpl: this.deps.fetchImpl,
                            lookup: this.deps.urlLookup,
                            logger: this.deps.logger.child({ mod: 'imageLoader' }),
                            signal,
                        });
                    }
                }

                let loadedMedia: LoadedMediaInput[] = [];
                if (this.deps.config.tools.readAudio || this.deps.config.tools.readVideo) {
                    const mediaRefs = liveMessages.flatMap(m => m.mediaAttachments ?? []);
                    if (mediaRefs.length > 0) {
                        loadedMedia = await fetchSafeDiscordMedia(mediaRefs, {
                            allowAudio: this.deps.config.tools.readAudio,
                            allowVideo: this.deps.config.tools.readVideo,
                            maxAudio: this.deps.config.tools.maxAudioPerTurn,
                            audioMaxBytes: this.deps.config.tools.audioMaxBytes,
                            maxVideo: this.deps.config.tools.maxVideoPerTurn,
                            videoMaxBytes: this.deps.config.tools.videoMaxBytes,
                            timeoutMs: this.deps.config.tools.mediaTimeoutMs,
                            fetchImpl: this.deps.fetchImpl,
                            lookup: this.deps.urlLookup,
                            logger: this.deps.logger.child({ mod: 'mediaLoader' }),
                            signal,
                        });
                    }
                }

                const buildUserPrompt = (
                    recalledItems: typeof activeRecalled,
                    extraHandoff?: string,
                ): string =>
                    this.deps.persona.buildTurnUserPrompt({
                        scope: batch.scope,
                        nowIso: new Date(nowMs).toISOString(),
                        timezone: this.deps.config.bot.timezone,
                        guildName: meta?.guildName,
                        channelName: meta?.channelName,
                        activeTopic: ledger.activeTopic,
                        intent: batch.intent,
                        participants: profiles.map(p => ({
                            userId: p.userId,
                            displayName: p.displayName,
                            summary: p.summary,
                        })),
                        recalledMemories: recalledItems.map(r => ({
                            id: r.memory.id,
                            tier: r.memory.tier,
                            category: r.memory.category,
                            content: r.memory.content,
                            epistemicStatus: r.memory.epistemicStatus,
                            updatedAt: r.memory.updatedAt,
                        })),
                        handoffSummary: extraHandoff ?? handoffSummary,
                        recentContextLines: recentAmbient.map(
                            m => `${m.authorName}: ${m.content.slice(0, 200)}`,
                        ),
                        linkedPages: linkedPages.length > 0 ? linkedPages : undefined,
                        incomingMessages: liveMessages.map(m => ({
                            messageId: m.messageId,
                            authorName: m.authorName,
                            authorId: m.authorId,
                            content: m.content,
                            relativeTime:
                                batch.intent === 'backlog' ? formatRelativeTime(nowMs - m.atMs) : undefined,
                            replyToSummary: m.replyToSummary,
                        })),
                    });

                const sendRes = await this.deps.providerManager.sendWithFallback({
                    preferredProvider: session.activeProvider,
                    request: {
                        scopeKey: batch.scope.scopeKey,
                        providerSessionId: session.providerSessionId ?? undefined,
                        systemPrompt,
                        resumeSystemPrompt,
                        userPrompt: buildUserPrompt(activeRecalled),
                        images: loadedImages.length > 0 ? loadedImages : undefined,
                        media: loadedMedia.length > 0 ? loadedMedia : undefined,
                        model: session.model ?? this.deps.providerManager.getDefaultModelFor(session.activeProvider),
                        effort: session.effort ?? this.deps.providerManager.getDefaultEffortFor(session.activeProvider),
                        purpose: 'chat',
                        allowWebSearch: this.deps.config.tools.webSearch,
                    },
                    signal,
                    onFallbackSwitch: nextProvider => {
                        switchedOrRefreshed = true;
                        // Re-retrieve full memories (without Delta Ledger) so a fresh/fallback session has complete context
                        activeRecalled = this.deps.retriever.retrieve({
                            ...recallBaseOptions,
                            useDeltaLedger: false,
                        });
                        return {
                            providerSessionId: undefined,
                            model: this.deps.providerManager.getDefaultModelFor(nextProvider),
                            effort: this.deps.providerManager.getDefaultEffortFor(nextProvider),
                            userPrompt: buildUserPrompt(activeRecalled, this.buildHandoffSummary(batch.scope)),
                        };
                    },
                });

                // Guard against stale completion if /reset, /provider, /persona reload, or /memory forget advanced generation
                if (signal.aborted || this.stopped) {
                    if (
                        sendRes.providerSessionId &&
                        sendRes.providerSessionId !== session.providerSessionId
                    ) {
                        void this.deps.providerManager.retireSession(
                            sendRes.provider,
                            sendRes.providerSessionId,
                        );
                    }
                    return { sentBubbles: [], silent: true };
                }
                const sessionUpdate = this.deps.sessions.updateAfterTurn({
                    scopeKey: batch.scope.scopeKey,
                    activeProvider: sendRes.provider,
                    providerSessionId: sendRes.providerSessionId,
                    model: sendRes.model,
                    personaRevision,
                    expectedGeneration: turnGeneration,
                });
                if (!sessionUpdate.updated) {
                    if (
                        sendRes.providerSessionId &&
                        sendRes.providerSessionId !== session.providerSessionId
                    ) {
                        void this.deps.providerManager.retireSession(
                            sendRes.provider,
                            sendRes.providerSessionId,
                        );
                    }
                    this.deps.logger.info('Discarding stale turn result after concurrent session reset/switch', {
                        scopeKey: batch.scope.scopeKey,
                        turnGeneration,
                    });
                    return { sentBubbles: [], silent: true };
                }

                // Commit Delta Ledger & recall metrics ONLY AFTER provider turn succeeds and generation matches
                if (switchedOrRefreshed) {
                    this.deps.retriever.ledger.clearScope(batch.scope.scopeKey);
                }
                if (this.deps.config.memory.enableDeltaLedger) {
                    this.deps.retriever.ledger.commit(batch.scope.scopeKey, turnGeneration, activeRecalled);
                }
                this.deps.memoryStore.markRecalled(activeRecalled.map(item => item.memory.id));

                const formatted = formatDiscordReply(sendRes.text, {
                    maxBubbles: this.deps.config.groupChat.maxBubblesPerReply,
                    previousReply: ledger.lastBotReplyText,
                    targetUserId: batch.primaryAuthorId,
                    nowMs: this.now(),
                });

                if (formatted.silent) {
                    this.deps.logger.debug('Reply suppressed by formatter', {
                        scopeKey: batch.scope.scopeKey,
                        reason: formatted.reason,
                    });
                    return { sentBubbles: [], provider: sendRes.provider, silent: true };
                }

                const shouldQuote =
                    (batch.intent === 'addressed' || batch.intent === 'implicit') &&
                    this.deps.chatter.shouldQuoteTarget(batch.scope.scopeKey, batch.primaryAnchorSeq);

                const sentBubbles: string[] = [];
                for (let i = 0; i < formatted.bubbles.length; i++) {
                    if (signal.aborted) break;
                    const bubble = formatted.bubbles[i]!;
                    const uiReplyTargetId = i === 0 && shouldQuote ? batch.primaryMessageId : undefined;
                    const sentId = await adapter.sendBubble(bubble, {
                        replyToMessageId: uiReplyTargetId,
                    });
                    sentBubbles.push(bubble);

                    const persistedMsgId =
                        typeof sentId === 'string' && sentId.length > 0
                            ? sentId
                            : `bot-${batch.primaryMessageId}-${i}-${this.now()}`;

                    // Persist AI outbound message ownership so replies to THIS message are recognized as ours!
                    if (typeof sentId === 'string' && sentId.length > 0) {
                        this.deps.outboundMessages.recordSentMessage({
                            discordMessageId: sentId,
                            scopeKey: batch.scope.scopeKey,
                            channelId: batch.scope.threadId ?? batch.scope.channelId ?? batch.scope.scopeKey,
                            guildId: batch.scope.guildId ?? null,
                            retentionDays: this.deps.config.discord.outboundMessageRetentionDays,
                            createdAt: new Date(this.now()).toISOString(),
                        });
                    }

                    // Keep Discord UI replyToMessageId strictly separate from DB sourceMessageIds
                    // so EVERY reply bubble tracks ALL coalesced user source messages for forget cascade.
                    this.deps.archive.append({
                        discordMessageId: persistedMsgId,
                        scope: batch.scope,
                        authorId: 'bot',
                        authorName: this.deps.config.bot.name,
                        role: 'assistant',
                        content: bubble,
                        replyToMessageId: uiReplyTargetId,
                        sourceMessageIds,
                        createdAt: new Date(this.now()).toISOString(),
                    });

                    if (i < formatted.bubbles.length - 1 && this.deps.config.groupChat.bubbleDelayMs > 0) {
                        await sleep(this.deps.config.groupChat.bubbleDelayMs);
                    }
                }

                if (sentBubbles.length > 0) {
                    this.deps.chatter.recordBotReply(batch.scope.scopeKey, {
                        replyText: formatted.rawClean,
                        targetUserId: batch.primaryAuthorId,
                        intent: batch.intent,
                        nowMs: this.now(),
                    });
                }

                return { sentBubbles, provider: sendRes.provider, silent: false };
            } catch (err) {
                if (err instanceof ProviderError && err.code === 'CANCELLED') {
                    this.deps.logger.info('Turn cancelled by user', { scopeKey: batch.scope.scopeKey });
                    return { sentBubbles: [], silent: true };
                }
                this.deps.logger.error('Turn execution failed', err);
                if (batch.intent === 'direct' || batch.intent === 'addressed') {
                    const fallbackId = await adapter.sendBubble(
                        '剛剛腦袋突然斷線了一下，晚點再試或請管理員看一下 `/status` 狀態。',
                        { replyToMessageId: batch.primaryMessageId },
                    );
                    if (typeof fallbackId === 'string' && fallbackId.length > 0) {
                        this.deps.outboundMessages.recordSentMessage({
                            discordMessageId: fallbackId,
                            scopeKey: batch.scope.scopeKey,
                            channelId: batch.scope.threadId ?? batch.scope.channelId ?? batch.scope.scopeKey,
                            guildId: batch.scope.guildId ?? null,
                            retentionDays: this.deps.config.discord.outboundMessageRetentionDays,
                            createdAt: new Date(this.now()).toISOString(),
                        });
                    }
                }
                return { sentBubbles: [], silent: true };
            } finally {
                stopTyping?.();
            }
        });
        } catch (err) {
            this.deps.logger.warn('Turn skipped before execution (coordinator stopped or queue full)', {
                scopeKey: batch.scope.scopeKey,
                reason: err instanceof Error ? err.message : String(err),
            });
            return { sentBubbles: [], silent: true };
        }

        this.coalescer.flushIfHeld(batch.scope.scopeKey);
        return result;
    }

    public async executeProactiveTurn(
        scope: ConversationScope,
        adapter: OutboundReplyAdapter,
    ): Promise<boolean> {
        if (this.deps.coordinator.isBusy(scope.scopeKey)) return false;

        return this.deps.coordinator.runExclusive(scope.scopeKey, async signal => {
            const defaultProvider = this.deps.providerManager.getPrimaryProviderId();
            const personaRevision = this.deps.persona.getSnapshot().revision;
            let session = this.deps.sessions.getOrCreate(scope, {
                provider: defaultProvider,
                model: this.deps.providerManager.getDefaultModelFor(defaultProvider),
                effort: this.deps.providerManager.getDefaultEffortFor(defaultProvider),
                personaRevision,
            });
            const personaSync = this.deps.sessions.syncScopePersonaRevision(scope.scopeKey, personaRevision);
            if (personaSync.session) {
                session = personaSync.session;
            }
            if (personaSync.invalidated) {
                this.deps.retriever.ledger.clearScope(scope.scopeKey);
            }
            const turnGeneration = session.generation;
            const recent = this.deps.archive.getRecentByScope(scope.scopeKey, 10);
            if (recent.length === 0) return false;

            const ledger = this.deps.chatter.getOrCreate(scope.scopeKey);
            const queryText = recent.map(m => m.content).join('\n');
            const recalled = this.deps.retriever.retrieve({
                scope,
                queryText,
                activeTopics: ledger.activeTopic ? [ledger.activeTopic] : [],
                topK: 4,
                useDeltaLedger: false,
                deferLedgerCommit: true,
                nowMs: this.now(),
            });

            const meta = this.scopeMeta.get(scope.scopeKey);
            const userPrompt = this.deps.persona.buildTurnUserPrompt({
                scope,
                nowIso: new Date(this.now()).toISOString(),
                timezone: this.deps.config.bot.timezone,
                guildName: meta?.guildName,
                channelName: meta?.channelName,
                activeTopic: ledger.activeTopic,
                intent: 'proactive',
                recalledMemories: recalled.map(r => ({
                    id: r.memory.id,
                    tier: r.memory.tier,
                    category: r.memory.category,
                    content: r.memory.content,
                    epistemicStatus: r.memory.epistemicStatus,
                    updatedAt: r.memory.updatedAt,
                })),
                handoffSummary: session.needsHandoff ? this.buildHandoffSummary(scope) : undefined,
                recentContextLines: recent.map(m => `${m.authorName}: ${m.content.slice(0, 160)}`),
                incomingMessages: [
                    {
                        messageId: 'proactive',
                        authorName: '系統提示',
                        authorId: 'system',
                        content:
                            '頻道安靜了一段時間，若適合延續先前脈絡或開啟話題請依既有人格回應（本回合主動開口不需上網搜尋），否則回覆 [SILENT]。',
                    },
                ],
            });

            // Keep session-level systemPrompt consistent with normal turns (KV-cache & snapshot safe);
            // restrict web search for this proactive turn only via `allowWebSearch: false` and turn hint.
            const proactivePromptOpts = {
                webSearch: this.deps.config.tools.webSearch,
                readLinks: this.deps.config.tools.readLinks,
                readImages: this.deps.config.tools.readImages,
                readAudio: this.deps.config.tools.readAudio,
                readVideo: this.deps.config.tools.readVideo,
            };
            const res = await this.deps.providerManager.sendWithFallback({
                preferredProvider: session.activeProvider,
                request: {
                    scopeKey: scope.scopeKey,
                    providerSessionId: session.providerSessionId ?? undefined,
                    systemPrompt: this.deps.persona.buildSystemPrompt(proactivePromptOpts),
                    resumeSystemPrompt: this.deps.persona.buildResumePersonaPrompt(proactivePromptOpts),
                    userPrompt,
                    model: session.model ?? this.deps.providerManager.getDefaultModelFor(session.activeProvider),
                    effort: session.effort ?? this.deps.providerManager.getDefaultEffortFor(session.activeProvider),
                    purpose: 'chat',
                    allowWebSearch: false,
                },
                signal,
                onFallbackSwitch: nextProvider => ({
                    providerSessionId: undefined,
                    model: this.deps.providerManager.getDefaultModelFor(nextProvider),
                    effort: this.deps.providerManager.getDefaultEffortFor(nextProvider),
                }),
            });

            if (signal.aborted || this.stopped) {
                if (res.providerSessionId && res.providerSessionId !== session.providerSessionId) {
                    void this.deps.providerManager.retireSession(res.provider, res.providerSessionId);
                }
                return false;
            }

            const formatted = formatDiscordReply(res.text, { maxBubbles: 2 });
            if (formatted.silent || formatted.bubbles.length === 0) {
                // Never overwrite the channel's active provider/session because of a [SILENT] proactive turn
                if (
                    res.providerSessionId &&
                    (res.provider !== session.activeProvider ||
                        res.providerSessionId !== session.providerSessionId)
                ) {
                    void this.deps.providerManager.retireSession(res.provider, res.providerSessionId);
                }
                return false;
            }

            const sessionUpdate = this.deps.sessions.updateAfterTurn({
                scopeKey: scope.scopeKey,
                activeProvider: res.provider,
                providerSessionId: res.providerSessionId,
                model: res.model,
                personaRevision,
                expectedGeneration: turnGeneration,
            });
            if (!sessionUpdate.updated) {
                if (res.providerSessionId && res.providerSessionId !== session.providerSessionId) {
                    void this.deps.providerManager.retireSession(res.provider, res.providerSessionId);
                }
                return false;
            }
            this.deps.memoryStore.markRecalled(recalled.map(r => r.memory.id));

            for (let i = 0; i < formatted.bubbles.length; i++) {
                const bubble = formatted.bubbles[i]!;
                const sentId = await adapter.sendBubble(bubble, {});
                const sentAtIso = new Date(this.now()).toISOString();
                const persistedMsgId =
                    typeof sentId === 'string' && sentId.length > 0
                        ? sentId
                        : `proactive-${scope.scopeKey}-${i}-${this.now()}`;
                if (typeof sentId === 'string' && sentId.length > 0) {
                    this.deps.outboundMessages.recordSentMessage({
                        discordMessageId: sentId,
                        scopeKey: scope.scopeKey,
                        channelId: scope.threadId ?? scope.channelId ?? scope.scopeKey,
                        guildId: scope.guildId ?? null,
                        retentionDays: this.deps.config.discord.outboundMessageRetentionDays,
                        createdAt: sentAtIso,
                    });
                }
                this.deps.archive.append({
                    discordMessageId: persistedMsgId,
                    scope,
                    authorId: 'bot:proactive',
                    authorName: this.deps.config.bot.name,
                    role: 'assistant',
                    content: bubble,
                    createdAt: sentAtIso,
                });
            }
            this.deps.chatter.recordBotReply(scope.scopeKey, {
                replyText: formatted.rawClean,
                intent: 'proactive',
                nowMs: this.now(),
            });
            return true;
        });
    }
}

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => {
        const timer = setTimeout(resolve, ms);
        timer.unref();
    });
}
