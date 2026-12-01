import { z } from 'zod';

export const ProviderIdSchema = z.enum(['antigravity', 'codex', 'claude', 'mock']);
export type ProviderId = z.infer<typeof ProviderIdSchema>;

export const ReasoningEffortSchema = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

export const LogLevelSchema = z.enum(['debug', 'info', 'warn', 'error']);
export type LogLevel = z.infer<typeof LogLevelSchema>;

export const CommandScopeSchema = z.enum(['auto', 'global', 'guild']);
export type CommandScopeMode = z.infer<typeof CommandScopeSchema>;

export const CommandConflictPolicySchema = z.enum(['skip', 'abort']);
export type CommandConflictPolicy = z.infer<typeof CommandConflictPolicySchema>;

export const AppConfigSchema = z.object({
    discord: z
        .object({
            token: z.string().default(''),
            clientId: z.string().default(''),
            devGuildId: z.string().default(''),
            commandScope: CommandScopeSchema.default('auto'),
            commandGuildIds: z.array(z.string().min(1)).default([]),
            commandPrefix: z
                .string()
                .regex(/^[a-z0-9_-]{0,16}$/, 'commandPrefix must match ^[a-z0-9_-]{0,16}$')
                .default(''),
            commandOwnerId: z.string().min(1).max(64).default('discord-bot-llm'),
            commandConflictPolicy: CommandConflictPolicySchema.default('skip'),
            commandSyncDelayMs: z.number().int().min(0).max(5000).default(150),
            interactionNamespace: z
                .string()
                .regex(/^[a-z0-9_-]{1,24}$/, 'interactionNamespace must match ^[a-z0-9_-]{1,24}$')
                .default('llm'),
            allowedGuildIds: z.array(z.string().min(1)).default([]),
            allowedChannelIds: z.array(z.string().min(1)).default([]),
            ignoredChannelIds: z.array(z.string().min(1)).default([]),
            ignoreMessagePrefixes: z.array(z.string().min(1)).default([]),
            ignoreMessagePatterns: z.array(z.string().min(1)).default([]),
            outboundMessageRetentionDays: z.number().int().min(1).max(3650).default(90),
        })
        .default({}),
    paths: z
        .object({
            dataDir: z.string().default('./data'),
            sqlitePath: z.string().default('./data/bot.sqlite'),
            personaDir: z.string().default('./config/persona'),
            sandboxCwd: z.string().default('./runtime/sandbox-cwd'),
            logDir: z.string().default('./logs'),
        })
        .default({}),
    bot: z
        .object({
            name: z.string().min(1).default('小光'),
            aliases: z.array(z.string().min(1)).default(['小光', 'Hikari', '阿光']),
            timezone: z.string().min(1).default('Asia/Taipei'),
        })
        .default({}),
    providers: z
        .object({
            primary: ProviderIdSchema.default('antigravity'),
            fallbackOrder: z.array(ProviderIdSchema).min(1).default(['antigravity', 'claude', 'codex']),
            timeoutMs: z.number().int().min(1000).max(600_000).default(90_000),
            quotaCooldownMs: z.number().int().min(1000).default(900_000),
            errorCooldownMs: z.number().int().min(1000).default(120_000),
            antigravity: z
                .object({
                    enabled: z.boolean().default(true),
                    binary: z.string().default('agy'),
                    mode: z.enum(['headless', 'acp']).default('headless'),
                    defaultModel: z.string().default('gemini-4-neon-low'),
                    defaultEffort: ReasoningEffortSchema.default('low'),
                    dreamingModel: z.string().default('gemini-4-hydrogen-low'),
                    dreamingEffort: ReasoningEffortSchema.optional(),
                    stripApiKeys: z.boolean().default(true),
                    appDataDirPrefix: z.string().default('discord-bot-llm'),
                })
                .default({}),
            codex: z
                .object({
                    enabled: z.boolean().default(true),
                    binary: z.string().default('codex'),
                    mode: z.enum(['app-server', 'exec']).default('app-server'),
                    defaultModel: z.string().default(''),
                    defaultEffort: ReasoningEffortSchema.default('low'),
                    dreamingModel: z.string().default(''),
                    dreamingEffort: ReasoningEffortSchema.optional(),
                })
                .default({}),
            claude: z
                .object({
                    enabled: z.boolean().default(true),
                    binary: z.string().default('claude'),
                    defaultModel: z.string().default('sonnet'),
                    defaultEffort: ReasoningEffortSchema.default('low'),
                    dreamingModel: z.string().default('haiku'),
                    dreamingEffort: ReasoningEffortSchema.optional(),
                })
                .default({}),
        })
        .default({}),
    memory: z
        .object({
            workingWindowSize: z.number().int().min(4).max(100).default(16),
            recallTopK: z.number().int().min(1).max(30).default(10),
            contextBudgetChars: z.number().int().min(400).max(20_000).default(3200),
            minRelevanceScore: z.number().min(0).max(1).default(0.22),
            archiveRetentionDays: z.number().int().min(1).max(3650).default(90),
            enableDeltaLedger: z.boolean().default(true),
        })
        .default({}),
    dreaming: z
        .object({
            enabled: z.boolean().default(true),
            provider: z.union([ProviderIdSchema, z.literal('')]).default(''),
            model: z.string().default(''),
            effort: ReasoningEffortSchema.default('low'),
            messageThreshold: z.number().int().min(3).max(500).default(15),
            idleMinutes: z.number().int().min(1).max(1440).default(20),
            intervalMinutes: z.number().int().min(1).max(1440).default(60),
            maxMessagesPerRun: z.number().int().min(5).max(200).default(40),
        })
        .default({}),
    groupChat: z
        .object({
            coalesceWindowMs: z.number().int().min(0).max(15_000).default(1800),
            coalesceMaxWaitMs: z.number().int().min(0).max(30_000).default(5000),
            hotChatBatchScale: z.number().min(1).max(5).default(2.0),
            bareMentionDebounceMs: z.number().int().min(0).max(10_000).default(2200),
            followUpWindowMs: z.number().int().min(0).max(1_800_000).default(180_000),
            followUpMaxTurns: z.number().int().min(0).max(50).default(8),
            hotChatWindowMs: z.number().int().min(5_000).max(600_000).default(60_000),
            hotChatMinMessages: z.number().int().min(2).max(50).default(6),
            hotChatMinSpeakers: z.number().int().min(2).max(20).default(2),
            interjectBaseChance: z.number().min(0).max(1).default(0.05),
            interjectStepChance: z.number().min(0).max(1).default(0.08),
            interjectMaxChance: z.number().min(0).max(1).default(0.45),
            perUserCooldownMs: z.number().int().min(0).max(600_000).default(4000),
            perChannelRateLimitPerMin: z.number().int().min(1).max(120).default(12),
            enableModelDecisionGate: z.boolean().default(false),
            decisionGateProvider: z.union([ProviderIdSchema, z.literal('')]).default(''),
            decisionGateModel: z.string().default('gemini-3.8-flash-low'),
            maxBubblesPerReply: z.number().int().min(1).max(5).default(3),
            bubbleDelayMs: z.number().int().min(0).max(5000).default(450),
        })
        .default({}),
    proactive: z
        .object({
            defaultEnabled: z.boolean().default(false),
            checkIntervalMs: z.number().int().min(5_000).max(3_600_000).default(600_000),
            idleMinutes: z.number().int().min(1).max(1440).default(45),
            maxFreshHours: z.number().int().min(1).max(168).default(24),
            cooldownMinutes: z.number().int().min(1).max(1440).default(120),
            dailyMaxPerChannel: z.number().int().min(1).max(24).default(3),
            activeStartHour: z.number().int().min(0).max(23).default(9),
            activeEndHour: z.number().int().min(0).max(23).default(23),
            triggerChance: z.number().min(0).max(1).default(0.35),
        })
        .default({}),
    security: z
        .object({
            adminUserIds: z.array(z.string().min(1)).default([]),
            maxMessageChars: z.number().int().min(200).max(20_000).default(4000),
            maxConcurrentTurns: z.number().int().min(1).max(32).default(4),
            allowDm: z.boolean().default(true),
        })
        .default({}),
    tools: z
        .object({
            webSearch: z.boolean().default(false),
            readLinks: z.boolean().default(false),
            readImages: z.boolean().default(true),
            readAudio: z.boolean().default(false),
            readVideo: z.boolean().default(false),
            maxLinksPerTurn: z.number().int().min(1).max(5).default(2),
            linkMaxChars: z.number().int().min(200).max(8000).default(1800),
            linkTimeoutMs: z.number().int().min(1000).max(30_000).default(8000),
            maxImagesPerTurn: z.number().int().min(1).max(5).default(3),
            imageMaxBytes: z.number().int().min(65_536).max(15_728_640).default(5_242_880),
            imageTimeoutMs: z.number().int().min(1000).max(30_000).default(10_000),
            maxAudioPerTurn: z.number().int().min(1).max(3).default(2),
            audioMaxBytes: z.number().int().min(65_536).max(26_214_400).default(10_485_760),
            maxVideoPerTurn: z.number().int().min(1).max(2).default(1),
            videoMaxBytes: z.number().int().min(262_144).max(31_457_280).default(20_971_520),
            mediaTimeoutMs: z.number().int().min(1000).max(60_000).default(15_000),
            allowedLinkDomains: z.array(z.string().min(1)).default([]),
            blockedLinkDomains: z.array(z.string().min(1)).default([]),
        })
        .default({}),
    logging: z
        .object({
            level: LogLevelSchema.default('info'),
            enableFile: z.boolean().default(true),
        })
        .default({}),
});

export type AppConfig = z.infer<typeof AppConfigSchema>;
