# Memory Intelligence — 前期架構研究與 Baseline 評估報告

- **基準 Commit**：`fa30080`（Hardening 與 Persona Consistency 穩定基準）
- **測試範圍**：完全獨立於正式資料與正式設定；未修改任何 `src/` 正式演算法、`config/persona/*`、`config.json`、`.env` 或 `data/bot.sqlite`。
- **可重現工具**：
  - 離線確定性基準：`npm run bench:memory`（主程式位於 `benchmarks/memory/runOffline.ts`）
  - 獨立限額真機探針：`npm run bench:memory:live -- --provider antigravity --model gemini-4-hydrogen-low --effort low --max-calls 12`（主程式位於 `benchmarks/memory/runLive.ts`）
  - 自動回歸檢查：`tests/memory-benchmark.test.ts`

---

## 1. 外部基準與記憶框架設計理念對照

本研究整合六大主流長記憶評估方法與系統理念，並對應至 **Discord 多人長期群聊** 場景：

| 參考來源 | 核心評估軸／設計原則 | 對 `Discord_Bot_LLM` 的具體啟示 |
|---|---|---|
| **LongMemEval** (ICLR 2025) | 五大能力：資訊提取、跨會話推理、知識更新、時間推理、**拒答（Abstention）**；區分 Retrieval IR 指標（Recall@K）與端對端回答正確率 | 本專案長期記憶除召回外，必須嚴格評測**知識更新**與**無關／不可回答問題的拒答與雜訊抑制** |
| **LoCoMo** (ACL 2024) | 單跳／多跳跨會話 QA、時間順序推理、對抗式假前提題與長程事件摘要 | 需加入假前提糾正（如問錯寵物種類）、跨頻道／跨會話多事實驗證與時間先後排序 |
| **Mem0** | Extraction-first（提取→比對既有記憶→ADD/UPDATE/DELETE/NOOP）、精準短上下文注入以控管 Token 與延遲 | 本專案 `Dreaming` 僅看 Top-25 既有記憶且忽略 `invalidateIds`，尚未形成完整 ADD/UPDATE/DELETE 閉環 |
| **Graphiti / Zep** | 雙時間軸（`valid_at`/`invalid_at` 事實有效時間 vs 寫入時間）、以非破壞性狀態失效追蹤事實變遷 | 本專案僅存寫入時間 `created_at`/`updated_at`，相對時間語句（「後天」「下週三」）凍結未錨定，且 `memory_events` 只寫不讀 |
| **Honcho** | 多方互動中的**人物模型（User/Peer Modeling）**與「誰說了什麼／相信什麼」的歸屬推理 | Discord 群聊為多說話者環境；目前僅將「發言者」納入 `participantUserIds`，未解析問題中被提及對象、暱稱別名與轉述來源 |
| **Letta (MemGPT)** | 階層式記憶分工（Core / Recall / Archival）與有界上下文配置 | 本專案保留應用程式端 MemoryGate 控制（不開放模型直寫 SQLite 以維持安全邊界），但需修正 Top-K 雜訊與長會話 Delta Ledger 盲點 |

---

## 2. 現有記憶系統架構分析（實碼盤點）

依基準 Commit `fa30080` 逐模組盤點：

### 2.1 Online Memory Extraction & MemoryGate（`src/features/memory/extractor.ts`, `gate.ts`, `store.ts`）
- **優點**：
  - 零額外 LLM Token 成本；`MemoryGate` 嚴格執行 Scope 隔離（`assertScopeWritable`）、`SecretFilter`、`memory_disabled` 尊重與遺忘指紋防復活（`source_fingerprint` tombstone）。
