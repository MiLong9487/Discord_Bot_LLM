import {
    ConversationService,
    GroupChatterState,
    type FetchLike,
    type OutboundReplyAdapter,
} from '../features/chat/api.js';
import { DreamingWorker } from '../features/dreaming/api.js';
import { MemoryRetriever, MemoryStore, UserProfileStore } from '../features/memory/api.js';
import { CommandOwnershipStore, OutboundMessageStore } from '../features/multiBackend/api.js';
import { PersonaManager } from '../features/persona/api.js';
import { createProviders, ProviderManager, type AgentProvider } from '../features/providers/api.js';
import { ConversationArchive, SessionCoordinator, SessionStore } from '../features/sessions/api.js';
import type { AppConfig } from '../shared/config/index.js';
import { BotDatabase } from '../shared/db/database.js';
import defaultLogger, { type AppLogger } from '../shared/logging/index.js';
import type { ConversationScope, HostnameLookupFn } from '../shared/security/index.js';

export interface AppRuntime {
    readonly config: AppConfig;
    readonly db: BotDatabase;
    readonly logger: AppLogger;
    readonly persona: PersonaManager;
    readonly providerManager: ProviderManager;
    readonly archive: ConversationArchive;
    readonly sessions: SessionStore;
    readonly coordinator: SessionCoordinator;
    readonly profiles: UserProfileStore;
    readonly memoryStore: MemoryStore;
    readonly retriever: MemoryRetriever;
    readonly dreaming: DreamingWorker;
    readonly commandOwnership: CommandOwnershipStore;
    readonly outboundMessages: OutboundMessageStore;
    readonly chatter: GroupChatterState;
    readonly conversation: ConversationService;
    readonly startedAtMs: number;
    readonly now: () => number;
    start(): Promise<void>;
    stop(): Promise<void>;
}

export interface CreateAppRuntimeOptions {
    config: AppConfig;
    db?: BotDatabase;
    logger?: AppLogger;
    providers?: AgentProvider[];
    now?: () => number;
    rng?: () => number;
    useLlmDreaming?: boolean;
    fetchImpl?: FetchLike;
    urlLookup?: HostnameLookupFn;
    onProactiveAdapter?: (
        scope: ConversationScope,
    ) => Promise<OutboundReplyAdapter | null> | OutboundReplyAdapter | null;
}

export function createAppRuntime(options: CreateAppRuntimeOptions): AppRuntime {
    const config = options.config;
    const logger = options.logger ?? defaultLogger;
    const now = options.now ?? (() => Date.now());
    const startedAtMs = now();
    const ownsDb = !options.db;
    const db = options.db ?? new BotDatabase(config.paths.sqlitePath);

    try {
        db.migrate();

        const persona = new PersonaManager(config.paths.personaDir, logger.child({ mod: 'persona' }));
        const providerManager = new ProviderManager(config, db, logger.child({ mod: 'providers' }), now);
        const providers = options.providers ?? createProviders(config, logger);
        for (const provider of providers) {
            providerManager.register(provider);
        }

        const archive = new ConversationArchive(db, config.memory.archiveRetentionDays);
        const sessions = new SessionStore(db, retired => {
            void providerManager.retireSession(retired.provider, retired.providerSessionId);
        });
        const coordinator = new SessionCoordinator(config.security.maxConcurrentTurns);
        const profiles = new UserProfileStore(db);
        const memoryStore = new MemoryStore(db, profiles, archive, logger.child({ mod: 'memory' }));
        const retriever = new MemoryRetriever(
            db,
            memoryStore,
            profiles,
            {
                topK: config.memory.recallTopK,
                budgetChars: config.memory.contextBudgetChars,
                minRelevanceScore: config.memory.minRelevanceScore,
                enableDeltaLedger: config.memory.enableDeltaLedger,
            },
            logger.child({ mod: 'retriever' }),
        );
        const dreaming = new DreamingWorker(
            config,
            db,
            archive,
            memoryStore,
            profiles,
            providerManager,
            logger.child({ mod: 'dreaming' }),
            options.useLlmDreaming ?? true,
        );
        const commandOwnership = new CommandOwnershipStore(db);
        const outboundMessages = new OutboundMessageStore(db, config.discord.outboundMessageRetentionDays);
        const chatter = new GroupChatterState({
            hotChatWindowMs: config.groupChat.hotChatWindowMs,
            hotChatMinMessages: config.groupChat.hotChatMinMessages,
            hotChatMinSpeakers: config.groupChat.hotChatMinSpeakers,
            followUpWindowMs: config.groupChat.followUpWindowMs,
            followUpMaxTurns: config.groupChat.followUpMaxTurns,
        });

        const conversation = new ConversationService({
            config,
            logger,
            persona,
            providerManager,
            archive,
            sessions,
            coordinator,
            profiles,
            memoryStore,
            retriever,
            dreaming,
            outboundMessages,
            chatter,
            db,
            now,
            rng: options.rng,
            fetchImpl: options.fetchImpl,
            urlLookup: options.urlLookup,
            onProactiveAdapter: options.onProactiveAdapter,
        });

        let stopped = false;

        return {
            config,
            db,
            logger,
            persona,
            providerManager,
            archive,
            sessions,
            coordinator,
            profiles,
            memoryStore,
            retriever,
            dreaming,
            commandOwnership,
            outboundMessages,
            chatter,
            conversation,
            startedAtMs,
            now,
            async start(): Promise<void> {
                stopped = false;
                outboundMessages.pruneExpired(new Date(now()).toISOString());
                await providerManager.initAll();
                if (stopped) return;
                dreaming.start();
                conversation.start();
            },
            async stop(): Promise<void> {
                if (stopped) return;
                stopped = true;
                const steps: Array<() => Promise<void> | void> = [
                    () => conversation.stop(),
                    () => dreaming.stop(),
                    () => providerManager.disposeAll(),
                    () => {
                        if (ownsDb) db.close();
                    },
                ];
                for (const step of steps) {
                    try {
                        await step();
                    } catch (error) {
                        logger.error('Error during runtime shutdown step', error);
                    }
                }
            },
        };
    } catch (error) {
        if (ownsDb) {
            try {
                db.close();
            } catch {
                // Ignore cleanup failure when aborting createAppRuntime
            }
        }
        throw error;
    }
}
