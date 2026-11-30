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
- **資料保存政策**：原始訊息依 `memory.archiveRetentionDays`（預設 90 天）於 Dreaming 週期自動清理過期記錄；使用者亦可隨時透過 `/memory forget` 或 `/memory disable` 控制個人資料（同時使受影響的活躍 Provider Session 失效；第三方 Provider 雲端留存依各家條款規範）。
- **OS 層權限邊界**：應用層環境清洗、空白 `cwd` 與工具拒絕規則無法單獨等同 OS 層檔案隔離（特別是 `codex --sandbox read-only` 仍可讀取該 Unix 使用者有權讀取的檔案）。正式多租戶或高敏環境建議以專用低權限帳號（`chmod 600 .env`）或容器隔離 Bot 憑證、SQLite 與主機敏感資料。
- **異常排查**：透過 Discord `/status` 查看各 Provider 可用性、額度冷卻狀態、待整理訊息數與 FTS5 狀態；所有 Log 為結構化 JSON 並自動遮蔽 Token、憑證與附件 URL Query 簽章。
