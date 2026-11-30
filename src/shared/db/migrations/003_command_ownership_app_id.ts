import type { Migration } from './001_initial.js';

/**
 * Migration 003: Pin command_ownership records to Discord Application ID and index by command ID
 * for fast runtime interaction ownership verification.
 */
export const MIGRATION_003_COMMAND_OWNERSHIP_APP_ID: Migration = {
    version: 3,
    name: '003_command_ownership_app_id',
    sql: `
ALTER TABLE command_ownership ADD COLUMN application_id TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_command_ownership_cmd_id
  ON command_ownership(discord_command_id);
`,
};
