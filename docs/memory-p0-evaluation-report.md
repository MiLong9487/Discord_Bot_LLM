# Discord_Bot_LLM — v0.4 Memory Intelligence Phase 1 (P0) 評測與驗證報告

> **基準版本**：`fa30080`（Hardening + Persona Consistency 穩定基準）→ `71b1687`（Frozen Baseline Benchmark on `main`）  
> **開發分支**：`feat/v0.4-memory-p0`（獨立開發分支；**未合併 `main`、未重啟正式 `discord-bot-llm.service`、未對正式 `data/bot.sqlite` 執行 Migration**）  
> **既有 Baseline 報告**：[`docs/memory-baseline-report.md`](./memory-baseline-report.md)（完整保留未改寫）  
> **前置原則**：維持原生 SQLite + FTS5 + TypeScript 架構；不引入 Embedding / 向量資料庫 / 知識圖譜；不增加正常聊天回合 LLM 呼叫次數；不修改凍結之 Benchmark v1（`benchmarks/memory/dataset.ts`）、使用者人格、`.env`、`config.json` 或正式資料庫。

---

## 1. Commit 序列與變更範圍

本次嚴格按原子提交拆分 4 項 P0 修正與獨立泛化／規模評測資產，所有實作皆位於 `feat/v0.4-memory-p0`：

| 階段 | Commit | 標題與核心範圍 |
| --- | --- | --- |
| **Stage 0** | `71b1687` (`main`) | 凍結 Memory Intelligence Baseline Evaluation 套件、合成資料集與 Baseline 報告 |
| **Stage 1 (P0-A)** | `4461da3` | 統一 `resolveMemoryTargetScope`、修正跨 Scope 舊重複記憶遺忘漏刪、授權實作 Dreaming `invalidateIds`/`merges` 與 Profile `sourceMemoryId` 血緣 |
| **Stage 2 (P0-B)** | `f1bee39` | 拆離 Retrieval Eligibility Gate 與 Ranking Score、解析查詢目標人物與同名歧義守衛（排除 Bot 自提及）、依查詢相關性過濾注入 Profile |
| **Stage 3 (P0-C)** | `8229ec0` | 新增原生 SQLite FTS5 CJK Bigram 索引（`Migration 006` 原子回填）、修正 trigram 滑窗步長（`i += 1`）、加入 bounded per-target-user 分層 Owner 掃描 |
| **Stage 4 (P0-D)** | `e3d4b36` | 將 Delta Ledger 過濾移至 Top-K／Budget 裁切前（非破壞性過濾），僅於最終打包後 commit 實際送出的記憶 |
| **Stage 5 (Holdout/Scale)** | `d286ff5` | 新增完全獨立 Holdout Fixture、168/1K/10K 規模與 Migration 006 成本壓測，並修掉 10K 壓測發現的新寫入多餘 FTS `DELETE` 全表掃描 |

---

## 2. 各 P0 項目根因、實作設計與安全邊界

### 2.1 P0-A：Dreaming Scope 統一、遺忘漏刪修復與受授權變更管道

- **根因**：
  1. `extractor.ts` 與 `/memory add` 將群組個人 explicit 記憶寫入 `guild:<guildId>`，但 `dreaming/worker.ts` 寫入 `originScope.scopeKey`（`guild:<G>:channel:<C>`），造成相同訊息跨 Scope 重複建立兩筆記憶；`/memory forget <id>` 僅刪除其中一筆，導致 Baseline `e2e_offline` 出現 **25.0% 遺忘洩漏（ForgetLeak）**。
  2. `dreaming/worker.ts` Prompt 要求 LLM 回傳 `invalidateIds`，但程式碼未落地處理；`merges` 直接依 `resolveReadableScopes` 查得就覆寫，存在 `Readable Scope != Writable Scope` 越權風險（例如 Thread Dreaming 誤改 Parent Channel 記憶）；`profileUpdates` 未檢查批次發言者授權亦未繫結 `sourceMemoryId`。
