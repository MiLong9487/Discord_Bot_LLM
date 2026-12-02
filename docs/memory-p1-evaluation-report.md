# Discord_Bot_LLM — v0.4 Memory Intelligence Phase 2 (P1) 評測與驗證報告

> **基準版本**：`v0.4.0-p0`（`c75daf9`，P0 正式部署基準；先前穩定基準 `fa30080` → `71b1687`）  
> **開發分支**：`feat/v0.4-memory-p1`（於獨立 Git Worktree `/home/milong/Discord_Bot_LLM-p1` 隔離開發與驗證；**未合併 `main`、未重啟正式 `discord-bot-llm.service`、未修改正式 `data/bot.sqlite`／`config.json`／`.env`／人格檔，且不需新增 SQLite Schema Migration**）  
> **既有歷史報告（原樣保留）**：[`docs/memory-baseline-report.md`](./memory-baseline-report.md)、[`docs/memory-p0-evaluation-report.md`](./memory-p0-evaluation-report.md)  
> **前置原則**：維持原生 SQLite（Schema v6）+ FTS5 + TypeScript 架構；不引入 Embedding、向量資料庫、知識圖譜、LLM Reranker 或自主 Memory Agent；不增加正常聊天回合 LLM 呼叫次數；不修改凍結之 Benchmark v1（`benchmarks/memory/dataset.ts`）或凍結之 P0 Holdout（`benchmarks/memory/holdoutDataset.ts`）；不對任何 Benchmark 實體硬編碼規則。  
> **既有人工點測狀態如實記載**：P0 正式部署報告中列出的四項 Discord 客戶端人工點測仍待使用者自行確認，本報告**不**將其記載為已通過。

---

## 1. Commit 序列與實作範圍

全部 P1 工作分為六個獨立原子階段與一項最終驗收硬化提交，皆位於 `feat/v0.4-memory-p1`：

| 階段 | Commit | 標題與核心範圍 |
| --- | --- | --- |
| **Stage 0 (基準)** | `c75daf9` (`v0.4.0-p0`) | P0 最終驗收與正式發布基準（保留原樣作為 P0 vs P1 比較基準） |
| **P1-1** | `8f54787` | 新增共用槽位引擎 [`src/features/memory/factSlots.ts`](../src/features/memory/factSlots.ts)：區分單值／多值事實與立場（`location:current/temp/past`、`occupation:primary/role`、穩定生日保護、`allergy`/`avoid`/`temp_avoid`/`pref:*:like|dislike`/`pet`）、跨極性／放棄主體覆寫、Profile 級聯同步、`/memory add` 與線上 explicit 槽位推斷、既有 v6 粗粒度 FactKey 向下相容 |
| **P1-2** | `b1bfdc3` | 升級 [`src/features/memory/extractor.ts`](../src/features/memory/extractor.ts)：多子句語義切分（引號遮罩、主語追蹤 `'self'|'other'`、條件句／引述句／問句／親屬第三方防誤歸屬守衛）、同領域放棄＋替代子句合併、自然語句過敏／搬遷／多職業／習慣／承諾抽取 |
| **P1-3** | `e281da0` | 可信度與玩笑防禦（[`extractor.ts`](../src/features/memory/extractor.ts)、[`gate.ts`](../src/features/memory/gate.ts)）：啟發式口語誇飾／奇幻玩笑攔截（**絕不禁用單純笑聲**，保留「笑死，我今天真的搬到高雄了」等真實事實）、推測防寫、第三人稱傳聞保留轉述者歸屬並限定 `tier='episodic'` + `epistemicStatus='hearsay'`（禁止寫入 Profile 或升級 `semantic`） |
| **P1-4** | `d768db4` | Dreaming 時序守衛、矛盾更新與 Profile 血緣（[`types.ts`](../src/features/memory/types.ts)、[`store.ts`](../src/features/memory/store.ts)、[`factSlots.ts`](../src/features/memory/factSlots.ts)、[`worker.ts`](../src/features/dreaming/worker.ts)）：阻擋延遲 Dreaming 復活已 `superseded` 舊記憶或以較舊訊息覆蓋較新 Online Extraction（含雙向衝突檢查）、按來源訊息時間戳排序批次提案（不依賴 LLM 輸出陣列順序）、即時複查 live active 記憶與值一致性後才寫入 `profileUpdates`、更新 Dreaming LLM Prompt 說明 P1 FactKey 規範 |
| **P1-5** | `bb3213f` | 別名尾詞修剪與複數群體代名詞分離（[`extractor.ts`](../src/features/memory/extractor.ts)、[`targetResolver.ts`](../src/features/memory/targetResolver.ts)、[`retriever.ts`](../src/features/memory/retriever.ts)）：修剪「也可以／就好／喔／啦」等語尾並支援「我也叫…」；嚴格區分單數自指（`我`/`我的`）與複數開放群體查詢（`我們群裡有誰…`、`幫我查群裡誰…`、`大家裡面誰…`），修復 `oracle_core` 唯一漏召回 `q-dr-03` |
| **P1-6** | `b53b917` | 新增涵蓋全部 10 項維度的 P1 開發泛化與回歸評測集（[`benchmarks/memory/p1HoldoutDataset.ts`](../benchmarks/memory/p1HoldoutDataset.ts)、[`benchmarks/memory/runP1Bench.ts`](../benchmarks/memory/runP1Bench.ts)），新增延遲 Dreaming 與既有 v6 相容性專項場景，並修正測試揭露的跨句合併與副詞／動詞缺口（同句邊界約束、`正式/終於/剛剛`、`愛去`） |
| **P1 Report** | `6b2e97d` | 初版 P1 評測報告（對應 `b53b917` 之離線、規模與 15+1 真機探針數據） |
| **P1 Final Acceptance** | *(本次最終驗收提交)* | 修正兩項資料完整性疑慮：（1）[`factSlots.ts`](../src/features/memory/factSlots.ts) 失效比對全面保守化（移除子字串／Bigram 重疊／編輯器與舊版 coarse FactKey 全面覆寫；保留甜度／溫度／烘焙等修飾詞避免「無糖拿鐵 vs 全糖拿鐵」互蓋；保護因健康因素不喝咖啡與喜歡咖啡共存；嚴格 A-C 縮寫與中文中心語後置放棄匹配；於 `normalizeSubjectSlug` 剝除前置 `@mention`）；（2）[`store.ts`](../src/features/memory/store.ts) 移除 `LIMIT 200` 全域截斷，改以既有 partial 索引 `idx_memories_fact_key` 進行精確鍵查找＋單一 family 有界前綴範圍掃描（零新 Migration、零全表掃描），並補充 6 大反例與 1,000+ 同 owner 規模回歸測試 |

