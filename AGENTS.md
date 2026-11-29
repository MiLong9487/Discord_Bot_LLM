# AGENTS.md — 專案開發規範與架構不變量

本檔案定義 `Discord_Bot_LLM` 專案的開發準則、安全邊界與驗證標準。所有貢獻者與 AI Coding Agent 變更程式碼前皆須遵守以下規範。

---

## 1. 專案定位

- 本專案是以 Coding Agent CLI / App Server / ACP 作為推理後端的 **長期記憶 Discord 群聊機器人**。
- **不是**遠端 Shell / 遠端 Coding Agent 終端機；一般聊天模式禁止開放主機指令執行、檔案讀寫或任意網路存取。
- **不是** DSH / QQ 外掛移植專案；不依賴 Cordis、DSH 或 OneBot。

---

## 2. 技術棧與執行環境

- **語言與執行時期**：TypeScript（`strict: true`、ESM）+ Node.js LTS（推薦 v22/v24 LTS；本專案使用內建 `node:sqlite` 搭配 FTS5，避免原生 C++ 編譯並確保 ARM64 & x86_64 相容）。
- **核心依賴**：`discord.js` v14、`zod`；測試使用 `vitest`。
- **禁止事項**：
  - 禁止將 Discord Snowflake ID（Guild / Channel / Thread / User / Message ID）轉為 JavaScript `Number`，一律使用 `string`。
  - 禁止在一般功能中引入 Redis、外部向量資料庫或微服務拆分（MVP 維持單機 SQLite 模組化單體）。
  - 禁止複製非寬鬆授權或無授權參考專案（特別是 `vvxer/dsh-silicon` [PolyForm Noncommercial] 與 `zoewys/dsh-external-agents` [無授權]）的程式碼、正則或 Prompt 原文。

---

## 3. 架構不變量（不可違反）

1. **記憶獨立於 Provider Session**
   - 所有長期記憶、人物檔案與對話歸檔必須由本專案 SQLite 管理。
   - `/reset` 與 Provider 切換必須保留全部長期記憶與人格，並於新 Session 首輪注入 Handoff Context。
2. **Scope 隔離由程式碼強制執行**
   - 任何讀取 `memories`、`messages`、`user_profiles`、`memory_events` 的查詢皆必須經過 `resolveReadableScopes(scope)` 並在 SQL `WHERE` 子句強制綁定。
   - DM Scope (`dm:<userId>`) 的資料**絕不可**寫入或晉升至任何 Guild/Channel，也絕不可被其他使用者讀取。
3. **人格檔案唯讀與不可覆寫**
   - `config/persona/{SOUL,IDENTITY,BEHAVIOR}.md` 與資料目錄隔離，僅管理員可變更；不可由聊天模型或記憶寫入工具修改。
4. **一般聊天雙層工具封鎖**
   - 每個外部 Agent Provider 啟動子程序時，必須同時滿足：
     1. 透過官方旗標/設定禁用或拒絕所有本機 Shell、檔案讀寫、網路與未授權 MCP 工具。
     2. `cwd` 指向獨立空沙箱目錄（絕不指向 repo 根目錄或資料目錄）。
     3. 子程序 `env` 嚴格白名單化，絕不傳遞 `DISCORD_TOKEN`、`ADMIN_USER_IDS` 等專案憑證。
     4. Unix 使用 `detached: true` 建立 Process Group，取消或逾時時以 `-pid`（`SIGTERM` → `SIGKILL`）完整回收子樹。
5. **記憶寫入必須經過程式驗證（Memory Gate）**
   - 禁止讓模型直接執行 SQL 或任意改寫記憶表。
   - 任何寫入記憶前必須經過 `SecretFilter`（阻擋 Token、密碼、私鑰、API Key 等）與 `memory_disabled` 檢查。
6. **遺忘必須級聯（Cascading Forget）**
   - 刪除記憶時，必須在同一個交易內清除 FTS5 索引、失效衍生 `user_profile_facts`、重建 `user_profiles.summary`、失效受影響的 `episodic` 衍生摘要與 `memory_events`。
7. **不可信輸入邊界**
   - 所有 Discord 訊息、使用者名稱、附件文字、外部內容與歷史記憶注入 Prompt 時，必須包覆在明確標記的不可信資料區塊（如 `<untrusted_discord_messages>`）中，絕不與系統指示混淆。
8. **靜態前綴與動態脈絡分離**
   - System Prompt 只放穩定人格、互動原則與安全邊界；時間、說話者、召回記憶與當前話題置於每回合動態負載中，維持 Prompt Cache 命中率。

---

## 4. 程式碼風格與錯誤處理

- 所有公開模組介面使用明確 TypeScript 型別，禁止在業務邏輯濫用 `any`。
- 所有外部輸入（環境變數、設定檔、Slash Command 參數、LLM 結構化 JSON 輸出）一律先經 `zod` 驗證。
- 核心決策邏輯（群聊發言決策、記憶評分、合併視窗、風格檢查）應設計為**純函式**（可注入 `now` 與 `rng`），方便確定性單元測試。
- 結構化日誌與回傳 Discord 的錯誤訊息皆須經過 `redactSecrets()`，嚴禁洩漏原始 CLI stderr 中的憑證或內部檔案路徑。
- 所有管理指令權限驗證一律 **Fail-Closed**：未配置管理員時預設拒絕。

---

## 5. 開發與驗證指令

```bash
npm run typecheck   # TypeScript 嚴格型別檢查（tsc --noEmit）
npm test            # 執行全部單元、整合、安全與驗收測試（vitest）
npm run build       # 編譯 dist/
npm run dev         # 開發模式啟動
```

每次修改程式碼後，必須至少通過 `npm run typecheck` 與 `npm test`，且不得削弱或跳過任何安全與隔離測試。