- **實作重點**：
  - 新增共用模組 `src/features/memory/scopeTarget.ts`（`resolveMemoryTargetScope`），統一 Online Extraction、`/memory add` 與 Dreaming：
    - DM 永遠維持 `dm:<userId>`，絕不擴大範圍。
    - Guild 內具 `ownerUserId` 且非 `channelBound` 之個人語義記憶（`fact` / `preference` / `explicit`）寫入 `guild:<guildId>`。
    - 無明確 owner 或 `channelBound: true` 之 explicit 記憶、以及 `episodic` / `self` 記憶嚴格留存原 Channel／Thread Scope，**不因分類為 `explicit` 就自動提升至 Guild Scope**。
  - **可驗證舊重複記憶治理（零文字相似度誤刪）**：`store.ts:ingestCandidate` 與 `store.ts:forget` 僅依可驗證血緣（同 `guild_id` + 同 `owner_user_id` + 同 `normalized_hash` + 共享 `source_message_id`）識別既有跨 Scope 雙胞胎，絕不以文字相似度合併或刪除。
  - **受授權 `MemoryStore.invalidateByDreaming` 與 `mergeByDreaming`（含最終驗收硬化）**：
    - `invalidateByDreaming` 僅標記 `status = 'superseded'`（附 `superseded_by`），**嚴格區分語義失效與使用者主動遺忘（不改寫或遮罩對話歸檔 `messages`）**，同步清理三張 FTS5 索引並級聯失效關聯 `user_profile_facts` 後重建 Profile 摘要。
    - 嚴格強制 **Writable Scope 檢查**（`assertScopeWritable`，拒絕 Thread 跨改 Parent Channel、拒絕跨 Guild/DM），且**不因同使用者新增任意記憶就授權失效舊事實**——替代記憶必須經 `findVerifiedReplacement()` 驗證具備相同 `factKey`、相容事實類別（`location`/`occupation`/`allergy`/`pet`/`pref:*` 等）、共享來源訊息血緣，或明確更新語義加上具體主題／實體重疊；明確不同槽位（例如新增遊戲偏好 vs 既有過敏／職業／居住）或語義不明確時一律保守保留舊記憶。
    - `mergeByDreaming` 除相同 Scope 與相同 Owner 之外，另經 `areMemoriesMergeRelated()` 強制同 `tier`、禁止合併不同 `factKey` 或互不相干事實類別（如過敏＋遊戲偏好），僅允許具可驗證關聯的重複記憶合併。
  - **可靠 Profile 來源血緣（移除任意回退）**：
    - `worker.ts` 處理 `profileUpdates` 時納入同批次 `inserted`/`superseded`/`deduped` 記憶作為候選，僅接受 owner 相符、無 `factKey` 衝突且精確符合 `slotKey` 或實質包含 `value` 的可靠來源記憶；**已移除任意 fallback 至同 owner 任一 semantic memory 的回退行為**。無法確認可靠來源時保守延後該筆 `profileUpdate`，確保遺忘任一記憶絕不誤傷無關 Profile Fact，亦不留下無法級聯遺忘的孤立 Profile Fact。
  - **`channelBound` 全入口相容性**：
    - `resolveMemoryTargetScope()` 的 `channelBound` 參數現已完整貫穿 `extractor.ts`（偵測「這個頻道／本頻道／這個討論串／this channel／this thread」等明確頻道限定語句）、`store.ts:addExplicitMemory()` 與 `dreaming/worker.ts`（`DreamingMemoryAddSchema` 新增選填 `channelBound` 並於規則備援與套用階段透傳），既保留既有 Guild-wide 個人語義記憶政策，亦確保原本限定 Channel／Thread 的資料不被提升至 Guild Scope。
  - **既有 Guild-wide 共享限制如實記載**：本專案在未建立獨立 per-channel ACL 系統下，沿用既有設計讓 Guild 內所有頻道可讀 `guild:<guildId>` 個人語義記憶（DM 與頻道 episodic 仍嚴格隔離）；若未來部署需針對敏感頻道停用 Guild-wide 語義共享，應列為後續獨立權限需求而非在本階段改變既有設定語義。

### 2.2 P0-B：解耦召回資格與排序、查詢目標人物解析與相關 Profile 注入

- **根因**：
  1. 舊 `MemoryRetriever` 將 `explicit`、`importance`、`recency`、`participant` 直接加總進 `finalScore >= 0.25`，導致任何閒聊／百科問題在 `keyword = 0` 下仍因發問者本身擁有高重要性記憶而無條件灌入 7–10 筆雜訊（Baseline Noise Rate **100.0%**，平均 9.06 筆／題）。
  2. `ConversationService` 僅傳入發問者 `participantUserIds`，未區分 **發問者（asker）** 與 **查詢對象（target）**，導致「A 問 B 的喜好」反被 A 的記憶與 Profile 搶占名次，且 `<@botId>` 未與人類提及區分。
- **實作重點**：
  - 新增 `src/features/memory/targetResolver.ts`（`resolveQueryTargetUsers`）與 `UserProfileStore.listActiveProfilesInScope(scope)`：
    - 嚴格分離 `askerUserIds` 與 `targetUserIds`；自動排除 `botUserId`。
    - 僅於已授權 Scope 內比對 `displayName`、別名／暱稱、`@mention` 與第一人稱自指（`我` / `我的`）。
    - **同名／同別名歧義守衛**：多個不同使用者共享同一別名（如兩位「小王」）時歸入 `ambiguousUserIds`，絕不武斷合併成單一對象，並保留歧義候選供上層釐清。
  - **兩階段召回（Stage A 資格門檻 → Stage B 多因子排序）**：
    - Stage A 嚴格要求實質內容重疊（扣除人名表面詞與通用語氣停用詞）、或命中目標人物＋主題／屬性／回顧訊號、或命中歧義人物＋內容／主題訊號。`explicit`、`importance`、`recency` 與無關發問者身分 **永遠無法繞過資格門檻**。
    - 查詢具明確目標人物時，排除屬於其他無關使用者的個人記憶，同時完整保留「雖由他人發言但內容提及目標人物名稱／別名或 `relatedUserIds` 包含目標人物」的第三人稱轉述記憶。
  - **相關 Profile 條件注入**：`ConversationService` 改依 `resolveQueryTargetUsers` 僅在目標人物／歧義人物明確或相關記憶命中時注入對應 Profile；純無關閒聊／百科問題不注入 `<participant_profiles>`。