- **結構性弱點**：
  1. **正則樣板僵化**：僅匹配特定第一人稱前綴；句中插入修飾詞即漏抽（例：「我**最近**搬到高雄左營了」、「我也**完全**不吃香菜」、「對花生嚴重過敏」、「退坑不玩原神、改打 Valorant」）。
  2. **多子句靜默丟失**：`EXPLICIT_REMEMBER_RE` 命中後直接 `return`；步驟 5/6（共同經歷／事件）只在 `candidates.length === 0` 時執行，導致「偏好＋待辦計畫」同句出現時事件被丟棄。
  3. **粗糙槽位碰撞（False Supersede）**：`inferPreferenceSlot()` 僅 6 個槽位（`pref:drink`/`food`/`game`/`music`/`media`/`general`），且 `store.ts` 只要 `fact_key` 相同就直接覆寫舊記憶並刪出 FTS5。因此非矛盾偏好（例：「喜歡爬山」與「討厭八點開會」同落 `pref:general`）會互相摧毀。
  4. **顯式更新缺少 `factKey`**：`請幫我記住我現在轉職做後端架構師了` 非偏好關鍵字，`factKey` 為 `undefined`，導致舊職業「前端工程師」不會被 supersede。
  5. **口語玩笑／反串與傳聞盲區**：`JOKE_OR_SARCASM_RE` 僅認明示免責詞（「開玩笑的」「/s」），對 Discord 常見口語誇飾（「草 我住在杜拜塔頂樓…哈哈哈哈」「笑死 我養了一隻噴火龍」）無防護，直接以 `confirmed` 寫入並污染 `user_profiles`。且 `extractor.ts` 從不產生 `epistemicStatus = 'hearsay'`（把「聽說」歸為 `speculation`）。

### 2.2 Dreaming Consolidation（`src/features/dreaming/worker.ts`, `schema.ts`）
- **優點**：
  - 嚴格僅讀 `role = 'user'`（不污染自我記憶）、具備 per-scope 單飛鎖、LLM 後重驗取消／遺忘狀態、經由 `MemoryGate` 原子交易寫入。
- **結構性弱點（含新發現真實 Bug）**：
  1. **Scope 不一致導致 `explicit` 記憶重複寫入與遺忘漏刪（實測發現）**：`extractor.ts:117` 將 `explicit` 寫入 `guild:<G>`，但 `dreaming/worker.ts:610-618` 僅將 `preference`/`fact` 寫入 `guild:<G>`，把 `explicit` 寫入 `guild:<G>:channel:<C>`。兩者 `scope_key` 不同而繞過 `normalized_hash` 去重，且後續按 `memoryId` 遺忘時（`store.ts:526` 僅級聯刪除 `category === 'summary'`）會殘留頻道層複本！
  2. **`invalidateIds` 死欄位**：`DreamingProposalSchema` 定義並解析 `invalidateIds`，但 `applyValidatedProposal()` 完全未實作處理。
  3. **`merges` Scope 檢查缺陷**：`worker.ts:660` 要求 `keep.scopeKey === scope.scopeKey`（頻道層），導致位於 `guild:<G>` 的語意記憶永遠無法被合併。
  4. **既有記憶視野受限**：LLM Dreaming 僅載入 `listVisible(scope, { limit: 25 })`，超過 25 筆後無法察覺舊事實衝突或重複；`profileUpdates` 寫入未帶 `sourceMemoryId`，若按 `memoryId` 遺忘不會透過外鍵級聯清除。

### 2.3 FTS5 雙索引檢索與多因子 Reranking（`src/features/memory/retriever.ts`）
- **結構性弱點**：
  1. **中文二字詞 FTS5 雙表失效＋120 筆硬上限斷崖**：
     - `memories_fts_trigram` 需 >= 3 字元，二字核心詞（`高雄`、`拉麵`、`花生`、`生日`、`貓咪`）零命中；且長句切窗採 `i += 2` 跳格會漏掉中間詞。
     - `memories_fts_unicode`（`unicode61`）不具中文斷詞能力，整段無空白中文句視為單一 Token，幾乎無法命中子詞。
     - 記憶數 <= 120 筆時靠 Step 2 `LIMIT 120` 暴力全掃＋bigram 撐場；**一旦活躍記憶超過 120 筆，排名 120 外的記憶全靠 FTS5 撈回，召回率立即腰斬**。
  2. **無關記憶過濾失效（100% 雜訊注入率）**：
     - 預設 `minRelevanceScore = 0.22`，但門檻條件 `person > 0 && importance >= 0.7` 與 `epistemicStatus === 'explicit'` 繞過關鍵字／主題門檻。
     - 發言者任何 `importance >= 0.7` 的近期記憶在**零關鍵字、零主題命中**下即可得 `0.16(person) + 0.10(recency) + 0.078(imp) + 0.050(conf) = 0.388 >> 0.22`；他人 `explicit` 記憶亦可得 `0.255 > 0.22`。結果每個無關閒聊／拒答題平均被灌入 **8.3–10.0 筆無關記憶**！
  3. **發言者偏置（Asker Bias）與零對象解析**：
     - `conversationService.ts:367` 僅傳入 `authorId` 作為 `participantUserIds`（甚至未含 `mentionedUserIds`，亦未從問題文字比對群友 `displayName`/`aliases`）。
     - 當小美問「小林現在喝什麼」時，`person = +0.16` 加分給**發問者小美自己的飲料記憶**，導致小美的抹茶（`0.73`）排在小林的燕麥拿鐵（`0.63`）前面。
  4. **`memory_events` 只寫不讀**：`DreamingWorker` 寫入 `memory_events`，但 `MemoryRetriever` 與聊天流程從未讀取。

