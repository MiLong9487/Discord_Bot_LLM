# 資料庫 Schema 與記憶索引設計（SQLite + FTS5）

本專案採用 Node.js 24 LTS 內建 `node:sqlite`（實測 SQLite `3.54.1`，原生支援 WAL、Foreign Keys、JSON1 與 FTS5 `trigram`/`unicode61`，無需原生 C++ 編譯，原生相容 ARM64 與 x86_64）。

---

## 1. SQLite 連線與效能參數

開啟資料庫時強制套用以下 PRAGMA：

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA temp_store = MEMORY;
```

---

## 2. 資料表總覽

1. `schema_migrations` — 版本化 Migration 追蹤
2. `scope_settings` — Guild / Channel / Thread 層級設定（主動發言、冷卻、覆寫 Provider/Model）
3. `sessions` — Discord Scope 對應之 Agent Provider Session 狀態、世代（`/reset`）與人格內容版本（Migration `005`: `persona_revision`）
4. `messages` — Conversation Archive（原始訊息歸檔，含保存期限與處理狀態）
5. `memories` — 長期記憶主表（涵蓋 `episodic`、`semantic`、`self` 三大核心層）
6. `memory_sources` — 記憶與原始訊息之血緣關聯表（支援精準級聯遺忘與去重）
7. `memories_fts_trigram` — FTS5 `trigram` 虛擬表（繁體中文子字串與口語梗檢索）
8. `memories_fts_unicode` — FTS5 `unicode61` 虛擬表（英文、數字、短詞精準檢索）
9. `user_profiles` — 人物檔案主表（依 Scope 隔離，含 `memory_disabled` 個人停用旗標）
10. `user_profile_facts` — 結構化人物屬性與偏好（支援矛盾覆寫與來源記憶級聯失效）
11. `memory_events` — 群聊事件 / 承諾 / 狀態變遷紀錄（事件溯源）
12. `dreaming_runs` — 背景記憶整理（Dreaming）執行紀錄、Watermark 與來源 SHA-256 指紋
13. `provider_usage_logs` — Provider 呼叫次數、Token 用量、延遲、錯誤與額度耗盡紀錄
14. `audit_logs` — 管理指令、記憶刪除、安全攔截審計日誌
15. `command_ownership`（Migration `002` + `003`）— 多後端共用 Bot Token 的 Slash Command 所有權、`application_id` 與定義雜湊追蹤
16. `ai_outbound_messages`（Migration `002`）— 本 AI 後端發出的 Discord 訊息 ID 所有權持久化（避免誤判其他後端訊息之 Reply Trigger）
17. `message_reply_sources`（Migration `004`）— 紀錄每則歸檔 AI 回覆氣泡對應的全部合併使用者來源訊息 ID（獨立於 Discord UI `reply_to_message_id`，供多氣泡與多來源合併遺忘遮蔽）

---

## 3. 完整 DDL 規格（Migration `001_initial.sql`）

### 3.1 Migration 與 Scope 設定

```sql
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
```

### 3.2 Agent Sessions（與長期記憶解耦）

```sql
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
```

### 3.3 Conversation Archive（原始對話歸檔）

```sql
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
  mentioned_user_ids TEXT NOT NULL DEFAULT '[]', -- JSON array of string IDs
  was_addressed INTEGER NOT NULL DEFAULT 0,
  dreamed_at TEXT,
  deleted_at TEXT,
  expires_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_scope_created ON messages(scope_key, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_dreamed ON messages(scope_key, dreamed_at) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_messages_expires ON messages(expires_at) WHERE expires_at IS NOT NULL;
```

### 3.4 長期記憶主表與雙 FTS5 索引

每筆長期記憶皆具備需求指定的全部欄位：唯一識別碼 (`id`)、記憶類型 (`tier` / `category`)、記憶內容 (`content`)、所屬 Scope (`scope_key` / `scope_type` / `guild_id` / `channel_id` / `owner_user_id`)、關聯人物及話題 (`related_user_ids`, `topics`)、來源訊息 ID (`source_message_ids` + `memory_sources`)、建立與更新時間 (`created_at`, `updated_at`)、重要程度 (`importance`)、可信程度 (`confidence`)、最近召回時間 (`last_recalled_at`)。

```sql
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY, -- UUID v4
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
  owner_user_id TEXT, -- 非空代表歸屬特定使用者的個人/DM記憶
  related_user_ids TEXT NOT NULL DEFAULT '[]', -- JSON array of Discord user IDs
  topics TEXT NOT NULL DEFAULT '[]',           -- JSON array of topic tags
  source_message_ids TEXT NOT NULL DEFAULT '[]', -- JSON array of Discord message IDs
  source_fingerprint TEXT, -- SHA-256 of contributing inputs (防遺忘後重播復活)
  epistemic_status TEXT NOT NULL DEFAULT 'confirmed' CHECK (epistemic_status IN (
    'confirmed', 'explicit', 'hearsay', 'speculation', 'joke', 'outdated'
  )),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'forgotten', 'expired')),
  superseded_by TEXT REFERENCES memories(id) ON DELETE SET NULL,
  fact_key TEXT, -- 正規化主題鍵，用於偵測同槽位矛盾更新（例如 pref:food）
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

-- 虛擬表 1：CJK 繁中子字串與口語檢索
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts_trigram USING fts5(
  memory_id UNINDEXED,
  scope_key UNINDEXED,
  content,
  topics,
  tokenize = 'trigram'
);

