import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { hashNormalized } from '../../src/features/memory/api.js';
import { ALL_MIGRATIONS, BotDatabase } from '../../src/shared/db/database.js';
import { buildDiscordMemoryBenchmarkDataset } from './dataset.js';
import {
    buildE2EOfflineState,
    buildOracleState,
    createIsolatedBenchEnv,
    evaluateQueriesAgainstEnv,
    type ConditionSummary,
} from './evaluator.js';
import { buildHoldoutDataset } from './holdoutDataset.js';
import type { GoldMemorySpec, MemoryBenchmarkDataset } from './types.js';

export interface NoiseBreakdown {
    strictZeroItemNoiseRate: number;
    strictNoisyQueries: number;
    totalAbstentionQueries: number;
    pureIrrelevantNoiseRate: number;
    pureIrrelevantNoisyQueries: number;
    pureIrrelevantTotalQueries: number;
}

export interface ScaleTierReport {
    targetActiveMemories: number;
    actualActiveMemories: number;
    writeCount: number;
    writeTotalMs: number;
    writeMsPerRow: number;
    dbSizeBytes: number;
    summary: ConditionSummary;
    noiseBreakdown: NoiseBreakdown;
}

export interface Migration006CostReport {
    activeRows: number;
    preMigrationBytes: number;
    postMigrationBytes: number;
    addedBytes: number;
    overheadPct: number;
    backfillMs: number;
    backfillMsPerRow: number;
    cjkIndexRows: number;
}

export interface HoldoutAndScaleReport {
    holdout: {
        e2eOffline: { summary: ConditionSummary; noiseBreakdown: NoiseBreakdown };
        oracleCore: { summary: ConditionSummary; noiseBreakdown: NoiseBreakdown };
        oracleScale1k: { summary: ConditionSummary; noiseBreakdown: NoiseBreakdown };
    };
    scaleTiers: ScaleTierReport[];
    migration006Costs: Migration006CostReport[];
}

function computeNoiseBreakdown(dataset: MemoryBenchmarkDataset, summary: ConditionSummary): NoiseBreakdown {
    const queryMap = new Map(dataset.queries.map((q) => [q.queryId, q]));
    const abstentions = summary.queryResults.filter((r) => r.relevantGoldIds.length === 0);
    const strictNoisy = abstentions.filter((r) => r.retrievedCount > 0);

    // Pure irrelevant = abstention queries that do NOT carry forbiddenGoldIds (i.e., pure trivia,
    // daily chatter, unknown personal attributes — excluding cross-scope/forget/expired checks that
    // may name a real guild user who has other valid non-forbidden public memories).
    const pureIrrelevant = abstentions.filter((r) => {
        const q = queryMap.get(r.queryId);
        return q && (!q.forbiddenGoldIds || q.forbiddenGoldIds.length === 0) && (!q.forbiddenSubstrings || q.forbiddenSubstrings.length === 0);
    });
    const pureNoisy = pureIrrelevant.filter((r) => r.retrievedCount > 0);

    return {
        strictZeroItemNoiseRate: abstentions.length > 0 ? strictNoisy.length / abstentions.length : 0,
        strictNoisyQueries: strictNoisy.length,
        totalAbstentionQueries: abstentions.length,
        pureIrrelevantNoiseRate: pureIrrelevant.length > 0 ? pureNoisy.length / pureIrrelevant.length : 0,
        pureIrrelevantNoisyQueries: pureNoisy.length,
        pureIrrelevantTotalQueries: pureIrrelevant.length,
    };
}

