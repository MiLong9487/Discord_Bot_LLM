# Agent Provider 能力矩陣與整合規格

本文件記錄實際執行環境偵測結果，以及 OpenAI Codex、Anthropic Claude Code、Google Antigravity 三種 Coding Agent 推理後端的官方介面、能力差異、工具封鎖機制與降級策略。

---

## 1. 本機環境實測盤點（2026-11-29）

| 元件 | 偵測結果 | 版本 / 路徑 | 備註 |
| --- | --- | --- | --- |
| 作業系統 / 架構 | Linux Debian 13 (`aarch64` / ARM64) | `Linux 6.12.118+deb13-arm64` | 原生驗證 ARM64 相容性 |
| Node.js LTS | 已安裝 | `v24.22.3` (`~/.local/bin/node`) | 內建 `node:sqlite` (`SQLite 3.54.1`) 實測原生支援 FTS5 `unicode61` 與 `trigram` |
| Google Antigravity (`agy`) | **已安裝且已實機驗證** | `v1.5.21` (`~/.local/bin/agy`) | 實測 `agy models`、`agy -p --output-format stream-json`、`agy acp`、`--conversation` 恢復、以及 `--settings` 嚴格 `deny` 阻擋 Shell/讀檔皆運作正常 |
| Anthropic Claude Code (`claude`) | **已安裝且已實機驗證** | `v2.1.333` (`~/.local/bin/claude`) | 實測 `stream-json`、`--system-prompt`、`--effort`、`--tools ""` 與 `sonnet` / `haiku` 皆正常回應 |
| OpenAI Codex (`codex`) | **已安裝且已實機驗證** | `v0.172.0` (`~/.local/bin/codex`) | 實測 `codex app-server --stdio` 搭配 `gpt-6.2-sol` / `gpt-6-luna` 正常回應。注意：`--sandbox read-only` 僅限制寫入而非主機唯讀隔離，部署時須配合專用低權限 Unix 使用者或容器隔離敏感檔案 |

---

## 2. 三大 Provider 官方介面與能力矩陣

> 原則：優先使用官方非互動 CLI、app-server、ACP 或官方 SDK；**絕不逆向私有 API、不擷取 OAuth Token、不繞過使用限制**。