-- 虛擬表 2：英文、識別詞、1-2 字詞與標籤檢索
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts_unicode USING fts5(
  memory_id UNINDEXED,
  scope_key UNINDEXED,
  content,
  topics,
  tokenize = 'unicode61 remove_diacritics 2'
);
```

> **為何同時維護 `trigram` 與 `unicode61`？**
> - `trigram` 對繁體中文無需外部斷詞器即可精準命中任意 3 字以上子字串（例如「豚骨拉麵」、「期末專題」）。
> - `unicode61` 補齊 1–2 字詞（如「貓」、「TS」、「Go」）與英文單字詞幹匹配。
> - 查詢時於程式層將兩表 BM25 結果合併並搭配 2-gram CJK 覆蓋率計分，零額外依賴即達高召回品質；未來亦可在 `memories` 旁新增 `memory_embeddings` 表無縫升級 Hybrid Vector Search。

### 3.5 人物檔案與結構化屬性（User Profiles）

```sql
CREATE TABLE IF NOT EXISTS user_profiles (
  id TEXT PRIMARY KEY, -- "<profileScope>:<userId>", profileScope = "guild:<gid>" 或 "dm:<uid>"
  profile_scope TEXT NOT NULL, -- "guild:<guildId>" 或 "dm:<userId>"
  guild_id TEXT,
  user_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  aliases TEXT NOT NULL DEFAULT '[]',     -- JSON array of nicknames/aliases
  preferences TEXT NOT NULL DEFAULT '{}', -- JSON summary of active preferences
  interaction_habits TEXT NOT NULL DEFAULT '', -- 互動習慣描述（自然語言）
  summary TEXT NOT NULL DEFAULT '',            -- 衍生人物檔案摘要（由有效記憶合成）
  memory_disabled INTEGER NOT NULL DEFAULT 0,  -- /memory disable 停用個人記憶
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
  slot_key TEXT NOT NULL, -- 例如 "nickname", "food_pref", "timezone", "hobby", "pet"
  value TEXT NOT NULL,
  source_memory_id TEXT REFERENCES memories(id) ON DELETE CASCADE,
  confidence REAL NOT NULL DEFAULT 0.7,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'forgotten')),
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_profile_facts_slot ON user_profile_facts(profile_id, slot_key, status);
CREATE INDEX IF NOT EXISTS idx_profile_facts_mem ON user_profile_facts(source_memory_id);
```

### 3.6 群聊事件、Dreaming、用量與審計

```sql
CREATE TABLE IF NOT EXISTS memory_events (
  id TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL,
  guild_id TEXT,
  event_type TEXT NOT NULL CHECK (event_type IN ('episode', 'commitment', 'state_change', 'milestone')),
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  participants TEXT NOT NULL DEFAULT '[]', -- JSON array of user IDs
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
```

---

## 4. 記憶遺忘級聯機制（Forget Cascade）

當使用者執行 `/memory forget <memory_id | keyword>` 時，**絕不只是標記單一列刪除**，而是在單一 SQLite 交易內同步執行以下 6 步：

1. **驗證權限與 Scope**：確認操作者有權刪除目標記憶（本人個人記憶 / DM 記憶，或管理員於所屬 Guild 刪除）。
2. **標記主記憶為 `forgotten` 並清空敏感文本**（或直接覆寫為 tombstone `[forgotten]` 以保留 `source_fingerprint` 防止 Dreaming 重建，同時不再存留原資訊）。
3. **立即刪除雙 FTS5 索引列**：從 `memories_fts_trigram` 與 `memories_fts_unicode` 移除該 `memory_id`。
4. **級聯清理衍生 `user_profile_facts` 並重建 `user_profiles.summary`**：將 `source_memory_id = target` 的屬性標記為 `forgotten`，並僅以剩餘 `status = 'active'` 的屬性重新合成 `user_profiles.summary` 與 `preferences`。
5. **級聯清理衍生摘要與事件**：
   - 查找所有 `tier = 'episodic'` 且 `category = 'summary'` 中，其 `source_message_ids` 與被遺忘記憶重疊，或文本直接命中被遺忘記憶內容/指紋的衍生摘要：立即將該摘要標記 `forgotten`、移出 FTS5，並將對應 `memory_events` 標記 `forgotten`。
   - 若指定同步清除原始對話或為敏感遺忘，將對應 `messages` 標記 `deleted_at` 並覆寫內容為 `[deleted by user]`。
6. **寫入 `audit_logs` 並使受影響 Session 失效**：記錄審計日誌（不存被遺忘原文）、中止受影響 Scope/Guild 的進行中回合與背景 Dreaming、將受影響 Scope/Guild 的 `sessions.provider_session_id` 清空並遞增 `generation`（避免續接殘留已遺忘資訊的後端 Session），同時清除對應 `RecallLedger` 快取。

> **本機刪除 vs 第三方 Provider 留存邊界**：`/memory forget` 完整清除本機 SQLite 記憶、索引、衍生摘要、人物屬性、歸檔內容與後續 Session 續接；第三方 Coding Agent / LLM Provider 雲端對歷史請求的保留期限依各家服務條款規範，非本專案可強制抹除。

此設計確保滿足核心驗收標準：**「使用者要求忘記資訊後，不會再從本機衍生摘要、人物檔案、索引或續接 Session 中召回該資訊。」**
