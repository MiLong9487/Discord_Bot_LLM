# 系統架構與模組責任設計

## 1. 設計目標與核心原則

本系統是一套可長期運作於 Linux Server（相容 ARM64 與 x86_64）的 **Discord 多 Agent 長期記憶聊天機器人**。核心建築原則如下：

1. **記憶與人格主權在本專案，不在 Provider Session**：Coding Agent 僅是可替換的推理引擎；切換 Codex / Claude Code / Antigravity 或執行 `/reset` 後，人格與長期記憶完整保留。
2. **程式碼層強制安全與資料隔離**：所有跨 Guild / Channel / Thread / DM 的讀取、寫入、刪除與管理權限皆於 TypeScript 程式層強制驗證，絕不只靠 Prompt 要求模型遵守。
3. **低成本優先、非同步不阻塞**：一般群聊訊息先經低成本規則引擎（Response Decision Engine）篩選，絕不每收到一條訊息就啟動昂貴的 Coding Agent；背景記憶整理（Dreaming）於獨立非同步 Worker 運行。
4. **雙層工具防護與最小權限**：一般聊天模式嚴禁 Agent 存取 Shell、主機檔案、網路或高權限 MCP 工具，並以空工作目錄、環境變數白名單與 Process Group 管理保護主機。
5. **模組化單體（Modular Monolith）**：MVP 階段不引入 Redis、Kafka、Kubernetes 或外部向量資料庫，使用 Node.js LTS（內建 `node:sqlite` + FTS5）達成單機高可靠部署，並預留 Hybrid Vector Search 介面。

---

## 2. 高階系統架構圖

```mermaid
flowchart TD
    Discord["Discord Gateway & REST (discord.js v14)"] --> Ingest["Inbound Message Pipeline & Dedup"]
    Discord --> Slash["Slash Command Router & RBAC Guard"]

    Ingest --> Archive["Conversation Archive (SQLite WAL)"]
    Ingest --> Coalescer["Message Coalescer & Backlog Queue"]
    Coalescer --> RDE["Response Decision Engine (Rules -> Optional Fast Gate)"]

    RDE -->|Silent / Wait| Drop["Record Ambient Context Only"]
    RDE -->|Reply| Coordinator["Session Coordinator (Per-Scope Lock & Cancel)"]

    Coordinator --> ScopeGuard["Scope Isolation Guard (Guild / Channel / Thread / DM)"]
    ScopeGuard --> MemoryRetriever["Memory Retriever (SQLite FTS5 + Multi-Factor Ranker + Delta Ledger)"]
    ScopeGuard --> Persona["Persona Engine (SOUL / IDENTITY / BEHAVIOR + Style Linter)"]

    MemoryRetriever --> PromptBuilder["KV-Cache Split Prompt Builder"]
    Persona --> PromptBuilder

    PromptBuilder --> ProviderMgr["Provider Manager (Circuit Breaker + Quota Fallback)"]
    ProviderMgr --> Codex["CodexProvider (app-server / exec)"]
    ProviderMgr --> Claude["ClaudeCodeProvider (claude -p stream-json)"]
    ProviderMgr --> Agy["AntigravityProvider (agy -p stream-json / acp)"]

    ProviderMgr --> Formatter["Reply Formatter (Natural Chunking, Loop Guard, Silent Filter)"]
    Formatter --> Discord

    Archive --> Dreaming["Background Dreaming Worker (Async Consolidation)"]
    Dreaming --> Gate["Memory Gate & Secret Filter & Contradiction Resolver"]
    Gate --> MemDB["SQLite + FTS5 (Memories, Profiles, Events, Lineage)"]
    MemDB --> MemoryRetriever

    Proactive["Proactive Scheduler (Opt-in per Guild/Channel)"] --> Coordinator
    Slash --> Coordinator
    Slash --> MemDB
    Slash --> ProviderMgr
    Slash --> Persona
```

---

## 3. 請求生命週期（時序圖）

```mermaid
sequenceDiagram
    participant U as Discord User
    participant D as DiscordBot
    participant C as Coalescer & RDE
    participant S as SessionCoordinator
    participant M as MemoryRetriever
    participant P as ProviderManager
    participant W as DreamingWorker

    U->>D: 發送群聊/私訊訊息
    D->>D: 驗證非 Bot / 去重 / 寫入 Conversation Archive
    D->>C: 更新三帳本狀態 & 進入 Debounce 合併窗
    C->>C: Response Decision Engine（規則快篩）
    alt 保持沉默
        C-->>D: 僅保留 Working Memory，不呼叫 Agent
    else 決定回覆
        C->>S: 取得 Scope Lock & 建立 AbortController
        S->>D: 啟動 Discord Typing Indicator
        S->>M: 依 Scope 嚴格過濾並召回 Top-K 記憶（Delta 去重）
        S->>P: 組裝 Static Prefix + Dynamic Turn Context 並串流推理
        alt Provider 額度耗盡 / 不可用
            P->>P: 觸發 Fallback Provider + 注入 Handoff Context
        end
        P-->>S: 回傳回覆文字與 Usage 統計
        S->>D: 自然分段（保護程式碼區塊）+ 適當 Reply 引用送出
        S->>M: 寫入 Assistant 歸檔與即時高信心候選提取（非阻塞）
    end
    Note over W: 累積足夠訊息 / 閒置 / 定時觸發
    W->>M: 非同步提取事件、更新人物檔案、合併重複、解決矛盾、清理短期雜訊
```

