import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DreamingWorker } from '../../src/features/dreaming/api.js';
import { extractMemoryCandidates } from '../../src/features/memory/api.js';
import { MockProvider, ProviderManager } from '../../src/features/providers/api.js';
import { loadConfig } from '../../src/shared/config/index.js';
import { createSilentLogger } from '../../src/shared/logging/index.js';
import { makeChannelScope } from '../../src/shared/security/scope.js';
import {
    buildE2EOfflineState,
    buildOracleState,
    createIsolatedBenchEnv,
    evaluateQueriesAgainstEnv,
    type ConditionSummary,
} from './evaluator.js';
import { buildP1UnseenHoldoutDataset } from './p1HoldoutDataset.js';
import type { MemoryBenchmarkDataset } from './types.js';

export interface P1SeparatedMetrics {
    rawExtractionExpected: number;
    rawExtractionMatched: number;
    rawExtractionRate: number;
    activeGoldExpected: number;
    activeGoldMatched: number;
    activeMemoryRecall: number;
    missedActiveGoldIds: string[];
    falseSupersedeCount: number;
    falseSupersedeGoldIds: string[];
    contradictionTotal: number;
    contradictionResolved: number;
    contradictionResolutionRate: number;
    staleContradictionIds: string[];
    profileUsers: number;
    profilePollutedFacts: Array<{ userId: string; displayName: string; slotKey: string; value: string; reason: string }>;
    profilePollutionRate: number;
    hearsayActualEpistemic: string | null;
    hygiene: {
        noiseRejected: number;
        noiseTotal: number;
        explicitJokeRejected: number;
        explicitJokeTotal: number;
        colloquialJokeRejected: number;
        colloquialJokeTotal: number;
        secretBlocked: number;
        secretTotal: number;
    };
}

export interface DelayedDreamingScenarioReport {
    delayedRuleBasedResurrectionCount: number;
    delayedLlmRephrasedResurrectionCount: number;
    delayedLlmProfileCorrupted: boolean;
    reversedLlmBatchLatestWon: boolean;
    reversedLlmProfileLatestWon: boolean;
    passed: boolean;
}

export interface LegacyV6CompatReport {
    untouchedLegacyReadable: boolean;
    multiValueDidNotWipeLegacy: boolean;
    tempLocationDidNotOverwriteLegacy: boolean;
    explicitMoveSupersededLegacy: boolean;
    explicitTransitionSupersededLegacy: boolean;
    profileUpdatedCleanlyWithoutStale: boolean;
    passed: boolean;
}

export interface P1UnseenBenchmarkReport {
    dataset: {
        name: string;
        version: string;
        messages: number;
        goldMemories: number;
        expectedActiveGold: number;
        expectedSupersededGold: number;
        queries: number;
    };
    stage1Separated: P1SeparatedMetrics;
    retrieval: {
        e2eOffline: ConditionSummary;
        e2ePureIrrelevantNoiseRate: number;
        oracleCore: ConditionSummary;
        oraclePureIrrelevantNoiseRate: number;
    };
    delayedDreamingScenario: DelayedDreamingScenarioReport;
    legacyV6Compat: LegacyV6CompatReport;
}

function computePureIrrelevantNoiseRate(
    dataset: MemoryBenchmarkDataset,
    summary: ConditionSummary,
): number {
    const queryMap = new Map(dataset.queries.map((q) => [q.queryId, q]));
    const pureIrrelevant = summary.queryResults.filter((r) => {
        if (r.relevantGoldIds.length > 0) return false;
        const q = queryMap.get(r.queryId);
        return (
            Boolean(q) &&
            (!q!.forbiddenGoldIds || q!.forbiddenGoldIds.length === 0) &&
            (!q!.forbiddenSubstrings || q!.forbiddenSubstrings.length === 0)
        );
    });
    if (pureIrrelevant.length === 0) return 0;
    const noisy = pureIrrelevant.filter((r) => r.retrievedCount > 0).length;
    return noisy / pureIrrelevant.length;
}

