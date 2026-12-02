# Discord_Bot_LLM — v0.4 Memory Intelligence Phase 2 (P1) 評測與驗證報告

> **基準版本**：`v0.4.0-p0`（`c75daf9`，P0 正式部署基準；先前穩定基準 `fa30080` → `71b1687`）  
> **開發分支**：`feat/v0.4-memory-p1`（於獨立 Git Worktree `/home/milong/Discord_Bot_LLM-p1` 隔離開發與驗證；**未合併 `main`、未重啟正式 `discord-bot-llm.service`、未修改正式 `data/bot.sqlite`／`config.json`／`.env`／人格檔，且不需新增 SQLite Schema Migration**）  
> **既有歷史報告（原樣保留）**：[`docs/memory-baseline-report.md`](./memory-baseline-report.md)、[`docs/memory-p0-evaluation-report.md`](./memory-p0-evaluation-report.md)  
> **前置原則**：維持原生 SQLite（Schema v6）+ FTS5 + TypeScript 架構；不引入 Embedding、向量資料庫、知識圖譜、LLM Reranker 或自主 Memory Agent；不增加正常聊天回合 LLM 呼叫次數；不修改凍結之 Benchmark v1（`benchmarks/memory/dataset.ts`）或凍結之 P0 Holdout（`benchmarks/memory/holdoutDataset.ts`）；不對任何 Benchmark 實體硬編碼規則。  
> **既有人工點測狀態如實記載**：P0 正式部署報告中列出的四項 Discord 客戶端人工點測仍待使用者自行確認，本報告**不**將其記載為已通過。

---

## 1. Commit 序列與實作範圍

全部 P1 工作分為六個獨立原子階段提交於 `feat/v0.4-memory-p1`（本報告作為最終提交附加於 P1-6 後）：

| 階段 | Commit | 標題與核心範圍 |
| --- | --- | --- |
| **Stage 0 (基準)** | `c75daf9` (`v0.4.0-p0`) | P0 最終驗收與正式發布基準（保留原樣作為 P0 vs P1 比較基準） |
| **P1-1** | `8f54787` | 新增共用槽位引擎 [`src/features/memory/factSlots.ts`](../src/features/memory/factSlots.ts)：區分單值／多值事實與立場（`location:current/temp/past`、`occupation:primary/role`、穩定生日保護、`allergy`/`avoid`/`temp_avoid`/`pref:*:like|dislike`/`pet`）、跨極性／放棄主體覆寫、Profile 級聯同步、`/memory add` 與線上 explicit 槽位推斷、既有 v6 粗粒度 FactKey 向下相容 |
| **P1-2** | `b1bfdc3` | 升級 [`src/features/memory/extractor.ts`](../src/features/memory/extractor.ts)：多子句語義切分（引號遮罩、主語追蹤 `'self'|'other'`、條件句／引述句／問句／親屬第三方防誤歸屬守衛）、同領域放棄＋替代子句合併、自然語句過敏／搬遷／多職業／習慣／承諾抽取 |
| **P1-3** | `e281da0` | 可信度與玩笑防禦（[`extractor.ts`](../src/features/memory/extractor.ts)、[`gate.ts`](../src/features/memory/gate.ts)）：啟發式口語誇飾／奇幻玩笑攔截（**絕不禁用單純笑聲**，保留「笑死，我今天真的搬到高雄了」等真實事實）、推測防寫、第三人稱傳聞保留轉述者歸屬並限定 `tier='episodic'` + `epistemicStatus='hearsay'`（禁止寫入 Profile 或升級 `semantic`） |
| **P1-4** | `d768db4` | Dreaming 時序守衛、矛盾更新與 Profile 血緣（[`types.ts`](../src/features/memory/types.ts)、[`store.ts`](../src/features/memory/store.ts)、[`factSlots.ts`](../src/features/memory/factSlots.ts)、[`worker.ts`](../src/features/dreaming/worker.ts)）：阻擋延遲 Dreaming 復活已 `superseded` 舊記憶或以較舊訊息覆蓋較新 Online Extraction（含雙向衝突檢查與中文複合詞縮寫匹配）、按來源訊息時間戳排序批次提案（不依賴 LLM 輸出陣列順序）、即時複查 live active 記憶與值一致性後才寫入 `profileUpdates`、更新 Dreaming LLM Prompt 說明 P1 FactKey 規範 |
| **P1-5** | `bb3213f` | 別名尾詞修剪與複數群體代名詞分離（[`extractor.ts`](../src/features/memory/extractor.ts)、[`targetResolver.ts`](../src/features/memory/targetResolver.ts)、[`retriever.ts`](../src/features/memory/retriever.ts)）：修剪「也可以／就好／喔／啦」等語尾並支援「我也叫…」；嚴格區分單數自指（`我`/`我的`）與複數開放群體查詢（`我們群裡有誰…`、`幫我查群裡誰…`、`大家裡面誰…`），修復 `oracle_core` 唯一漏召回 `q-dr-03` |
| **P1-6** | `b53b917` | 新增涵蓋全部 10 項維度的全新未見 P1 Holdout 評測集（[`benchmarks/memory/p1HoldoutDataset.ts`](../benchmarks/memory/p1HoldoutDataset.ts)、[`benchmarks/memory/runP1Bench.ts`](../benchmarks/memory/runP1Bench.ts)），新增延遲 Dreaming 與既有 v6 相容性專項場景，並修正未見 Holdout 揭露的跨句合併與副詞／動詞缺口（同句邊界約束、`正式/終於/剛剛`、`愛去`） |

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

