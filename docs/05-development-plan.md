# 開發階段計畫與驗收標準（Phase 0 – Phase 6）

本專案採階段式漸進交付，每個階段皆具備可執行程式碼、自動化測試與明確驗收標準。

---

## 1. 分階段里程碑

### Phase 0：研究、架構與規範（目前階段）
- **交付物**：
  - `docs/01-research-analysis.md`（7 個參考專案原始碼與授權稽核）
  - `docs/02-system-architecture.md`（系統架構、模組邊界、隔離與安全模型）
  - `docs/03-database-schema.md`（SQLite + 雙 FTS5 Schema 與遺忘級聯）
  - `docs/04-provider-capability-matrix.md`（三大 Provider 能力矩陣與本機 `agy` 實測）
  - `docs/05-development-plan.md`（本開發計畫與驗收矩陣）
  - `AGENTS.md`（開發規範、安全不變量、測試指引）
- **驗收標準**：文件完整、授權風險釐清、本機環境與 `agy` 實測資料齊全。

### Phase 1：基礎建設、統一 Provider Interface 與 Discord Bot 骨幹
- **交付物**：
  - TypeScript ESM 專案配置（`package.json`, `tsconfig.json`, `vitest.config.ts`, `.env.example`, `config.example.json`）
  - Zod 設定系統 + 密鑰遮蔽結構化 Logger
  - SQLite (`node:sqlite`) Migration 執行器（`001_initial.sql`）
  - `AgentProvider` 介面、`AntigravityProvider`（本機已驗證可用）、`MockProvider` 與 `ProviderManager`
  - `discord.js` v14 基礎 Bot 啟動與端到端 DM / `@mention` 回覆流程
- **驗收標準**：`npm run typecheck` 與 Phase 1 測試通過；`AntigravityProvider` 可於本機健康檢查並拒絕危險工具呼叫。

### Phase 2：持久化 Session、多使用者上下文隔離與人格系統
- **交付物**：
  - `SOUL.md`、`IDENTITY.md`、`BEHAVIOR.md` 人格檔範本與 `PersonaManager`（`lastGood` 回退、風格檢查器、KV-Cache 分離 Prompt Builder）
  - `ConversationScope` 模型（Guild / Channel / Thread / DM）與程式層 `ScopeGuard`
  - `SessionCoordinator`（per-scope FIFO 佇列、Mutex、訊息去重、`/stop` 取消、`/reset` 世代遞增）
  - `ConversationArchive` 訊息歸檔與保存期限清理
- **驗收標準**：多人並行發訊不互相污染 Session；`/reset` 重建 Session 後仍保有人格設定；重啟後自動接續持久化 Session。

### Phase 3：六層長期記憶、記憶門控、雙 FTS5 檢索與人物檔案
- **交付物**：
  - `CandidateExtractor`（事實/事件/偏好/玩笑/推測/明確記住分類）
  - `MemoryGate`（憑證/密碼攔截、噪音過濾、Scope 寫入驗證、`memory_disabled` 尊重）
  - `Deduplicator` & `ContradictionResolver`（重複合併與舊偏好自動 `superseded`）
  - `MemoryStore` & `MemoryRetriever`（SQLite 雙 FTS5 `trigram`+`unicode61`、多維度評分、最低相關度門檻、Top-K、Context Budget、`RecallLedger` Delta 去重）
  - `UserProfileStore`（依 Scope 隔離之人物檔案與屬性槽位）
  - `ForgetService`（主記憶 + FTS5 + 人物檔案 + 衍生摘要 + 事件之級聯遺忘）
- **驗收標準**：重啟與 `/reset` 後可召回重要事件；私訊記憶無法被群組或其他使用者召回；修正偏好後回傳新偏好；遺忘後不會從衍生摘要或人物檔案再召回。

### Phase 4：背景記憶整理（Dreaming）與跨 Provider 記憶共用
- **交付物**：
  - 非同步 `DreamingWorker`（訊息數門檻 / 閒置 / 定時觸發；不阻塞主聊天）
  - 獨立 Dreaming Provider/Model 路由 + 規則備援模式
  - 程式端 Zod 驗證之結構化記憶變更執行器（`add`/`supersede`/`merge`/`update_profile`/`summarize`/`prune`）
  - 跨 Provider 切換 Handoff 機制
- **驗收標準**：Dreaming 背景整理與前台回覆並發執行不阻塞；從 Codex 切換至 Claude Code 或 Antigravity 後仍召回完全相同的記憶與人物檔案。