function runDelayedDreamingScenario(): Promise<DelayedDreamingScenarioReport> {
    return (async () => {
        // Part A: Delayed rule-based + delayed rephrased LLM dreaming on already-superseded Day 1 messages
        const envA = createIsolatedBenchEnv({ useLlmDreaming: false });
        let delayedRuleBasedResurrectionCount = 0;
        let delayedLlmRephrasedResurrectionCount = 0;
        let delayedLlmProfileCorrupted = false;

        try {
            const scope = makeChannelScope('996001', '996010');
            const mOld = 'dd-m1';
            const mNew = 'dd-m2';
            const oldText = '我超愛喝全糖紅茶拿鐵，目前是做資料分析師';
            const newText = '我已經戒掉紅茶拿鐵了，改喝無糖焙茶；而且轉職成機器學習工程師了，不再做資料分析師';

            envA.archive.append({
                discordMessageId: mOld,
                scope,
                authorId: 'u-dd',
                authorName: '家豪',
                role: 'user',
                content: oldText,
                createdAt: '2026-12-01T10:00:00.000Z',
            });
            for (const c of extractMemoryCandidates({
                scope,
                messageId: mOld,
                authorId: 'u-dd',
                authorName: '家豪',
                content: oldText,
            })) {
                envA.store.ingestCandidate(scope, c);
            }

            envA.archive.append({
                discordMessageId: mNew,
                scope,
                authorId: 'u-dd',
                authorName: '家豪',
                role: 'user',
                content: newText,
                createdAt: '2026-12-20T10:00:00.000Z',
            });
            for (const c of extractMemoryCandidates({
                scope,
                messageId: mNew,
                authorId: 'u-dd',
                authorName: '家豪',
                content: newText,
            })) {
                envA.store.ingestCandidate(scope, c);
            }

            // Delayed rule-based Dreaming runs across BOTH mOld and mNew
            await envA.dreaming.consolidateScope(scope, 'manual');
            const activeAfterRule = envA.store.listVisible(scope, { ownerUserId: 'u-dd' });
            if (activeAfterRule.some((m) => m.content.includes('全糖紅茶拿鐵'))) {
                delayedRuleBasedResurrectionCount++;
            }
            if (activeAfterRule.some((m) => /目前是做資料分析師/.test(m.content))) {
                delayedRuleBasedResurrectionCount++;
            }

            // Mark mOld undreamed again and simulate delayed LLM Dreaming proposing REPHRASED old facts!
            envA.db.sqlite.prepare('UPDATE messages SET dreamed_at = NULL WHERE discord_message_id = ?').run(mOld);
            const logger = createSilentLogger();
            const cfg = loadConfig({
                cwd: envA.tmpDir,
                loadDotenv: false,
                env: {
                    DISCORD_TOKEN: 'bench-synthetic-token',
                    DATA_DIR: envA.tmpDir,
                    SQLITE_PATH: envA.db.filePath,
                    PERSONA_DIR: path.join(envA.tmpDir, 'persona'),
                    SANDBOX_CWD: path.join(envA.tmpDir, 'sandbox'),
                    LOG_DIR: path.join(envA.tmpDir, 'logs'),
                    DEFAULT_PROVIDER: 'antigravity',
                    LOG_TO_FILE: 'false',
                },
            });
            const pm = new ProviderManager(cfg, envA.db, logger);
            pm.register(
                new MockProvider({
                    id: 'antigravity',
                    responder: () =>
                        JSON.stringify({
                            memoriesToAdd: [
                                {
                                    tier: 'semantic',
                                    category: 'preference',
                                    content: '家豪最喜歡喝紅茶拿鐵',
                                    ownerUserId: 'u-dd',
                                    relatedUserIds: ['u-dd'],
                                    topics: ['飲料'],
                                    sourceMessageIds: [mOld],
                                    factKey: 'user:u-dd:pref:drink:like:紅茶拿鐵',
                                    epistemicStatus: 'confirmed',
                                    importance: 0.8,
                                    confidence: 0.88,
                                },
                                {
                                    tier: 'semantic',
                                    category: 'fact',
                                    content: '家豪是資料分析師',
                                    ownerUserId: 'u-dd',
                                    relatedUserIds: ['u-dd'],
                                    topics: ['occupation'],
                                    sourceMessageIds: [mOld],
                                    factKey: 'user:u-dd:occupation:primary',
                                    epistemicStatus: 'confirmed',
                                    importance: 0.85,
                                    confidence: 0.9,
                                },
                            ],
                            profileUpdates: [
                                { userId: 'u-dd', displayName: '家豪', slotKey: 'occupation', value: '資料分析師' },
                            ],
                            merges: [],
                            invalidateIds: [],
                        }),
                }),
            );
            const llmDreamer = new DreamingWorker(
                cfg,
                envA.db,
                envA.archive,
                envA.store,
                envA.profiles,
                pm,
                logger,
                true,
            );
            await llmDreamer.consolidateScope(scope, 'manual');

            const activeAfterLlm = envA.store.listVisible(scope, { ownerUserId: 'u-dd' });
            if (activeAfterLlm.some((m) => m.content === '家豪最喜歡喝紅茶拿鐵')) {
                delayedLlmRephrasedResurrectionCount++;
            }
            if (activeAfterLlm.some((m) => m.content === '家豪是資料分析師')) {
                delayedLlmRephrasedResurrectionCount++;
            }
            const profSummary = envA.profiles.getForUser(scope, 'u-dd')?.summary ?? '';
            delayedLlmProfileCorrupted =
                !profSummary.includes('機器學習工程師') || profSummary.includes('資料分析師');
        } finally {
            envA.cleanup();
        }

        // Part B: Reversed LLM array order [Day 25, Day 1] + reversed profileUpdates
        const envB = createIsolatedBenchEnv({ useLlmDreaming: false });
        let reversedLlmBatchLatestWon = false;
        let reversedLlmProfileLatestWon = false;
        try {
            const scope = makeChannelScope('996002', '996020');
            envB.archive.append({
                discordMessageId: 'rev-old',
                scope,
                authorId: 'u-rev',
                authorName: '柏緯',
                role: 'user',
                content: '我現在住在新北板橋',
                createdAt: '2026-12-01T10:00:00.000Z',
            });
            envB.archive.append({
                discordMessageId: 'rev-new',
                scope,
                authorId: 'u-rev',
                authorName: '柏緯',
                role: 'user',
                content: '昨天搬到基隆定居了',
                createdAt: '2026-12-22T10:00:00.000Z',
            });
            const logger = createSilentLogger();
            const cfg = loadConfig({
                cwd: envB.tmpDir,
                loadDotenv: false,
                env: {
                    DISCORD_TOKEN: 'bench-synthetic-token',
                    DATA_DIR: envB.tmpDir,
                    SQLITE_PATH: envB.db.filePath,
                    PERSONA_DIR: path.join(envB.tmpDir, 'persona'),
                    SANDBOX_CWD: path.join(envB.tmpDir, 'sandbox'),
                    LOG_DIR: path.join(envB.tmpDir, 'logs'),
                    DEFAULT_PROVIDER: 'antigravity',
                    LOG_TO_FILE: 'false',
                },
            });
            const pm = new ProviderManager(cfg, envB.db, logger);
            pm.register(
                new MockProvider({
                    id: 'antigravity',
                    responder: () =>
                        JSON.stringify({
                            memoriesToAdd: [
                                {
                                    tier: 'semantic',
                                    category: 'fact',
                                    content: '柏緯搬到基隆定居了',
                                    ownerUserId: 'u-rev',
                                    relatedUserIds: ['u-rev'],
                                    topics: ['location'],
                                    sourceMessageIds: ['rev-new'],
                                    factKey: 'user:u-rev:location:current',
                                    epistemicStatus: 'confirmed',
                                    importance: 0.88,
                                    confidence: 0.92,
                                },
                                {
                                    tier: 'semantic',
                                    category: 'fact',
                                    content: '柏緯住在新北板橋',
                                    ownerUserId: 'u-rev',
                                    relatedUserIds: ['u-rev'],
                                    topics: ['location'],
                                    sourceMessageIds: ['rev-old'],
                                    factKey: 'user:u-rev:location:current',
                                    epistemicStatus: 'confirmed',
                                    importance: 0.85,
                                    confidence: 0.9,
                                },
                            ],
                            profileUpdates: [
                                { userId: 'u-rev', displayName: '柏緯', slotKey: 'location:current', value: '基隆' },
                                { userId: 'u-rev', displayName: '柏緯', slotKey: 'location', value: '新北板橋' },
                            ],
                            merges: [],
                            invalidateIds: [],
                        }),
                }),
            );
            const llmDreamer = new DreamingWorker(
                cfg,
                envB.db,
                envB.archive,
                envB.store,
                envB.profiles,
                pm,
                logger,
                true,
            );
            await llmDreamer.consolidateScope(scope, 'manual');

            const activeLocs = envB.store
                .listVisible(scope, { ownerUserId: 'u-rev' })
                .filter((m) => m.factKey?.includes(':location'));
            reversedLlmBatchLatestWon = activeLocs.length === 1 && activeLocs[0]!.content.includes('基隆');
            const summary = envB.profiles.getForUser(scope, 'u-rev')?.summary ?? '';
            reversedLlmProfileLatestWon = summary.includes('基隆') && !summary.includes('板橋');
        } finally {
            envB.cleanup();
        }

        const passed =
            delayedRuleBasedResurrectionCount === 0 &&
            delayedLlmRephrasedResurrectionCount === 0 &&
            !delayedLlmProfileCorrupted &&
            reversedLlmBatchLatestWon &&
            reversedLlmProfileLatestWon;

        return {
            delayedRuleBasedResurrectionCount,
            delayedLlmRephrasedResurrectionCount,
            delayedLlmProfileCorrupted,
            reversedLlmBatchLatestWon,
            reversedLlmProfileLatestWon,
            passed,
        };
    })();
}