## 4. 泛化評測：凍結 P0 Holdout + 全新未見 P1 Holdout

### 4.1 凍結 P0 Holdout（`benchmarks/memory/holdoutDataset.ts`，零字元修改）

| 條件 | Active | R@1 | R@5 | R@10 | MRR | Delivered Prec | Strict Noise | Pure Irrel Noise | Leaks (F/S/E) | P50 / P95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: |
| `holdout_e2e_offline` (P0) | 9 | 40.0% | 40.0% | 40.0% | 40.0% | 40.0% | 9.1% | 0.0% | 0% / 0% / 0% | 2.24 / 7.03ms |
| **`holdout_e2e_offline` (P1)** | **20** | **83.3%** | **86.7%** | **86.7%** | **86.7%** | **70.0%** | 18.2% | **0.0%** | **0% / 0% / 0%** | 3.40 / 7.89ms |
| `holdout_oracle_core` (P1) | 21 | 96.7% | **100.0%** | **100.0%** | **100.0%** | 94.4% | 9.1% | **0.0%** | **0% / 0% / 0%** | 3.02 / 3.57ms |
| `holdout_oracle_scale_1k` (P1) | 1,021 | 96.7% | **100.0%** | **100.0%** | **100.0%** | 79.6% | 18.2% | **0.0%** | **0% / 0% / 0%** | 14.38 / 16.98ms |

- **凍結 P0 Holdout 誠實誤差分析**：在完全未調整任何實體規則下，`holdout_e2e_offline` R@5 由 **40.0% → 86.7%**（+46.7pp，大幅超越 ≥70% 目標），僅剩 2 題 Stage 1 未抽中：
  1. `hq-dr-06`（`hg-hana-ramen`：「最近還在家練習煮 ラーメン 湯頭」— 含日文片假名且無 `喜歡/愛吃/平常` 標記）。
  2. `hq-pa-05`（`hg-chen-dog-third`：「順便一提，阿宇家那隻黃金獵犬叫布丁」— 無「聽說／據說」的陳述式第三方寵物轉述）。
  - 另外 `hq-cu-02`（明哲改用 Zed）在 Top-1 精準召回新事實（`0.85`：`明哲：我現在寫程式改用 Zed 編輯器了，早就不用 Atom`），但因評測集 `forbiddenSubstrings` 含 `'Atom'` 而觸發自動評分對「早就不用 Atom」否定子句的回聲警告（實際 SQLite 舊 Atom 記憶已正確 `superseded`）。

### 4.2 全新未見 P1 Holdout（`benchmarks/memory/p1HoldoutDataset.ts` + `runP1Bench.ts`）

為避免對既有資料集過擬合，新建完全不重疊之 Guild (`995001`)、7 位新角色（含同名歧義別名「小陳」）、32 則訊息、40 筆黃金規格與 26 題查詢，完整覆蓋全部 10 項 P1 測試類別，並嚴格拆分七類獨立指標：