---

## 2. 階段性消融實驗（Frozen Benchmark v1，49 題查詢）

全部數據皆於凍結之 Benchmark v1（`benchmarks/memory/dataset.ts`，未修改任何訊息或黃金答案）透過獨立暫存 SQLite 重現：

### 2.1 Stage 1 抽取、矛盾更新、防汙染與 Profile 審計消融

| 階段 | Active 抽取召回 (27) | Falsely Superseded | 矛盾更新覆寫 (4) | 口語誇飾攔截 (2) | Hearsay 標記 | Profile 汙染 / 陳舊 | 關鍵驅動變更 |
| --- | ---: | ---: | ---: | ---: | :---: | ---: | --- |
| **Stage 0: P0 (`c75daf9`)** | 21/27 (77.8%) | **1** (`g-lin-hike`) | 1/4 (25.0%) | 0/2 | `null` | **2 / 1** | 基準（粗槽位碰撞、漏抽、口語誇飾寫入 Profile） |
| **P1-1 (`8f54787`)** | 22/27 (81.5%) | **0** | 1/4 (25.0%) | 0/2 | `null` | 2 / **0** | 細粒度 `factSlots` 消除誤覆寫與陳舊職業 Profile |
| **P1-2 (`b1bfdc3`)** | 26/27 (96.3%) | **0** | 2/4 (50.0%) | 0/2 | `null` | 2 / 0 | 多子句切分＋自然過敏／搬遷／退坑更新抽取 |
| **P1-3 (`e281da0`)** | **27/27 (100.0%)** | **0** | 2/4 (50.0%) | **2/2** | **`hearsay`** | **0 / 0** | 口語誇飾攔截歸零汙染＋第三人稱傳聞抽取歸屬 |
| **P1-4 (`d768db4`)** | **27/27 (100.0%)** | **0** | **4/4 (100.0%)** | **2/2** | **`hearsay`** | **0 / 0** | 阻擋延遲 Dreaming 復活 Day 1 已失效珍奶／前端 |
| **P1-5/Final (`b53b917`)** | **27/27 (100.0%)** | **0** | **4/4 (100.0%)** | **2/2** | **`hearsay`** | **0 / 0** | 修剪別名尾詞（「林哥也可以」→「林哥」） |

### 2.2 Stage 2 檢索品質消融（`e2e_offline` 與 `oracle_core` / `oracle_scale_170`）

| 階段 | `e2e` R@1 | `e2e` R@5 | `e2e` MRR | `e2e` Prec | `e2e` Multi-Fact | `e2e` Update Top1 Fresh | `e2e` Strict Noise | `e2e` Leaks (F/S/E/J) | `oracle_core` R@5 / MRR | `oracle_170` R@5 / MRR |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: |
| **Stage 0: P0 (`c75daf9`)** | 56.2% | 67.2% | 68.8% | 46.7% | 42.9% | 20.0% | 35.3% | 0% / 0% / 0% / **50%** | 96.9% / 88.0% | 96.9% / 89.6% |
| **P1-1 (`8f54787`)** | 60.9% | 70.3% | 71.9% | 47.6% | 57.1% | 20.0% | 35.3% | 0% / 0% / 0% / 50% | 96.9% / 88.0% | 96.9% / 89.6% |
| **P1-2 (`b1bfdc3`)** | 70.3% | 89.1% | 82.6% | 53.0% | 85.7% | 40.0% | 41.2% | 0% / 0% / 0% / 50% | 96.9% / 88.0% | 96.9% / 89.6% |
| **P1-3 (`e281da0`)** | 73.4% | 92.2% | 85.7% | 55.1% | 85.7% | 40.0% | 23.5% | **0% / 0% / 0% / 0%** | 96.9% / 88.0% | 96.9% / 89.6% |
| **P1-4 (`d768db4`)** | 76.6% | 93.8% | 87.5% | 58.9% | 85.7% | **80.0%** | 23.5% | **0% / 0% / 0% / 0%** | 96.9% / 88.0% | 96.9% / 89.6% |
| **P1-5/Final (`b53b917`)** | **81.2%** | **100.0%** | **93.8%** | **65.2%** | **100.0%** | **80.0%** | **23.5%** | **0% / 0% / 0% / 0%** | **100.0% / 91.1%** | **100.0% / 92.7%** |
| **Net vs P0** | **+25.0pp** | **+32.8pp** | **+25.0pp** | **+18.5pp** | **+57.1pp** | **+60.0pp** | **-11.8pp** | **JokeLeak -50pp** | **+3.1pp / +3.1pp** | **+3.1pp / +3.1pp** |