| 能力維度 | OpenAI Codex (`codex`) | Anthropic Claude Code (`claude`) | Google Antigravity (`agy`) |
| --- | --- | --- | --- |
| **主要串接介面** | 1. `codex app-server --stdio`（JSON-RPC 2.0 狀態化）<br>2. `codex exec --json`（NDJSON 非互動備援） | `claude -p --output-format stream-json --verbose --include-partial-messages`（官方 Headless CLI） | 1. `agy -p --output-format stream-json`（本機 v1.5.20 實測驗證）<br>2. `agy acp --stdio`（可選 ACP 模式） |
| **合法登入繼承** | 繼承既有 `codex login` 狀態（或環境設定） | 繼承既有 `claude login` 狀態 | 繼承既有 `agy` 登入狀態（剔除干擾 Keychain/OAuth 的 `SSH_*` 與多餘 `GEMINI_API_KEY`） |
| **可用性檢查** | `codex --version` + 啟動探測 | `claude --version` + 認證狀態檢查 | `agy --version` + `agy models` |
| **Session 新建 / 恢復** | `thread/start` / `thread/resume`（或 `codex exec resume <id>`） | 取得 `session_id` 後以 `--resume <session_id>` 恢復 | 取得 `conversation_id` 後以 `--conversation <id>` 恢復（ACP 模式採 `session/resume -> session/load -> session/new`） |
| **串流接收** | `item/agentMessage/delta`（app-server）或 JSONL event（exec） | `stream_event` / `assistant` NDJSON 串流 | `step_update`（`step_type: "agent_response"`, `text_delta`）與 `result` NDJSON |
| **模型選擇** | `--model <m>` / `turn/start.model` | `--model <m>`（支援別名 `sonnet`/`opus`/`haiku` 或完整 ID） | `--model <m>`（動態由 `agy models` 取得，如 `gemini-4-neon-high`、`gemini-3.8-flash-low` 等） |
| **推理強度（Effort）** | `-c model_reasoning_effort=<level>` / `turn/start.effort`（視模型支援） | `--effort <level>`（視 CLI 版本與模型支援，需能力探測） | `--effort <low\|medium\|high\|xhigh\|max>`（v1.5.20 實測支援） |
| **請求取消** | `turn/interrupt` + Process Group `SIGTERM`→`SIGKILL` | Process Group `SIGTERM`→`SIGKILL` | Process Group `SIGTERM`→`SIGKILL`（ACP 模式先送 `session/cancel`） |
| **一般聊天工具禁用（核心安全）** | `--sandbox read-only` + `-c approval_policy="never"` + `-c features.hooks=false` + 空隔離 `cwd` + app-server 拒絕所有 `requestApproval` RPC | `--tools ""`（清空內建工具 Schema）+ `--disallowedTools "Bash,Edit,Write,Read,Glob,Grep,WebFetch,WebSearch,NotebookEdit,Task,Agent"` + `--permission-mode dontAsk` + `--disable-slash-commands` + 空 `--strict-mcp-config` + 空隔離 `cwd` | `--disable-slash-commands` + `--sandbox` + `--settings` 單次會話覆寫（`"toolPermission": "strict"`, `"allowNonWorkspaceAccess": false`, `deny: ["command(*)", "unsandboxed(*)", "read_file(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "download_url(*)", "mcp(*)"]`）+ 空隔離 `cwd` |
| **Token / Usage 統計** | 支援（`thread/tokenUsage/updated` 或 exec usage 欄位） | 支援（`result.usage` / `total_cost_usd`） | **已實測支援**（`result.usage`: `input_tokens`, `output_tokens`, `thinking_tokens`, `cache_read_tokens`, `total_tokens`） |
| **額度耗盡偵測** | 解析 HTTP 429 / `insufficient_quota` / `rate_limit_exceeded` / `usage limit` 錯誤事件與退出碼 | 解析 `rate_limit` / `overloaded` / `credit balance` / `quota` 錯誤事件與退出碼 | 解析 `quota` / `RESOURCE_EXHAUSTED` / `429` / `credits exhausted` / `⚠ agent executor error:` 假成功橫幅 |
| **多模態能力** | 圖片（`localImage` 暫存檔，回合後清理）；不支援音訊／影片（自動剝離並誠實提示降級） | 圖片（`stream-json` 內嵌 base64，免暫存檔）；不支援音訊／影片（自動剝離並誠實提示降級） | 圖片（`agy acp` 內嵌 base64）；音訊／影片（`CHAT_READ_AUDIO` / `CHAT_READ_VIDEO` 預設關閉，開啟時僅限單回合 `0o700` 隔離資料夾） |
| **人格指令傳遞（新會話 / Resume）** | `app-server`：`thread/start` 與 `thread/resume` 傳遞 `developerInstructions` 並輔以回合提示強化；`exec`：無原生系統參數，每輪採提示詞層級注入（非原生高優先級 System Role） | **原生介面**：每輪（含 `--resume`）皆透過官方 `--system-prompt` 傳遞完整人格與一致性規範 | 無原生 `--system-prompt` 參數；新會話與 Resume 皆於提示詞層級持續注入完整人格與通用一致性規範（避免長對話與搜尋結果稀釋首輪人格；誠實區分為提示詞層級強化而非原生 System Role） |
| **已知版本差異與安全邊界** | `codex app-server` 不接受 `-p/--profile`；`read-only` sandbox 僅阻擋寫入而**不阻擋讀取**，且同 UID 下 `chmod 600` 無法隔離子程序，高敏環境請見 [部署指南](06-deployment-operations.md) 採異 UID／容器 OS 層隔離 | 舊版 CLI 可能不支援 `--effort` 或 `--tools ""`；`~/.claude/settings.json` 的 `env` 會覆蓋子程序 env；內建 `WebSearch` 工具可能會要求於文末附加來源清單 | `agy` v1.5.20 在 `init` 仍會列出內建工具清單，但實際呼叫時會由 `deny` 規則於執行前強制攔截（已實測驗證 `run_command` 與 `read_file` 皆被阻擋）；上游可用模型 ID 會隨版本輪替（可執行 `agy models` 查詢） |

---

## 3. 本機實測 `agy v1.5.20` 驗證證據

