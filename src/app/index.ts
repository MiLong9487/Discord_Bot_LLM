import type { AppConfig } from '../config/schema.js';
import { BotDatabase } from '../db/database.js';
import { StructuredLogger, type Logger } from '../logger/index.js';
import {
  AntigravityProvider,
  ClaudeCodeProvider,
  CodexProvider,
  MockProvider,
  type AgentProvider,
} from '../providers/index.js';
import { BotEngine } from './bot-engine.js';

export { BotEngine, type OutboundReplyAdapter, type IncomingMessageContext } from './bot-engine.js';

export function createProductionEngine(
  config: AppConfig,
  logger: Logger = new StructuredLogger(config.logging.level),
): BotEngine {
  const db = new BotDatabase(config.paths.sqlitePath);
  const providers: AgentProvider[] = [];

  if (config.providers.antigravity.enabled) {
    providers.push(new AntigravityProvider(config, logger.child({ provider: 'antigravity' })));
  }
  if (config.providers.claude.enabled) {
    providers.push(new ClaudeCodeProvider(config, logger.child({ provider: 'claude' })));
  }
  if (config.providers.codex.enabled) {
    providers.push(new CodexProvider(config, logger.child({ provider: 'codex' })));
  }
  if (config.providers.primary === 'mock' || providers.length === 0) {
    providers.push(new MockProvider({ id: 'mock' }));
  }

  return new BotEngine({ config, db, logger, providers });
}