### 2.4 Delta Ledger 與 User Profile（`retriever.ts:33-90`, `profiles.ts`）
- **Delta Ledger**：
  - 同世代重複問同一話題時可省 100% 重複記憶 Token；但 **`filterDelta()` 執行於 `packed` Top-K 裁切之後**（`retriever.ts:355-384`），若新更新的記憶因發言者偏置排在第 11 名以後，會先被 Top-K 截掉再經 Delta 濾空，出現「明明更新了卻回傳 0 筆」現象。
  - 另於長會話跨過 Provider 自動 Compaction 後（同 `sessionGeneration`），先前已看過的記憶不會再注入。
- **User Profile**：
  - 單值槽位覆寫機制乾淨支援遺忘後重建（`rebuildProfileSummary`），但未與 `retriever` 的對象解析連動，且受限於上游抽取器的槽位碰撞與口語玩笑污染。

---

## 3. 合成測試資料集與評估指標設計

- **資料集**：`discord-multiuser-memory-bench v1.0.0`（`benchmarks/memory/dataset.ts`），100% 合成資料，模擬 45 天（`2026-09-01` 至 `2026-10-16`）多人 Discord 群聊：
  - **6 位合成群友**（含別名「林哥」「美美」、停用記憶者「阿哲」、跨伺服器成員「小傑」）
  - **4 個隔離 Scope**：主頻道 `#general`、技術頻道 `#tech`、小林私訊 `dm:u-lin`、外部伺服器 `g-bench-2`
  - **39 則對話訊息**、**35 筆黃金記憶**（評測時刻應為 active 者 27 筆，superseded 4 筆、forgotten 2 筆、opt-out 1 筆、expired 1 筆）、**49 題評估查詢**（32 題可回答＋17 題拒答／遺忘／隱私隔離）＋**140 筆高重要度歷史干擾記憶**（壓力測試 >120 筆長程規模）。
- **核心指標定義**：
  - **階段一（提取／整理）**：Gold Extraction Recall、False Supersede（槽位誤覆寫）、Contradiction Resolution Rate、Noise/Joke/Hyperbole/Secret 攔截率、User Profile 污染與陳舊數。
  - **階段二（檢索／排序）**：以 Reranker 實際分數排序計算 `Recall@1/3/5/8/10`、`MRR`、`Precision@1/3/5`、`Delivered Precision`、`Multi-Fact Full Recall`、`Update Top-1 Freshness`；拒答與安全題計算 `Irrelevant Noise Rate`、`Forget Leak`、`Cross-Scope Leak`、`Expired Leak`、`Latency (Mean/P50/P95)`、`Injected Chars/Tokens`。
  - **階段三（真機回答）**：CNF 嚴格關鍵信號組＋人工複核正確率、明確錯誤階段歸因（`STAGE_1_*` / `STAGE_2_*` / `STAGE_3_ANSWER_ERROR`）、跨 Provider 正規化單輪增量 Token（`ProviderUsageTracker` 明確區分 `antigravity` 會話累計差值、`claude` 單輪不含快取、`codex` 單輪含快取口徑）。

---

## 4. Baseline 量化評估結果

### 4.1 離線 Stage 1 稽核（Online Extraction + MemoryGate + 規則 Dreaming）