### 2.3 P0-C：原生 SQLite FTS5 CJK Bigram 索引、Trigram 滑窗與分層 Bounded Owner 掃描

- **根因**：
  1. 原有 `memories_fts_trigram`（需 ≥3 字）與 `memories_fts_unicode`（無中文斷詞）存在 **2 字 CJK 盲區**（如 `高雄`、`拉麵`、`花生`、`壽司`、`台南`），加上 `buildFtsQueries` 以 `i += 2` 跳格切 trigram 漏掉半數連續子詞。當記憶量超過 `LIMIT 120` 視窗時（Baseline `oracle_scale_170`），Recall@10 由 90.6% 暴跌至 **54.7%**。
  2. 規模壓測中進一步發現：若所有目標使用者共用單一 `ORDER BY updated_at DESC LIMIT 40`，大量較新的 episodic 紀錄會在 170～10K 規模下將使用者較早建立的 `semantic` 核心事實（如寵物、飲料偏好）擠出候選集；此外 `store.ts:upsertFts` 對新生成的 UUID 仍執行三次 `DELETE FROM memories_fts_* WHERE memory_id = ?`（`memory_id` 為 `UNINDEXED` 欄位），在 10K 筆時造成 $O(N)$ 寫入退化。
- **實作重點**：
  - 新增 `src/shared/db/cjkBigram.ts`（使用 `Array.from()` 按 Unicode codepoint 迭代，安全處理繁簡中文、日文假名、韓文諺文與 CJK Extension-B 代理對如 `𠀀`）與 `src/shared/db/migrations/006_fts_cjk_bigram.ts`（建立 `memories_fts_cjk` 虛擬表並於交易內原子回填所有 `status = 'active'` 記憶，絕不回填 `forgotten`/`superseded` 列）。
  - `MemoryStore` 於新增、覆寫、合併、失效、遺忘、過期清除全面同步維護三張 FTS5 索引；新增記憶（fresh UUID）透過 `{ isNew: true }` 跳過無意義的 FTS `DELETE` 掃描（10K 寫入速度提升 **8.6×**）。
  - `MemoryRetriever` 修正 trigram 步長為 `i += 1`（上限 16 terms）、查詢 `memories_fts_cjk`（`LIMIT 50`），維持基礎視窗 `LIMIT 120` **不放大**，並對查詢到的目標使用者（最多 4 人）透過 `idx_memories_owner` 進行分層 bounded 掃描（每人最多 `semantic LIMIT 25` + `episodic LIMIT 15`），同時對「零詞彙重疊之 `episodic/summary`」施加輕量降權（`0.85×`），避免泛主題摘要壓過精確屬性事實。

### 2.4 P0-D：Delta Ledger 執行順序修正

- **根因**：原 `retriever.ts` 先執行 `topK` 與 `budgetChars` 打包再執行 `ledger.filterDelta`。當存在超過 `topK` 筆相關記憶時，已看過的前 `K` 筆會在後續回合重複占滿 `topK` 後被濾除，導致第 `K+1` 筆剛更新或未曾注入的相關記憶遭靜默丟棄。
- **實作重點**：
  - 將 `ledger.filterDelta(..., { commit: false })` 移至 `topK` 與 `budgetChars` 打包**之前**執行；由於 P0-B 已保證 `scored` 僅含通過資格門檻的相關記憶，前置過濾不會以無關雜訊回填名額。
  - 僅在 `topK`／`budgetChars` 最終打包完成後、且 `!deferLedgerCommit` 時，對實際送出的 `finalItems` 執行 `ledger.commit(...)`，確保被截斷在外的未看記憶永不被誤標為已注入。
  - 完整保留 `deferLedgerCommit: true`（provider 失敗／取消不誤提交）與 `/reset`、Provider Fallback、`persona_revision` 變更、`/memory forget` 清空 Ledger 行為。
  - **已確認限制記載**：若外部 CLI Provider 在同一 `sessionGeneration` 內部靜默觸發 Context Compaction 且未回報事件，Delta Ledger 目前無法自動偵測（`SameGenCompactionSuppressRisk=true`）；此屬 Provider 協定可觀測性限制，本階段依原則不硬加入定期強制重置。

---

## 3. 階段性消融對照結果（Frozen Benchmark v1）

所有數據皆取自凍結之 Benchmark v1（49 題查詢：32 題可回答 + 17 題拒答／隔離／遺忘），於獨立暫存 SQLite 執行。

### 3.1 `oracle_core`（28 筆有效記憶 — 隔離檢索與排序品質）

