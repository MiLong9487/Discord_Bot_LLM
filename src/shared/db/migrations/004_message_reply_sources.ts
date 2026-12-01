import type { Migration } from './001_initial.js';

/**
 * Migration 004: Maps every archived assistant reply bubble to ALL user message IDs
 * in the coalesced turn batch (decoupling Discord UI replyToMessageId from internal
 * forget-cascade redaction so multi-bubble and non-primary coalesced echoes are redacted).
 */
export const MIGRATION_004_MESSAGE_REPLY_SOURCES: Migration = {
    version: 4,
    name: '004_message_reply_sources',
    sql: `
CREATE TABLE IF NOT EXISTS message_reply_sources (
  assistant_discord_message_id TEXT NOT NULL,
  source_discord_message_id TEXT NOT NULL,
  PRIMARY KEY (assistant_discord_message_id, source_discord_message_id)
);

CREATE INDEX IF NOT EXISTS idx_message_reply_sources_source
  ON message_reply_sources(source_discord_message_id);
`,
};