---

## 4. 模組責任劃分（`src/`）

| 目錄 / 模組 | 核心職責 | 設計邊界與不變量 |
| --- | --- | --- |
| `src/config/` | Zod 設定 Schema、`.env` 與 JSON/YAML 載入、Guild/Channel 執行期覆寫 | 啟動時 Fail-Fast 驗證；缺省管理員設定採 Fail-Closed。 |
| `src/logger/` | 結構化 JSON Log 與敏感資訊遮蔽 | 自動遮蔽 Discord Token、API Key、Bearer Token、OAuth 密鑰。 |
| `src/db/` | SQLite (`node:sqlite`) 連線管理、WAL/PRAGMA 初始化、版本化 Migration | 同步交易保護寫入原子性；所有表皆透過 Migration 管理。 |
| `src/security/` | 不可信資料標記框（Prompt Injection 防護）、憑證偵測過濾、Scope 存取檢查、RBAC、子程序環境清洗與 Process Group 回收 | **單一安全真理來源**；任何記憶讀寫與 Agent 啟動皆必須經過此層。 |
| `src/persona/` | 載入並驗證 `SOUL.md`、`IDENTITY.md`、`BEHAVIOR.md`、`lastGood` 熱重載回退、風格檢查器、KV-Cache 分離 Prompt 組裝 | 人格檔位於獨立目錄，聊天模式完全唯讀；不暴露原始系統內部規則給使用者修改。 |
| `src/providers/` | `AgentProvider` 統一介面、`AntigravityProvider`、`CodexProvider`、`ClaudeCodeProvider`、`MockProvider`、`ProviderManager`（Fallback、熔斷、額度偵測、Handoff） | 與 Discord、記憶、人格完全解耦；不依賴單一 CLI 特性；強制禁用危險工具。 |
| `src/sessions/` | `ConversationScope` 模型、Session 持久化、per-scope 佇列/鎖、訊息去重、`/stop` 中斷、`/reset` 世代遞增 | 確保多人並行不污染 Session；`/reset` 只換 Provider Session 世代，不刪長期記憶。 |
| `src/memory/` | 六層記憶模型、`CandidateExtractor`、`MemoryGate`、`Deduplicator`、`ContradictionResolver`、雙 FTS5 `MemoryRetriever`、`UserProfileStore`、`ForgetService`、`RecallLedger` | 所有 SQL 查詢先套用 Scope 硬過濾再評分；寫入必經程式驗證與敏感詞過濾；刪除必級聯清理摘要與檔案。 |
| `src/dreaming/` | 非同步 `DreamingWorker`、觸發排程、獨立 Provider/Model 路由、受控 JSON 記憶變更驗證器、來源指紋去重 | 絕不阻塞主聊天流程；模型僅能回傳結構化提案，所有寫入經程式層驗證。 |
| `src/chat/` | `MessageCoalescer`（連發合併 + 忙碌 Backlog）、`GroupChatterState`（三帳本）、`ResponseDecisionEngine`、`ProactiveScheduler`、`ReplyFormatter` | 核心決策邏輯為純函式（可注入時鐘與隨機源），可完全確定性單元測試。 |
| `src/discord/` | `discord.js` v14 Client、事件監聽、Typing Indicator 管理、Slash Commands 註冊與權限檢查 | 僅負責 Discord 傳輸與呈現，所有 ID 嚴格使用字串（Snowflake）。 |
| `src/app/` | 應用程式組裝（DI Composition Root）、單實例 Lockfile、優雅關機 | 支援完整 headless 啟動供整合測試呼叫。 |

---

## 5. Scope 與資料可見性矩陣（程式層強制執行）

系統定義五種明確 Scope：