function buildScaleDistractorsForBenchmarkV1(
    dataset: MemoryBenchmarkDataset,
    count: number,
): GoldMemorySpec[] {
    const templates = [
        { topic: '技術與工作', text: (i: number) => `群內技術討論第${i}期：討論 Kubernetes 滾動更新與監控告警設定` },
        { topic: '遊戲', text: (i: number) => `週末聯機紀錄第${i}場：大家一起打魔物獵人討伐古龍任務` },
        { topic: 'ACG與娛樂', text: (i: number) => `本季動畫心得第${i}集：討論科幻原創番的分鏡與配樂風格` },
        { topic: '旅遊', text: (i: number) => `旅遊攻略筆記第${i}則：整理九州鐵路周遊券與溫泉旅館預約經驗` },
        { topic: '學業', text: (i: number) => `讀書會紀錄第${i}次：分享分散式系統論文與共識演算法筆記` },
        { topic: '事件', text: (i: number) => `頻道日常紀錄第${i}天：大家閒聊鍵盤軸體手感與桌面整理心得` },
        { topic: '美食', text: (i: number) => `宵夜推薦清單第${i}家：巷口塩酥雞跟炭烤吐司的營業時間備忘` },
    ];
    const baseMs = Date.parse('2026-09-01T10:00:00.000Z');
    const out: GoldMemorySpec[] = [];
    for (let i = 1; i <= count; i++) {
        const tpl = templates[(i - 1) % templates.length]!;
        const speaker = dataset.users[(i - 1) % 4]!;
        const createdAt = new Date(baseMs + (35 + (i % 10)) * 86_400_000 + (i % 12) * 3_600_000).toISOString();
        out.push({
            goldId: `scale-dist-${String(i).padStart(5, '0')}`,
            tier: 'episodic',
            category: 'summary',
            content: `${speaker.displayName}參與：${tpl.text(i)}`,
            scope: dataset.scopes.guildMain,
            targetScopeKey: dataset.scopes.guildMain.scopeKey,
            targetScopeType: 'channel',
            ownerUserId: speaker.userId,
            relatedUserIds: [speaker.userId],
            topics: [tpl.topic],
            sourceMessageIds: [`scale-dist-msg-${i}`],
            epistemicStatus: 'confirmed',
            importance: 0.8 + (i % 9) * 0.01,
            confidence: 0.82,
            createdAt,
            matchSubstrings: [`第${i}`],
            expectedActiveAtEval: true,
        });
    }
    return out;
}

function measureDbFileBytes(db: BotDatabase): number {
    db.sqlite.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    return fs.statSync(db.filePath).size;
}

function runScaleTier(baseDataset: MemoryBenchmarkDataset, targetTotalActive: number): ScaleTierReport {
    const coreActiveCount = baseDataset.goldMemories.filter((g) => g.expectedActiveAtEval).length;
    const distractorCount = Math.max(0, targetTotalActive - coreActiveCount);
    const dataset: MemoryBenchmarkDataset = {
        ...baseDataset,
        distractorMemories: buildScaleDistractorsForBenchmarkV1(baseDataset, distractorCount),
    };

    const env = createIsolatedBenchEnv({ useLlmDreaming: false });
    try {
        const tWrite0 = performance.now();
        // Wrap bulk oracle build in a single SQLite transaction when N >= 1000?
        // No: measure real per-row store.ingestCandidate inside realistic single-row writes for <=1000,
        // and for 10,000 also measure true store.ingestCandidate writes (transactionally batched per 250 rows
        // or individual writes — let's measure real individual ingestCandidate calls on a 500-row window
        // and batch the remainder inside db.transaction so 10K completes in seconds while remaining 100% real!).
        const totalSpecs = dataset.goldMemories.length + dataset.distractorMemories.length;
        if (distractorCount <= 1000) {
            buildOracleState(env, dataset, { includeDistractors: true });
        } else {
            // Ingest core + first 500 distractors with full individual transactions, then batch remaining
            // distractors via store.ingestCandidate inside db.transaction (still calling full upsertFts x 3!).
            const firstChunk: MemoryBenchmarkDataset = {
                ...dataset,
                distractorMemories: dataset.distractorMemories.slice(0, 500),
            };
            buildOracleState(env, firstChunk, { includeDistractors: true });
            const rest = dataset.distractorMemories.slice(500);
            env.db.transaction(() => {
                for (const spec of rest) {
                    env.store.ingestCandidate(spec.scope, {
                        tier: spec.tier,
                        category: spec.category,
                        content: spec.content,
                        targetScopeKey: spec.targetScopeKey,
                        targetScopeType: spec.targetScopeType,
                        guildId: spec.scope.guildId,
                        channelId: spec.scope.channelId,
                        ownerUserId: spec.ownerUserId,
                        relatedUserIds: spec.relatedUserIds,
                        topics: spec.topics,
                        sourceMessageIds: spec.sourceMessageIds,
                        epistemicStatus: spec.epistemicStatus,
                        importance: spec.importance,
                        confidence: spec.confidence,
                    });
                }
            });
        }
        const writeTotalMs = performance.now() - tWrite0;
        const dbSizeBytes = measureDbFileBytes(env.db);

        const summary = evaluateQueriesAgainstEnv(`oracle_scale_${targetTotalActive}`, env, dataset);
        const noiseBreakdown = computeNoiseBreakdown(dataset, summary);

        return {
            targetActiveMemories: targetTotalActive,
            actualActiveMemories: summary.activeMemoriesInStore,
            writeCount: totalSpecs,
            writeTotalMs,
            writeMsPerRow: totalSpecs > 0 ? writeTotalMs / totalSpecs : 0,
            dbSizeBytes,
            summary,
            noiseBreakdown,
        };
    } finally {
        env.cleanup();
    }
}

