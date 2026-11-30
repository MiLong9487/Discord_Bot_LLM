# Bot 模組架構（Pragmatic Modular Architecture）

本文件說明 `Discord_Bot_LLM` 重構後的模組邊界、依賴方向、生命週期管理與多後端共存設計（完整背景研究與設計決策保留於 [01-research-analysis.md](01-research-analysis.md) 與 [02-system-architecture.md](02-system-architecture.md)）。

## 1. 目錄結構

```text
src/
  index.ts                              啟動入口（dotenv + startBot + logOperationError）
  discord.d.ts                          Discord Client.commands 型別擴充
  app/
    bootstrap.ts                        可取消 startBot() 與冪等 stop() 資源生命週期
    runtime.ts                          createAppRuntime() 依賴組裝（取代原單體 BotEngine）
    commandLoader.ts                    掃描 commands/*/index + 非破壞性指令同步入口
    interactions.ts                     InteractionCreate 路由器（嚴格所有權靜默隔離）
    messageRouter.ts                    MessageCreate 路由器（Allowlist + 訊息所有權 + 主動 @mention 判定）
    lockfile.ts                         單實例 .bot.lock 保護
  commands/<name>/index.ts              8 個獨立 Slash Command 入口（provider/model/status/reset/stop/memory/persona/proactive）
  features/
    providers/                          多 Agent Provider（Antigravity/Codex/Claude/Mock）、熔斷 Fallback（api.ts）
    persona/                            SOUL/IDENTITY/BEHAVIOR 人格管理與 KV-Cache Prompt（api.ts）
    sessions/                           對話歸檔、持久化 Session、per-scope 互斥鎖與去重（api.ts）
    memory/                             六層長期記憶、MemoryGate、雙 FTS5 召回、人物檔案與級聯遺忘（api.ts）
    dreaming/                           獨立非同步背景記憶整理 Worker（api.ts）
    chat/                               三帳本狀態、決策引擎、合併、分段、主動發言、過濾與 ConversationService（api.ts）
    multiBackend/                       指令所有權儲存、AI 訊息所有權儲存與非破壞性指令同步器（api.ts）
  shared/
    config/                             Zod 設定 Schema 與環境載入
    db/                                 SQLite (node:sqlite + FTS5) 與版本化 Migrations（001, 002, 003）
    security/                           Scope 隔離守衛、統一 Scope Policy、SecretFilter、SSRF IP-Pinned HTTP、Prompt Injection 框、環境清洗、Process Group
    discord/                            BotCommand 契約、customId 命名空間、Interaction 錯誤分級、Scope 解析
    logging/                            Winston 輪替日誌、Typed Errors、URL/憑證去敏
scripts/
  check-architecture.mjs                靜態 AST 依賴方向、循環與安全檢查
  check-production.mjs                  純 production 依賴隔離安裝與編譯產物驗證
```

## 2. 依賴方向與靜態邊界

- `shared/` 不知道任何 `features/`、`app/` 或 `commands/`。
- `features/` 不得反向依賴 `app/` 或 `commands/`；跨 feature 通訊一律經過 `features/<target>/api.ts`。
- `commands/<name>/index.ts` 不得依賴 `app/` 或其他 `commands/`，透過狹義結構化 Context 型別宣告所需 feature API。
- `app/` 僅透過 `features/<name>/api.ts` 組裝與驅動功能模組。
- 所有規則皆由 `npm run check:architecture` 以 TypeScript AST 靜態檢查強制落實。

## 3. 多後端共用 Bot Token 共存機制

本系統支援獨立部署，亦可在**不依賴任何特定外部 Bot** 的前提下，與其他功能型後端共用同一組 Discord Bot Token / Application ID：