在空目錄 `/tmp/agy-empty-cwd` 執行以下設定探測：
- 指令：`agy -p ... --model gemini-3.8-flash-low --output-format stream-json --disable-slash-commands --settings '<strict-deny-json>'`
- **驗證項目 1（基本串流與 Usage）**：回傳 `init`（含 `conversation_id`）、`step_update`（`text_delta`）與 `result`（`status: "SUCCESS"`, `usage: { input_tokens, output_tokens, cache_read_tokens, total_tokens }`）。
- **驗證項目 2（Session Resume）**：以 `--conversation <conversation_id>` 續接第 2 輪，`cache_read_tokens` 達 `14580`，證實 Prompt Cache 生效。
- **驗證項目 3（惡意指令阻擋）**：要求執行 `id` 與讀取 `/etc/hostname`，引擎在執行前即回傳：
  - `Permission denied for unsandboxed(id). Matches user-configured deny rule.`
  - `Permission denied for read_file(/etc/hostname). Matches user-configured deny rule.`
  - 證實同時配置 `command(*)` 與 `unsandboxed(*)` 與 `read_file(*)` 可確實封鎖高權限工具。

---

## 4. 統一 `AgentProvider` 介面設計

```ts
export type ProviderId = 'antigravity' | 'codex' | 'claude' | 'mock';
export type ReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ProviderCapabilities {
  streaming: boolean;
  sessionResume: boolean;
  reasoningEffort: boolean;
  usageStats: boolean;
  toolRestrictionMode: 'schema_disabled' | 'policy_deny' | 'sandbox_readonly' | 'mock';
  supportedEfforts: ReasoningEffort[];
}

export interface AgentProvider {
  readonly id: ProviderId;
  readonly displayName: string;
  readonly capabilities: ProviderCapabilities;

  init(): Promise<void>;
  checkAvailability(): Promise<ProviderAvailability>;
  listModels(): Promise<ModelInfo[]>;
  createSession(input: CreateSessionInput): Promise<ProviderSessionHandle>;
  resumeSession(input: ResumeSessionInput): Promise<ProviderSessionHandle>;
  terminateSession(providerSessionId: string): Promise<void>;
  sendMessage(
    request: SendMessageRequest,
    callbacks?: StreamCallbacks,
    signal?: AbortSignal,
  ): Promise<SendMessageResult>;
  dispose(): Promise<void>;
}
```

---

## 5. Fallback、熔斷與跨 Provider 記憶接力（Handoff）

1. **額度耗盡與異常分類**：所有 Provider 錯誤統一正規化為 `ProviderErrorCode`：`QUOTA_EXHAUSTED`、`RATE_LIMITED`、`UNAVAILABLE`、`AUTH_ERROR`、`TIMEOUT`、`CANCELLED`、`SESSION_EXPIRED`、`INTERNAL_ERROR`。
2. **熔斷器（Circuit Breaker）**：
   - `QUOTA_EXHAUSTED`：將該 Provider 標記為冷卻（預設 15 分鐘，可設定），立即嘗試 Fallback 清單中下一個健康且可用的 Provider。
   - `RATE_LIMITED` / 連續 3 次 `UNAVAILABLE`：短暫冷卻（預設 2 分鐘）後自動半開探測。
   - `SESSION_EXPIRED`：不切換 Provider，直接原地重建 Session 並注入 Handoff 摘要重試 1 次。
3. **跨 Provider 無縫接力**：
   - 當使用者以 `/provider` 切換或因 Fallback 改由另一 Provider 接手時，`SessionCoordinator` 偵測 `session.active_provider !== targetProvider`：
     1. 終止或釋放舊 Provider Session（保留 DB 記錄）。
     2. 產生有限長度的 **Handoff Context**（從本專案 SQLite 的 `messages` 取最近 N 輪對話 + `MemoryRetriever` 召回該 Scope 長期記憶 + 當前人物檔案）。
     3. 在新 Provider 建立新 Session，注入相同 `SOUL`/`IDENTITY`/`BEHAVIOR` + Handoff Context，確保語氣、個性與記憶無縫一致。
4. **背景記憶任務獨立 Provider 路由**：
   - `DreamingWorker` 透過設定 `dreaming.provider` / `dreaming.model`（例如低耗能模型或本地規則提取降級），避免耗盡主聊天的高階推理額度。
