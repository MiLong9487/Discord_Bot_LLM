# 日誌與錯誤處理完整規則

快速導覽見 [src/shared/logging/README.md](../src/shared/logging/README.md)。本文件定義 Winston 輪替日誌、Typed Errors、Discord Interaction 錯誤處理與敏感資訊去敏規範。

## 1. 日誌分級原則

| 層級 | 判斷原則 | 範例 |
| --- | --- | --- |
| **INFO** | 正常系統事件，或預期的使用者操作拒絕（`UserActionError`） | 啟動完成、指令執行紀錄、非管理員嘗試切換 Provider、敏感詞拒寫記憶、查無可遺忘記憶、Discord 訊息已刪除 `10008` |
| **WARN** | 需維運/管理者處理的設定、權限、衝突或互動異常（`ConfigurationError`） | 缺少 `DISCORD_TOKEN`、同名未持有所有權指令衝突、Provider 額度冷卻降級、Discord 權限不足 `50001`/`50013`、互動逾時 `10062` 或重複回應 `40060` |
| **ERROR** | 未分類內部例外、資料庫錯誤、Provider 執行失敗或嚴重異常 | 未捕捉例外、SQLite I/O 錯誤、外部 CLI 異常中斷（保留去敏後原始堆疊） |

## 2. Typed Errors 與記錄入口

切勿依錯誤訊息文字猜測日誌層級，亦不可將所有捕捉到的例外降級：

```ts
import { UserActionError, ConfigurationError, logOperationError } from './shared/logging/index.js';

throw new UserActionError('權限不足：需要管理員權限才能切換 Provider。');
throw new ConfigurationError('DISCORD_TOKEN is required to start the Discord bot.');

// 統一依型別分級：INFO / WARN 不列印堆疊，ERROR 保留原始堆疊
logOperationError(error, logger);
```

Discord Interaction 邊界使用 [src/shared/discord/interactionErrors.ts](../src/shared/discord/interactionErrors.ts) 的 `logInteractionError(error, logger)`：
- `CommandInteractionOptionNotFound`、`10008` → `INFO`
- `50001`、`50013`、`10062`、`40060` → `WARN`（僅輸出診斷訊息，絕不輸出含 Interaction Token 之錯誤物件或 URL）
- 其餘未分類錯誤 → 委派 `logOperationError()`

## 3. 敏感資訊去敏規則

[src/shared/logging/redact.ts](../src/shared/logging/redact.ts) 於共同日誌邊界自動執行：
- URL 內嵌憑證（`https://user:pass@` → `https://[REDACTED]@`）
- Discord Webhook / Interaction Callback URL Token（`/webhooks/<id>/<token>`、`/interactions/<id>/<token>`）
- Discord Bot Token、OpenAI/Anthropic/Google/GitHub/AWS API Key、Bearer/JWT、PEM 私鑰區塊
- 敏感查詢參數（`token`、`api_key`、`apikey`、`access_token`、`key`）與敏感欄位（`authorization`、`cookie`、`token`、`secret`、`password`、`apiKey`、`credential`、`requestBody`）
- 安全處理循環參照（`[Circular]`）與巢狀 `Error.cause`

## 4. 輸出與檔案輪替

- `logs/error.log`：僅 ERROR，每檔 5 MB，最多 5 檔。
- `logs/combined.log`：預設 INFO、WARN、ERROR（可由 `LOG_LEVEL` 調整），每檔 5 MB，最多 5 檔。
- Console：未設定 `LOG_LEVEL` 時為 DEBUG 及以上；設定後套用指定門檻。
- 測試環境（`VITEST=true`、`NODE_ENV=test` 或 `LOG_TO_FILE=false`）自動關閉檔案 Transport，避免單元測試污染磁碟。