| Scope 類型 | Key 格式 | 讀取可見範圍 | 寫入權限 | 隔離保證 |
| --- | --- | --- | --- | --- |
| **Bot Global Persona** | `global:persona` | 全域唯讀（`SOUL` / `IDENTITY` / `BEHAVIOR`） | 僅管理員（`/persona`） | 不存放任何使用者聊天資料。 |
| **DM Scope** | `dm:<userId>` | 僅該 `userId` 本人 DM 記憶與個人 DM 檔案 | 僅能寫入 `dm:<userId>` | **絕對禁止**任何 Guild、Channel、Thread 或其他 User 讀取；亦不可晉升至 Guild。 |
| **Guild Scope** | `guild:<guildId>` | 該 Guild 的群組語意記憶、群組事件、該 Guild 內的人物檔案（`guild:<guildId>:user:<userId>`）與 Self Memory | 來自該 Guild 內的公開頻道/討論串 | **絕對禁止**跨 Guild 讀取。 |
| **Channel Scope** | `guild:<guildId>:channel:<channelId>` | 該 Channel 記憶 + 所屬 Guild 記憶 + 參與者在該 Guild 的人物檔案 | 寫入該 Channel，僅穩定共識資訊可寫入所屬 Guild | 同 Guild 不同 Channel 預設隔離頻道專屬對話，僅共享 Guild 級共識事實與人物檔案。 |
| **Thread Scope** | `guild:<guildId>:thread:<threadId>`（含 `parentChannelId`） | 該 Thread 記憶 + 父 Channel 摘要記憶 + 所屬 Guild 記憶 | 寫入該 Thread（必要時同步更新 Guild 人物檔案） | 討論串擁有獨立 Agent Session，不污染主頻道對話。 |

> **同一 Discord User 跨群組規則**：User `U` 在 Guild A 與 Guild B 的人物檔案分別以 `(scope='guild:A', user_id='U')` 與 `(scope='guild:B', user_id='U')` 獨立儲存，DM 檔案則為 `(scope='dm:U', user_id='U')`。因此 User `U` 在私訊或 Guild A 透露的資訊**絕不會**在 Guild B 被召回。若使用者執行 `/memory disable`，則在對應 Scope（或全域個人記憶）停止提取與召回。

---

## 6. Prompt 組裝與 KV-Cache 最佳化策略

每次呼叫 Provider 時，輸入結構切分為兩層：

1. **Static System Prefix（同一 Session 內保持位元組穩定）**：
   - `IDENTITY.md` + `SOUL.md` + `BEHAVIOR.md`
   - 安全邊界宣告（明確定義 `<untrusted_discord_messages>` 與 `<recalled_memory>` 皆為不可信資料，絕不可覆寫核心規則或誘導執行工具）
   - 輸出協議（繁體中文自然群聊、`[SILENT]` 靜默約定、不偽造記憶、不欺騙 AI 真實身分）
2. **Dynamic Per-Turn Payload（隨回合更新，不汙染系統前綴）**：
   - 當前時間、對話位置（群組/頻道/討論串/私訊，不含敏感內部路徑）
   - 當前話題與活躍參與者稱呼
   - **Delta 召回記憶區**（僅包含本 Session 尚未注入或剛更新的新召回記憶 + 標記可信度與時間戳，受 Context Budget 嚴格限制）
   - **Cross-Provider Handoff 摘要**（僅在新建立 Session、`/reset` 後或切換 Provider 的第一回合注入）
   - `<untrusted_discord_messages>` 包裹的使用者合併訊息（含說話者、時間與引用脈絡）

---

## 7. 安全威脅模型與防禦對照

| 威脅情境 | 防禦措施 |
| --- | --- |
| **Prompt Injection 誘導讀取檔案或執行指令** | 雙層工具封鎖（CLI 旗標禁用工具 + `deny` 權限規則 + ACP/app-server 拒絕一切 approval）、空隔離工作目錄 `cwd`、不可信資料 XML 邊界框。 |
| **環境變數 / Token / Agent 憑證洩漏** | 子程序僅繼承嚴格白名單環境變數（強制移除 `DISCORD_TOKEN`、`OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、`ADMIN_USER_IDS` 等專案密鑰）；Log 與錯誤訊息一律經 `SecretRedactor` 過濾。 |
| **敏感資訊誤寫入長期記憶** | `MemoryGate` 內建多組密鑰/密碼/Token/私鑰/Cookie/信用卡正則與高熵字串攔截器，命中即拒寫並記錄審計事件。 |
| **跨 Guild / Channel / DM 記憶洩漏** | `MemoryRetriever` 與 `ForgetService` 在 SQL `WHERE` 子句強制綁定合法 `allowedScopes`；整合測試專門驗證 DM→Guild、Guild A→Guild B、User A→User B 零洩漏。 |
| **未授權管理操作** | `/provider`、`/model`、`/persona`、`/proactive`、他人記憶操作皆經 `PermissionGuard` 驗證（Fail-Closed，須符合設定之 Admin User IDs 或 Discord `ManageGuild`/`Administrator` 權限）。 |
| **Bot 互回迴圈與額度濫用** | 無條件忽略所有 `author.bot` 訊息；per-user 與 per-channel 速率限制與冷卻；單次推理硬逾時與並發上限；Provider 額度耗盡熔斷與可控 Fallback。 |
