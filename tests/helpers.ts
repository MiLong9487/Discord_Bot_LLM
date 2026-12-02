import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAppRuntime, type AppRuntime } from '../src/app/runtime.js';
import type { FetchLike, OutboundReplyAdapter } from '../src/features/chat/api.js';
import { MockProvider, type AgentProvider } from '../src/features/providers/api.js';
import { loadConfig, type AppConfig } from '../src/shared/config/index.js';
import { BotDatabase } from '../src/shared/db/database.js';
import { createSilentLogger } from '../src/shared/logging/index.js';
import type { HostnameLookupFn } from '../src/shared/security/index.js';

export interface TestHarness {
    tmpDir: string;
    sqlitePath: string;
    personaDir: string;
    config: AppConfig;
    db: BotDatabase;
    runtime: AppRuntime;
    cleanup: () => Promise<void>;
}

export function createMemoryAdapter(idPrefix = 'sent'): {
    adapter: OutboundReplyAdapter;
    sent: Array<{ text: string; replyToMessageId?: string }>;
    typingStarted: number;
    typingStopped: number;
} {
    const sent: Array<{ text: string; replyToMessageId?: string }> = [];
    let typingStarted = 0;
    let typingStopped = 0;
    const adapter: OutboundReplyAdapter = {
        startTyping: () => {
            typingStarted++;
            return () => {
                typingStopped++;
            };
        },
        sendBubble: async (text, options) => {
            sent.push({ text, replyToMessageId: options.replyToMessageId });
            return `${idPrefix}-${sent.length}`;
        },
    };
    return {
        adapter,
        sent,
        get typingStarted() {
            return typingStarted;
        },
        get typingStopped() {
            return typingStopped;
        },
    };
}

export function createTestHarness(options: {
    tmpDir?: string;
    providers?: AgentProvider[];
    primaryProvider?: AppConfig['providers']['primary'];
    fallbackOrder?: AppConfig['providers']['fallbackOrder'];
    adminUserIds?: string[];
    coalesceWindowMs?: number;
    now?: () => number;
    rng?: () => number;
    useLlmDreaming?: boolean;
    discordOverrides?: Partial<AppConfig['discord']>;
    groupChatOverrides?: Partial<AppConfig['groupChat']>;
    proactiveOverrides?: Partial<AppConfig['proactive']>;
    toolsOverrides?: Partial<AppConfig['tools']>;
    fetchImpl?: FetchLike;
    urlLookup?: HostnameLookupFn;
    onProactiveAdapter?: (
        scope: import('../src/shared/security/index.js').ConversationScope,
    ) => Promise<OutboundReplyAdapter | null> | OutboundReplyAdapter | null;
} = {}): TestHarness {
    const ownsTmpDir = !options.tmpDir;
    const tmpDir = options.tmpDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'discord-bot-llm-test-'));
    const sqlitePath = path.join(tmpDir, 'bot.sqlite');
    const personaDir = path.join(tmpDir, 'persona');
    const sandboxCwd = path.join(tmpDir, 'sandbox-cwd');

    fs.mkdirSync(personaDir, { recursive: true });
    fs.mkdirSync(sandboxCwd, { recursive: true });

    const repoPersonaDir = path.resolve(process.cwd(), 'config.example/persona');
    for (const fname of ['SOUL.md', 'IDENTITY.md', 'BEHAVIOR.md']) {
        const dest = path.join(personaDir, fname);
        if (!fs.existsSync(dest)) {
            fs.copyFileSync(path.join(repoPersonaDir, fname), dest);
        }
    }

    const base = loadConfig({
        cwd: tmpDir,
        loadDotenv: false,
        env: {
            SQLITE_PATH: sqlitePath,
            DATA_DIR: tmpDir,
            PERSONA_DIR: personaDir,
            SANDBOX_CWD: sandboxCwd,
            DEFAULT_PROVIDER: options.primaryProvider ?? 'codex',
            PROVIDER_FALLBACK_ORDER: (options.fallbackOrder ?? ['codex', 'claude', 'antigravity']).join(','),
            ADMIN_USER_IDS: (options.adminUserIds ?? ['admin-1']).join(','),
            DREAMING_ENABLED: 'true',
            DREAMING_MESSAGE_THRESHOLD: '4',
            LOG_TO_FILE: 'false',
        },
    });

    const config: AppConfig = {
        ...base,
        discord: {
            ...base.discord,
            ...options.discordOverrides,
        },
        tools: {
            ...base.tools,
            ...options.toolsOverrides,
        },
        groupChat: {
            ...base.groupChat,
            coalesceWindowMs: options.coalesceWindowMs ?? 0,
            bubbleDelayMs: 0,
            bareMentionDebounceMs: 0,
            ...options.groupChatOverrides,
        },
        proactive: {
            ...base.proactive,
            ...options.proactiveOverrides,
        },
    };

    const providers = options.providers ?? [
        new MockProvider({ id: 'codex', displayName: 'Mock Codex' }),
        new MockProvider({ id: 'claude', displayName: 'Mock Claude Code' }),
        new MockProvider({ id: 'antigravity', displayName: 'Mock Antigravity' }),
    ];

    const db = new BotDatabase(sqlitePath);
    const runtime = createAppRuntime({
        config,
        db,
        logger: createSilentLogger(),
        providers,
        now: options.now,
        rng: options.rng,
        useLlmDreaming: options.useLlmDreaming ?? false,
        fetchImpl: options.fetchImpl,
        urlLookup: options.urlLookup,
        onProactiveAdapter: options.onProactiveAdapter,
    });

    return {
        tmpDir,
        sqlitePath,
        personaDir,
        config,
        db,
        runtime,
        cleanup: async () => {
            await runtime.stop();
            db.close();
            if (ownsTmpDir) {
                fs.rmSync(tmpDir, { recursive: true, force: true });
            }
        },
    };
}