1. **非破壞性指令同步（`features/multiBackend/commandSync.ts`）**：
   - 以個別 `GET` / `POST` / `PATCH` / `DELETE` 取代破壞性 `REST.put` 批次覆寫。
   - 透過 SQLite `command_ownership` 表驗證 `(scope_key, command_name, discord_command_id, owner_instance_id, application_id)`，僅修改或刪除本後端擁有的指令，並以 SHA-256 定義雜湊略過未變更指令以節省共用 REST 限流。
   - 遇到遠端同名但無法確認所有權的指令時**拒絕覆蓋**，記錄診斷建議（可設定 `DISCORD_COMMAND_PREFIX` 避開命名衝突；`DISCORD_COMMAND_CONFLICT_POLICY=skip|abort`）。
   - **競爭限制說明**：本地 SQLite 所有權表不是跨主機分散式鎖；Discord REST API 亦無原子化同名建立原語，多後端共存時應由部署端設定互斥 `DISCORD_COMMAND_PREFIX` 或指定單一指令註冊者。
2. **Interaction 執行期嚴格所有權與 Scope 隔離（`app/interactions.ts`）**：
   - Slash Command 與 Autocomplete 除比對本地 Handler 外，亦於執行期強制核對 `commandId`、`commandGuildId`（區分 Global vs Guild Scope）、`applicationId` 與持久化 `command_ownership`；未持有所有權或衝突被跳過的同名外部指令一律靜默忽略、零回覆、零副作用（即使 `DISCORD_SYNC_COMMANDS=false` 亦生效）。
   - 非本專案 `DISCORD_INTERACTION_NAMESPACE` 前綴的 Button/Select/Modal 一律靜默忽略；已持有所有權之指令仍套用統一 `evaluateScopePolicy`（僅全域管理員可於未開放範圍執行維運指令）。
3. **AI Outbound Message Ownership 與主動 `@mention` 區分（`features/multiBackend/outboundMessageStore.ts` + `features/chat/messageFilter.ts`）**：
   - 本後端發出的每則 Discord 訊息 ID 持久化寫入 SQLite `ai_outbound_messages`。
   - Reply Trigger 僅對已登記為本後端發出的訊息生效；嚴格區分訊息本文中的主動 `<@botId>` 與 Discord Reply 自動產生的 mention，回覆其他共用 Bot 身分後端的訊息時不會誤觸發 AI。
4. **統一 Scope Policy 與非聊天過濾**：
   - `evaluateScopePolicy`（`shared/security/scopePolicy.ts`）於收訊（封存/記憶/推理前）、Slash Command / Component Interaction、主動發言排程與背景 Dreaming 一致強制執行；`DISCORD_IGNORE_MESSAGE_PREFIXES` / `DISCORD_IGNORE_MESSAGE_PATTERNS` 亦於封存前套用。
5. **非干擾共用 Bot 狀態**：
   - 絕不主動更改 Bot Presence、名稱、頭像，也不訂閱 `GuildVoiceStates`。

## 4. 生命週期、SSRF 防護與資源釋放

`startBot()`（[src/app/bootstrap.ts](../src/app/bootstrap.ts)）支援外部 `AbortSignal` 與 `handleSignals` 控制：
- 預先中止之 Signal 不會配置 Client、DB 或 Lockfile；啟動任一階段拋錯皆自動釋放 `.bot.lock`、DB、Runtime 與 Client。
- 停機時依序停止收訊與 Coalescer → 停止主動排程 → `SessionCoordinator.shutdown()`（取消進行中回合、拒絕等待中佇列任務並等待結束）→ `DreamingWorker.stop()`（中止並等待背景整理收斂）→ 釋放 Provider → 最後才關閉 SQLite。
- `stop()` 為冪等函式；即使單一清理步驟拋錯仍會繼續執行其餘資源釋放。
- 外部連結與 Discord 附件（連結/圖片/音訊/影片）皆共用 `shared/security/safeHttp.ts`，連線直接綁定已驗證 IP（防 DNS Rebinding / TOCTOU）、保留 `Host` / HTTPS SNI 與憑證驗證、繞過 `HTTP(S)_PROXY`、同時限制壓縮前與解壓後大小（防 Zip-bomb），並在日誌中剝離 URL Query 簽章與憑證。
- 外部 Agent 子程序採 Unix Process Group（`detached: true` + `-pid` `SIGTERM`→`SIGKILL`）確保取消與逾時零孤兒程序。