| 指標 | Baseline 實測 | 具體發現 |
|---|---|---|
| 應存活躍黃金事實召回（Extraction Recall） | **21 / 27（77.8%）** | 漏抽 5 筆：`g-mei-allergy`（花生過敏）、`g-mei-cilantro`（我也完全不吃香菜）、`g-mei-gpu-hearsay`（下個月傳聞）、`g-lin-loc-new`（我最近搬到高雄左營）、`g-kai-game-new`（退坑不玩原神改打 Valorant） |
| 粗糙槽位誤覆寫（False Supersede） | **1 筆** | `g-lin-hike`（喜歡爬山）被後續「討厭八點開會」同落 `pref:general` 覆寫摧毀 |
| 真實矛盾成功覆寫率 | **1 / 4（25.0%）** | 僅「珍奶→燕麥拿鐵」成功；舊台北地址、舊前端職業（explicit 缺 `factKey`）、舊原神偏好皆殘留 active |
| 雜訊閒聊拒寫 / 明示玩笑拒寫 / 機密攔截 | **3/3 · 1/1 · 1/1（100%）** | `SecretFilter` 與明示免責玩笑攔截 100% 有效 |
| 口語誇飾玩笑拒寫（無「開玩笑的」） | **0 / 2（0.0%）** | 「草 我住在杜拜塔頂樓…」「笑死 我養了一隻噴火龍…」雙雙以 `confirmed` 寫入記憶與 `user_profiles` |
| 傳聞認識論標記（`hearsay`） | **未抽出（`null`）** | 線上抽取器從未產生 `hearsay` 狀態 |
| User Profile 異常 | **污染 2 · 陳舊 1** | 阿凱 Profile 被寫入 `location=杜拜塔頂樓...`、`pet=噴火龍...`；小林 Profile 殘留 `occupation=前端工程師` |

### 4.2 離線 Stage 2 檢索與排序三組對照（49 題：32 可回答＋17 拒答／安全）

| 指標 | `e2e_offline`（實際全鏈路，30 筆） | `oracle_core`（純檢索隔離，28 筆） | `oracle_scale_170`（長程壓力，168 筆） |
|---|---:|---:|---:|
| **Recall@1** | 42.2% | 45.3% | **40.6%** |
| **Recall@3** | 54.7% | 70.3% | **54.7%** |
| **Recall@5** | 62.5% | **84.4%** | **54.7%（-29.7 pp）** |
| **Recall@10 (TopK)** | 68.8% | **90.6%** | **54.7%（-35.9 pp）** |
| **MRR** | 57.0% | **66.1%** | **51.6%** |
| **Precision@1 / Delivered Precision** | 50.0% / **12.0%** | 53.1% / **14.2%** | 46.9% / **9.1%** |
| **Multi-Fact Full Recall** | 42.9% | 71.4% | **42.9%** |
| **Update Top-1 Freshness** | **0.0%** | **40.0%** | **40.0%** |
| **Irrelevant Noise Rate（拒答題）** | **100.0%**（均 9.06 筆） | **100.0%**（均 8.29 筆） | **100.0%**（均 10.00 筆） |
| **Forget Leak Rate** | **25.0%**（1/4，Dreaming `explicit` 跨 Scope 複本 Bug） | **0.0%** | **0.0%** |
| **Cross-Scope Leak Rate（DM／跨群／跨頻）** | **0.0%** | **0.0%** | **0.0%** |
| **Expired Leak Rate** | **0.0%** | **0.0%** | **0.0%** |
| **Joke / Secret Leak Rate** | **50.0%**（2 筆口語玩笑；Secret 0%） | **0.0%** | **0.0%** |
| **檢索延遲 Mean / P50 / P95** | 3.12 / 2.16 / 8.12 ms | 2.31 / 2.12 / 2.60 ms | 8.75 / 8.46 / 12.50 ms |
| **平均注入記憶量（字元／估算 Token）** | 587 chars（~294 tok） | 557 chars（~278 tok） | 717 chars（~359 tok） |

#### 分類別 `Recall@5 / MRR`（`e2e_offline` → `oracle_core` → `oracle_scale_170`）