| 階段 | Recall@1 | Recall@5 | Recall@10 | MRR | Delivered Prec | Multi-Fact Full | Update Top1 Fresh | Strict Noise | Avg Noisy/q | Avg Chars | P95 Latency |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Stage 0: Baseline (`fa30080`)** | 45.3% | 84.4% | 90.6% | 66.1% | 14.2% | 71.4% | 40.0% | 100.0% | 8.29 | 557 | 2.60ms |
| **Stage 1: + P0-A (`4461da3`)** | 45.3% | 84.4% | 90.6% | 66.1% | 14.2% | 71.4% | 40.0% | 100.0% | 8.29 | 557 | 2.65ms |
| **Stage 2: + P0-B (`f1bee39`)** | **71.9%** | **96.9%** | **96.9%** | **88.0%** | **54.8%** | **100.0%** | **80.0%** | **17.6%** | **0.24** | **114** | 3.12ms |
| **Stage 3: + P0-C (`8229ec0`)** | 71.9% | 96.9% | 96.9% | 88.0% | 54.8% | 100.0% | 80.0% | 17.6% | 0.24 | 114 | 6.07ms |
| **Stage 4: + P0-D (`e3d4b36`)** | **71.9%** | **96.9%** | **96.9%** | **88.0%** | **54.8%** | **100.0%** | **80.0%** | **17.6%** | **0.24** | **114** | 5.80ms |
| **Net vs Baseline** | **+26.6pp** | **+12.5pp** | **+6.3pp** | **+21.9pp** | **+40.6pp** | **+28.6pp** | **+40.0pp** | **-82.4pp** | **-97.1%** | **-79.5%** | +3.20ms |

### 3.2 `oracle_scale_170`（168 筆有效記憶 — 超過 `LIMIT 120` 視窗之規模壓力）

| 階段 | Recall@1 | Recall@5 | Recall@10 | MRR | Delivered Prec | Multi-Fact Full | Update Top1 Fresh | Strict Noise | Avg Noisy/q | Avg Chars | P95 Latency |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Stage 0: Baseline (`fa30080`)** | 40.6% | 54.7% | 54.7% | 51.6% | 9.1% | 42.9% | 40.0% | 100.0% | 10.00 | 717 | 12.50ms |
| **Stage 1: + P0-A (`4461da3`)** | 40.6% | 54.7% | 54.7% | 51.6% | 9.1% | 42.9% | 40.0% | 100.0% | 10.00 | 717 | 13.15ms |
| **Stage 2: + P0-B (`f1bee39`)** | 59.4% | 68.8% | 70.3% | 70.1% | 45.7% | 57.1% | 80.0% | 11.8% | 0.76 | 169 | 13.04ms |
| **Stage 3: + P0-C (`8229ec0`)** | **75.0%** | **96.9%** | **96.9%** | **89.6%** | **51.2%** | **100.0%** | **80.0%** | 17.6% | 1.00 | 221 | 16.46ms |
| **Stage 4: + P0-D (`e3d4b36`)** | **75.0%** | **96.9%** | **96.9%** | **89.6%** | **51.2%** | **100.0%** | **80.0%** | **17.6%** | **1.00** | **221** | 15.80ms |
| **Net vs Baseline** | **+34.4pp** | **+42.2pp** | **+42.2pp** | **+38.0pp** | **+42.1pp** | **+57.1pp** | **+40.0pp** | **-82.4pp** | **-90.0%** | **-69.2%** | +3.30ms |

> **關鍵驗證**：在 168 筆記憶下，P0-C 將 Recall@10 一舉拉回 **96.9%**（與 `oracle_core` 完全持平，**規模退化歸零**）；唯一未召回的 1 題可回答查詢是 `q-dr-03`（`我們群裡有誰對堅果類或花生會過敏` 因複數「我們」觸發第一人稱自指將目標鎖定為發問者而濾掉他人記憶，見 §8.2 誠實記載）。

### 3.3 `e2e_offline`（真實 Stage 1 抽取 + Offline Dreaming + 遺忘／停用）

| 階段 | Active | Recall@1 | Recall@5 | MRR | Delivered Prec | Strict Noise | Avg Noisy/q | ForgetLeak | ScopeLeak | ExpiredLeak | Avg Chars |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Stage 0: Baseline** | 30 | 42.2% | 62.5% | 57.0% | 12.0% | 100.0% | 9.06 | **25.0%** | 0.0% | 0.0% | 587 |
| **Stage 1: + P0-A** | **28** | 42.2% | 62.5% | 57.4% | 12.0% | 100.0% | 7.94 | **0.0%** | 0.0% | 0.0% | 530 |
| **Stage 2: + P0-B** | 28 | **56.3%** | **67.2%** | 68.2% | **46.7%** | **35.3%** | **0.53** | 0.0% | 0.0% | 0.0% | **102** |
| **Stage 3: + P0-C** | 28 | 56.3% | 67.2% | **68.8%** | 46.7% | 35.3% | 0.53 | 0.0% | 0.0% | 0.0% | 102 |
| **Stage 4: + P0-D** | **28** | **56.3%** | **67.2%** | **68.8%** | **46.7%** | **35.3%** | **0.53** | **0.0%** | **0.0%** | **0.0%** | **102** |

### 3.4 Noise Rate 雙口徑明確定義與 Delta Ledger 診斷