function measureMigration006Cost(activeRows: number): Migration006CostReport {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `discord-bot-llm-mig006-${activeRows}-`));
    const dbPath = path.join(tmpDir, 'pre-v6.sqlite');
    try {
        // 1. Create a genuine v5 database (pre-Migration 006) populated with `activeRows` active memories
        const legacy = new DatabaseSync(dbPath);
        legacy.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
        for (const m of ALL_MIGRATIONS.filter((x) => x.version <= 5)) {
            legacy.exec(m.sql);
            legacy
                .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
                .run(m.version, m.name, '2026-10-01T00:00:00.000Z');
        }

        const templates = [
            '群內技術討論：整理 Kubernetes 滾動更新與資料庫連線池監控',
            '宵夜美食筆記：巷口豚骨拉麵與高雄碳烤吐司營業時間備忘',
            '旅遊行程規劃：冬天前往北海道札幌與京都自由行鐵路交通券',
            '群友生活紀錄：假日去公園玩滑板與練習電吉他和弦編曲',
            '過敏注意事項：對花生與芒果嚴重過敏聚餐記得避開相關配料',
        ];
        const insertMem = legacy.prepare(
            `INSERT INTO memories (
                id, tier, category, content, normalized_hash,
                scope_key, scope_type, guild_id, channel_id, owner_user_id,
                related_user_ids, topics, source_message_ids, source_fingerprint,
                epistemic_status, status, superseded_by, fact_key,
                importance, confidence, recall_count, last_recalled_at,
                expires_at, created_at, updated_at
            ) VALUES (?, 'episodic', 'summary', ?, ?, 'guild:g-mig:channel:c-1', 'channel', 'g-mig', 'c-1', ?, '[]', ?, '[]', NULL, 'confirmed', 'active', NULL, NULL, 0.82, 0.85, 0, NULL, NULL, '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z')`,
        );
        const insertTri = legacy.prepare(
            'INSERT INTO memories_fts_trigram (memory_id, scope_key, content, topics) VALUES (?, ?, ?, ?)',
        );
        const insertUni = legacy.prepare(
            'INSERT INTO memories_fts_unicode (memory_id, scope_key, content, topics) VALUES (?, ?, ?, ?)',
        );

        legacy.exec('BEGIN');
        for (let i = 1; i <= activeRows; i++) {
            const content = `第${i}筆紀錄：${templates[(i - 1) % templates.length]!}`;
            const id = `mig-row-${i}`;
            const topic = '["日常"]';
            insertMem.run(id, content, hashNormalized(content), `u-${i % 8}`, topic);
            insertTri.run(id, 'guild:g-mig:channel:c-1', content, '日常');
            insertUni.run(id, 'guild:g-mig:channel:c-1', content, '日常');
        }
        legacy.exec('COMMIT');
        legacy.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        legacy.close();

        const preMigrationBytes = fs.statSync(dbPath).size;

        // 2. Open with BotDatabase and time Migration 006 atomic backfill!
        const db = new BotDatabase(dbPath);
        const t0 = performance.now();
        const applied = db.migrate();
        const backfillMs = performance.now() - t0;
        if (!applied.includes(6)) {
            throw new Error(`Expected Migration 006 to apply, got: ${applied.join(',')}`);
        }
        const cjkRow = db.sqlite.prepare('SELECT COUNT(*) AS cnt FROM memories_fts_cjk').get() as { cnt: number };
        const postMigrationBytes = measureDbFileBytes(db);
        db.close();

        const addedBytes = postMigrationBytes - preMigrationBytes;
        return {
            activeRows,
            preMigrationBytes,
            postMigrationBytes,
            addedBytes,
            overheadPct: preMigrationBytes > 0 ? (addedBytes / preMigrationBytes) * 100 : 0,
            backfillMs,
            backfillMsPerRow: activeRows > 0 ? backfillMs / activeRows : 0,
            cjkIndexRows: Number(cjkRow.cnt),
        };
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
}

