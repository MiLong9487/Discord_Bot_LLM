import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BotEngine, type OutboundReplyAdapter } from '../src/app/bot-engine.js';
import { loadConfig, type AppConfig } from '../src/config/index.js';
import { BotDatabase } from '../src/db/database.js';
import { createSilentLogger } from '../src/logger/index.js';
import { MockProvider, type AgentProvider } from '../src/providers/index.js';

export interface TestHarness {
  tmpDir: string;
  sqlitePath: string;
  personaDir: string;
  config: AppConfig;
  db: BotDatabase;
  engine: BotEngine;
  cleanup: () => Promise<void>;
}

export function createMemoryAdapter(): {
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
      return `sent-${sent.length}`;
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
} = {}): TestHarness {
  const ownsTmpDir = !options.tmpDir;
  const tmpDir = options.tmpDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'discord-bot-llm-test-'));
  const sqlitePath = path.join(tmpDir, 'bot.sqlite');
  const personaDir = path.join(tmpDir, 'persona');
  const sandboxCwd = path.join(tmpDir, 'sandbox-cwd');

  fs.mkdirSync(personaDir, { recursive: true });
  fs.mkdirSync(sandboxCwd, { recursive: true });

  // Copy real repo persona files if not already present in tmpDir
  const repoPersonaDir = path.resolve(process.cwd(), 'config/persona');
  for (const fname of ['SOUL.md', 'IDENTITY.md', 'BEHAVIOR.md']) {
    const dest = path.join(personaDir, fname);
    if (!fs.existsSync(dest)) {
      const src = path.join(repoPersonaDir, fname);
      fs.copyFileSync(src, dest);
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
    },
  });

  const config: AppConfig = {
    ...base,
    groupChat: {
      ...base.groupChat,
      coalesceWindowMs: options.coalesceWindowMs ?? 0,
      bubbleDelayMs: 0,
      bareMentionDebounceMs: 0,
    },
  };

  const providers = options.providers ?? [
    new MockProvider({ id: 'codex', displayName: 'Mock Codex' }),
    new MockProvider({ id: 'claude', displayName: 'Mock Claude Code' }),
    new MockProvider({ id: 'antigravity', displayName: 'Mock Antigravity' }),
  ];

  const db = new BotDatabase(sqlitePath);
  const engine = new BotEngine({
    config,
    db,
    logger: createSilentLogger(),
    providers,
    now: options.now,
    rng: options.rng,
    useLlmDreaming: options.useLlmDreaming ?? false,
  });

  return {
    tmpDir,
    sqlitePath,
    personaDir,
    config,
    db,
    engine,
    cleanup: async () => {
      await engine.stop();
      db.close();
      if (ownsTmpDir) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  };
}