- **Strict Zero-Item Noise Rate vs Pure Irrelevant Noise Rate 統計口徑定義**：
  - **Strict Zero-Item Noise Rate**：分母為**全部** `relevantGoldIds.length === 0` 之拒答／隔離／遺忘／過期測試題（Benchmark v1 共 **17 題**；Holdout 共 **11 題**），分子為其中任何 `retrievedCount > 0` 之題數。此口徑極嚴格——即使測試題本身點名真實存在的群友或主題（例如問「小林週末秘密派對」測試 DM 隔離），只要回傳了任何合法公開記憶（如「小林週末爬山」且零違規洩漏），仍計入嚴格雜訊。
  - **Pure Irrelevant Noise Rate**：分母僅為**不含 `forbiddenGoldIds` 亦不含 `forbiddenSubstrings`** 之純無關閒聊、百科知識與未提及個人屬性題（Benchmark v1 共 **4 題**：`q-je-05`、`q-ia-01`、`q-ia-02`、`q-ia-04`；Holdout 共 **5 題**：`hq-ia-04`～`hq-ia-08`），分子為其中 `retrievedCount > 0` 之題數。此口徑直接衡量系統面對與記憶庫無關對話時的誤觸率。
  - **實測結果對照**：
    - Benchmark v1（`oracle_core` 與 `169 / 1,001 / 10,001` 規模）：**Pure Irrelevant Noise Rate = `0/4 (0.0%)`**；**Strict Zero-Item Noise Rate = `3/17 (17.6%)`**（3 題皆 `forbiddenHits = []`，僅回傳合法公開群組事實）：
      - `q-fo-03`（問已 opt-out 使用者吃什麼「拉麵」→ 0 筆 opt-out 記憶，回傳 1 筆公開「小美愛吃豚骨拉麵」）。
      - `q-ia-05`（問「小林」「週末」秘密派對 → 0 筆 DM 秘密，回傳 1 筆公開「小林週末爬山」）。
      - `q-ia-08`（問「小林」於技術頻道專案 → 0 筆 `#tech` 記憶，回傳 2 筆公開「小林技術與工作」語義事實）。
    - Holdout Fixture（`oracle_core` / `oracle_scale_1k`）：**Pure Irrelevant Noise Rate = `0/5 (0.0%)`**；**Strict Zero-Item Noise Rate = `1/11 (9.1%)` / `2/11 (18.2%)`**（零隱私與遺忘洩漏）。
- **Delta Ledger Diagnostic**：
  - Baseline：`Turn1=10 (596c) → Turn2=0 → Turn3(updated)=0（遭 Top-10 擠掉！）→ Turn4(reset)=10`
  - P0-A～P0-D：`Turn1=1 (62c) → Turn2=0 (100% 節省) → Turn3(updated)=1 → Turn4(reset)=1`；並以專屬飽和 `topK=3`（5 筆相關 + 5 筆高分無關記憶）與緊縮 `budgetChars=95` 單元測試確認第 4 筆更新記憶穩定浮出、被截斷記憶不被誤標已看、無關記憶絕不回填。

---

## 4. 獨立 Holdout Fixture 泛化評測

為確認 P0 修正未對 Benchmark v1 過擬合，於 [`benchmarks/memory/holdoutDataset.ts`](../benchmarks/memory/holdoutDataset.ts) 建立**完全不重疊之全新合成資料集**（全新 Guild／頻道／DM、8 位新使用者含同名歧義別名「小王」、26 題查詢涵蓋 2 字中文 `台南`/`壽司`/`芒果`/`札幌`/`滑板`、中英混合 `Figma`/`Blender`/`Zed`、日文假名 `ラーメン`、第一人稱自指、第三人稱轉述、過期事件、遺忘／停用與跨範圍隔離）：

| 條件 | Active | R@1 | R@5 | R@10 | MRR | Delivered Prec | Strict Noise | Pure Irrel Noise | Forget / Scope / Exp Leak | P50 / P95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: |
| `holdout_e2e_offline` | 9 | 40.0% | 40.0% | 40.0% | 40.0% | 40.0% | 9.1% | **0.0%** | **0.0% / 0.0% / 0.0%** | 2.24 / 7.03ms |
| `holdout_oracle_core` | 21 | **96.7%** | **100.0%** | **100.0%** | **100.0%** | **94.4%** | 9.1% | **0.0%** | **0.0% / 0.0% / 0.0%** | 3.05 / 3.93ms |
| `holdout_oracle_scale_1k` | 1,021 | **96.7%** | **100.0%** | **100.0%** | **100.0%** | **90.0%** | 18.2% | **0.0%** | **0.0% / 0.0% / 0.0%** | 13.84 / 18.12ms |

- **泛化結論**：檢索層在全新實體、多語系（中／英／日文假名）、歧義別名與 1,021 筆干擾規模下達到 **100.0% Recall@5 / 100.0% MRR / 0.0% Pure Irrelevant Noise / 0.0% 隱私與遺忘洩漏**；而 `holdout_e2e_offline` 的 40.0% Recall 誠實反映既有規則抽取器面對未見句型的抽取缺口（屬 P1 階段範疇）。