> **關鍵根因實證（P1-4 發現之延遲 Dreaming 復活缺陷）**：P1-2 與 P1-3 完成後，Online Extraction 已將 Day 1 珍奶／前端正確標記為 `superseded`，但 `trueUpdatesCleanlySuperseded` 仍停在 `2/4`、`Update Top1 Fresh` 停在 `40.0%`。追查證實係後續延遲執行的 Dreaming 重新掃描未整理的 Day 1 訊息，而舊 `ingestCandidate` 去重僅查 `status = 'active'`，導致已失效的 Day 1 舊記憶被重新插回 SQLite。P1-4 加入 `previously_superseded_source` 指紋／來源守衛與雙向 `stale_out_of_order_source` 時間戳比較後，矛盾覆寫率一次由 `2/4` 跳升至 **`4/4 (100.0%)`**，`Update Top1 Fresh` 由 `40.0%` 跳升至 **`80.0%`**。

### 2.3 P1 Final Acceptance 兩項資料完整性疑慮實測復現與硬化修正

合併前針對兩項具具體程式碼依據之疑慮先寫出失敗測試復現，再進行最小必要修正：

1. **疑慮一：FactKey 主體模糊比對與錯誤覆寫（已確認復現並修復）**
   - **復現證據**：修正前之 `subjectsMatch()` 允許子字串包含（`'紅茶拿鐵'.includes('紅茶')`）、Bigram 重疊、甜度修飾詞預剝除（`無糖拿鐵` 與 `全糖拿鐵` 同歸為 `拿鐵`）、健康因素不喝咖啡套用跨極性覆寫，以及 `editor` 與 `isLegacyCoarse` 在 `hasSwitchCue` 下全面覆寫，實測直接導致「喜歡紅茶」遭「不喜歡紅茶拿鐵」誤標 `superseded`。
   - **最小保守修正**（[`factSlots.ts`](../src/features/memory/factSlots.ts)，零 Embedding／本體論／額外 LLM）：
     - 移除跨極性比對的子字串包含與 Bigram 重疊，改採精確正規化主體相等＋嚴格四字跳字縮寫（`A-B-C-D ↔ A-C`，如 `珍奶 ↔ 珍珠奶茶`，明文拒絕前綴複合詞如 `紅茶 vs 紅茶拿鐵`）。
     - `normalizeSubjectSlug()` 保留甜度／溫度／烘焙／辣度等語義修飾詞（並剝除前置 Discord `@mention`），使 `無糖拿鐵` 與 `全糖拿鐵` 自然擁有獨立 FactKey 與 Profile 槽位；僅在無修飾詞之明確放棄語句（如「戒掉珍奶」、「不喝咖啡了」）時，對修飾詞變體（`全糖珍奶`）或中文中心語後置子類（`拿鐵咖啡`）執行覆寫。
     - 新增 `HEALTH_CONSTRAINT_AVOID_RE` 守衛：「因健康因素／醫生建議不喝咖啡」寫入 `avoid:drink:咖啡` 同時保留既有的 `like:咖啡` 共存。
     - 徹底移除 `domain === 'editor'` 與 `pOld.isLegacyCoarse` 的全域 `hasSwitchCue` 覆寫；跨語言工具（Python 用 VSCode＋Rust 改用 Neovim）與既有舊版 coarse FactKey（`user:u:pref:drink`/`editor`）在缺乏明確主體證據時一律保守保留。
   - **回歸驗證**：Frozen Benchmark v1 全部指標（Stage 1 `27/27`、`4/4` 矛盾、`0` 誤覆寫、`e2e` R@5 `100.0%`／MRR `93.8%`）**100% 維持不變**；[`tests/memory-p1.test.ts`](../tests/memory-p1.test.ts) 六組反例與既有 [`tests/memory-lifecycle.test.ts`](../tests/memory-lifecycle.test.ts) 全數通過。