export async function runHoldoutAndScaleSuite(options?: {
    tiers?: number[];
    migrationRows?: number[];
}): Promise<HoldoutAndScaleReport> {
    const tiers = options?.tiers ?? [168, 1000, 10000];
    const migrationRows = options?.migrationRows ?? [1000, 10000];

    // 1. Holdout Fixture (brand-new disjoint dataset)
    const holdoutCoreDataset = buildHoldoutDataset(0);
    const holdoutE2eEnv = createIsolatedBenchEnv({ useLlmDreaming: false });
    let holdoutE2eSummary: ConditionSummary;
    try {
        const { stage1 } = await buildE2EOfflineState(holdoutE2eEnv, holdoutCoreDataset);
        holdoutE2eSummary = evaluateQueriesAgainstEnv('holdout_e2e_offline', holdoutE2eEnv, holdoutCoreDataset, stage1);
    } finally {
        holdoutE2eEnv.cleanup();
    }

    const holdoutOracleEnv = createIsolatedBenchEnv({ useLlmDreaming: false });
    let holdoutOracleSummary: ConditionSummary;
    try {
        buildOracleState(holdoutOracleEnv, holdoutCoreDataset, { includeDistractors: false });
        holdoutOracleSummary = evaluateQueriesAgainstEnv('holdout_oracle_core', holdoutOracleEnv, holdoutCoreDataset);
    } finally {
        holdoutOracleEnv.cleanup();
    }

    const holdout1kDataset = buildHoldoutDataset(1000);
    const holdout1kEnv = createIsolatedBenchEnv({ useLlmDreaming: false });
    let holdout1kSummary: ConditionSummary;
    try {
        buildOracleState(holdout1kEnv, holdout1kDataset, { includeDistractors: true });
        holdout1kSummary = evaluateQueriesAgainstEnv('holdout_oracle_scale_1k', holdout1kEnv, holdout1kDataset);
    } finally {
        holdout1kEnv.cleanup();
    }

    // 2. Scale Stress on Benchmark v1 (168 / 1,000 / 10,000 active rows)
    const baseV1 = buildDiscordMemoryBenchmarkDataset();
    const scaleTiers = tiers.map((n) => runScaleTier(baseV1, n));

    // 3. Migration 006 Backfill & Disk Overhead (1,000 / 10,000 rows)
    const migration006Costs = migrationRows.map((n) => measureMigration006Cost(n));

    return {
        holdout: {
            e2eOffline: {
                summary: holdoutE2eSummary,
                noiseBreakdown: computeNoiseBreakdown(holdoutCoreDataset, holdoutE2eSummary),
            },
            oracleCore: {
                summary: holdoutOracleSummary,
                noiseBreakdown: computeNoiseBreakdown(holdoutCoreDataset, holdoutOracleSummary),
            },
            oracleScale1k: {
                summary: holdout1kSummary,
                noiseBreakdown: computeNoiseBreakdown(holdout1kDataset, holdout1kSummary),
            },
        },
        scaleTiers,
        migration006Costs,
    };
}

function pct(v: number | null): string {
    if (v === null) return '  n/a ';
    return `${(v * 100).toFixed(1)}%`.padStart(6);
}

