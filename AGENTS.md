# AGENTS.md — 專案開發規範與架構不變量

本檔案定義 `Discord_Bot_LLM` 專案的 Pragmatic Modular Architecture、程式碼風格、日誌與錯誤處理、安全邊界、多後端相容性與驗證標準。所有貢獻者與 AI Coding Agent 變更程式碼前皆須遵守以下規範。

---

## 1. 專案定位與獨立性

- 本專案是以 Coding Agent CLI / App Server / ACP 作為推理後端的 **通用、獨立長期記憶 Discord AI 群聊機器人**。
- **不是**遠端 Shell / 遠端 Coding Agent 終端機；一般聊天模式禁止開放主機指令執行、檔案讀寫或任意網路存取。
- **完全獨立部署**：不依賴任何外部音樂機器人、其他 Bot repository、跨服務 IPC 或共享資料庫；不硬編碼其他 Bot 的名稱、指令、Discord ID、服務網址或部署路徑。
- **支援共用 Token 多後端共存**：除獨立運行外，亦須能安全與其他任意功能型 Bot 後端共用同一組 Discord Bot Token 與 Application ID。

---

## 2. Pragmatic Modular Architecture（目錄與依賴方向）

```text
src/
  index.ts                         極薄啟動入口（dotenv + startBot + logOperationError）
  discord.d.ts                     Discord Client.commands 型別擴充
  app/                             組裝、啟動/可取消生命週期、指令載入同步、事件路由、單實例鎖
  commands/<name>/index.ts         各 Slash Command 定義、RBAC 與獨立入口（不得互引或引用 app/）
  features/
    providers/                     多 Agent Provider（Antigravity/Codex/Claude/Mock）與熔斷 Fallback（api.ts）
    persona/                       SOUL/IDENTITY/BEHAVIOR 唯讀人格引擎與 KV-Cache Prompt（api.ts）
    sessions/                      對話歸檔、持久化 Session 與 per-scope 互斥鎖（api.ts）
    memory/                        六層記憶、MemoryGate、雙 FTS5 召回、人物檔案與級聯遺忘（api.ts）
    dreaming/                      獨立非同步背景記憶整理 Worker（api.ts）
    chat/                          群聊三帳本、決策引擎、合併、分段、主動發言與對話回合服務（api.ts）
    multiBackend/                  指令所有權儲存、AI 訊息所有權儲存與非破壞性指令同步（api.ts）
  shared/
    config/                        Zod 設定 Schema 與載入器
    db/                            SQLite (node:sqlite + FTS5) 連線與版本化 Migrations
    security/                      Scope 強制隔離、SecretFilter、Prompt Injection 框、環境白名單、Process Group
    discord/                       BotCommand 契約、customId 命名空間、Interaction 錯誤分級、Scope 解析
    logging/                       Winston 輪替日誌、Typed Errors、敏感資訊與 URL Token 去敏
scripts/
  check-architecture.mjs           靜態 AST 依賴方向、循環依賴與多後端安全守衛檢查
  check-production.mjs             純 production 依賴隔離安裝與執行期煙霧驗證
```

### 強制依賴規則（由 `npm run check:architecture` 自動強制驗證）

1. `shared/` 不可依賴 `features/`、`app/` 或 `commands/`。
2. `features/` 不可依賴 `app/` 或 `commands/`。
3. 跨 feature 依賴（`features/<A>` → `features/<B>`）**必須**經過 `features/<B>/api.ts`，禁止引用其他 feature 的內部檔案。
4. `commands/<A>` 不可依賴 `app/` 或其他 `commands/<B>`，引用 feature 時須經過 `features/<F>/api.ts`；指令透過結構化 Context 介面宣告最小相依。
5. `app/` 引用 feature 時須經過 `features/<F>/api.ts`。
6. 全專案不得存在靜態 runtime 循環依賴（type-only imports 不計為 runtime cycle）。
7. **禁止**在任何模組呼叫 `REST.put` 覆寫指令清單，亦**禁止**主動修改共用 Bot 的 Presence（`setPresence`/`setActivity`/`setStatus`）或申請 `GuildVoiceStates`。

---

## 3. 技術棧與程式碼風格

- **語言與執行時期**：TypeScript（`strict: true`、`noUncheckedIndexedAccess: true`、`noImplicitOverride: true`、`NodeNext` ESM）+ Node.js LTS（推薦 v22.13+ / v24 LTS，使用內建 `node:sqlite` + FTS5）。
- **核心依賴**：`discord.js` v14、`zod`、`dotenv`、`winston`；測試採 `vitest`（原生 TypeScript ESM，免維護重複轉譯測試檔）。
- **程式碼風格**：
  - 4 空格縮排、單引號、分號、明確 `.js` 相對路徑副檔名。
  - 檔案命名採 `camelCase`（例如 `commandLoader.ts`、`operationErrors.ts`、`messageRouter.ts`）；公開模組入口統一使用 `api.ts`（features）或 `index.ts`（commands / shared）。
  - 禁止將 Discord Snowflake ID（Guild / Channel / Thread / User / Message / Command ID）轉為 JavaScript `Number`，一律使用 `string`。
  - 禁止引入 Redis、外部向量資料庫或不必要的抽象 Wrapper。
  - 核心純函式決策邏輯（群聊決策、記憶評分、合併視窗、訊息觸發分析）須可注入 `now` 與 `rng` 供確定性測試。
  - 禁止複製非寬鬆授權或無授權參考專案（如 `vvxer/dsh-silicon`、`zoewys/dsh-external-agents`）的程式碼、正則或 Prompt 原文。

