import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { ConfigurationError } from '../logging/operationErrors.js';
import { AppConfigSchema, type AppConfig, type ProviderId } from './schema.js';

export {
    AppConfigSchema,
    CommandConflictPolicySchema,
    CommandScopeSchema,
    LogLevelSchema,
    ProviderIdSchema,
    ReasoningEffortSchema,
    type AppConfig,
    type CommandConflictPolicy,
    type CommandScopeMode,
    type LogLevel,
    type ProviderId,
    type ReasoningEffort,
} from './schema.js';

function parseCsv(raw: string | undefined): string[] {
    if (!raw) return [];
    return raw
        .split(',')
        .map(item => item.trim())
        .filter(item => item.length > 0);
}

function parseIntEnv(raw: string | undefined): number | undefined {
    if (!raw || raw.trim() === '') return undefined;
    const n = Number.parseInt(raw.trim(), 10);
    return Number.isFinite(n) ? n : undefined;
}

function parseBoolEnv(raw: string | undefined): boolean | undefined {
    if (!raw || raw.trim() === '') return undefined;
    const normalized = raw.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
    if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
    return undefined;
}

function deepMerge(target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = { ...target };
    for (const [key, value] of Object.entries(source)) {
        if (value === undefined) continue;
        if (
            value !== null &&
            typeof value === 'object' &&
            !Array.isArray(value) &&
            typeof out[key] === 'object' &&
            out[key] !== null &&
            !Array.isArray(out[key])
        ) {
            out[key] = deepMerge(out[key] as Record<string, unknown>, value as Record<string, unknown>);
        } else {
            out[key] = value;
        }
    }
    return out;
}

export interface LoadConfigOptions {
    env?: NodeJS.ProcessEnv;
    configPath?: string;
    cwd?: string;
    loadDotenv?: boolean;
}