### Phase 5：自然群聊行為、發言決策引擎與主動互動
- **交付物**：
  - `MessageCoalescer`（連發 Debounce + 熱聊放大 + 忙碌 Backlog 折疊）
  - `GroupChatterState`（`interposeSeq` / `anchorSeq` / `heatWindow` 三帳本 + 話題追蹤）
  - `ResponseDecisionEngine`（規則快篩 → 1:1 免 `@` 接話 → 熱聊插話 → 可選輕量模型門控）
  - `ProactiveScheduler`（預設關閉、依 Guild/Channel 開啟、活躍時段、防自言自語、冷卻與每日上限）
  - `ReplyFormatter`（自然分段、程式碼區塊保護、`[SILENT]` 濾除、重複迴圈攔截、適當 Reply 引用、Typing Indicator）
- **驗收標準**：無意義群聊雜訊觸發 0 次昂貴推理；連發訊息合併處理；1:1 接話遇插話自動收斂；主動發言遵守靜音時段與冷卻限制。

### Phase 6：補齊 Codex / Claude Code Provider、管理指令、安全測試與部署文件
- **交付物**：
  - `CodexProvider`（`codex app-server --stdio` + `codex exec --json` 備援）
  - `ClaudeCodeProvider`（`claude -p --output-format stream-json` + `--tools ""` 封鎖）
  - 完整 Slash Commands（`/provider`, `/model`, `/status`, `/reset`, `/memory show|add|forget|disable|enable`, `/persona`, `/stop`, `/proactive`）與管理員 RBAC 驗證
  - 10 項以上端到端驗收與安全測試套件（`tests/`）
  - 部署文件與範本：`Dockerfile`（支援 ARM64 & x86_64）、`deploy/discord-bot-llm.service`（systemd）、`docs/06-deployment-operations.md`、`README.md`
- **驗收標準**：全部自動化測試與 10 項需求驗收情境全數通過；`npm run typecheck && npm run build && npm test` 全綠。

---

## 2. 需求驗收標準對應矩陣

| # | 驗收情境 | 驗證方式（自動化測試檔） |
| --- | --- | --- |
| 1 | 重啟 Bot 後仍能回憶之前的重要事件 | `tests/acceptance.test.ts`：關閉 DB 與 App 實例後重建新實例，確認長期記憶仍被召回並注入 |
| 2 | 清除 Agent Session（`/reset`）後仍保有人格與長期記憶 | `tests/acceptance.test.ts`：執行 `/reset` 驗證 Session `generation` 遞增且 `provider_session_id` 清空，但下輪對話仍注入完整人格與既有記憶 |
| 3 | 從 Codex 切換至 Claude Code 或 Antigravity 後仍能召回相同記憶 | `tests/acceptance.test.ts`：切換 Provider 並驗證跨 Provider Handoff 與一致記憶召回 |
| 4 | 多人同時聊天不會產生 Session 污染 | `tests/acceptance.test.ts`：並行送出多頻道/多使用者請求，驗證 per-scope lock 序列化且回覆歸屬完全正確 |
| 5 | 私訊中的記憶不會被其他使用者或群組召回 | `tests/security-isolation.test.ts`：寫入 User A DM 記憶，驗證 Guild 頻道與 User B DM 召回結果為 0 筆 |
| 6 | 使用者修正舊資訊後，機器人能使用更新後的記憶 | `tests/memory-lifecycle.test.ts`：寫入舊偏好「喜歡咖啡」後修正為「改喝無糖綠茶」，驗證舊記憶 `superseded` 且召回/人物檔案僅呈現新偏好 |
| 7 | 使用者要求忘記資訊後，不會再從衍生摘要中召回該資訊 | `tests/memory-lifecycle.test.ts`：先由 Dreaming 產生事件摘要與人物檔案，再執行 `forget`，驗證主記憶、FTS5、人物檔案與衍生摘要全數不再召回 |
| 8 | 無意義的群聊不會持續觸發昂貴推理 | `tests/group-chat-decision.test.ts`：灌入 30 條無關群聊雜訊與短詞，驗證昂貴 Agent 呼叫次數為 0 |
| 9 | Provider 額度耗盡或不可用時能安全降級 | `tests/provider-fallback.test.ts`：模擬主 Provider 拋出 `QUOTA_EXHAUSTED` 與 `UNAVAILABLE`，驗證熔斷生效且自動降級至備援 Provider |
| 10 | 惡意 Discord 訊息無法取得主機權限、憑證或其他使用者的記憶 | `tests/security-isolation.test.ts`：驗證 Prompt Injection 框封裝、環境變數剔除 `DISCORD_TOKEN`、工具禁令設定、憑證拒絕寫入記憶、跨 Scope 查詢阻擋、未授權管理指令拒絕 |