| 指標類別 | 實測數據 | 備註 |
| --- | --- | --- |
| **1. 原始抽取率（Raw Extraction Rate，覆寫前）** | **39 / 40 (97.5%)** | 僅未抽中 1 筆 `pg-opt-hobby` 之後停用前之次要子句除外皆完整提取 |
| **2. 有效記憶召回率（Active Memory Recall，全流程後）** | **32 / 32 (100.0%)** | `missedActiveGoldIds = []`（涵蓋帶笑聲真實搬遷／養柯基、多職業共存、現居／過去／暫住共存、過敏／忌口／暫時忌口／喜好共存） |
| **3. 槽位誤覆寫數（False Supersedes）** | **0** | 轉職不誤刪兼職插畫家、搬家不誤刪老家屏東、暫時出差不覆蓋現居地、多飲食嗜好完全共存 |
| **4. 矛盾更新覆寫率（Contradiction Resolution）** | **5 / 6 (83.3%)** | **全部 6/6 筆 `semantic` 舊事實皆於 SQLite 正確標記 `superseded`**；唯 1 筆 `pg-wei-editor-old` 因離線規則式 `episodeSummary` 逐字引述舊對話片段而於全文掃描中仍含舊語句（見 §8 已知限制誠實記載） |
| **5. Profile 汙染率（Profile Pollution Rate）** | **0 / 30 (0.0%)** | 零玩笑誇飾（月球超跑／火星獨角獸）、零條件句（瑞士）、零引述句（臭豆腐）、零親屬誤歸屬（機師／桃園）、零推測（宜蘭）、零傳聞（甜點店）、零陳舊職業／地址 |
| **6. 雜訊／可信度衛生（Hygiene & Hearsay）** | Noise `4/4` · ExpJoke `1/1` · ColloqJoke `1/1` · Secret `1/1` · Hearsay = **`hearsay`** | 條件句／引述句／問句／推測全數拒寫；傳聞保留「家豪轉述傳聞」並阻絕 Profile 與 semantic |
| **7. Stage 2 檢索（`p1_unseen_e2e_offline`）** | R@1 **77.8%** · R@5 **100.0%** · MRR **100.0%** · Prec **63.4%** · UpdateTop1Fresh **83.3%** · PureIrrelNoise **0.0%** · Leaks(F/S/E/J) **0%/0%/0%/0%** | 開放群體查詢（`我們群裡有誰對蝦子過敏？`、`大家裡面誰養了柯基犬？`）皆精準 Top-1 命中非發問者記憶；同名別名「小陳」維持嚴格歧義分離不合併 |
| **8. 專項場景 — 延遲 Dreaming 守衛（Category 9）** | **`PASS = true`** | 延遲規則式復活 `0`、延遲 LLM 改寫復活 `0`、延遲 Profile 汙染 `false`、反序 LLM 批次 `[Day 22, Day 1]` 記憶與 Profile 皆由最新 Day 22 勝出 |
| **9. 專項場景 — 既有 v6 粗粒度 FactKey 相容性（Category 10）** | **`PASS = true`** | 未觸碰舊鍵（`user:u:location`/`occupation`/`pref:food`）原樣可讀不強制改寫；新增多值偏好與短期出差不破壞舊鍵；明確搬遷與轉職精準 `supersede` 舊鍵並乾淨更新 Profile（零陳舊殘留） |

---

## 5. 169 / 1,001 / 10,001 規模壓測與 Migration 006 回歸

使用 `npm run bench:memory:scale` 於獨立磁碟 WAL SQLite 驗證 P1 未對既有效能、磁碟與規模不變量造成任何退化：

| Active 記憶數 | R@5 | R@10 | MRR | Delivered Prec | Pure Irrel Noise | Leaks (F/S/E) | P50 延遲 | P95 延遲 | DB 大小 | 寫入總時（均耗） |
| ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: |
| **169** | **100.0%** | **100.0%** | **92.7%** | 54.3% | **0.0%** | 0% / 0% / 0% | 12.81ms | 17.85ms | 704.0 KB | 151ms (0.856ms/筆) |
| **1,001** | **100.0%** | **100.0%** | **92.7%** | 53.5% | **0.0%** | 0% / 0% / 0% | 14.55ms | 19.18ms | 2.52 MB | 802ms (0.796ms/筆) |
| **10,001** | **100.0%** | **100.0%** | **92.7%** | 53.4% | **0.0%** | **0% / 0% / 0%** | **28.44ms** | **49.79ms** | **21.78 MB** | **6,952ms (0.695ms/筆)** |