---

## 4. Logging 與 Typed Error 規範

詳見 [docs/logging.md](docs/logging.md) 與 [src/shared/logging/README.md](src/shared/logging/README.md)：

- **分級原則（嚴禁以訊息文字猜測等級）**：
  - `UserActionError` → **INFO**（無堆疊）：使用者輸入無效、權限不足、目標不存在、敏感內容拒寫等預期拒絕。
  - `ConfigurationError` → **WARN**（無堆疊）：環境設定缺失/無效、未持有所有權的同名指令衝突、單實例鎖衝突等需維運處理事項。
  - 其他未分類例外 → **ERROR**（保留去敏後原始堆疊）：資料庫、Provider、網路或內部錯誤。
- **記錄入口**：一般邏輯統一呼叫 `logOperationError(error, logger)`；Discord Interaction 邊界一律呼叫 `logInteractionError(error, logger)`（自動正確分級 `10062`、`40060`、`50001`、`50013`、`10008`、`CommandInteractionOptionNotFound`，絕不洩漏含 Interaction Token 的 URL）。
- **日誌輸出與輪替**：
  - `logs/error.log`（僅 ERROR，5 MB × 5 檔）
  - `logs/combined.log`（INFO+ 或 `LOG_LEVEL`，5 MB × 5 檔）
  - Console（未設定 `LOG_LEVEL` 時為 DEBUG+）
  - 測試環境（`VITEST=true` / `NODE_ENV=test` / `LOG_TO_FILE=false`）自動停用檔案寫入。
- **去敏**：所有日誌與回傳 Discord 之錯誤皆須經過 `redactSecrets()` / `sanitizeForLog()`（含 URL 憑證、Discord webhook/interaction URL Token、Bearer、API Key、循環物件與巢狀 `Error.cause`）。

---

## 5. 架構與安全不變量（不可違反）

1. **記憶獨立於 Provider Session**：長期記憶、人物檔案與歸檔由 SQLite 管理；`/reset` 與 Provider 切換必須保留記憶與人格並注入 Handoff Context。
2. **Scope 隔離由程式碼強制執行**：任何讀取 `memories`/`messages`/`user_profiles`/`memory_events` 查詢須經 `resolveReadableScopes(scope)` 綁定 SQL `WHERE`；DM Scope 絕不可寫入或外洩至 Guild 或其他使用者。
3. **人格檔案唯讀與不可覆寫**：`config/persona/{SOUL,IDENTITY,BEHAVIOR}.md`（本機自訂檔位於 gitignored 的 `config/`，範本置於 `config.example/persona/`）與資料目錄隔離，僅全域管理員可修改。
4. **一般聊天雙層工具封鎖**：外部 Agent 子程序須禁用/拒絕 Shell、檔案、網路與未授權 MCP；空隔離 `cwd`；白名單 `env`（絕不傳 `DISCORD_TOKEN`、`ADMIN_USER_IDS`）；Unix `detached: true` + `-pid` Process Group 回收。
5. **Memory Gate 與級聯遺忘**：模型不得直寫 SQLite；所有寫入經 `SecretFilter` 與 `memory_disabled` 檢查；刪除記憶須同交易清除 FTS5、重建 `user_profiles.summary` 並級聯清理受影響之衍生摘要與 `memory_events`。
6. **不可信輸入邊界與 KV-Cache 分離**：所有 Discord 訊息、歷史記憶與檔案以 XML 邊界框轉義並置於動態回合負載，維持系統前綴位元組穩定。
7. **多後端共用 Bot Token 安全契約**：
   - 僅使用非破壞性個別指令 `GET/POST/PATCH/DELETE` 同步，搭配 SQLite `command_ownership` 驗證；無法確認所有權的同名指令一律拒絕覆蓋並輸出診斷。
   - 未知 Slash Command、Autocomplete 及非本專案 `interactionNamespace` 前綴之 Button/Select/Modal 一律靜默忽略，零副作用。
   - 本後端發出的訊息 ID 持久化至 `ai_outbound_messages`，Reply Trigger 僅承認本後端擁有的訊息；嚴格區分主動 `<@botId>` 與 Reply 自動產生的 mention。
   - Guild / Channel Allowlist 與可配置非聊天過濾規則於封存、記憶提取與推理前執行。
   - 管理權限驗證一律 **Fail-Closed**。
8. **資料與 Migration 相容性**：任何 SQLite Schema 變更必須新增遞增 Migration（`src/shared/db/migrations/`）並撰寫舊版升級測試，不得破壞既有資料。

---

## 6. 必要驗證指令

每次修改程式碼後，必須全數通過以下 5 項檢查，且不得削弱或跳過任何安全、隔離與相容性測試：

```bash
npm run build               # 清除 dist 並完整編譯 TypeScript
npm run typecheck           # TypeScript 嚴格型別檢查（tsc --noEmit）
npm run check:architecture  # 靜態 AST 依賴方向、循環依賴與多後端安全規則檢查
npm run check:production    # 隔離純 production 依賴安裝與執行期驗證
npm test                    # 執行全部單元、整合、多後端、生命週期與安全驗收測試
```