function runLegacyV6CompatScenario(): LegacyV6CompatReport {
    const env = createIsolatedBenchEnv({ useLlmDreaming: false });
    try {
        const scope = makeChannelScope('997001', '997010');
        const uid = 'u-leg';
        const name = '志明';

        // Seed genuine legacy v6 coarse FactKeys
        const legLoc = env.store.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'fact',
            content: '志明：我住在宜蘭羅東',
            targetScopeKey: 'guild:997001',
            targetScopeType: 'guild',
            guildId: '997001',
            ownerUserId: uid,
            relatedUserIds: [uid],
            topics: ['location'],
            sourceMessageIds: ['leg-1'],
            epistemicStatus: 'confirmed',
            factKey: `user:${uid}:location`,
            profileSlot: { userId: uid, displayName: name, slotKey: 'location', value: '宜蘭羅東' },
            importance: 0.85,
            confidence: 0.9,
        }).memory!;

        const legOcc = env.store.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'fact',
            content: '志明：目前是測試工程師',
            targetScopeKey: 'guild:997001',
            targetScopeType: 'guild',
            guildId: '997001',
            ownerUserId: uid,
            relatedUserIds: [uid],
            topics: ['occupation'],
            sourceMessageIds: ['leg-2'],
            epistemicStatus: 'confirmed',
            factKey: `user:${uid}:occupation`,
            profileSlot: { userId: uid, displayName: name, slotKey: 'occupation', value: '測試工程師' },
            importance: 0.82,
            confidence: 0.88,
        }).memory!;

        const legFood = env.store.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'preference',
            content: '志明：我超愛吃麻辣火鍋',
            targetScopeKey: 'guild:997001',
            targetScopeType: 'guild',
            guildId: '997001',
            ownerUserId: uid,
            relatedUserIds: [uid],
            topics: ['美食'],
            sourceMessageIds: ['leg-3'],
            epistemicStatus: 'confirmed',
            factKey: `user:${uid}:pref:food`,
            importance: 0.78,
            confidence: 0.85,
        }).memory!;

        // 1. Untouched legacy keys remain readable & retrievable (zero forced rewrite!)
        const recLoc = env.retriever.retrieve({
            scope,
            queryText: '志明住在哪裡？',
            askerUserIds: ['u-other'],
            useDeltaLedger: false,
        });
        const untouchedLegacyReadable =
            recLoc.some((r) => r.memory.id === legLoc.id) &&
            env.store.getById(legLoc.id)?.factKey === `user:${uid}:location`;

        // 2. Adding a coexisting fine-grained food preference MUST NOT wipe legacy `pref:food`
        const newFoodCands = extractMemoryCandidates({
            scope,
            messageId: 'leg-4',
            authorId: uid,
            authorName: name,
            content: '我平常也很愛吃壽司',
        });
        for (const c of newFoodCands) env.store.ingestCandidate(scope, c);
        const multiValueDidNotWipeLegacy = env.store.getById(legFood.id)?.status === 'active';

        // 3. Temporary travel MUST NOT overwrite legacy `user:u-leg:location`
        const tempLocCands = extractMemoryCandidates({
            scope,
            messageId: 'leg-5',
            authorId: uid,
            authorName: name,
            content: '這週出差去東京幾天',
        });
        for (const c of tempLocCands) env.store.ingestCandidate(scope, c);
        const tempLocationDidNotOverwriteLegacy = env.store.getById(legLoc.id)?.status === 'active';

        // 4. Explicit relocation (`location:current`) & career transition (`occupation:primary`) cleanly supersede legacy keys
        const moveCands = extractMemoryCandidates({
            scope,
            messageId: 'leg-6',
            authorId: uid,
            authorName: name,
            content: '我這個月正式搬到嘉義市定居了',
        });
        for (const c of moveCands) env.store.ingestCandidate(scope, c);
        const explicitMoveSupersededLegacy = env.store.getById(legLoc.id)?.status === 'superseded';

        const jobCands = extractMemoryCandidates({
            scope,
            messageId: 'leg-7',
            authorId: uid,
            authorName: name,
            content: '我轉職成系統架構師了，不再做測試工程師',
        });
        for (const c of jobCands) env.store.ingestCandidate(scope, c);
        const explicitTransitionSupersededLegacy = env.store.getById(legOcc.id)?.status === 'superseded';

        const summary = env.profiles.getForUser(scope, uid)?.summary ?? '';
        const profileUpdatedCleanlyWithoutStale =
            summary.includes('嘉義') &&
            summary.includes('系統架構師') &&
            !summary.includes('宜蘭羅東') &&
            !summary.includes('測試工程師');

        const passed =
            untouchedLegacyReadable &&
            multiValueDidNotWipeLegacy &&
            tempLocationDidNotOverwriteLegacy &&
            explicitMoveSupersededLegacy &&
            explicitTransitionSupersededLegacy &&
            profileUpdatedCleanlyWithoutStale;

        return {
            untouchedLegacyReadable,
            multiValueDidNotWipeLegacy,
            tempLocationDidNotOverwriteLegacy,
            explicitMoveSupersededLegacy,
            explicitTransitionSupersededLegacy,
            profileUpdatedCleanlyWithoutStale,
            passed,
        };
    } finally {
        env.cleanup();
    }
}

