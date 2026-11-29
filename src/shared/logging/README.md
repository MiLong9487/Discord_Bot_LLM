# 日誌

本專案採用 Winston，操作日誌依以下規則分級：

| 層級 | 用途 |
| --- | --- |
| INFO | 正常操作、使用者輸入無效、權限或狀態不符合操作條件（`UserActionError`） |
| WARN | 設定缺失、指令衝突、Bot 權限不足或 Discord 互動異常，需管理者處理（`ConfigurationError`） |
| ERROR | 未分類內部例外、SQLite/Provider 通訊失敗或嚴重異常，保留去敏後的原始堆疊 |

## 輸出與設定

- `logs/error.log`：僅 ERROR，單檔上限 5 MB，最多保留 5 檔。
- `logs/combined.log`：預設 INFO、WARN、ERROR；可由 `LOG_LEVEL` 調整，單檔 5 MB，最多 5 檔。
- Console：未設定 `LOG_LEVEL` 時為 DEBUG 及以上；設定後依指定門檻輸出。
- 測試環境（`VITEST=true` / `NODE_ENV=test` / `LOG_TO_FILE=false`）自動停用檔案寫入，不污染磁碟。

## 開發入口

- 預期的使用者拒絕拋出 [`UserActionError`](operationErrors.ts)；設定／指令衝突／操作者關注事項拋出 [`ConfigurationError`](operationErrors.ts)。
- 統一透過 [`logOperationError`](logOperationError.ts) 分級記錄；Discord Interaction 邊界使用 [`logInteractionError`](../discord/interactionErrors.ts)。
- 切勿依錯誤訊息字串猜測分級，也不要依賴去敏機制主動輸出憑證。完整規則見 [docs/logging.md](../../../docs/logging.md)。
