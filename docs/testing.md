# 測試規範與驗證紀錄

## 1. 測試框架選型評估

本專案保留 **Vitest**（而非機械改寫為 `node:test` `.mjs`），理由如下：
- 測試程式碼可直接以嚴格 TypeScript ESM 撰寫並與 `src/` 共用型別定義，避免雙份型別維護與降低型別安全。
- 既有驗收與安全測試已完整覆蓋核心邏輯且執行迅速（全套 8 份測試約 3–9 秒），且搭配 `npm run check:production` 獨立驗證編譯後純 `dist/` 產物與零 devDependency 相依性，兼顧開發效率與正式產物真實性。

## 2. 必要驗證指令

```bash
npm run build               # 清除 dist 並編譯 TypeScript
npm run typecheck           # 嚴格型別檢查（tsc --noEmit）
npm run check:architecture  # 靜態 AST 依賴方向、循環與多後端規則檢查
npm run check:production    # 隔離純 production 依賴安裝與編譯產物驗證
npm test                    # 全部 8 份單元、整合、安全與多後端回歸測試
```

## 3. 測試套件涵蓋範圍（共 8 份測試檔、32 項測試）

| 測試檔 | 驗證重點 |
| --- | --- |
| [tests/acceptance.test.ts](../tests/acceptance.test.ts) | Bot 重啟回憶、`/reset` 保留人格與記憶、Codex→Claude→Antigravity 切換召回與 Handoff、多人並行零污染、`/stop` 中斷 |
| [tests/memory-lifecycle.test.ts](../tests/memory-lifecycle.test.ts) | 偏好修正覆寫與人物檔案更新、級聯遺忘（主記憶/FTS5/人物檔案/Dreaming 衍生摘要與事件）、玩笑/雜訊門控、Delta 去重、獨立 Dreaming Provider 驗證 |
| [tests/security-isolation.test.ts](../tests/security-isolation.test.ts) | DM/跨 Guild 零洩漏、Prompt Injection 邊界轉義、密碼/憑證拒寫記憶、子程序環境剔除 `DISCORD_TOKEN`、Fail-Closed RBAC、`/memory disable` |
| [tests/group-chat-decision.test.ts](../tests/group-chat-decision.test.ts) | 30 條無意義群聊 0 次昂貴推理、1:1 免 `@` 接話與第三者插話截斷、連發合併與 Backlog 折疊、`[SILENT]`/重複迴圈防護、主動發言預設關閉與防自言自語 |
| [tests/provider-fallback.test.ts](../tests/provider-fallback.test.ts) | 額度耗盡熔斷與自動 Fallback、不可用 Provider 跳過、Session 過期原地重建、使用者取消不觸發 Fallback |
| [tests/multi-backend-coexistence.test.ts](../tests/multi-backend-coexistence.test.ts) | 非破壞性 Global/Guild 指令同步、未變更指令跳過 PATCH、同名未持有所有權衝突拒絕（`skip`/`abort`）、指令前綴、未知 Slash/Autocomplete/Button 零副作用、AI Outbound Message Ownership、主動 `@mention` vs Reply-mention 區分、Guild/Channel Allowlist 與非聊天過濾前置阻擋 |
| [tests/logging-and-migration.test.ts](../tests/logging-and-migration.test.ts) | Typed Errors 嚴格分級、`logInteractionError` 去敏、Discord webhook/interaction URL 與循環物件去敏、Winston 檔案輪替、真實 SQLite v1→v2 無損升級 |
| [tests/lifecycle-and-resources.test.ts](../tests/lifecycle-and-resources.test.ts) | 預中止 Signal、登入中中止立即釋放 Client/Lockfile 並允許重啟、預設 SIGTERM/SIGINT 清理、冪等 `stop()`、子程序逾時與 AbortSignal 完整回收 |

## 4. 尚需部署後於真實環境驗收事項

- 使用真實 Discord Bot Token 與另一套功能型後端同時上線，實測 Discord Gateway 並行連線、共用 REST Rate Limit 表現與實際頻道回覆/提及互動。
- 於實際安裝並合法登入 `codex` 與 `claude` CLI 的主機上，進行即時 E2E 探測（本機環境目前僅安裝並實測驗證了 `agy v1.5.20`）。
- 在目標 Linux Server 上完成 `systemd` 或 `Docker` 實機部署與長期觀察。