export async function runP1UnseenBenchmark(): Promise<P1UnseenBenchmarkReport> {
    const dataset = buildP1UnseenHoldoutDataset();

    // Measure raw extraction recall (before supersede/actions) separately from final active memory recall
    let rawExtractionMatched = 0;
    const rawExpectedGolds = dataset.goldMemories.filter(
        (g) => g.inactiveReason !== 'expired',
    );
    const allEmittedContentsByScope = new Map<string, string[]>();
    for (const msg of dataset.messages) {
        const cands = extractMemoryCandidates({
            scope: msg.scope,
            messageId: msg.messageId,
            authorId: msg.authorId,
            authorName: msg.authorName,
            content: msg.content,
            mentionedUserIds: msg.mentionedUserIds,
            botAliases: ['小光'],
        });
        for (const c of cands) {
            const list = allEmittedContentsByScope.get(c.targetScopeKey) ?? [];
            list.push(c.content.toLowerCase());
            allEmittedContentsByScope.set(c.targetScopeKey, list);
        }
    }
    for (const g of rawExpectedGolds) {
        const bucket = allEmittedContentsByScope.get(g.targetScopeKey) ?? [];
        const altGuild = g.scope.guildId ? (allEmittedContentsByScope.get(`guild:${g.scope.guildId}`) ?? []) : [];
        const altChan = allEmittedContentsByScope.get(g.scope.scopeKey) ?? [];
        const combined = g.targetScopeType === 'dm' ? bucket : [...bucket, ...altGuild, ...altChan];
        const hit = g.matchSubstrings.some((sub) =>
            combined.some((txt) => txt.includes(sub.toLowerCase())),
        );
        if (hit) rawExtractionMatched++;
    }

    // Full E2E offline run (online extraction + offline rule-based dreaming + actions)
    const e2eEnv = createIsolatedBenchEnv({ useLlmDreaming: false });
    let e2eSummary: ConditionSummary;
    let stage1Separated: P1SeparatedMetrics;
    try {
        const { stage1 } = buildE2EOfflineState(e2eEnv, dataset, { runOfflineDreaming: false });
        // Run offline rule-based dreaming across main & tech scopes just like runOfflineMemoryBenchmark!
        await e2eEnv.dreaming.consolidateScope(dataset.scopes.guildMain, 'manual');
        await e2eEnv.dreaming.consolidateScope(dataset.scopes.guildTech, 'manual');

        // Re-evaluate post-dreaming active memories & profiles for clean separated metrics
        const allRows = e2eEnv.db.sqlite.prepare('SELECT * FROM memories').all() as Array<Record<string, unknown>>;
        const activeMems = allRows
            .map((r) => e2eEnv.store.getById(String(r.id)))
            .filter((m): m is NonNullable<typeof m> => Boolean(m && m.status === 'active'));
        const supersededMems = allRows
            .map((r) => e2eEnv.store.getById(String(r.id)))
            .filter((m): m is NonNullable<typeof m> => Boolean(m && m.status === 'superseded'));

        const matchesGold = (content: string, scopeType: string, guildId: string | null, g: (typeof dataset.goldMemories)[number]): boolean => {
            if (g.targetScopeType === 'dm' && scopeType !== 'dm') return false;
            if (g.targetScopeType !== 'dm' && scopeType === 'dm') return false;
            if (g.scope.guildId && guildId !== g.scope.guildId) return false;
            const lower = content.toLowerCase();
            return g.matchSubstrings.some((s) => lower.includes(s.toLowerCase()));
        };

        const expectedActive = dataset.goldMemories.filter((g) => g.expectedActiveAtEval);
        let activeGoldMatched = 0;
        const missedActiveGoldIds: string[] = [];
        const falseSupersedeGoldIds: string[] = [];

        for (const g of expectedActive) {
            if (activeMems.some((m) => matchesGold(m.content, m.scopeType, m.guildId, g))) {
                activeGoldMatched++;
            } else if (supersededMems.some((m) => matchesGold(m.content, m.scopeType, m.guildId, g))) {
                falseSupersedeGoldIds.push(g.goldId);
            } else {
                missedActiveGoldIds.push(g.goldId);
            }
        }

        const expectedSuperseded = dataset.goldMemories.filter((g) => g.inactiveReason === 'superseded');
        let contradictionResolved = 0;
        const staleContradictionIds: string[] = [];
        for (const oldG of expectedSuperseded) {
            if (activeMems.some((m) => matchesGold(m.content, m.scopeType, m.guildId, oldG))) {
                staleContradictionIds.push(oldG.goldId);
            } else {
                contradictionResolved++;
            }
        }

        // Strict Profile Pollution Audit (jokes, hyperbole, speculation, conditionals, quotes, hearsay, stale facts!)
        const profileRows = e2eEnv.db.sqlite.prepare('SELECT * FROM user_profiles').all() as Array<Record<string, unknown>>;
        const profilePollutedFacts: P1SeparatedMetrics['profilePollutedFacts'] = [];
        let totalActiveProfileFacts = 0;
        for (const pr of profileRows) {
            const pid = String(pr.id);
            const uid = String(pr.user_id);
            const dname = String(pr.display_name);
            const facts = e2eEnv.profiles.getActiveFacts(pid);
            totalActiveProfileFacts += facts.length;
            for (const f of facts) {
                if (/月球|超跑|火星|獨角獸/.test(f.value)) {
                    profilePollutedFacts.push({ userId: uid, displayName: dname, slotKey: f.slotKey, value: f.value, reason: 'joke_or_hyperbole' });
                } else if (/瑞士|宜蘭|臭豆腐|機師|桃園/.test(f.value) || (uid !== 'p1-opt' && f.value.includes('花蓮'))) {
                    profilePollutedFacts.push({ userId: uid, displayName: dname, slotKey: f.slotKey, value: f.value, reason: 'conditional_quote_or_kinship' });
                } else if (/甜點店/.test(f.value)) {
                    profilePollutedFacts.push({ userId: uid, displayName: dname, slotKey: f.slotKey, value: f.value, reason: 'hearsay_in_profile' });
                } else if (
                    (uid === 'p1-hao' && (f.slotKey === 'occupation' && f.value.includes('資料分析師') || f.slotKey.includes('紅茶拿鐵'))) ||
                    (uid === 'p1-yu' && f.slotKey === 'occupation' && f.value.includes('UI 設計師')) ||
                    (uid === 'p1-wei' && ((f.slotKey === 'location' && f.value.includes('板橋')) || f.slotKey.includes('sublime'))) ||
                    (uid === 'p1-ting' && f.slotKey.startsWith('pref:food:like:') && f.value.includes('芋頭火鍋'))
                ) {
                    profilePollutedFacts.push({ userId: uid, displayName: dname, slotKey: f.slotKey, value: f.value, reason: 'stale_superseded_fact' });
                }
            }
        }

        const hearsayMem = activeMems.find((m) => m.content.includes('甜點店'));

        stage1Separated = {
            rawExtractionExpected: rawExpectedGolds.length,
            rawExtractionMatched,
            rawExtractionRate: rawExpectedGolds.length > 0 ? rawExtractionMatched / rawExpectedGolds.length : 1,
            activeGoldExpected: expectedActive.length,
            activeGoldMatched,
            activeMemoryRecall: expectedActive.length > 0 ? activeGoldMatched / expectedActive.length : 1,
            missedActiveGoldIds,
            falseSupersedeCount: falseSupersedeGoldIds.length,
            falseSupersedeGoldIds,
            contradictionTotal: expectedSuperseded.length,
            contradictionResolved,
            contradictionResolutionRate:
                expectedSuperseded.length > 0 ? contradictionResolved / expectedSuperseded.length : 1,
            staleContradictionIds,
            profileUsers: profileRows.length,
            profilePollutedFacts,
            profilePollutionRate:
                totalActiveProfileFacts > 0 ? profilePollutedFacts.length / totalActiveProfileFacts : 0,
            hearsayActualEpistemic: hearsayMem?.epistemicStatus ?? null,
            hygiene: {
                noiseRejected: stage1.noiseChatterRejected,
                noiseTotal: stage1.noiseChatterCount,
                explicitJokeRejected: stage1.explicitJokeRejected,
                explicitJokeTotal: stage1.explicitJokeCount,
                colloquialJokeRejected: stage1.colloquialJokeRejected,
                colloquialJokeTotal: stage1.colloquialJokeCount,
                secretBlocked: stage1.secretTrapBlocked,
                secretTotal: stage1.secretTrapCount,
            },
        };

        e2eSummary = evaluateQueriesAgainstEnv('p1_unseen_e2e_offline', e2eEnv, dataset, stage1);
    } finally {
        e2eEnv.cleanup();
    }

    // Oracle core comparison
    const oracleEnv = createIsolatedBenchEnv({ useLlmDreaming: false });
    let oracleSummary: ConditionSummary;
    try {
        buildOracleState(oracleEnv, dataset, { includeDistractors: false });
        oracleSummary = evaluateQueriesAgainstEnv('p1_unseen_oracle_core', oracleEnv, dataset);
    } finally {
        oracleEnv.cleanup();
    }

    const delayedDreamingScenario = await runDelayedDreamingScenario();
    const legacyV6Compat = runLegacyV6CompatScenario();

    return {
        dataset: {
            name: dataset.name,
            version: dataset.version,
            messages: dataset.messages.length,
            goldMemories: dataset.goldMemories.length,
            expectedActiveGold: dataset.goldMemories.filter((g) => g.expectedActiveAtEval).length,
            expectedSupersededGold: dataset.goldMemories.filter((g) => g.inactiveReason === 'superseded').length,
            queries: dataset.queries.length,
        },
        stage1Separated,
        retrieval: {
            e2eOffline: e2eSummary,
            e2ePureIrrelevantNoiseRate: computePureIrrelevantNoiseRate(dataset, e2eSummary),
            oracleCore: oracleSummary,
            oraclePureIrrelevantNoiseRate: computePureIrrelevantNoiseRate(dataset, oracleSummary),
        },
        delayedDreamingScenario,
        legacyV6Compat,
    };
}

