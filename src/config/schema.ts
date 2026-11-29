import { z } from 'zod';

export const ProviderIdSchema = z.enum(['antigravity', 'codex', 'claude', 'mock']);
export type ProviderId = z.infer<typeof ProviderIdSchema>;

export const ReasoningEffortSchema = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

export const LogLevelSchema = z.enum(['debug', 'info', 'warn', 'error']);
export type LogLevel = z.infer<typeof LogLevelSchema>;

export const AppConfigSchema = z.object({
  discord: z
    .object({
      token: z.string().default(''),
      clientId: z.string().default(''),
      devGuildId: z.string().default(''),
    })
    .default({}),
  paths: z
    .object({
      dataDir: z.string().default('./data'),
      sqlitePath: z.string().default('./data/bot.sqlite'),
      personaDir: z.string().default('./config/persona'),
      sandboxCwd: z.string().default('./runtime/sandbox-cwd'),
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
          defaultModel: z.string().default('gemini-3.8-flash-medium'),
          defaultEffort: ReasoningEffortSchema.default('medium'),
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
          defaultEffort: ReasoningEffortSchema.default('medium'),
        })
        .default({}),
      claude: z
        .object({
          enabled: z.boolean().default(true),
          binary: z.string().default('claude'),
          defaultModel: z.string().default('sonnet'),
          defaultEffort: ReasoningEffortSchema.default('medium'),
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
      model: z.string().default('gemini-3.8-flash-low'),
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
  logging: z
    .object({
      level: LogLevelSchema.default('info'),
    })
    .default({}),
});

export type AppConfig = z.infer<typeof AppConfigSchema>;