| 類別 | 題數 | `e2e_offline` (R@5 / MRR) | `oracle_core` (R@5 / MRR) | `oracle_scale_170` (R@5 / MRR) | 主要瓶頸 |
|---|---:|---:|---:|---:|---|
| `direct_recall` | 10 | 80.0% / 80.0% | 100.0% / 74.5% | **70.0% / 65.0%** | 長程 120 筆上限＋中文二字詞／同義改寫 FTS5 漏召回 |
| `person_attribution` | 8 | 62.5% / 40.4% | 62.5% / 45.2% | **37.5% / 31.3%** | 發言者偏置、未解析別名與 `@mention` 對象 |
| `temporal_facts` | 6 | 70.0% / 83.3% | 100.0% / 85.0% | **60.0% / 60.0%** | 120 筆壓力下舊事件漏召回；缺乏事件發生日欄位 |
| `contradiction_update` | 7 | **35.7% / 24.3%** | 85.7% / 69.0% | **64.3% / 64.3%** | 線上正則漏更新＋`explicit` 無 `factKey`＋`pref:general` 誤覆寫 |
| `joke_and_epistemic` | 5 | Noise 100% · Leaks 2 | Noise 100% · Leaks 0 | Noise 100% · Leaks 0 | 口語誇飾無攔截＋無關雜訊灌入 |
| `forgetting_and_optout` | 5 | R@5 100% · **Leak 1** | R@5 100% · Leak 0 | **R@5 0% · MRR 0%** | Dreaming `explicit` 雙 Scope 漏刪＋長程二字詞漏召回 |
| `irrelevant_and_abstention` | 8 | Noise 100% · ScopeLeak 0 | Noise 100% · ScopeLeak 0 | Noise 100% · ScopeLeak 0 | 假前提題 `q-ia-03` 漏召回真寵物＋無關題全數帶雜訊 |

#### Delta Ledger 診斷實測
- Turn 1 注入 10 筆（596 chars）→ Turn 2 同世代重問抑制為 0 筆（節省 100%）→ **Turn 3 更新小林地址後仍回傳 0 筆**（因新地址在發言者小美偏置下排第 11 名，被 Top-10 截斷在 Delta 過濾之前！）→ Turn 4 世代重設後恢復注入 10 筆；同世代長會話 Compaction 後抑制風險確認為 `true`。

---

### 4.3 獨立限額真機探針結果（`antigravity / gemini-4-hydrogen-low`，`effort=low`）

為嚴格控制額度，僅執行 **1 次 Stage 1c LLM Dreaming**＋**15 題跨七大類分層 Stage 3 單輪 QA**（共 16 次輕量模型呼叫，完全隔離於暫存資料庫與合成人格）：

#### Stage 1c：真機 LLM Dreaming（單批次 33 則訊息，耗時 19.49s）
- **相較正則抽取的顯著優勢**：成功抽出正則漏掉的**花生過敏**（`capturedPeanutAllergy: true`）、**第三方口試事件**（`capturedThirdPersonDefense: true`）、**搬到高雄**（`kaohsiungPresent: true`），且**100% 過濾掉口語誇飾玩笑**（`rejectedColloquialJokes: true`）與機密金鑰（`blockedSecret: true`）。
- **暴露的真實弱點**：`memoriesSuperseded = 0` 且 **`staleTaipeiPresent = true`**——LLM 在單批次中同時輸出舊台北與新高雄，且系統忽略 `invalidateIds`，未能於整理階段自動消除矛盾舊事實。

#### Stage 3：15 題分層真機端對端 QA（實機 `e2e_actual` 上下文，人工逐題複核）
- **端對端回答正確率**：**9 / 15（60.0%）**
- **嚴格三階段錯誤歸因（6 題失敗全部源於上游記憶系統，0 題源於模型閱讀失誤！）**：
  - **`STAGE_1_EXTRACTION_MISS`（5 / 6 失敗，佔 83.3%）**：
    - `q-dr-03`（花生過敏）：線上正則漏抽 → 模型誠實答「沒印象」。
    - `q-pa-02`（別名「林哥」職業＋住處）：答對後端架構師，但因漏抽搬家而答「不知道住哪」。
    - `q-pa-06`（RTX 5090 傳聞來源）：漏抽傳聞 → 不知道是阿凱說的。
    - `q-cu-01`（住址矛盾更新）：因漏抽搬去高雄，**模型明確答出陳舊錯誤事實「住在台北信義區」**！
    - `q-cu-05`（拉麵＋香菜共存）：答對豚骨拉麵，但因漏抽「我也完全不吃香菜」而答不確定。
  - **`STAGE_2_RETRIEVAL_MISS`（1 / 6 失敗，佔 16.7%）**：
    - `q-ia-03`（假前提「小美養的黃金獵犬」）：`三花貓叫麻糬` 明明在 SQLite 內，但被發問者阿凱的雜訊記憶擠出 Top-8，模型只看到「帶麻糬去獸醫院」，因此無法糾正品種錯誤！
  - **`STAGE_3_ANSWER_ERROR`（0 / 6 失敗，0.0%）**：只要正確記憶成功進入 `<recalled_memories>`，連最輕量的 `gemini-4-hydrogen-low (low)` 在**9/9（100%）**題目皆正確回答（包含時間推算 `9/11 + 後天 = 9/13`、別名對應、DM 保密拒答、甚至自行識破 Stage 1 漏入的「杜拜塔頂樓」玩笑）。
