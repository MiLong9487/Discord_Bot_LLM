# Discord Multi-Agent Long-Term Memory Chat Bot

一套可長期運作於 Linux Server（ARM64 / x86_64）、具備**持久人格、六層長期記憶（SQLite + 雙 FTS5）、背景記憶整理（Dreaming）與自然群聊行為**的 Discord AI 群友系統，以官方 Coding Agent CLI / App Server / ACP 作為可抽換推理後端。

## 核心特色

- **統一多 Agent Provider 抽象**：支援 **Google Antigravity (`agy`)**、**Anthropic Claude Code (`claude`)**、**OpenAI Codex (`codex`)**，內建健康檢查、額度耗盡熔斷、自動 Fallback 與跨 Provider Handoff；一般聊天強制禁用 Shell、檔案、網路與 MCP 高權限工具。
- **持久獨立人格**：可編輯的 `config/persona/{SOUL,IDENTITY,BEHAVIOR}.md`，支援繁體中文自然口語、群內梗、風格檢查器、`lastGood` 熱重載與 KV-Cache 友善的靜態/動態 Prompt 分離。
- **六層獨立長期記憶**：Working Memory、Episodic Memory、Semantic Memory、User Profiles、Self Memory、Conversation Archive；完整實作 `Candidate Extraction → Memory Gate → Deduplication → Contradiction Resolution → SQLite + 雙 FTS5 (trigram + unicode61) → Multi-Factor Retrieval → Context Budget + Delta Ledger`，以及同步清理衍生摘要與人物檔案的**級聯遺忘**。
- **非同步背景整理（Dreaming）**：依訊息累積、閒置或排程非同步執行，支援獨立低成本 Provider/Model 路由與規則備援，所有寫入皆經 Zod 與程式端驗證。
- **自然群聊引擎**：三帳本群聊狀態、連發訊息合併、忙碌 Backlog 折疊、規則優先之 `ResponseDecisionEngine`（無意義群聊零昂貴呼叫）、1:1 免 `@` 接話、自然分段回覆與預設關閉之低打擾主動發言。
- **嚴格隔離與安全**：Guild / Channel / Thread / DM / User 程式層強制隔離（私訊絕不外洩）、Prompt Injection 不可信邊界框、憑證拒寫記憶、子程序環境變數白名單、Unix Process Group 回收與 Fail-Closed 管理權限。

## 架構與設計文件

- [docs/01-research-analysis.md](docs/01-research-analysis.md) — 參考專案原始碼與授權條款分析
- [docs/02-system-architecture.md](docs/02-system-architecture.md) — 系統架構、模組責任、隔離與安全模型
- [docs/03-database-schema.md](docs/03-database-schema.md) — SQLite + 雙 FTS5 資料庫 Schema 與級聯遺忘
- [docs/04-provider-capability-matrix.md](docs/04-provider-capability-matrix.md) — 三大 Agent Provider 能力矩陣與本機實測
- [docs/05-development-plan.md](docs/05-development-plan.md) — 分階段開發計畫與驗收標準
- [docs/06-deployment-operations.md](docs/06-deployment-operations.md) — Linux Server / systemd / Docker 部署與維運
- [AGENTS.md](AGENTS.md) — 開發規範與架構不變量

## 快速開始

```bash
npm install
cp .env.example .env
cp config.example.json config.json
npm run migrate
npm run typecheck
npm test
npm run build
npm start
```

## Slash Commands

| 指令 | 說明 |
| --- | --- |
| `/provider [name] [global]` | 查看或切換推理後端（Antigravity / Claude Code / Codex） |
| `/model [name] [effort]` | 查看或切換模型與推理強度 |
| `/status` | 檢視系統運行時間、Provider 健康度、Session 與記憶統計 |
| `/reset` | 重建目前對話 Session，完整保留人格與長期記憶 |
| `/stop` | 立即停止目前正在進行的回覆生成 |
| `/memory show \| add \| forget \| disable \| enable` | 檢視、手動新增、級聯遺忘或停用個人長期記憶 |
| `/persona show \| reload \| set` | 檢視、熱重載或更新人格檔（管理員） |
| `/proactive status \| on \| off` | 管理本頻道主動發言開關（預設關閉） |