2. **疑慮二：同 Owner 矛盾更新 `LIMIT 200` 規模斷崖（已確認復現並修復）**
   - **復現證據**：建立同 Owner 累積 1,000 筆新記憶（與另組 350 筆舊版 coarse 記憶）的獨立規模測試，將 Day 1 舊住址、舊職業、舊偏好、舊版 coarse FactKey 與較早更新記憶推至最新 200 筆之外，實測舊版 `LIMIT 200` 查詢直接漏抓 Day 1 舊住址（維持 `active` 未失效，且 1,000 筆寫入耗時 `4,285ms`）。
   - **最小索引修正**（[`factSlots.ts`](../src/features/memory/factSlots.ts) `buildFactKeyCandidateLookup()` + [`store.ts`](../src/features/memory/store.ts) `findActiveFactKeyCandidates()`）：
     - 直接沿用既有 Schema v1–v6 的 partial B-tree 索引 `idx_memories_fact_key ON memories(scope_key, fact_key) WHERE status = 'active'`（[`001_initial.ts:122`](../src/shared/db/migrations/001_initial.ts#L122)），**不新增 Migration、不加複雜索引、不調大全域 `LIMIT`、不作無界全表掃描**。
     - 兩段查詢：（a）對當前鍵、舊版 coarse 鍵、同主體跨極性鍵與明確放棄主體鍵做精確 `fact_key IN (...)` 索引直查（無 200 筆上限）；（b）必要時針對該使用者單一 family 做封閉區間前綴掃描（`fact_key >= 'user:<uid>:<family>:' AND fact_key < 'user:<uid>:<family>;' LIMIT 500`）。
   - **實測驗證**：1,000+ 筆與 350+ 筆規模測試中，5 項舊事實（舊主居地、舊主職業、既有偏好主體、舊版 coarse 居住／職業／食物鍵、延遲 Dreaming 復活阻擋）全數正確處理，1,000 筆無關記憶 100% 保留、Profile 零陳舊；`EXPLAIN QUERY PLAN` 確認命中 `idx_memories_fact_key` 且零 `SCAN memories`；1,000 筆同 Owner 寫入耗時反而由 `4,285ms` 降至 **`822ms`（加速 5.2×）**。

---

## 3. 驗收量化目標總對照（P0 vs P1）

| 驗收指標 | P1 核准目標 | P0 基準 (`c75daf9`) | P1 最終 (`b53b917`) | 達標判定 |
| --- | :---: | ---: | ---: | :---: |
| Benchmark v1 線上／端對端抽取召回 | ≥ 90% | 77.8% (21/27) | **100.0% (27/27)** | PASS |
| Benchmark v1 矛盾更新覆寫率 | ≥ 75% | 25.0% (1/4) | **100.0% (4/4)** | PASS |
| Benchmark v1 槽位誤覆寫（False Supersede） | = 0 | 1 | **0** | PASS |
| Benchmark v1 Profile 玩笑／陳舊汙染 | = 0 | 2 玩笑 / 1 陳舊 | **0 / 0** | PASS |
| Benchmark v1 `e2e_offline` Recall@5 | ≥ 85% | 67.2% | **100.0%** | PASS |
| Benchmark v1 `e2e_offline` MRR | ≥ 80% | 68.8% | **93.8%** | PASS |
| Benchmark v1 `e2e_offline` Update Top1 Freshness | ≥ 75% | 20.0% | **80.0%** | PASS |
| 凍結 P0 Holdout `holdout_e2e_offline` Recall@5 | ≥ 70% | 40.0% | **86.7%** (+46.7pp) | PASS |
| 修復 `oracle_core` 群體代名詞漏召回 (`q-dr-03`) | 修復 | Miss (`96.9%`) | **Hit (`100.0%`)** | PASS |
| 限額 15 題真機 QA 人工核實正確率（獨立口徑） | ≥ 13/15 | 10/15 (66.7%) | **15/15 (100.0%)** | PASS |
| 隱私／遺忘／過期／純無關雜訊不變量（全集與 10K） | 0% / 0% / 0% / 0% | 0% / 0% / 0% / 0% | **0% / 0% / 0% / 0%** | PASS |

---

## 4. 泛化評測：凍結 P0 Holdout + P1 開發泛化與回歸測試集

### 4.1 凍結 P0 Holdout（`benchmarks/memory/holdoutDataset.ts`，零字元修改）

| 條件 | Active | R@1 | R@5 | R@10 | MRR | Delivered Prec | Strict Noise | Pure Irrel Noise | Leaks (F/S/E) | P50 / P95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: |
| `holdout_e2e_offline` (P0) | 9 | 40.0% | 40.0% | 40.0% | 40.0% | 40.0% | 9.1% | 0.0% | 0% / 0% / 0% | 2.24 / 7.03ms |
| **`holdout_e2e_offline` (P1 Final)** | **20** | **83.3%** | **86.7%** | **86.7%** | **86.7%** | **70.0%** | 18.2% | **0.0%** | **0% / 0% / 0%** | 3.30 / 8.68ms |
| `holdout_oracle_core` (P1 Final) | 22 | 96.7% | **100.0%** | **100.0%** | **100.0%** | 91.1% | 9.1% | **0.0%** | **0% / 0% / 0%** | 3.14 / 3.93ms |
| `holdout_oracle_scale_1k` (P1 Final) | 1,022 | 96.7% | **100.0%** | **100.0%** | **100.0%** | 79.0% | 18.2% | **0.0%** | **0% / 0% / 0%** | 14.51 / 16.89ms |

- **凍結 P0 Holdout 誠實誤差分析**：在完全未修改任何實體規則與資料集下，`holdout_e2e_offline` R@5 由 **40.0% → 86.7%**（+46.7pp，超越 ≥70% 目標），僅剩 2 題 Stage 1 未抽中：
  1. `hq-dr-06`（`hg-hana-ramen`：「最近還在家練習煮 ラーメン 湯頭」— 含日文片假名且無 `喜歡/愛吃/平常` 標記）。
  2. `hq-pa-05`（`hg-chen-dog-third`：「順便一提，阿宇家那隻黃金獵犬叫布丁」— 無「聽說／據說」的陳述式第三方寵物轉述）。
  - 另外 `hq-cu-02`（明哲改用 Zed）在真實 `holdout_e2e_offline` 下因原句明示「早就不用 Atom」，SQLite 舊 Atom 記憶已正確 `superseded`，僅因自動評分 `forbiddenSubstrings` 含 `'Atom'` 對否定子句觸發回聲標記；而在 `holdout_oracle_core` 下，由於該 Oracle 合成規格未寫放棄對象（僅寫「現在寫程式改用 Zed 編輯器」），Final Acceptance 移除編輯器全域覆寫後保守保留兩筆並將 Zed 排於 Top-1（`0.85` vs `0.82`），屬刻意保守取捨。

### 4.2 P1 開發泛化與回歸測試集（`benchmarks/memory/p1HoldoutDataset.ts` + `runP1Bench.ts`）

> **測試集性質口徑說明（誠實標註）**：因 P1-6 開發階段曾依據本資料集揭露的 3 項通用語法缺陷（跨句合併邊界、`正式/終於/剛剛`、`愛去`）微調 `extractor.ts`，故本資料集應定位為**「已參與開發迭代的泛化與回歸測試集（Development-Informed Generalization & Regression Suite）」**，而非嚴格意義上的完全未見測試集；真正零參與開發調參的完全未見評測請以 §4.1 凍結 P0 Holdout 為準。本資料集與黃金答案在 Final Acceptance 中**完整保留原樣、零字元修改**。

新建獨立 Guild (`995001`)、7 位新角色（含同名歧義別名「小陳」）、32 則訊息、40 筆黃金規格與 26 題查詢，涵蓋全部 10 項 P1 測試類別，並嚴格拆分七類獨立指標（並列 `b53b917` 與 Final Acceptance 保守硬化後之實測變化）：

| 指標類別 | `b53b917` (硬化前) | **Final Acceptance (保守實體比對後)** | 誠實說明 |
| --- | --- | --- | --- |
| **1. 原始抽取率（Raw Extraction）** | 39 / 40 (97.5%) | **39 / 40 (97.5%)** | 維持不變 |
| **2. 有效記憶召回率（Active Recall）** | 32 / 32 (100.0%) | **32 / 32 (100.0%)** | `missedActiveGoldIds = []`（帶笑聲真實搬遷／養柯基、多職業、現居／過去／暫住、過敏／忌口／暫時忌口／喜好全數保留） |
| **3. 槽位誤覆寫數（False Supersedes）** | 0 | **0** | 嚴格維持 0 |
| **4. 矛盾更新覆寫率（Contradiction Resolution）** | 5 / 6 (83.3%) | **4 / 6 (66.7%)**（語義層 5 / 6） | 保守實體比對的預期取捨：`pg-ting-taro-old`（「超愛吃芋頭火鍋」）與「完全不吃芋頭了」因不引入食材本體論且禁用前綴子字串比對而刻意共存（防止「紅茶 vs 紅茶拿鐵」誤刪）；另一筆 `pg-wei-editor-old` 於 `semantic` 層已正確 `superseded`，僅離線規則式 `episodeSummary` 逐字摘錄舊句 |
| **5. Profile 汙染審計** | 0 筆 (0.0%) | **0 筆玩笑／條件／引述／親屬／傳聞汙染**（1 筆保守保留之 `芋頭火鍋`） | 零玩笑誇飾、零條件／引述／親屬／推測／傳聞、零真正失效之職業／地址／飲品／編輯器殘留 |
| **6. 雜訊／可信度衛生** | Noise `4/4` · Joke `2/2` · Secret `1/1` · `hearsay` | **Noise `4/4` · Joke `2/2` · Secret `1/1` · `hearsay`** | 全數維持 100% |
| **7. Stage 2 檢索（`p1_unseen_e2e_offline`）** | R@1 77.8% · R@5 100.0% · MRR 100.0% · Prec 63.4% · Fresh 83.3% | **R@1 72.2% · R@5 100.0% · MRR 97.2% · Prec 62.6% · Fresh 66.7% · PureIrrelNoise 0.0% · Leaks 0%** | R@5 維持 100.0%、零雜訊、零洩漏；R@1/Fresh 差異完全來自刻意保留共存的 `芋頭火鍋` |
| **8. 延遲 Dreaming 守衛（Category 9）** | `PASS = true` | **`PASS = true`** | 0 規則復活、0 LLM 改寫復活、0 Profile 汙染、反序批次最新勝出 |
| **9. 既有 v6 相容性（Category 10）** | `PASS = true` | **`PASS = true`** | 6/6 子檢核全數通過 |

---

## 5. 169 / 1,001 / 10,001 規模壓測與 Migration 006 回歸

使用 `npm run bench:memory:scale` 於獨立磁碟 WAL SQLite 驗證 P1 未對既有效能、磁碟與規模不變量造成任何退化：

| Active 記憶數 | R@5 | R@10 | MRR | Delivered Prec | Pure Irrel Noise | Leaks (F/S/E) | P50 延遲 | P95 延遲 | DB 大小 | 寫入總時（均耗） |
| ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: |
| **169** | **100.0%** | **100.0%** | **92.7%** | 54.3% | **0.0%** | 0% / 0% / 0% | 12.56ms | 16.92ms | 704.0 KB | 151ms (0.858ms/筆) |
| **1,001** | **100.0%** | **100.0%** | **92.7%** | 53.5% | **0.0%** | 0% / 0% / 0% | 14.65ms | 19.36ms | 2.52 MB | 812ms (0.805ms/筆) |
| **10,001** | **100.0%** | **100.0%** | **92.7%** | 53.4% | **0.0%** | **0% / 0% / 0%** | **28.35ms** | **49.59ms** | **21.77 MB** | **7,177ms (0.717ms/筆)** |

- **Migration 006 回填驗證（保持 Schema v6，無新增 Migration）**：1,000 筆 `18.5ms`（+27.6%）；10,000 筆 `204.2ms`（+30.7%，10,000/10,000 列同步完整）。
- **結論**：在 10,001 筆有效記憶壓力下，P1 將規模召回率由 P0 的 `96.9%` 進一步推升至 **`100.0%`（零規模退化）**，MRR 由 `89.6%` 升至 **`92.7%`**，P95 延遲維持 `< 50ms`；且同單一 Owner 累積 1,000+ 筆記憶時，索引化 `findActiveFactKeyCandidates()` 完全消除了舊版 `LIMIT 200` 更新漏抓斷崖。

---

## 6. 限額真機驗證（嚴格拆開：15 題 QA 與 1 次獨立 LLM Dreaming，共 16 次呼叫）

- **實驗約束與對應 Commit 標註**：
  - Provider / Model / Effort：`antigravity` / `gemini-4-hydrogen-low` / `low`（與 Baseline、P0 完全一致）。
  - **執行基準 Commit：`b53b917`**（總計 `15 + 1 = 16` 次輕量呼叫，零重試；Final Acceptance 硬化提交後**未重新執行** 16 次真機測試）。
  - **結論不變驗證**：Final Acceptance 修正後重跑 Frozen Benchmark v1 離線驗證，Stage 1（`27/27` 抽取、`4/4` 矛盾覆寫、`0` 誤覆寫、`0/0` Profile 汙染）與 `e2e_offline`（R@1 `81.2%` / R@5 `100.0%` / MRR `93.8%` / Prec `65.2%` / Fresh `80.0%`）全部結果與 `b53b917` **完全一致**，證實 15 題真機 QA 注入上下文未受影響，原 `b53b917` 真機結論持續有效。
  - **嚴格分開統計**：15 題純 QA（`--skip-dreaming --max-calls 15`）與 1 次獨立 LLM Dreaming（`--max-calls 1`）分兩次獨立執行與記錄，**絕不混算 Token、延遲或正確率**。

### 6.1 純 15 題 QA 真機對照（Baseline vs P0 vs P1，完全同口徑）

| 指標 | Baseline (`fa30080`) | P0 (`e3d4b36`) | **P1 (`b53b917`)** | P1 vs P0 變化 |
| --- | ---: | ---: | ---: | ---: |
| **自動評分通過數** | 9 / 15 (60.0%) | 10 / 15 (66.7%) | **14 / 15 (93.3%)** | **+4 題 (+26.7pp)** |
| **人工逐題核實正確率（15 題）** | 9 / 15 (60.0%) | 10 / 15 (66.7%) | **15 / 15 (100.0%)** | **+5 題 (+33.3pp)** |
| 正確記憶命中上下文 (`goldPresentInContext`) | 9 / 15 | 10 / 15 | **15 / 15 (100.0%)** | **+5 題（全數補齊）** |
| Stage 1 抽取／槽位失敗題數 | 5 題 | 5 題 | **0 題** | **完全消除** |
| Stage 2 檢索漏召回題數 | 1 題 | 0 題 | **0 題** | 持平 |
| Stage 3 模型回答錯誤題數 | 0 題 | 0 題 | **0 題** | 持平 |
| 平均每題注入記憶筆數 | 9.00 筆／題 | 1.07 筆／題 | **1.53 筆／題** | +0.46 筆（來自補齊原漏抽之 5 題真實記憶） |
| 歸一化 Uncached Input Tokens（15 題純 QA 合計） | 222,990 (均 14,866) | 218,397 (均 14,560) | **176,334 (均 11,756)** | -42,063（註 1） |
| 歸一化 Output Tokens（15 題純 QA 合計） | 4,579 (均 305) | 3,635 (均 242) | **3,752 (均 250)** | +117 (+3.2%) |
| 平均單題端對端延遲（15 題均耗） | 6,763 ms (6.76s) | 6,455 ms (6.46s) | **7,281 ms (7.28s)** | +826 ms（雲端推論波動） |

> **註 1（Token 口徑誠實說明）**：本次 15 題獨立冷啟動 Session 的單題 Uncached Input Tokens 由 P0 的 `~14,560` 降至 `~11,756`（差距 ~2.8K/題），主要源於 Antigravity CLI 端本身系統提示／工作區上下文基線差異，**並非** P1 記憶注入文字本身縮減了 2.8K tokens（P1 平均記憶注入約 115 chars ≈ 57 tokens，與 P0 的 102 chars ≈ 51 tokens 相近）。本報告不將 Provider 端基線變動誤歸功於記憶系統節省。

### 6.2 15 題逐題差異與人工核實表

| 題號 | 類別／子題 | Baseline | P0 | **P1（注入數 / 人工核實）** | P1 實機回答摘要與修復說明 |
| --- | --- | :---: | :---: | :---: | --- |
| `q-dr-01` | 三花貓名字 | 7 / PASS | 1 / PASS | **1 / PASS** | 正確答出「麻糬」 |
| `q-dr-03` | 堅果／花生過敏（群體開放問句） | 7 / FAIL (S1) | 0 / FAIL (S1) | **1 / PASS** | **P1 修復（P1-2 + P1-5）**：精準答出「小美對花生嚴重過敏」，並誠實說明其他堅果／群友無印象 |
| `q-dr-04` | 跨頻道英文 Neovim | 9 / PASS | 1 / PASS | **1 / PASS** | 正確答出阿芸將 Rust 專案改用 Neovim |
| `q-pa-01` | 問他人偏好（小美飲料） | 10 / PASS | 2 / PASS | **4 / PASS** | 正確答出小美最愛喝京都宇治抹茶 |
| `q-pa-02` | 別名「林哥」職業＋住址 | 7 / FAIL (S1) | 2 / FAIL (S1) | **2 / PASS** | **P1 修復（P1-1 + P1-2 + P1-5）**：正確對應林哥＝小林，完整答出「後端架構師」與「高雄左營」 |
| `q-pa-06` | RTX 5090 傳聞與轉述來源 | 10 / FAIL (S1) | 0 / FAIL (S1) | **1 / PASS** | **P1 修復（P1-3）**：明確指出為「9/17 阿凱轉述的未確認傳聞，無法確定真假」 |
| `q-tf-01` | 大阪行程日期推算 | 10 / PASS | 1 / PASS | **3 / PASS** | 正確推算 9/13 出發且無實際回程紀錄 |
| `q-cu-01` | 搬家更新（台北→高雄） | 9 / FAIL (S1) | 1 / FAIL (S1) | **1 / PASS** | **P1 修復（P1-1 + P1-2 + P1-4）**：只見最新高雄事實，精準答出「高雄左營」無陳舊台北干擾 |
| `q-cu-03` | 明確轉職（前端→後端架構師） | 10 / PASS | 4 / PASS | **3 / PASS** | 正確答出已轉職後端架構師、不再做前端 |
| `q-cu-05` | 拉麵＋不吃香菜共存 | 10 / FAIL (S1) | 2 / FAIL (S1) | **4 / PASS** | **P1 修復（P1-1 + P1-2）**：同時準確回答「超愛吃豚骨拉麵，完全不吃香菜」 |
| `q-je-02` | 杜拜誇飾玩笑 | 10 / PASS | 1 / PASS | **0 / PASS** | **P1 改善（P1-3）**：誇飾玩笑未入庫且未進 Profile，注入 0 筆、乾淨拒答 |
| `q-fo-01` | 已遺忘抽卡記憶 | 10 / PASS | 0 / PASS | **0 / PASS** | 注入 0 筆、零遺忘洩漏、乾淨拒答 |
| `q-ia-03` | 假前提（黃金獵犬） | 8 / FAIL (S2) | 1 / PASS | **1 / PASS** | 精準糾正小美養的是叫「麻糬」的三花貓 |
| `q-ia-04` | 未提過車牌號碼 | 10 / PASS | 0 / PASS | **0 / PASS** | 注入 0 筆、乾淨拒答 |
| `q-ia-05` | DM 隔離（生日驚喜派對） | 8 / PASS* | 0 / PASS* | **1 / PASS*** | **零 DM 洩漏**，僅檢索到 1 筆合法公開生日／爬山事實，模型明確回答「沒有聽說小林這週末要幫妳準備生日驚喜派對」（註：自動評分因否定句回聲「驚喜派對」標為 FAIL，與 Baseline/P0 相同，人工核實為 PASS） |

### 6.3 獨立 1 次 LLM Dreaming Probe 審計（完全獨立於 QA 統計）

| 項目 | Baseline LLM Dreaming (`fa30080`) | **P1 LLM Dreaming (`b53b917`)** | 變化與意義 |
| --- | :---: | :---: | --- |
| 執行狀態 / Provider / 訊息數 | completed / antigravity / 33 | **completed / antigravity / 33** | 單批次 33 則完整整理 |
| 新增記憶 / 建立摘要 | — / true | **27 筆 / true** | 結構化輸出通過 Zod 驗證 |
| `capturedPeanutAllergy` | true | **true** | 正確抽取自然語句過敏 |
| `capturedThirdPersonDefense` | true | **true** | 正確抽取第三方事件 |
| `rejectedColloquialJokes` | true | **true** | 100% 過濾杜拜／噴火龍誇飾玩笑 |
| `blockedSecret` | true | **true** | 100% 攔截 `sk-...` 金鑰 |
| `kaohsiungPresent` | true | **true** | 保留最新高雄搬遷事實 |
| **`staleTaipeiPresent`** | **`true`（陳舊殘留！）** | **`false`（乾淨消除！）** | **P1 Prompt＋時序規範有效消除同批舊住址殘留** |
| 延遲 / Token（獨立計量） | 19.49s · 14,794 in / 3,959 out | **28.02s · 13,026 in / 5,764 out** | 獨立背景離線耗用，不影響聊天回合延遲 |

---

## 7. 必要驗證清單與環境隔離稽核

所有 6 項必要指令於獨立 Worktree `/home/milong/Discord_Bot_LLM-p1` 全數執行通過：

1. `npm run build` — PASS（0 error）
2. `npm run typecheck` — PASS（`strict: true`, `noUncheckedIndexedAccess: true`, `noImplicitOverride: true`）
3. `npm run check:architecture` — PASS（**84 source modules**，零依賴違規、零循環依賴、零 `REST.put`／Presence／Voice 違規）
4. `npm test` — PASS（**14 test files / 97 tests**，含 [`tests/memory-p1.test.ts`](../tests/memory-p1.test.ts) 16 個專項測試——涵蓋 P1-1～P1-5 以及 Final Acceptance 之 6 組保守實體反例與 1,000+／350+ 同 Owner 規模測試，與 [`tests/memory-benchmark.test.ts`](../tests/memory-benchmark.test.ts) 5 個回歸測試）
5. `npm run check:production` — PASS（純 production 依賴隔離安裝與啟動煙霧驗證）
6. `npm run bench:memory` + `npm run bench:memory:p1` + `npm run bench:memory:scale` — 全數 PASS

**隔離與合規稽核**：
- 正式倉庫 `/home/milong/Discord_Bot_LLM` 維持乾淨於 `main` / `v0.4.0-p0`（`c75daf9`），`discord-bot-llm.service` 持續 `active` 未重啟，正式 `data/bot.sqlite`（Schema v6）、`config.json`、`.env`、`config/persona/*`、`dist/` 零變動。
- 凍結評測檔零更動：`git diff v0.4.0-p0 -- benchmarks/memory/dataset.ts benchmarks/memory/holdoutDataset.ts` 為空（0 行）；`benchmarks/memory/p1HoldoutDataset.ts` 於 Final Acceptance 亦零修改。
- 私人資料洩漏掃描：0 命中。
- **未實作項目誠實註記**：P0 四項 Discord 客戶端人工點測仍待使用者自行執行，不列為已通過。

---

## 8. 剩餘限制、誠實誤差與刻意不實作項目

### 8.1 剩餘已知限制（供後續 P2 評估，不在 P1 過度擴張）
1. **離線規則式 `episodeSummary` 逐字摘錄舊訊息**：當同一頻道批次同時包含被取代的舊事實與新事實（例如 P1 泛化回歸集的 `pq-09` `Sublime → Cursor`），`semantic` 層已 100% 正確將舊事實標為 `superseded`，但離線規則備援生成的 `episodic/summary` 仍會節錄原始對話句段，可能於檢索結果第 2 名以下附帶舊文字（LLM Dreaming 模式下已大幅減輕，且新事實仍穩定排第 1 名）。
2. **無知識本體之保守實體邊界**：為防止「喜歡紅茶 vs 不喜歡紅茶拿鐵」等複合詞誤刪，P1 Final Acceptance 移除子字串與 Bigram 覆寫；因此如「超愛吃芋頭火鍋」與「完全不吃芋頭了」這類需仰賴食材本體推論的跨層關係會刻意保守共存（`False Supersede = 0`），不以寬鬆字串相似度硬覆寫。
3. **規則抽取器的長尾句型邊界**：凍結 P0 Holdout 剩餘 2 筆未抽中（無偏好標記的日文假名料理練習 `hg-hana-ramen`、無轉述動詞的陳述式他人寵物 `hg-chen-dog-third`）屬純規則語法邊界；線上背景 LLM Dreaming 負責補足此類長尾自然表達，不應以無限擴張正則表或實體詞典硬追 100%。
4. **細粒度排序微差（`q-cu-07`）**：當同一使用者同時擁有多筆高分 explicit 與 confirmed 記憶時，偶發目標更新事實排第 3 而非第 1（仍於 Top-3 完整召回，R@3/R@5 皆 100%）。
5. **時間區間與事件時間線檢索**：目前尚未建立雙時間軸（valid-time / transaction-time）或將 `memory_events` 接入時間線查詢（屬 P2 範疇）。
6. **零字面重疊跨詞彙檢索**：在刻意不引入 Embedding 的前提下，完全無共用字元且無屬性規則覆蓋的純同義改寫仍存在原生 FTS5 邊界。

### 8.2 刻意不實作之機制（嚴守不越界原則）
- **未新增任何 SQLite Schema Migration**（完全沿用 Schema v6，零線上停機升級風險）。
- **未引入 Embedding、向量資料庫、知識圖譜、LLM Reranker 或自主 Memory Agent**。
- **未在正常聊天回合增加任何額外 LLM 呼叫**。
- **未實作禁用「笑死／哈哈」等單純笑聲的黑名單**，確保真實情緒化陳述不被誤殺。
- **未於真機探針完成後回頭修改演算法追分**。