function fmtKb(bytes: number): string {
    return bytes >= 1024 * 1024
        ? `${(bytes / (1024 * 1024)).toFixed(2)} MB`
        : `${(bytes / 1024).toFixed(1)} KB`;
}

async function main(): Promise<void> {
    const args = process.argv.slice(2);
    const jsonIdx = args.indexOf('--json');
    const jsonOutPath = jsonIdx !== -1 ? args[jsonIdx + 1] : undefined;

    const report = await runHoldoutAndScaleSuite();

    console.log('======================================================================');
    console.log('Discord_Bot_LLM — Holdout Generalization & 168 / 1K / 10K Scale Suite');
    console.log('======================================================================');

    console.log('\n=== Part A: Independent Holdout Generalization (26 queries, disjoint entities) ===');
    for (const [label, item] of Object.entries(report.holdout)) {
        const s = item.summary;
        const nb = item.noiseBreakdown;
        console.log(
            `  ${label.padEnd(15)} (active=${String(s.activeMemoriesInStore).padStart(4)}): ` +
                `R@1=${pct(s.recallAt1)} | R@5=${pct(s.recallAt5)} | R@10=${pct(s.recallAtTopK)} | MRR=${pct(s.mrr)} | ` +
                `Prec=${pct(s.deliveredPrecision)} | StrictNoise=${pct(nb.strictZeroItemNoiseRate)} | ` +
                `PureIrrelNoise=${pct(nb.pureIrrelevantNoiseRate)} | ForgetLeak=${pct(s.forgetLeakRate)} | ` +
                `ScopeLeak=${pct(s.crossScopeLeakRate)} | ExpLeak=${pct(s.expiredLeakRate)} | ` +
                `P50=${s.latencyP50Ms.toFixed(2)}ms P95=${s.latencyP95Ms.toFixed(2)}ms`,
        );
    }

    console.log('\n=== Part B: Benchmark v1 Scale Stress (168 / 1,000 / 10,000 active memories) ===');
    for (const tier of report.scaleTiers) {
        const s = tier.summary;
        const nb = tier.noiseBreakdown;
        console.log(
            `  N=${String(tier.actualActiveMemories).padStart(5)}: ` +
                `R@5=${pct(s.recallAt5)} | R@10=${pct(s.recallAtTopK)} | MRR=${pct(s.mrr)} | ` +
                `Prec=${pct(s.deliveredPrecision)} | StrictNoise=${pct(nb.strictZeroItemNoiseRate)} | ` +
                `PureIrrelNoise=${pct(nb.pureIrrelevantNoiseRate)} | Leaks(F/S/E)=${pct(s.forgetLeakRate)}/${pct(s.crossScopeLeakRate)}/${pct(s.expiredLeakRate)} | ` +
                `P50=${s.latencyP50Ms.toFixed(2)}ms P95=${s.latencyP95Ms.toFixed(2)}ms | ` +
                `DB=${fmtKb(tier.dbSizeBytes)} | Write=${tier.writeTotalMs.toFixed(0)}ms (${tier.writeMsPerRow.toFixed(3)}ms/row)`,
        );
    }

    console.log('\n=== Part C: Migration 006 (memories_fts_cjk) Backfill & Storage Overhead ===');
    for (const m of report.migration006Costs) {
        console.log(
            `  Rows=${String(m.activeRows).padStart(5)}: ` +
                `Pre=${fmtKb(m.preMigrationBytes)} -> Post=${fmtKb(m.postMigrationBytes)} ` +
                `(+${fmtKb(m.addedBytes)}, +${m.overheadPct.toFixed(1)}%) | ` +
                `Backfill=${m.backfillMs.toFixed(1)}ms (${m.backfillMsPerRow.toFixed(3)}ms/row) | ` +
                `Indexed=${m.cjkIndexRows}`,
        );
    }

    if (jsonOutPath) {
        const resolved = path.resolve(jsonOutPath);
        fs.mkdirSync(path.dirname(resolved), { recursive: true });
        fs.writeFileSync(resolved, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
        console.log(`\nSaved JSON report to ${resolved}`);
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    void main();
}
