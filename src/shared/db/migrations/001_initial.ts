import type { DatabaseSync } from 'node:sqlite';

export interface Migration {
    version: number;
    name: string;
    sql: string;
    /** Optional deterministic post-DDL backfill executed inside the exact same migration transaction. */
    run?: (sqlite: DatabaseSync) => void;
}

export const MIGRATION_001_INITIAL: Migration = {
    version: 1,
    name: '001_initial',
    sql: `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS scope_settings (
  scope_key TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('guild', 'channel', 'thread', 'dm')),
  guild_id TEXT,
  channel_id TEXT,
  proactive_enabled INTEGER NOT NULL DEFAULT 0,
  proactive_idle_minutes INTEGER NOT NULL DEFAULT 45,
  proactive_cooldown_minutes INTEGER NOT NULL DEFAULT 120,
  proactive_daily_max INTEGER NOT NULL DEFAULT 3,
  proactive_active_start_hour INTEGER NOT NULL DEFAULT 9,
  proactive_active_end_hour INTEGER NOT NULL DEFAULT 23,
  provider_override TEXT,
  model_override TEXT,
  effort_override TEXT,
  retention_days INTEGER NOT NULL DEFAULT 90,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  scope_key TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('guild', 'channel', 'thread', 'dm')),
  guild_id TEXT,
  channel_id TEXT,
  thread_id TEXT,
  user_id TEXT,
  generation INTEGER NOT NULL DEFAULT 1,
  active_provider TEXT NOT NULL,
  provider_session_id TEXT,
  model TEXT,
  effort TEXT,
  handoff_summary TEXT,
  needs_handoff INTEGER NOT NULL DEFAULT 0,
  turn_count INTEGER NOT NULL DEFAULT 0,
  last_active_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_guild ON sessions(guild_id);
CREATE INDEX IF NOT EXISTS idx_sessions_last_active ON sessions(last_active_at);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  discord_message_id TEXT NOT NULL UNIQUE,
  scope_key TEXT NOT NULL,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('guild', 'channel', 'thread', 'dm')),
  guild_id TEXT,
  channel_id TEXT,
  thread_id TEXT,
  author_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
  content TEXT NOT NULL,
  reply_to_message_id TEXT,
  mentioned_user_ids TEXT NOT NULL DEFAULT '[]',
  was_addressed INTEGER NOT NULL DEFAULT 0,
  dreamed_at TEXT,
  deleted_at TEXT,
  expires_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_scope_created ON messages(scope_key, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_dreamed ON messages(scope_key, dreamed_at) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_messages_expires ON messages(expires_at) WHERE expires_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  tier TEXT NOT NULL CHECK (tier IN ('episodic', 'semantic', 'self')),
  category TEXT NOT NULL CHECK (category IN (
    'fact', 'preference', 'event', 'relationship', 'inside_joke',
    'group_lore', 'commitment', 'summary', 'self_experience', 'explicit'
  )),
  content TEXT NOT NULL,
  normalized_hash TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('guild', 'channel', 'thread', 'dm')),
  guild_id TEXT,
  channel_id TEXT,
  owner_user_id TEXT,
  related_user_ids TEXT NOT NULL DEFAULT '[]',
  topics TEXT NOT NULL DEFAULT '[]',
  source_message_ids TEXT NOT NULL DEFAULT '[]',
  source_fingerprint TEXT,
  epistemic_status TEXT NOT NULL DEFAULT 'confirmed' CHECK (epistemic_status IN (
    'confirmed', 'explicit', 'hearsay', 'speculation', 'joke', 'outdated'
  )),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'forgotten', 'expired')),
  superseded_by TEXT REFERENCES memories(id) ON DELETE SET NULL,
  fact_key TEXT,
  importance REAL NOT NULL DEFAULT 0.5 CHECK (importance >= 0.0 AND importance <= 1.0),
  confidence REAL NOT NULL DEFAULT 0.7 CHECK (confidence >= 0.0 AND confidence <= 1.0),
  recall_count INTEGER NOT NULL DEFAULT 0,
  last_recalled_at TEXT,
  expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memories_scope_status ON memories(scope_key, status, tier);
CREATE INDEX IF NOT EXISTS idx_memories_guild_status ON memories(guild_id, status);
CREATE INDEX IF NOT EXISTS idx_memories_fact_key ON memories(scope_key, fact_key) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_memories_hash ON memories(scope_key, normalized_hash) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_memories_owner ON memories(owner_user_id, status);

CREATE TABLE IF NOT EXISTS memory_sources (
  memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  discord_message_id TEXT NOT NULL,
  PRIMARY KEY (memory_id, discord_message_id)
);

CREATE INDEX IF NOT EXISTS idx_memory_sources_msg ON memory_sources(discord_message_id);

CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts_trigram USING fts5(
  memory_id UNINDEXED,
  scope_key UNINDEXED,
  content,
  topics,
  tokenize = 'trigram'
);

CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts_unicode USING fts5(
  memory_id UNINDEXED,
  scope_key UNINDEXED,
  content,
  topics,
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS user_profiles (
  id TEXT PRIMARY KEY,
  profile_scope TEXT NOT NULL,
  guild_id TEXT,
  user_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  aliases TEXT NOT NULL DEFAULT '[]',
  preferences TEXT NOT NULL DEFAULT '{}',
  interaction_habits TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  memory_disabled INTEGER NOT NULL DEFAULT 0,
  message_count INTEGER NOT NULL DEFAULT 0,
  last_seen_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(profile_scope, user_id)
);

CREATE INDEX IF NOT EXISTS idx_profiles_user ON user_profiles(user_id);

CREATE TABLE IF NOT EXISTS user_profile_facts (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES user_profiles(id) ON DELETE CASCADE,
  slot_key TEXT NOT NULL,
  value TEXT NOT NULL,
  source_memory_id TEXT REFERENCES memories(id) ON DELETE CASCADE,
  confidence REAL NOT NULL DEFAULT 0.7,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'forgotten')),
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_profile_facts_slot ON user_profile_facts(profile_id, slot_key, status);
CREATE INDEX IF NOT EXISTS idx_profile_facts_mem ON user_profile_facts(source_memory_id);

CREATE TABLE IF NOT EXISTS memory_events (
  id TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL,
  guild_id TEXT,
  event_type TEXT NOT NULL CHECK (event_type IN ('episode', 'commitment', 'state_change', 'milestone')),
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  participants TEXT NOT NULL DEFAULT '[]',
  source_memory_ids TEXT NOT NULL DEFAULT '[]',
  source_message_ids TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'resolved', 'forgotten')),
  occurred_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_scope_status ON memory_events(scope_key, status, occurred_at DESC);

CREATE TABLE IF NOT EXISTS dreaming_runs (
  id TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL,
  trigger_reason TEXT NOT NULL CHECK (trigger_reason IN ('message_threshold', 'idle', 'scheduled', 'manual')),
  provider_name TEXT NOT NULL,
  model_name TEXT,
  messages_processed INTEGER NOT NULL DEFAULT 0,
  memories_added INTEGER NOT NULL DEFAULT 0,
  memories_superseded INTEGER NOT NULL DEFAULT 0,
  memories_merged INTEGER NOT NULL DEFAULT 0,
  watermark_message_id INTEGER,
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'skipped')),
  error_message TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS provider_usage_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider_name TEXT NOT NULL,
  model_name TEXT,
  purpose TEXT NOT NULL CHECK (purpose IN ('chat', 'decision_gate', 'dreaming', 'probe')),
  scope_key TEXT,
  input_tokens INTEGER DEFAULT 0,
  output_tokens INTEGER DEFAULT 0,
  cached_tokens INTEGER DEFAULT 0,
  total_tokens INTEGER DEFAULT 0,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('ok', 'quota_exhausted', 'timeout', 'cancelled', 'error')),
  error_code TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_user_id TEXT NOT NULL,
  action TEXT NOT NULL,
  scope_key TEXT,
  target_id TEXT,
  details TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
`,
};
