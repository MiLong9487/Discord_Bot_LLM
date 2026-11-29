import type { Migration } from './001_initial.js';

/**
 * Migration 002: Multi-backend shared Discord Bot Token & Application ID coexistence tables.
 * 100% additive and backwards-compatible with existing v1 SQLite databases.
 */
export const MIGRATION_002_MULTI_BACKEND_OWNERSHIP: Migration = {
    version: 2,
    name: '002_multi_backend_ownership',
    sql: `
CREATE TABLE IF NOT EXISTS command_ownership (
  scope_key TEXT NOT NULL,
  command_name TEXT NOT NULL,
  base_name TEXT NOT NULL,
  discord_command_id TEXT NOT NULL,
  owner_instance_id TEXT NOT NULL,
  definition_hash TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (scope_key, command_name)
);

CREATE INDEX IF NOT EXISTS idx_command_ownership_owner
  ON command_ownership(owner_instance_id, scope_key);

CREATE TABLE IF NOT EXISTS ai_outbound_messages (
  discord_message_id TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  guild_id TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ai_outbound_expires
  ON ai_outbound_messages(expires_at);

CREATE INDEX IF NOT EXISTS idx_ai_outbound_scope
  ON ai_outbound_messages(scope_key, created_at DESC);
`,
};
