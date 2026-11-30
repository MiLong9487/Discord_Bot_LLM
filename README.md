# Discord Multi-Agent Long-Term Memory Chat Bot

一套通用、獨立、可長期運作於 Linux Server（ARM64 / x86_64）的 **Discord AI 群聊機器人**，採用 **Pragmatic Modular Architecture**，具備持久人格、六層長期記憶（SQLite + 雙 FTS5）、非同步背景記憶整理（Dreaming）、自然群聊引擎，並原生支援與其他功能型後端安全共用同一組 Discord Bot Token。

## 核心特色

- **統一多 Agent Provider 抽象**：支援 **Google Antigravity (`agy`)**、**Anthropic Claude Code (`claude`)**、**OpenAI Codex (`codex`)**，內建健康檢查、額度耗盡熔斷、自動 Fallback 與跨 Provider Handoff；一般聊天強制禁用 Shell、檔案與未授權 MCP 高權限工具，並提供獨立可選的即時上網搜尋（`CHAT_WEB_SEARCH`）、具 SSRF 防護的唯讀連結摘要（`CHAT_READ_LINKS`）、Discord CDN 圖片檢視（`CHAT_READ_IMAGES`）與單回合隔離資料夾音訊／影片讀取（`CHAT_READ_AUDIO` / `CHAT_READ_VIDEO`，預設關閉，原生支援於 Antigravity）。
- **持久獨立人格**：可自訂的 `config/persona/{SOUL,IDENTITY,BEHAVIOR}.md`（由 `config.example/persona/` 範本複製，不進 Git），支援繁體中文自然口語、群內梗、風格檢查器、`lastGood` 熱重載與 KV-Cache 友善的靜態/動態 Prompt 分離。
- **六層獨立長期記憶**：Working / Episodic / Semantic / User Profiles / Self Memory / Conversation Archive；完整實作 `Extraction → Memory Gate → Deduplication → Contradiction Resolution → SQLite + 雙 FTS5 (trigram + unicode61) → Multi-Factor Retrieval → Context Budget + Delta Ledger` 與同步清除衍生摘要的**級聯遺忘**。
- **非同步背景整理（Dreaming）**：依訊息累積、閒置或排程非同步執行，支援獨立低成本 Provider/Model 路由與規則備援，所有寫入皆經 Zod 與程式端驗證。
- **自然群聊引擎**：三帳本群聊狀態、連發合併、忙碌 Backlog 折疊、規則優先之 `ResponseDecisionEngine`、1:1 免 `@` 接話、自然分段回覆與預設關閉之主動發言。
- **多後端共用 Bot Token 安全共存**：非破壞性個別指令同步（SQLite `command_ownership` 保護與衝突拒絕）、可選指令前綴與 Interaction 命名空間、未知 Interaction 零副作用忽略、持久化 `ai_outbound_messages` 區分自家訊息與其他後端訊息、區分主動 `@mention` 與 Reply 自動 mention、前置 Guild/Channel Allowlist 與可配置非聊天過濾，且不更動共用 Bot 的 Presence 或語音狀態。
- **工程化日誌與靜態守衛**：Winston 檔案輪替（`logs/error.log`、`logs/combined.log` 各 5 MB × 5）、Typed Errors（`UserActionError` / `ConfigurationError`）、URL Token 與憑證去敏，以及自動化架構檢查與正式環境依賴檢查。

## 快速開始

```bash
npm install
cp .env.example .env
cp config.example.json config.json
cp -r config.example config
npm run migrate
npm run build
npm run typecheck
npm run check:architecture
npm run check:production
npm test
npm start
```

## Slash Commands

（可透過 `DISCORD_COMMAND_PREFIX` 選擇性加上指令前綴，預設無前綴維持原名稱）

| 指令 | 說明 |
| --- | --- |
| `/provider [name] [global]` | 查看或切換推理後端（Antigravity / Claude Code / Codex） |
| `/model [name] [effort]` | 查看或切換模型與推理強度 |
| `/status` | 檢視系統運行時間、Provider 健康度、Session 與記憶統計 |
| `/reset` | 重建目前對話 Session，完整保留人格與長期記憶 |
| `/stop` | 立即停止目前正在進行的回覆生成 |
| `/memory show \| add \| forget \| disable \| enable` | 檢視、手動新增、級聯遺忘或停用個人長期記憶 |
| `/persona show \| reload \| set` | 檢視、熱重載或更新人格檔（全域管理員） |
| `/proactive status \| on \| off` | 管理本頻道主動發言開關（預設關閉） |

## 開發與技術文件

- [AGENTS.md](AGENTS.md) — 開發規範、依賴方向、程式碼風格與安全不變量
- [docs/architecture.md](docs/architecture.md) — 重構後模組架構、生命週期與多後端共存設計
- [docs/logging.md](docs/logging.md) — Winston 日誌分級、Typed Errors、輪替與去敏規則
- [docs/testing.md](docs/testing.md) — 測試策略、回歸清單與部署後驗收項目
- [docs/03-database-schema.md](docs/03-database-schema.md) — SQLite + 雙 FTS5 資料庫 Schema 與 Migration 說明
- [docs/04-provider-capability-matrix.md](docs/04-provider-capability-matrix.md) — 三大 Agent Provider 能力矩陣與本機實測
- [docs/06-deployment-operations.md](docs/06-deployment-operations.md) — Linux Server / systemd / Docker 部署與維運
- [docs/01-research-analysis.md](docs/01-research-analysis.md) — 初期參考專案分析與授權稽核
- [docs/02-system-architecture.md](docs/02-system-architecture.md) — 初期高階系統設計與威脅模型
- [docs/05-development-plan.md](docs/05-development-plan.md) — 分階段開發計畫與驗收矩陣