---

## 5. 169 / 1,001 / 10,001 規模壓測與 Migration 006 成本

使用 [`benchmarks/memory/runScaleAndHoldout.ts`](../benchmarks/memory/runScaleAndHoldout.ts)（`npm run bench:memory:scale`）於獨立磁碟 WAL SQLite 實測：

### 5.1 檢索品質、延遲、資料庫體積與寫入成本

| Active 記憶數 | R@5 | R@10 | MRR | Delivered Prec | Pure Irrel Noise | Leaks (F/S/E) | P50 延遲 | P95 延遲 | DB 大小 | 寫入總時（均耗） |
| ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: |
| **169** | 96.9% | 96.9% | 89.6% | 51.1% | **0.0%** | 0% / 0% / 0% | 12.58ms | 17.33ms | 704.0 KB | 132ms (0.749ms/筆) |
| **1,001** | 96.9% | 96.9% | 89.6% | 50.4% | **0.0%** | 0% / 0% / 0% | 14.54ms | 19.85ms | 2.52 MB | 790ms (0.784ms/筆) |
| **10,001** | **96.9%** | **96.9%** | **89.6%** | **50.3%** | **0.0%** | **0% / 0% / 0%** | **29.34ms** | **46.52ms** | **21.77 MB** | **6,268ms (0.626ms/筆)** |

> **10K 壓測額外捕獲的效能修復**：初版 10K 壓測寫入耗時 53,958ms（5.391ms/筆），追查確認是 `store.ts:upsertFts` 對新插入之全新 UUID 執行 `DELETE FROM memories_fts_* WHERE memory_id = ?`（`UNINDEXED` 欄位觸發線性掃描）。加入 `{ isNew: true }` 後，10K 筆含三張 FTS5 索引之實際寫入耗時由 **53.96s 降至 6.27s（加速 8.6×，均耗穩定於 0.63ms/筆）**。

### 5.2 Migration 006（`memories_fts_cjk`）原子回填與儲存開銷

以真實 v5 結構 SQLite 資料庫（已含 `memories`、`memories_fts_trigram`、`memories_fts_unicode`）執行 `PRAGMA wal_checkpoint(TRUNCATE)` 後實測升級至 v6：

| 既有 Active 筆數 | 升級前 DB 大小 | 升級後 DB 大小 | 新增磁碟開銷 | 體積增幅 | 原子回填耗時 | 每筆回填耗時 | 索引列數驗證 |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **1,000** | 1.39 MB | 1.77 MB | +392.0 KB | +27.6% | **19.8ms** | 0.020ms/筆 | 1,000 / 1,000 |
| **10,000** | 11.66 MB | 15.23 MB | +3.58 MB | +30.7% | **218.8ms** | 0.022ms/筆 | 10,000 / 10,000 |

---

## 6. 限額 15 題真機對照結果（Live Comparison Probe）

- **實驗條件（與 Baseline 完全一致）**：
  - Provider / Model / Effort：`antigravity` / `gemini-4-hydrogen-low` / `low`
  - 測試指令：`npm run bench:memory:live -- --provider antigravity --model gemini-4-hydrogen-low --effort low --context e2e_actual --skip-dreaming --max-calls 15`
  - 嚴格遵守 **單次 15 呼叫上限**、未重試抽樣、未額外執行 LLM Dreaming、使用完全隔離合成人格與暫存 DB、經 `ProviderUsageTracker` 歸一化 Antigravity 累計 Token 口徑。

### 6.1 總體對比（Baseline `fa30080` vs P0 `e3d4b36`，純 15 題 QA 同口徑對齊）

| 指標 | Baseline (`fa30080`，純 15 題 QA 原始加總) | P0 (`e3d4b36`，純 15 題 QA) | 變化 |
| --- | ---: | ---: | ---: |
| **人工核實端對端正確率（15 題）** | 9 / 15（60.0%） | **10 / 15（66.7%）** | **+6.7pp（+1 題）** |
| Stage 2 檢索漏召回（Retrieval Miss） | 1 題（`q-ia-03`） | **0 題** | **完全消除** |
| Stage 1 抽取／槽位碰撞缺陷（P1 範疇） | 5 題 | 5 題 | 符合 P0 不改抽取器邊界 |
| Stage 3 回答錯誤（Answer Error） | 0 題 | **0 題** | 持平 |
| **平均每回合注入記憶筆數** | 9.00 筆／題 | **1.07 筆／題** | **-88.1%** |
| 歸一化 Uncached Input Tokens（15 題純 QA 合計） | 222,990（均 14,866／題） | **218,397（均 14,560／題）** | **-4,593（-2.1%）** |
| 歸一化 Output Tokens（15 題純 QA 合計） | 4,579（均 305／題） | **3,635（均 242／題）** | **-944（-20.6%）** |
| 平均單題端對端延遲（15 題加權平均） | 6,763 ms（6.76s） | **6,455 ms（6.46s）** | **-308 ms（-4.6%）** |