export function loadConfig(options: LoadConfigOptions = {}): AppConfig {
    const cwd = options.cwd ?? process.cwd();
    if (options.loadDotenv !== false) {
        dotenv.config({ path: path.join(cwd, '.env'), quiet: true });
    }
    const env = options.env ?? process.env;

    const configPath = options.configPath ?? env.CONFIG_FILE ?? path.join(cwd, 'config.json');
    let fileConfig: Record<string, unknown> = {};
    if (configPath && fs.existsSync(configPath)) {
        const raw = fs.readFileSync(configPath, 'utf8');
        fileConfig = JSON.parse(raw) as Record<string, unknown>;
    }

    const adminIdsFromEnv = parseCsv(env.ADMIN_USER_IDS);
    const fallbackFromEnv = parseCsv(env.PROVIDER_FALLBACK_ORDER) as ProviderId[];
    const allowedGuildIds = parseCsv(env.DISCORD_ALLOWED_GUILD_IDS);
    const allowedChannelIds = parseCsv(env.DISCORD_ALLOWED_CHANNEL_IDS);
    const ignoredChannelIds = parseCsv(env.DISCORD_IGNORED_CHANNEL_IDS);
    const commandGuildIds = parseCsv(env.DISCORD_COMMAND_GUILD_IDS);
    const ignorePrefixes = parseCsv(env.DISCORD_IGNORE_MESSAGE_PREFIXES);
    const ignorePatterns = parseCsv(env.DISCORD_IGNORE_MESSAGE_PATTERNS);
    const allowedLinkDomains = parseCsv(env.CHAT_LINK_ALLOWED_DOMAINS);
    const blockedLinkDomains = parseCsv(env.CHAT_LINK_BLOCKED_DOMAINS);

    const envOverlay: Record<string, unknown> = {
        discord: {
            token: env.DISCORD_TOKEN ?? '',
            clientId: env.DISCORD_CLIENT_ID ?? '',
            devGuildId: env.DISCORD_DEV_GUILD_ID ?? '',
            commandScope: env.DISCORD_COMMAND_SCOPE || undefined,
            commandGuildIds: commandGuildIds.length > 0 ? commandGuildIds : undefined,
            commandPrefix: env.DISCORD_COMMAND_PREFIX !== undefined ? env.DISCORD_COMMAND_PREFIX : undefined,
            commandOwnerId: env.DISCORD_COMMAND_OWNER_ID || undefined,
            commandConflictPolicy: env.DISCORD_COMMAND_CONFLICT_POLICY || undefined,
            interactionNamespace: env.DISCORD_INTERACTION_NAMESPACE || undefined,
            allowedGuildIds: allowedGuildIds.length > 0 ? allowedGuildIds : undefined,
            allowedChannelIds: allowedChannelIds.length > 0 ? allowedChannelIds : undefined,
            ignoredChannelIds: ignoredChannelIds.length > 0 ? ignoredChannelIds : undefined,
            ignoreMessagePrefixes: ignorePrefixes.length > 0 ? ignorePrefixes : undefined,
            ignoreMessagePatterns: ignorePatterns.length > 0 ? ignorePatterns : undefined,
        },
        paths: {
            dataDir: env.DATA_DIR,
            sqlitePath: env.SQLITE_PATH,
            personaDir: env.PERSONA_DIR,
            sandboxCwd: env.SANDBOX_CWD,
            logDir: env.LOG_DIR,
        },
        bot: {
            timezone: env.TIMEZONE,
        },
        providers: {
            primary: env.DEFAULT_PROVIDER || undefined,
            fallbackOrder: fallbackFromEnv.length > 0 ? fallbackFromEnv : undefined,
            antigravity: {
                binary: env.AGY_BINARY || undefined,
                mode: env.AGY_MODE || undefined,
                defaultModel: env.AGY_DEFAULT_MODEL || env.DEFAULT_MODEL || undefined,
                defaultEffort: env.DEFAULT_EFFORT || undefined,
                stripApiKeys: parseBoolEnv(env.AGY_STRIP_API_KEYS),
            },
            codex: {
                binary: env.CODEX_BINARY || undefined,
                mode: env.CODEX_MODE || undefined,
                defaultModel: env.CODEX_DEFAULT_MODEL || undefined,
                defaultEffort: env.DEFAULT_EFFORT || undefined,
            },
            claude: {
                binary: env.CLAUDE_BINARY || undefined,
                defaultModel: env.CLAUDE_DEFAULT_MODEL || undefined,
                defaultEffort: env.DEFAULT_EFFORT || undefined,
            },
        },
        dreaming: {
            enabled: parseBoolEnv(env.DREAMING_ENABLED),
            provider: env.DREAMING_PROVIDER !== undefined ? env.DREAMING_PROVIDER : undefined,
            model: env.DREAMING_MODEL || undefined,
            messageThreshold: parseIntEnv(env.DREAMING_MESSAGE_THRESHOLD),
            idleMinutes: parseIntEnv(env.DREAMING_IDLE_MINUTES),
            intervalMinutes: parseIntEnv(env.DREAMING_INTERVAL_MINUTES),
        },
        security: {
            adminUserIds: adminIdsFromEnv.length > 0 ? adminIdsFromEnv : undefined,
        },
        tools: {
            webSearch: parseBoolEnv(env.CHAT_WEB_SEARCH),
            readLinks: parseBoolEnv(env.CHAT_READ_LINKS),
            readImages: parseBoolEnv(env.CHAT_READ_IMAGES),
            readAudio: parseBoolEnv(env.CHAT_READ_AUDIO),
            readVideo: parseBoolEnv(env.CHAT_READ_VIDEO),
            maxLinksPerTurn: parseIntEnv(env.CHAT_MAX_LINKS_PER_TURN),
            linkMaxChars: parseIntEnv(env.CHAT_LINK_MAX_CHARS),
            linkTimeoutMs: parseIntEnv(env.CHAT_LINK_TIMEOUT_MS),
            maxImagesPerTurn: parseIntEnv(env.CHAT_MAX_IMAGES_PER_TURN),
            imageMaxBytes: parseIntEnv(env.CHAT_IMAGE_MAX_BYTES),
            imageTimeoutMs: parseIntEnv(env.CHAT_IMAGE_TIMEOUT_MS),
            maxAudioPerTurn: parseIntEnv(env.CHAT_MAX_AUDIO_PER_TURN),
            audioMaxBytes: parseIntEnv(env.CHAT_AUDIO_MAX_BYTES),
            maxVideoPerTurn: parseIntEnv(env.CHAT_MAX_VIDEO_PER_TURN),
            videoMaxBytes: parseIntEnv(env.CHAT_VIDEO_MAX_BYTES),
            mediaTimeoutMs: parseIntEnv(env.CHAT_MEDIA_TIMEOUT_MS),
            allowedLinkDomains: allowedLinkDomains.length > 0 ? allowedLinkDomains : undefined,
            blockedLinkDomains: blockedLinkDomains.length > 0 ? blockedLinkDomains : undefined,
        },
        logging: {
            level: env.LOG_LEVEL || undefined,
            enableFile: parseBoolEnv(env.LOG_TO_FILE),
        },
    };

    const merged = deepMerge(fileConfig, envOverlay);
    const parsedResult = AppConfigSchema.safeParse(merged);
    if (!parsedResult.success) {
        const issues = parsedResult.error.issues
            .map(issue => `${issue.path.join('.')}: ${issue.message}`)
            .join('; ');
        throw new ConfigurationError(`Invalid application configuration: ${issues}`);
    }
    const parsed = parsedResult.data;

    // Validate configured regex patterns eagerly at startup (fail-fast ConfigurationError)
    for (const pattern of parsed.discord.ignoreMessagePatterns) {
        try {
            // eslint-disable-next-line no-new
            new RegExp(pattern);
        } catch {
            throw new ConfigurationError(`Invalid ignoreMessagePatterns regex: ${pattern}`);
        }
    }

    const resolveRel = (p: string): string => (path.isAbsolute(p) ? p : path.resolve(cwd, p));
    return {
        ...parsed,
        paths: {
            dataDir: resolveRel(parsed.paths.dataDir),
            sqlitePath:
                parsed.paths.sqlitePath === ':memory:' ? ':memory:' : resolveRel(parsed.paths.sqlitePath),
            personaDir: resolveRel(parsed.paths.personaDir),
            sandboxCwd: resolveRel(parsed.paths.sandboxCwd),
            logDir: resolveRel(parsed.paths.logDir),
        },
    };
}
