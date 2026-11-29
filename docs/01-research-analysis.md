# Phase 0 前置研究：參考開源專案分析與設計取捨

本文件記錄實作前對 7 個參考開源專案（皆屬於或延伸自 DeepSeek Harness / DSH 生態）的原始碼、架構文件與授權條款調查結果，作為本專案獨立架構設計的決策依據。

> **Clean-Room 開發原則**：本專案為獨立建立之 Discord AI 群聊機器人，**不直接移植任何 DSH 程式碼或檔案**，亦不依賴 DSH / Cordis / QQ / OneBot 執行時期；對非寬鬆授權或無授權之專案嚴格僅吸收公開協議與架構概念，所有程式碼皆從零獨立實作。

---

## 1. 授權條款稽核表

| 參考專案 | 調查版本 / 類型 | 授權條款 | 法律與採用限制 |
| --- | --- | --- | --- |
| [icewindwillow/DSH-bot](https://github.com/icewindwillow/DSH-bot) | DSH QQ 多模組群聊伴侶系統 | **MIT**（含 `THIRD_PARTY_NOTICES.md`，上游 Tencent/tr1v3r 片段同為 MIT） | 寬鬆開源；不引入 QQ/DSH patch 程式碼與第三方素材，僅吸收架構設計。 |
| [flyinstar/dsh-qq-bridge](https://github.com/flyinstar/dsh-qq-bridge) | OneBot/NapCat ↔ DSH 橋接與記憶/群聊引擎 | **MIT** | 寬鬆開源；純函式核心設計（群聊三帳本、記憶計分、Delta 召回、風格檢查）具高度參考價值。 |
| [yyh-001/dsh-companion](https://github.com/yyh-001/dsh-companion) | 輕量伴侶人格與 Markdown 記憶外掛 | **MIT** | 寬鬆開源；參考 `SOUL` 唯讀護欄、預算溢出自癒機制與自然氣泡分段概念。 |
| [kakabuxiangdong/qq-bot-pro](https://github.com/kakabuxiangdong/qq-bot-pro) | QQ Bot 增強與雙層工具限制外掛 | **MIT**（貼圖生成腳本引用 Windows 系統字體，未含圖片） | 寬鬆開源；核心借鏡「Schema 隱藏 + 執行期白名單」雙層工具防線與 fail-closed 原則。 |
| [harryzhz/dsh-external-agents](https://github.com/harryzhz/dsh-external-agents) | 外部 Coding Agent Runtime（Codex / Claude Code / Antigravity） | **MIT** | 寬鬆開源；參考零宿主依賴 Runtime 抽象、`codex app-server` 與 ACP 實戰踩坑。 |
| [vvxer/dsh-silicon](https://github.com/vvxer/dsh-silicon) | 矽基保留（長期記憶與 LoRA 代理） | **PolyForm Noncommercial 1.0.0** | **嚴禁商業使用，禁止複製程式碼、正則或中文 Prompt 模板**；僅吸收「靜態前綴/動態尾段分離」、「原始逐字歸檔 + 層級摘要」等一般架構原則並 clean-room 重寫。 |
| [zoewys/dsh-external-agents](https://github.com/zoewys/dsh-external-agents) | ACP 外部 Agent 驅動與安全邊界 | **無 LICENSE（預設 All Rights Reserved）** | **嚴禁複製程式碼或衍生檔案**；僅研究公開 ACP 規格、官方 CLI 旗標與安全工程原則（如 Process Group 清理、stderr 去敏、權限讀回驗證），全數 clean-room 實作。 |

---

## 2. 七大核心主題原始碼洞察

### 2.1 長期記憶：提取、門控、儲存、召回與更新

1. **原始歸檔與抽象分離**（見 `dsh-silicon`、`dsh-qq-bridge`、`DSH-bot`）
   - 三者皆避免只靠 LLM Session 壓縮（Compaction）維持記憶，因為壓縮必然遺失細節並容易導致人格漂移。
   - 較佳架構是 **原始對話歸檔（Conversation Archive）+ 結構化長期記憶 + 人物狀態/檔案 + 週期性摘要**。
2. **禁止無條件寫入與模型直寫資料庫**（見 `DSH-bot`、`dsh-qq-bridge`）
   - `DSH-bot` 預設關閉模型端 `memory_write/forget/update`，改由獨立背景分類器評估訊息的持久性、重要性、敏感度與歸屬對象。
   - `dsh-qq-bridge` 透過欄位級 `upsert`/`remove` 與 90% 保留率守衛防止模型覆寫整檔造成失憶，並以 `存疑` / `未核實` 標記區分群內傳聞與穩定事實。
3. **事件溯源的人物可變狀態**（見 `DSH-bot` `person-state-helper.js`）
   - 將「生病 → 康復」、「喜歡 A → 改喜歡 B」等可變狀態區分為歷史事件（`mem_events`）與目前投影狀態（`person_states`），避免舊狀態與新狀態互相矛盾。
   - 透過來源指紋（SHA-256）與來源訊息 ID 追蹤摘要血緣，才能在 `/memory forget` 時同步清除衍生摘要，防止「已遺忘資訊從摘要復活」。
4. **多維度確定性召回與 Context Budget**（見 `dsh-qq-bridge` `memory-select.js`、`dsh-silicon`）
   - `dsh-qq-bridge` 在計分前先做硬性 Scope 過濾，再結合 **實體命中（人物/別名/梗）+ 詞彙重疊（CJK bigram + 英文 token）+ 時間衰減 + 顯著性（召回頻率/釘選）+ 類型先驗 - 過期懲罰**，並以 Context Budget 打包。
   - `dsh-silicon` 提醒了兩大關鍵：
     1. 必須設定**最低相關度門檻**，否則「早安」之類寒暄也會塞滿 3000 字無關記憶。
     2. 排除已在目前上下文視窗內的訊息 ID，且召回結果按時間排序。
5. **抗膨脹 Delta 召回與 KV-Cache 友善注入**（見 `dsh-qq-bridge` `recallLedger`、`DSH-bot`、`dsh-silicon`）
   - 將**慢變靜態區**（人格 `SOUL`/`IDENTITY`/`BEHAVIOR`、穩定群組規則）置於 System Prompt 前綴；將**快變動態區**（本輪說話者、召回記憶、時間、近期話題）置於使用者訊息前/尾段，大幅提升 Prompt Cache 命中率。
   - 同一 Session 內已注入過的記憶以 `recallLedger` 紀錄，後續回合僅增量注入新召回條目，避免每回合重複注入 4–6k 字導致提早觸發壓縮。

### 2.2 群聊訊息合併、上下文感知與發言決策

1. **三帳本狀態模型**（見 `dsh-qq-bridge` `chatter.js`）
   - 將群聊狀態拆分為三個獨立計數器，徹底解決狀態互相干擾：
     - `interposeSeq`（他人發言計數）：判斷 1 對 1 免 `@` 接話期間是否被第三者插話。
     - `anchorSeq`（他人 + 自身發言計數）：判斷目標訊息是否已被新訊息推遠，決定是否需要 Discord Reply 引用。
     - `heatWindow`（滑動時間窗）：計算近 N 秒內的訊息數與不重複發言人數，判定目前是否為熱聊群組。
2. **多段漏斗式發言決策（Response Decision Engine）**（見 `DSH-bot`、`dsh-qq-bridge`、`qq-bot-pro`）
   - **Stage 0（零成本規則硬篩）**：忽略自己與其他 Bot（防迴圈）、per-sender 冷卻與反迴圈節流、頻道允許名單。
   - **Stage 1（明確觸發）**：DM、`@mention`、Reply 機器人訊息；若只是空叫名字（「小安？」），等待 2–3 秒防抖看對方是否補第二句。
   - **Stage 2（免 `@` 短時接話）**：同一說話者在 3 分鐘內延續對話、未達連續回合上限、無人插話、未 `@` 他人，直接接話。
   - **Stage 3（群聊插話 / 熱聊決策）**：僅在群組熱聊或命中關鍵喚醒詞、未 `@` 他人且非純雜訊時，先經低成本規則與遞增保底機率（pity curve）過濾，必要時才交由輕量模型（System-1）判斷，且插話成功**不授予** 1:1 連續接話視窗，避免機器人搶走群內話題。
   - **Stage 4（生成中/後保護）**：偵測 `[SILENT]` / `SKIP` 靜默輸出、6-gram 重複迴圈熔斷、20 秒內雙字元重複回覆攔截、生成期間若有大量新訊息則評估過時草稿。
3. **連續訊息合併與忙碌積壓（Coalescing + Backlog）**（見 `dsh-qq-bridge` `batch.js` / `backlog.js`）
   - 短時間連發訊息透過 Debounce（如 1.8s，最長 5s）合併成單一推理請求；熱聊期間自動拉長觀察窗（2x）以聽完上下文。
   - 若該 Scope 正有推理執行中，新訊息進入 Backlog 佇列，待回合結束時合併為帶相對時間（`剛剛`、`30 秒前`）的摘要一次處理，保留開頭 2 條與最新尾段，避免排隊雪崩。

### 2.3 人格持久化與說話風格控制

- **人格與記憶嚴格隔離**（見 `dsh-companion`、`dsh-qq-bridge`）：人格檔（`SOUL.md`、`IDENTITY.md`、`BEHAVIOR.md`）存放於獨立唯讀設定目錄，任何聊天工具或記憶寫入皆不可修改人格，避免遭群內 Prompt Injection 竄改性格。
- **底色 + 點綴性格分層**（見 `dsh-qq-bridge` `persona.js`）：最多 1 個核心「底色」常駐，其餘特質作為情境觸發的「點綴」，避免多特質平均化變成毫無特色的客服。
- **反客服風格檢查與熱重載回退**（見 `dsh-qq-bridge` `style.js` / `docfile.js`）：保留 `lastGood` 快取，編修人格檔出錯時安全回退；以自然語氣護欄避免百科全書式長文、過度客服用語與強制條列，同時遵守「不欺騙真實 AI 身分」原則。

### 2.4 主動發言與低打擾喚醒

- **預設關閉，依 Guild/Channel 授權**（符合本專案需求）。
- **嚴格多門檻防騷擾**（見 `dsh-qq-bridge`、`qq-bot-pro`、`DSH-bot`）：
  - 活躍時段限制（如 09:00–23:00，可依時區配置）。
  - **禁止自言自語**：必須滿足 `lastBotSpeakAt < lastUserMessageAt`。
  - 閒置下限（如 ≥45 分鐘）與新鮮上限（如 ≤24 小時，避免吵醒已荒廢頻道）。
  - 兩次主動發言間隔冷卻（如 ≥2 小時）與每日上限（如 ≤3 次/日）。
  - 掃描時每次最多喚醒 1 個頻道，且主動發言失敗或回傳 `[SILENT]` 仍消耗冷卻，不發送錯誤道歉訊息。

### 2.5 外部 Agent Runtime 串接與安全邊界

從 `harryzhz/dsh-external-agents`、`zoewys/dsh-external-agents`、`qq-bot-pro/tool-restrict.mjs` 及本機實測 `agy v1.5.20` 歸納出最關鍵的工程經驗：

1. **三種 Coding Agent 的官方非互動介面各有差異，絕不可假設能力對等**：
   - **OpenAI Codex**：支援 `codex app-server --stdio`（JSON-RPC 2.0 狀態化串流，支援 `thread/start`、`thread/resume`、`turn/start`、`turn/interrupt`、`sandbox: "read-only"`、`approvalPolicy: "never"`）與 `codex exec --json`；需注意 `codex app-server` 不支援 `-p/--profile` 且應停用 hooks（`features.hooks=false`）。
   - **Anthropic Claude Code**：支援 `claude -p --output-format stream-json --verbose --include-partial-messages --tools "" --disallowedTools ... --permission-mode dontAsk --disable-slash-commands --resume <id>`；需注意 `~/.claude/settings.json` 的 `env` 優先權與非同步子程序清理。
   - **Google Antigravity (`agy`)**：本機實測 `v1.5.20` 支援：
     - `agy -p --output-format stream-json --disable-slash-commands --conversation <id> --model <m> --effort <e> --settings '<json>'`：實測驗證可在 `--settings` 中設定 `"toolPermission": "strict"` 與全稱 `deny` 規則（`command(*)`、`unsandboxed(*)`、`read_file(*)`、`write_file(*)`、`read_url(*)`、`execute_url(*)`、`download_url(*)`、`mcp(*)`），確實阻擋 Shell 與檔案讀取並回傳 `usage` 統計與 `conversation_id`！
     - `agy acp --stdio`（支援 `--process-per-session` 或獨立 `--app-data-dir` 避免 SQLite WAL 競爭）；若採 ACP 需處理 `session/resume -> session/load -> session/new` 回退、偵測 `⚠ agent executor error:` 假成功訊息，並注意剔除 `SSH_CONNECTION`/`SSH_CLIENT`/`SSH_TTY` 與可能劫持 OAuth 訂閱額度的環境變數。
2. **雙層工具封鎖與行程隔離（Defense in Depth）**：
   - 僅靠 Prompt 告訴 Agent「不要用工具」絕對不安全；必須同時實施：(a) Provider 層級禁用/拒絕所有高權限工具（`--tools ""` / `--settings` deny / `sandbox: read-only` + 拒絕一切 approval RPC）；(b) 空隔離工作目錄 `cwd`；(c) 子程序環境變數白名單（絕不傳遞 `DISCORD_TOKEN` 等密鑰）；(d) Unix Process Group (`detached: true`, `-pid` `SIGTERM`→`SIGKILL`) 確保中斷/逾時不殘留孤兒行程；(e) stderr 敏感資訊去敏。
3. **跨 Provider 記憶與 Session 解耦**：
   - Provider Session 只是短期推理快取，不是長期記憶來源。當使用者 `/reset`、切換 Provider 或觸發 Quota Fallback 時，新建 Provider Session 並由本專案記憶系統自動注入人格 + 近期對話接力摘要（Handoff）+ 召回長期記憶，無縫延續同一位「群友」。

---

## 3. 針對 Discord 的關鍵修正（避免照搬 QQ 設計）

| 參考專案的 QQ/DSH 做法 | 為何不適合 Discord | 本專案的 Discord 原生設計 |
| --- | --- | --- |
| `Number(userId)` 轉數字 ID | Discord Snowflake 為 64-bit 整數，轉 JS `Number` 會遺失精確度 | 所有 `guildId`、`channelId`、`threadId`、`userId`、`messageId` 嚴格使用 `string` |
| 全域單一 `PEOPLE.md` / `COGNITION.md` 或跨群組姓名合併 | 多伺服器 Discord Bot 會導致 A 群隱私洩漏到 B 群，且使用者暱稱可任意更改 | 以 `(scope_type, guild_id, channel_id, thread_id, user_id)` 嚴格隔離；人物檔案以 `(guild_id, user_id)` 或 `dm:<user_id>` 為主鍵 |
| `exchanges.json` 將 DM 與群聊互相注入 | 直接違反私訊隔離需求，造成嚴重隱私外洩 | 程式碼層強制封鎖 DM 記憶流向任何 Guild/Channel，且不同使用者 DM 完全隔離 |
| 暴露 `read`/`glob`/`grep` 給聊天 Agent | 群友 Prompt Injection 可讀取 `.env`、資料庫或他人對話記錄 | 一般聊天模式**零本機檔案/Shell/網路/MCP 工具**，記憶與指令完全由宿主程式受控處理 |
| 透過 `cordis.patch.yml` / 字串補丁修改 `node_modules` | 脆弱、不可維護、綁死 DSH | 原生 TypeScript + `discord.js` v14 模組化單體架構，零 monkey-patch |
| `globalThis.__qqbot*` 全域狀態與同步 `Atomics.wait` 鎖 | 多頻道並行時發生說話者錯亂與阻塞 Node Event Loop | 明確的 `TurnContext` 物件 + per-scope 非同步佇列/互斥鎖 + SQLite WAL 交易 |
| 純 JSON 檔全量載入記憶 | 群聊長期累積後 Token 爆量且搜尋緩慢 | SQLite + 雙 FTS5（`trigram` 支援繁中子字串 + `unicode61` 支援英數）+ Top-K + Context Budget |