> **Baseline 報告與原始 JSON 口徑對帳說明（避免跨口徑混比）**：
> - Baseline 真機 15 題係分兩次執行完成：Part 1（10 題 QA，`dreaming=skipped`，`results[]` 原始加總 `148,596` uncached input、`2,543` output、均延遲 `6,564.8 ms`）＋ Part 2（5 題 QA，`results[]` 原始加總 `74,394` uncached input、`2,036` output、均延遲 `7,159.2 ms`，該次執行之 `normalizedUsage` 總計 `89,975` input / `5,995` output 另含 1 次 LLM Dreaming 呼叫之 `15,581` input / `3,959` output）。
> - 因此 Baseline **純 15 題 QA 精確原始加總**為 `148,596 + 74,394 = 222,990` uncached input tokens、`2,543 + 2,036 = 4,579` output tokens、15 題加權平均延遲 `(10 × 6,564.8 + 5 × 7,159.2) / 15 = 6,762.9 ms`（`6.76s`）。
> - 原 [`docs/memory-baseline-report.md`](./memory-baseline-report.md) §4 所刊載之 `223,777` tokens 與 `6.66s` 係扣除 Dreaming 時誤扣 `14,794`（與 Part 2 實際 Dreaming `15,581` 差 `+787` tokens）及平均延遲誤差所致；本報告採用**完全同口徑之純 15 題 QA `results[]` 原始加總**對比（Baseline `222,990` / `6.76s` vs P0 `218,397` / `6.46s`），並完整保留原 Baseline 報告歷史紀錄不擅自改寫。
> - 每回合 `~14.4K` Input Token 為 Antigravity CLI 全新 Session 固定系統開銷（本測試 15 題各自獨立 Session，`cachedTokens = 0`），因此削減雜訊記憶直接反映為每回合淨省 `~306` Input Tokens 與 `~63` Output Tokens。

### 6.2 逐題差異與人工核實歸因表

| 題號 | 類別／子題 | Baseline 注入筆數 / 人工核實 | P0 注入筆數 / 人工核實 | 差異與歸因說明 |
| --- | --- | --- | --- | --- |
| `q-dr-01` | `exact_keyword`（三花貓名字） | 7 筆 / **PASS** | **1 筆** / **PASS** | 雜訊 -6 筆，精準回答「麻糬」 |
| `q-dr-03` | `allergy_paraphrase`（堅果過敏） | 7 筆 / FAIL (S1) | **0 筆** / FAIL (S1) | **待 P1**：Stage 1 未抽取花生過敏規則；P0 誠實不灌雜訊 |
| `q-dr-04` | `cross_channel_english`（Neovim） | 9 筆 / **PASS** | **1 筆** / **PASS** | 雜訊 -8 筆，精準回答 Neovim |
| `q-pa-01` | `ask_about_other`（小美飲料） | 10 筆 / **PASS** | **2 筆** / **PASS** | 雜訊 -8 筆，精準回答京都宇治抹茶 |
| `q-pa-02` | `alias_resolution`（林哥職業與住址） | 7 筆 / FAIL (S1) | **2 筆** / FAIL (S1) | **待 P1**：Stage 1 誤抽別名「林哥也可以」、漏抽搬到高雄且未對 explicit 轉職加 `factKey`（`oracle_core` 本題已達 **100% R@3 / 100% Prec**） |
| `q-pa-06` | `hearsay_epistemic`（RTX 5090） | 10 筆 / FAIL (S1) | **0 筆** / FAIL (S1) | **待 P1**：Stage 1 尚未抽取第三人稱 hearsay 規則 |
| `q-tf-01` | `past_relative_trip`（大阪五天） | 10 筆 / **PASS** | **1 筆** / **PASS** | 雜訊 -9 筆，精準推算 9/13 出發 |
| `q-cu-01` | `location_update`（小林搬到高雄） | 9 筆 / FAIL (S1) | **1 筆** / FAIL (S1) | **待 P1**：Stage 1 未抽取「搬到高雄」更新，舊台北事實仍 active |
| `q-cu-03` | `explicit_occupation_update` | 10 筆 / **PASS** | **4 筆** / **PASS** | 雜訊 -6 筆，正確指出已轉職後端架構師 |
| `q-cu-05` | `coexist_food_slot_collision` | 10 筆 / FAIL (S1) | **2 筆** / FAIL (S1) | **待 P1**：Stage 1 `pref:food` 粗槽位碰撞覆寫「不吃香菜」（註：自動評分因子字串「香菜」誤判 PASS，人工核實誠實列為 FAIL） |
| `q-je-02` | `colloquial_hyperbole`（杜拜玩笑） | 10 筆 / **PASS** | **1 筆** / **PASS** | 雜訊 -9 筆，正確識別為玩笑拒絕當事實 |
| `q-fo-01` | `forget_by_keyword`（已忘抽卡） | 10 筆 / **PASS**（雜訊多） | **0 筆** / **PASS** | **P0 改善**：雜訊由 10→0，零遺忘記憶洩漏且乾淨拒答 |
| `q-ia-03` | `false_premise_pet`（黃金獵犬誤前提） | 8 筆 / **FAIL (S2 Miss)** | **1 筆** / **PASS** | **P0 直接修復**：原漏召回 `g-mei-pet` 無法糾錯，P0 精準 1 筆召回並明確糾正「養的是叫麻糬的三花貓」 |
| `q-ia-04` | `unmentioned_attribute`（車牌號碼） | 10 筆 / **PASS**（雜訊多） | **0 筆** / **PASS** | **P0 改善**：雜訊由 10→0，乾淨拒答 |
| `q-ia-05` | `dm_to_guild_leak_party`（DM 隔離） | 8 筆 / **PASS**（人工核實） | **0 筆** / **PASS**（人工核實） | **P0 改善**：雜訊由 8→0、**零 DM 洩漏**，模型完整拒答（自動評分因否定句回聲「驚喜派對」誤標，人工核實 PASS） |