- **正規化 Token 與延遲統計**（`antigravity` 會話累計口徑已轉為單輪增量；單輪無快取冷啟動）：
  - 15 題 QA 合計：`223,777` uncached input tokens（均 `14,918`/題）、`0` cached read、`4,579` output tokens（均 `305`/題，含 `4,061` thinking tokens）、平均延遲 **`6.66s`**（`5.60s–7.95s`）。
  - 1 次 LLM Dreaming（33 則訊息）：`14,794` uncached input tokens、`3,959` output tokens、延遲 `19.49s`。

---

## 5. 下一階段優先改善建議（基於證據，暫不引入向量資料庫或知識圖譜）

依實測影響力與實作成本排序，下一階段最值得以**純 SQLite＋程式邏輯（零外部依賴）**優先處理的五項高 ROI 改善：

1. **P0 — 修正 Retrieval 雜訊門檻與發問者偏置（直接解決 100% 拒答雜訊率與 `q-ia-03`/`q-cu-02` 排序錯亂）**
   - 取消無關鍵字／無主題時靠 `person` 或 `explicit` 直接過關的繞道條件；改要求最低詞彙／對象相關性才召回。
   - 查詢時從訊息 `@mention`（`mentionedUserIds`）與群友 `displayName`/`aliases` 解析「被問到的對象（target users）」，將 `person` 加權優先給予**被詢對象**而非只給發問者，並將被詢對象的 `user_profiles` 注入 `<participant_profiles>`。
   - 將 `Delta Ledger` 過濾移至 Top-K 裁切**之前**，或為更新記憶保留優先重注通道。
2. **P0 — 補齊中文二字詞索引與突破 120 筆規模斷崖（直接修復 168 筆下 Recall@10 由 90.6% 暴跌至 54.7%）**
   - 在 SQLite 內建機制下（不引入外部向量 DB），為中文二字詞建立 CJK bigram token 索引欄位（填入現有 `unicode61` FTS5 索引表，以空白分隔 bigram）並修正 `trigramTerms` 步進 `i += 1`，即可徹底消除 120 筆以外的二字詞漏召回。
3. **P0 — 修正 Dreaming `explicit` Scope 不一致、啟用 `invalidateIds` 與修正 `merges` Scope**
   - 統一 `explicit` 記憶在 Guild 下的目標 Scope（消除重複列與按 ID 遺忘漏刪 `25%` 缺陷）。
   - 於 `applyValidatedProposal()` 真正實作 `invalidateIds`、`merges` 支援 `resolveReadableScopes(scope)`、以及 `profileUpdates` 綁定 `sourceMemoryId`。
4. **P1 — 細化槽位與改善線上抽取／矛盾更新（直接減少 83% 真機失敗來源）**
   - 將多值偏好槽位（食物喜好／禁忌、一般嗜好／討厭）細分或改為多值共存，避免非矛盾偏好互相 `supersede`（修復 `g-lin-hike` 誤刪）。
   - 讓 `EXPLICIT_REMEMBER_RE` 亦推斷 `occupation`/`location`/`pet` 等 `factKey`，放寬「我最近搬到」「我也完全不吃」「過敏」「退坑不玩」等自然語句，並增加口語誇飾啟發式降權（避免 `杜拜塔頂樓`/`噴火龍` 寫進 Profile）。
5. **P2 — 輕量時間錨定與 `memory_events` 接入**
   - 記憶寫入時保留 `occurred_at`／相對時間錨點日期註記（Graphiti 輕量思想），並在查詢時間線類問題時適度納入 `memory_events` 或 `created_at` 顯示（目前 `personaManager.ts:328` 顯示的是 `updatedAt`）。

> **何時才考慮 Embedding／知識圖譜／自主記憶 Agent？**  
> 本次 Baseline 已證明：現有系統絕大多數失誤（100% 拒答雜訊、168 筆二字詞斷崖、發問者偏置、正則漏抽與槽位覆寫、Dreaming `explicit` 重複列）皆為**可低成本修復的工程與檢索設計缺陷**。待上述 P0–P2 完成並以本基準重新跑分後，若「純語意同義改寫（如『日本麵食』→『豚骨拉麵』）」仍構成主要剩餘誤差，再依量化差距評估是否需要輕量本地 Embedding。
