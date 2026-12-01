# 部署與維運指南（Linux Server / ARM64 & x86_64）

## 1. 系統需求

- **作業系統**：Linux（Debian / Ubuntu / Rocky 等，完整相容 `aarch64` ARM64 與 `x86_64`）
- **Node.js**：Node.js 24 LTS（推薦 `>= 24.x`，內建 `node:sqlite` + FTS5，免除 `gcc` / `node-gyp` 原生編譯）
- **至少一種合法登入之外部 Coding Agent CLI**：
  - Google Antigravity：`agy`（登入方式請參考官方文件，可執行 `agy models` 驗證）
  - OpenAI Codex：`codex`（執行 `codex login` 與 `codex --version` 驗證）
  - Anthropic Claude Code：`claude`（執行 `claude login` 與 `claude --version` 驗證）

---

## 2. Discord Bot 設定

1. 於 Discord Developer Portal 建立 Application 與 Bot。
2. 開啟 **Privileged Gateway Intents**：
   - `MESSAGE CONTENT INTENT`（必要，用於讀取群聊上下文與自然接話）
3. 邀請連結勾選 Scope：`bot`、`applications.commands`。
4. 建議最小 Bot 權限：`View Channels`、`Send Messages`、`Send Messages in Threads`、`Read Message History`、`Embed Links`。
5. 複製 `.env.example` 為 `.env` 並填入 `DISCORD_TOKEN`、`DISCORD_CLIENT_ID` 與 `ADMIN_USER_IDS`（你的 Discord User Snowflake ID）。

---

## 3. 本機建置與啟動

```bash
npm ci
cp .env.example .env
cp config.example.json config.json
cp -r config.example config
# 編輯 .env、config.json 與 config/persona/{SOUL,IDENTITY,BEHAVIOR}.md

npm run migrate
npm run typecheck
npm test
npm run build
npm start
```

---

## 4. systemd 長期服務部署

1. 建立低權限專用帳號（勿以 `root` 執行）：
   ```bash
   sudo useradd --system --create-home --shell /usr/sbin/nologin discordbot
   sudo mkdir -p /opt/discord-bot-llm
   sudo chown -R discordbot:discordbot /opt/discord-bot-llm
   ```
2. 切換至 `discordbot` 完成所選 Agent CLI 的合法登入（例如 `agy` / `claude` / `codex`），並確認 `.env` 權限為 `chmod 600 .env`。
3. 複製 [deploy/discord-bot-llm.service](../deploy/discord-bot-llm.service) 至 `/etc/systemd/system/`：
   ```bash
   sudo cp deploy/discord-bot-llm.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now discord-bot-llm
   sudo journalctl -u discord-bot-llm -f
   ```

---

## 5. Docker 部署（ARM64 / x86_64）

```bash
docker build -t discord-bot-llm:latest .
docker run -d \
  --name discord-bot-llm \
  --restart unless-stopped \
  --env-file .env \
  -v $(pwd)/data:/app/data \
  -v $(pwd)/config:/app/config:ro \
  discord-bot-llm:latest
```

> 若在容器內呼叫外部 Agent CLI，需於映像內安裝對應官方 CLI 並以唯讀/受限權限掛載該低權限使用者之認證目錄。

---

## 6. 日常維運與備份

- **線上熱備份 SQLite**（WAL 模式安全備份）：
  ```bash
  sqlite3 data/bot.sqlite ".backup 'backup-$(date +%F).sqlite'"
  ```
- **資料保存政策**：原始訊息依 `memory.archiveRetentionDays`（預設 90 天）於 Dreaming 週期自動清理過期記錄；使用者亦可隨時透過 `/memory forget` 或 `/memory disable` 控制個人資料（同時使受影響的活躍 Provider Session、Handoff、進行中對話回合與背景整理失效；第三方 Provider 雲端對歷史請求的留存則依各家條款規範，無法從本機強制抹除）。
- **四層安全邊界與選用 OS 層強隔離**：
  1. **Provider 工具限制**：透過 CLI 旗標與 Policy（`claude --tools ""`、`agy --settings` 嚴格 `deny`）阻擋模型呼叫 Shell／讀寫檔／MCP；但 `codex --sandbox read-only` 僅限制寫入、**不等同主機檔案讀取隔離**。
  2. **環境變數清洗**：子程序僅取得白名單環境變數，不繼承 `DISCORD_TOKEN`、`ADMIN_USER_IDS` 等設定。
  3. **Unix 檔案權限（如 `chmod 600 .env`）**：僅隔離**不同 Unix UID 的其他主機帳號**；在個人主機單一使用者層 `systemd` 部署（Bot 與 Agent 子程序同屬相同 UID）下，**`chmod 600` 無法阻止子程序讀取同帳號的 `.env` 或 `data/bot.sqlite`**。
  4. **選用的真正 OS 層強隔離**：個人自架主機維持目前使用者層 `systemd` 即可；若部署於多租戶、高敏環境或啟用 `codex` 時，應在部署層提供真正的 OS 隔離（例如獨立容器搭配唯讀掛載與獨立 Secrets 管理、或將持有 `.env`/SQLite 的主程序與執行外部 Agent CLI 的行程拆分為不同 UID／獨立隔離節點），而非在 Node.js 內自刻沙箱。
- **舊版指令所有權遷移與衝突處理**：
  - 由 Migration v2 升級至 v3 時，`command_ownership.application_id` 會於首次正常同步時自動回填，無需人工介入。
  - 若由尚未建立 `command_ownership` 表的舊版本或清空後的資料庫啟動，且 Discord 遠端已存在同名指令（例如 `/status`），系統會採 **Fail-Closed** 拒絕覆蓋，且執行期 Interaction Router 亦只執行已通過 `commandId` 與所有權驗證的指令（不會誤執行未確認所有權的遠端指令）。
  - 維運處理方式（無需互動式認領精靈或分散式鎖）：
    1. 若該遠端指令屬於其他共用 Token 的外部後端：設定 `DISCORD_COMMAND_PREFIX`（例如 `ai-`）避開命名衝突即可。
    2. 若確認該遠端指令是本專案舊版所留：先透過 Discord API 或 Developer Portal 刪除該舊遠端指令，再重啟本服務即可重新建立並寫入本地所有權紀錄。
- **單實例鎖（Lockfile）與剩餘限制**：
  - 程式內建的 `.bot.lock` 採「先寫入暫存檔再以 POSIX `link()` 原子建立 + `PID:UUID` + inode 核對釋放 + 無法解析之新鎖保守拒刪」設計，無需原生 C++ Addon。
  - **剩餘限制**：純使用者態檔案鎖在清除陳舊鎖的 `stat/read → unlink` 步驟間仍存在極小理論 TOCTOU 空窗，且不包含跨主機鎖。正式部署建議透過 `systemd` 單實例服務管理；若需核心級排他鎖，亦可在啟動指令外層直接包一層 Linux 內建 `flock`（例如 `ExecStart=/usr/bin/flock -n /opt/discord-bot-llm/data/.bot.flock /usr/bin/node /opt/discord-bot-llm/dist/index.js`）。
- **異常排查**：透過 Discord `/status` 查看各 Provider 可用性、額度冷卻狀態、待整理訊息數與 FTS5 狀態；所有 Log 為結構化 JSON 並自動遮蔽 Token、憑證與附件 URL Query 簽章。