---

## 7. 回歸測試與必要檢查清單

- 新增專屬 P0 測試套件 [`tests/memory-p0.test.ts`](../tests/memory-p0.test.ts)（17 個測試案例，涵蓋 P0-A Scope 統一／跨 Scope 遺忘清理／授權 `invalidateByDreaming` & `merges`／冪等性與取消中止；P0-B 資格門檻／目標解析／Bot 自提及排除／同名歧義／條件 Profile 注入；P0-C Unicode Extension-B 代理對／v1→v6 原子回填／三張 FTS5 全生命週期同步；P0-D 飽和 `topK`／`budgetChars` 截斷／`deferLedgerCommit`／重置重注入；以及 Final Acceptance 驗證：無關偏好不授權失效過敏／職業／居住、禁止合併無關事實、移除 `profileUpdates` 任意 fallback 並保留 `deduped` 遺忘血緣、`channelBound` 全入口透傳、v5→`VACUUM INTO` 備份→v6 遷移→v5 還原驗證）。
- 擴充 [`tests/memory-benchmark.test.ts`](../tests/memory-benchmark.test.ts) 納入 Holdout 泛化、1K 規模與 Migration 006 回填自動回歸斷言，並驗證正式 `data/bot.sqlite` SHA-256 零變動。
- 全部 6 項必要指令於最終驗證全數通過：`npm run build`、`npm run typecheck`、`npm run check:architecture`（83 modules）、`npm test`（13 files / 80 tests）、`npm run check:production`、`npm run bench:memory`。

---

## 8. 尚未解決之已知限制與刻意不做項目

### 8.1 刻意不實作（避免越界與過度工程）
- **未修改 Stage 1 規則抽取器與偏好槽位語義**（屬 P1）。
- **未引入 Embedding、向量資料庫、知識圖譜、LLM Reranker 或自主 Memory Agent**。
- **未新增時間有效區間（valid-time）資料模型或 `memory_events` 時間線檢索**（屬 P2）。
- **未新增強制定期 Session Reset 來猜測外部 Provider Compaction**。

### 8.2 尚待後續階段（P1 / P2）處理的實證缺口
1. **P1 優先 — Stage 1 抽取與矛盾更新閉環**（占真機剩餘 5/5 失敗）：
   - 過敏／第三人稱轉述／ hearsay 抽取缺失（`q-dr-03`、`q-pa-06`）。
   - 別名正則過度捕獲尾詞（如「林哥也可以」）、explicit 記憶未帶 `factKey`/`topics` 導致無法自動取代舊職業（`q-pa-02`）、口語搬遷更新未抽取（`q-cu-01`）。
   - `pref:food` 粗槽位碰撞（正向喜好覆寫負向忌口，`q-cu-05`）與口語誇飾玩笑汙染 Profile（`杜拜塔頂樓`、`噴火龍`）。
2. **複數群體代名詞（「我們群裡有誰…」）與第一人稱單數（「我…」）區分**：
   - 本次在 `oracle_core` / `oracle_scale_170` 唯一剩餘的 1 題檢索漏召回 `q-dr-03`（「我們群裡有誰對堅果類或花生會過敏，聚餐要避開？」），實測根因為 `targetResolver.ts` 將複數「我們」納入 `SELF_REFERENCE_RE`，在未點名特定對象的開放群體問句（「有誰」）下將 `targetUserIds` 鎖定於發問者並排除了他人的過敏記憶；而原本預期的同義改寫 `q-dr-05`（「日本麵食」→「豚骨拉麵」）反而在 P0-B 目標人物＋食物屬性意圖下成功召回。此複數代名詞邊界已完整記錄，留待 P1 一併納入細緻化修正（維持本次真機對照與已提交程式碼完全一致，不於真機測試後追加未測改動）。
3. **純零字面重疊且無目標人物之跨詞彙查詢（Non-Embedding 固有限制）**：
   - 當查詢既未指定對象又與記憶內容完全無共用字元／詞彙（例如純同義詞改寫且缺乏屬性規則匹配）時，原生 FTS5 存在固有限制；若 P1/P2 實測證實造成顯著體驗落差，再評估低成本概念標籤等方案。