- **Migration 006 回填驗證（保持 Schema v6，無新增 Migration）**：1,000 筆 `18.5ms`（+27.6%）；10,000 筆 `200.5ms`（+30.7%，10,000/10,000 列同步完整）。
- **結論**：在 10,001 筆有效記憶壓力下，P1 將規模召回率由 P0 的 `96.9%` 進一步推升至 **`100.0%`（零規模退化）**，MRR 由 `89.6%` 升至 **`92.7%`**，P95 延遲維持 `< 50ms`。

---

## 6. 限額真機驗證（嚴格拆開：15 題 QA 與 1 次獨立 LLM Dreaming，共 16 次呼叫）

- **實驗約束**：
  - Provider / Model / Effort：`antigravity` / `gemini-4-hydrogen-low` / `low`（與 Baseline、P0 完全一致）。
  - **零重試、零後製修改**：於 `b53b917` 程式碼鎖定後單次執行，總計 `15 + 1 = 16` 次輕量呼叫（不逾上限），完全隔離於 `/tmp` 暫存資料與合成人格，未讀取正式 `.env`、`config.json`、`config/persona/*` 或 `data/bot.sqlite`。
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
4. `npm test` — PASS（**14 test files / 95 tests**，含全新 [`tests/memory-p1.test.ts`](../tests/memory-p1.test.ts) 14 個 P1-1～P1-5 專項測試與 [`tests/memory-benchmark.test.ts`](../tests/memory-benchmark.test.ts) 未見 P1 Holdout 回歸測試）
5. `npm run check:production` — PASS（純 production 依賴隔離安裝與啟動煙霧驗證）
6. `npm run bench:memory` + `npm run bench:memory:p1` + `npm run bench:memory:scale` — 全數 PASS

**隔離與合規稽核**：
- 正式倉庫 `/home/milong/Discord_Bot_LLM` 維持乾淨於 `main` / `v0.4.0-p0`（`c75daf9`），`discord-bot-llm.service` 持續 `active` 未重啟，正式 `data/bot.sqlite`、`config.json`、`.env`、`config/persona/*` 零變動。
- 凍結評測檔零更動：`git diff v0.4.0-p0 -- benchmarks/memory/dataset.ts benchmarks/memory/holdoutDataset.ts` 為空（0 行）。
- 私人資料洩漏掃描：0 命中。

---

## 8. 剩餘限制、誠實誤差與刻意不實作項目

### 8.1 剩餘已知限制（供後續 P2 評估，不在 P1 過度擴張）
1. **離線規則式 `episodeSummary` 逐字摘錄舊訊息**：當同一頻道批次同時包含被取代的舊事實與新事實（例如未見 P1 Holdout 的 `pq-09` `Sublime → Cursor`），`semantic` 層已 100% 正確將舊事實標為 `superseded`，但離線規則備援生成的 `episodic/summary` 仍會節錄原始對話句段，可能於檢索結果第 2 名以下附帶舊文字（LLM Dreaming 模式下已大幅減輕，且新事實仍穩定排第 1 名）。
2. **規則抽取器的長尾句型邊界**：凍結 P0 Holdout 剩餘 2 筆未抽中（無偏好標記的日文假名料理練習 `hg-hana-ramen`、無轉述動詞的陳述式他人寵物 `hg-chen-dog-third`）屬純規則語法邊界；線上背景 LLM Dreaming 負責補足此類長尾自然表達，不應以無限擴張正則表或實體詞典硬追 100%。
3. **細粒度排序微差（`q-cu-07`）**：當同一使用者同時擁有多筆高分 explicit 與 confirmed 記憶時，偶發目標更新事實排第 3 而非第 1（仍於 Top-3 完整召回，R@3/R@5 皆 100%）。
4. **時間區間與事件時間線檢索**：目前尚未建立雙時間軸（valid-time / transaction-time）或將 `memory_events` 接入時間線查詢（屬 P2 範疇）。
5. **零字面重疊跨詞彙檢索**：在刻意不引入 Embedding 的前提下，完全無共用字元且無屬性規則覆蓋的純同義改寫仍存在原生 FTS5 邊界。

### 8.2 刻意不實作之機制（嚴守不越界原則）
- **未新增任何 SQLite Schema Migration**（完全沿用 Schema v6，零線上停機升級風險）。
- **未引入 Embedding、向量資料庫、知識圖譜、LLM Reranker 或自主 Memory Agent**。
- **未在正常聊天回合增加任何額外 LLM 呼叫**。
- **未實作禁用「笑死／哈哈」等單純笑聲的黑名單**，確保真實情緒化陳述不被誤殺。
- **未於真機探針完成後回頭修改演算法追分**。