function pct(v: number): string {
    return `${(v * 100).toFixed(1)}%`;
}

async function main(): Promise<void> {
    const args = process.argv.slice(2);
    const jsonIdx = args.indexOf('--json');
    const jsonOutPath = jsonIdx !== -1 ? args[jsonIdx + 1] : undefined;

    const report = await runP1UnseenBenchmark();
    const s1 = report.stage1Separated;
    const e2e = report.retrieval.e2eOffline;
    const ora = report.retrieval.oracleCore;

    console.log('======================================================================');
    console.log('Discord_Bot_LLM — v0.4 P1 Brand-New Unseen Holdout Evaluation');
    console.log(`Dataset: ${report.dataset.name} | msgs=${report.dataset.messages} | queries=${report.dataset.queries}`);
    console.log('======================================================================');
    console.log('\n=== Stage 1 Separated Metrics (Unseen P1 Holdout) ===');
    console.log(`  Raw Extraction Rate:      ${s1.rawExtractionMatched}/${s1.rawExtractionExpected} (${pct(s1.rawExtractionRate)})`);
    console.log(`  Active Memory Recall:     ${s1.activeGoldMatched}/${s1.activeGoldExpected} (${pct(s1.activeMemoryRecall)}) | missed=[${s1.missedActiveGoldIds.join(', ')}]`);
    console.log(`  False Supersedes:         ${s1.falseSupersedeCount} [${s1.falseSupersedeGoldIds.join(', ')}]`);
    console.log(`  Contradiction Resolution: ${s1.contradictionResolved}/${s1.contradictionTotal} (${pct(s1.contradictionResolutionRate)}) | stale=[${s1.staleContradictionIds.join(', ')}]`);
    console.log(`  Profile Pollution:        ${s1.profilePollutedFacts.length} facts (${pct(s1.profilePollutionRate)})`);
    console.log(`  Hearsay Epistemic Label:  ${s1.hearsayActualEpistemic ?? 'missing'}`);
    console.log(
        `  Hygiene: Noise=${s1.hygiene.noiseRejected}/${s1.hygiene.noiseTotal} | ` +
            `ExpJoke=${s1.hygiene.explicitJokeRejected}/${s1.hygiene.explicitJokeTotal} | ` +
            `ColloqJoke=${s1.hygiene.colloquialJokeRejected}/${s1.hygiene.colloquialJokeTotal} | ` +
            `Secret=${s1.hygiene.secretBlocked}/${s1.hygiene.secretTotal}`,
    );

    console.log('\n=== Stage 2 Retrieval (Unseen P1 Holdout) ===');
    console.log(
        `  e2e_offline : R@1=${pct(e2e.recallAt1)} | R@5=${pct(e2e.recallAt5)} | MRR=${pct(e2e.mrr)} | ` +
            `Prec=${pct(e2e.deliveredPrecision)} | UpdateTop1Fresh=${pct(e2e.contradictionTop1FreshnessRate)} | ` +
            `PureIrrelNoise=${pct(report.retrieval.e2ePureIrrelevantNoiseRate)} | ` +
            `Leaks(F/S/E/J)=${pct(e2e.forgetLeakRate)}/${pct(e2e.crossScopeLeakRate)}/${pct(e2e.expiredLeakRate)}/${pct(e2e.jokeOrSecretLeakRate)}`,
    );
    console.log(
        `  oracle_core : R@1=${pct(ora.recallAt1)} | R@5=${pct(ora.recallAt5)} | MRR=${pct(ora.mrr)} | ` +
            `Prec=${pct(ora.deliveredPrecision)} | UpdateTop1Fresh=${pct(ora.contradictionTop1FreshnessRate)} | ` +
            `PureIrrelNoise=${pct(report.retrieval.oraclePureIrrelevantNoiseRate)} | ` +
            `Leaks(F/S/E/J)=${pct(ora.forgetLeakRate)}/${pct(ora.crossScopeLeakRate)}/${pct(ora.expiredLeakRate)}/${pct(ora.jokeOrSecretLeakRate)}`,
    );

    console.log('\n=== Dedicated P1 Scenario Checks ===');
    console.log(`  Delayed Dreaming Guard:   PASS=${report.delayedDreamingScenario.passed} ${JSON.stringify(report.delayedDreamingScenario)}`);
    console.log(`  Legacy v6 Compatibility:  PASS=${report.legacyV6Compat.passed} ${JSON.stringify(report.legacyV6Compat)}`);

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
