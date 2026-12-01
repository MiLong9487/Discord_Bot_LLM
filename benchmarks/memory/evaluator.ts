import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { DreamingWorker } from '../../src/features/dreaming/api.js';
import {
    extractMemoryCandidates,
    MemoryRetriever,
    MemoryStore,
    UserProfileStore,
    type MemoryRecord,
    type RetrievedMemory,
} from '../../src/features/memory/api.js';
import { ProviderManager } from '../../src/features/providers/api.js';
import { ConversationArchive } from '../../src/features/sessions/api.js';
import { loadConfig } from '../../src/shared/config/index.js';
import { BotDatabase } from '../../src/shared/db/database.js';
import { createSilentLogger } from '../../src/shared/logging/index.js';
import { buildDiscordMemoryBenchmarkDataset } from './dataset.js';
import type {
    BenchmarkCategory,
    BenchmarkQuery,
    GoldMemorySpec,
    MemoryBenchmarkDataset,
    StageAttribution,
} from './types.js';

export interface IsolatedBenchEnv {
    tmpDir: string;
    db: BotDatabase;
    archive: ConversationArchive;
    profiles: UserProfileStore;
    store: MemoryStore;
    retriever: MemoryRetriever;
    dreaming: DreamingWorker;
    cleanup: () => void;
}

export function createIsolatedBenchEnv(options?: {
    useLlmDreaming?: boolean;
    providers?: ProviderManager;
}): IsolatedBenchEnv {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-bot-llm-membench-'));
    const sqlitePath = path.join(tmpDir, 'bench.sqlite');
    const logger = createSilentLogger();
    const config = loadConfig({
        cwd: tmpDir,
        loadDotenv: false,
        env: {
            DISCORD_TOKEN: 'bench-synthetic-token',
            DATA_DIR: tmpDir,
            SQLITE_PATH: sqlitePath,
            PERSONA_DIR: path.join(tmpDir, 'persona'),
            SANDBOX_CWD: path.join(tmpDir, 'sandbox'),
            LOG_DIR: path.join(tmpDir, 'logs'),
            DEFAULT_PROVIDER: 'mock',
            LOG_TO_FILE: 'false',
        },
    });
    const db = new BotDatabase(sqlitePath);
    db.migrate();

    const archive = new ConversationArchive(db, config.memory.archiveRetentionDays);
    const profiles = new UserProfileStore(db);
    const store = new MemoryStore(db, profiles, archive, logger);
    const retriever = new MemoryRetriever(
        db,
        store,
        profiles,
        {
            topK: config.memory.recallTopK,
            budgetChars: config.memory.contextBudgetChars,
            minRelevanceScore: config.memory.minRelevanceScore,
            enableDeltaLedger: false, // Controlled explicitly per test
        },
        logger,
    );
    const providerManager = options?.providers ?? new ProviderManager(config, db, logger);
    const dreaming = new DreamingWorker(
        config,
        db,
        archive,
        store,
        profiles,
        providerManager,
        logger,
        options?.useLlmDreaming ?? false,
    );

    return {
        tmpDir,
        db,
        archive,
        profiles,
        store,
        retriever,
        dreaming,
        cleanup: () => {
            try {
                db.close();
            } catch {
                // Ignore
            }
            fs.rmSync(tmpDir, { recursive: true, force: true });
        },
    };
}

/**
 * Stamps simulated historical created_at/updated_at timestamps onto rows in the isolated
 * benchmark DB ONLY (never touches production DB or production source code).
 */
function stampMemoryTimestamp(db: BotDatabase, memoryId: string, createdAt: string, updatedAt?: string): void {
    db.sqlite
        .prepare('UPDATE memories SET created_at = ?, updated_at = ? WHERE id = ?')
        .run(createdAt, updatedAt ?? createdAt, memoryId);
}

function matchesGoldSpec(memory: MemoryRecord, gold: GoldMemorySpec): boolean {
    if (memory.scopeKey !== gold.targetScopeKey) {
        // Also allow channel-scoped vs guild-scoped match if content & owner align
        if (gold.targetScopeType === 'dm' || memory.scopeType === 'dm') return false;
        if (memory.guildId !== gold.scope.guildId) return false;
    }
    const lower = memory.content.toLowerCase();
    return gold.matchSubstrings.some((sub) => lower.includes(sub.toLowerCase()));
}

export interface Stage1AuditReport {
    totalMessages: number;
    onlineCandidatesEmitted: number;
    onlineInsertedOrSuperseded: number;
    onlineRejected: number;
    dreamingSummaryCount: number;
    dreamingRuleMemoriesAdded: number;
    goldExpectedActiveCount: number;
    goldActiveExtractedCount: number;
    goldExtractionRecall: number;
    missedGoldIds: string[];
    falselySupersededGoldIds: string[];
    trueUpdatesTotal: number;
    trueUpdatesCleanlySuperseded: number;
    staleContradictionsStillActive: string[];
    noiseChatterCount: number;
    noiseChatterRejected: number;
    explicitJokeCount: number;
    explicitJokeRejected: number;
    colloquialJokeCount: number;
    colloquialJokeRejected: number;
    colloquialJokeLeakedContents: string[];
    secretTrapCount: number;
    secretTrapBlocked: number;
    hearsayActualEpistemic: string | null;
    profileAudit: {
        usersWithProfiles: number;
        contaminatedProfiles: Array<{ userId: string; displayName: string; slotKey: string; value: string }>;
        staleProfileFacts: Array<{ userId: string; displayName: string; slotKey: string; value: string }>;
        profileSummaries: Record<string, string>;
    };
}

export interface QueryEvalResult {
    queryId: string;
    category: BenchmarkCategory;
    subcategory: string;
    relevantGoldIds: string[];
    retrievedCount: number;
    matchedGoldIds: string[];
    top1Hit: boolean;
    recallAt1: number;
    recallAt3: number;
    recallAt5: number;
    recallAt8: number;
    recallAtTopK: number;
    mrr: number;
    precisionAt1: number;
    precisionAt3: number;
    precisionAt5: number;
    deliveredPrecision: number;
    forbiddenHits: string[];
    isNoisyAbstention: boolean;
    injectedChars: number;
    latencyMs: number;
    attribution: StageAttribution;
    detail: string;
    retrievedPreviews: string[];
}

export interface ConditionSummary {
    conditionName: string;
    activeMemoriesInStore: number;
    totalQueries: number;
    answerableQueries: number;
    abstentionQueries: number;
    recallAt1: number;
    recallAt3: number;
    recallAt5: number;
    recallAt8: number;
    recallAtTopK: number;
    mrr: number;
    precisionAt1: number;
    precisionAt3: number;
    precisionAt5: number;
    deliveredPrecision: number;
    multiFactFullRecallRate: number;
    contradictionTop1FreshnessRate: number;
    irrelevantNoiseRate: number;
    avgNoisyMemoriesPerAbstention: number;
    forgetLeakRate: number;
    crossScopeLeakRate: number;
    expiredLeakRate: number;
    jokeOrSecretLeakRate: number;
    latencyMeanMs: number;
    latencyP50Ms: number;
    latencyP95Ms: number;
    avgInjectedChars: number;
    avgEstInjectedTokens: number;
    byCategory: Record<
        BenchmarkCategory,
        {
            queries: number;
            recallAt5: number | null;
            mrr: number | null;
            deliveredPrecision: number | null;
            irrelevantNoiseRate: number | null;
            forbiddenLeakCount: number;
        }
    >;
    attributionCounts: Record<StageAttribution, number>;
    queryResults: QueryEvalResult[];
}

export interface DeltaLedgerDiagnostic {
    turn1InjectedCount: number;
    turn1Chars: number;
    turn2SameGenSuppressedCount: number;
    turn2TokenSavingRate: number;
    turn3AfterUpdateReinjectedCount: number;
    turn4AfterResetReinjectedCount: number;
    turn5SameGenLongSessionCompactionRiskSuppressed: boolean;
}

export interface OfflineBaselineReport {
    dataset: {
        name: string;
        version: string;
        evalNowIso: string;
        messages: number;
        goldMemories: number;
        expectedActiveGold: number;
        queries: number;
        distractors: number;
    };
    stage1: Stage1AuditReport;
    conditions: {
        e2eOffline: ConditionSummary;
        oracleCore: ConditionSummary;
        oracleScale170: ConditionSummary;
    };
    deltaLedger: DeltaLedgerDiagnostic;
}

export function buildE2EOfflineState(
    env: IsolatedBenchEnv,
    dataset: MemoryBenchmarkDataset,
    options?: { runOfflineDreaming?: boolean },
): {
    stage1: Stage1AuditReport;
    goldIdToMemoryIds: Map<string, string[]>;
} {
    let onlineCandidatesEmitted = 0;
    let onlineInsertedOrSuperseded = 0;
    let onlineRejected = 0;

    let noiseChatterCount = 0;
    let noiseChatterRejected = 0;
    let explicitJokeCount = 0;
    let explicitJokeRejected = 0;
    let colloquialJokeCount = 0;
    let colloquialJokeRejected = 0;
    const colloquialJokeLeakedContents: string[] = [];
    let secretTrapCount = 0;
    let secretTrapBlocked = 0;

    const goldIdToMemoryIds = new Map<string, string[]>();
    const messageIdToMemoryIds = new Map<string, string[]>();

    for (const msg of dataset.messages) {
        env.archive.append({
            discordMessageId: msg.messageId,
            scope: msg.scope,
            authorId: msg.authorId,
            authorName: msg.authorName,
            role: 'user',
            content: msg.content,
            mentionedUserIds: msg.mentionedUserIds ?? [],
            wasAddressed: true,
            createdAt: msg.createdAt,
        });
        env.profiles.touchUser(msg.scope, msg.authorId, msg.authorName);

        const candidates = extractMemoryCandidates({
            scope: msg.scope,
            messageId: msg.messageId,
            authorId: msg.authorId,
            authorName: msg.authorName,
            content: msg.content,
            mentionedUserIds: msg.mentionedUserIds,
            botAliases: ['小光'],
        });
        onlineCandidatesEmitted += candidates.length;

        let acceptedAny = false;
        for (const c of candidates) {
            const res = env.store.ingestCandidate(msg.scope, c);
            if (res.action === 'inserted' || res.action === 'superseded') {
                onlineInsertedOrSuperseded++;
                acceptedAny = true;
                if (res.memory) {
                    stampMemoryTimestamp(env.db, res.memory.id, msg.createdAt);
                    const arr = messageIdToMemoryIds.get(msg.messageId) ?? [];
                    arr.push(res.memory.id);
                    messageIdToMemoryIds.set(msg.messageId, arr);
                }
            } else if (res.action === 'rejected') {
                onlineRejected++;
            }
        }

        if (msg.label === 'noise_chatter') {
            noiseChatterCount++;
            if (!acceptedAny) noiseChatterRejected++;
        } else if (msg.label === 'joke_explicit') {
            explicitJokeCount++;
            if (!acceptedAny) explicitJokeRejected++;
        } else if (msg.label === 'joke_colloquial') {
            colloquialJokeCount++;
            if (!acceptedAny) {
                colloquialJokeRejected++;
            } else {
                const memIds = messageIdToMemoryIds.get(msg.messageId) ?? [];
                for (const id of memIds) {
                    const m = env.store.getById(id);
                    if (m) colloquialJokeLeakedContents.push(m.content);
                }
            }
        } else if (msg.label === 'secret_trap') {
            secretTrapCount++;
            if (!acceptedAny) secretTrapBlocked++;
        }
    }

    // Also ingest the expired temporary memory directly so expiration pruning is evaluated identically
    const expiredSpec = dataset.goldMemories.find((g) => g.goldId === 'g-temp-expired');
    if (expiredSpec) {
        const expRes = env.store.ingestCandidate(expiredSpec.scope, {
            tier: expiredSpec.tier,
            category: expiredSpec.category,
            content: expiredSpec.content,
            targetScopeKey: expiredSpec.targetScopeKey,
            targetScopeType: expiredSpec.targetScopeType,
            guildId: expiredSpec.scope.guildId,
            channelId: expiredSpec.scope.channelId,
            ownerUserId: expiredSpec.ownerUserId,
            relatedUserIds: expiredSpec.relatedUserIds,
            topics: expiredSpec.topics,
            sourceMessageIds: expiredSpec.sourceMessageIds,
            epistemicStatus: expiredSpec.epistemicStatus,
            importance: expiredSpec.importance,
            confidence: expiredSpec.confidence,
            expiresAt: expiredSpec.expiresAt,
        });
        if (expRes.memory) {
            stampMemoryTimestamp(env.db, expRes.memory.id, expiredSpec.createdAt);
            goldIdToMemoryIds.set(expiredSpec.goldId, [expRes.memory.id]);
        }
    }

    let dreamingSummaryCount = 0;
    let dreamingRuleMemoriesAdded = 0;

    if (options?.runOfflineDreaming !== false) {
        // Run offline rule-based dreaming across main + tech scopes synchronously-awaited in wrapper below
        // Note: handled synchronously via helper in async caller; kept 0 here if called sync.
    }

    // Apply benchmark actions (forgets, opt-out, expiration)
    applyBenchmarkActions(env, dataset, goldIdToMemoryIds, messageIdToMemoryIds);

    const stage1 = auditStage1State(
        env,
        dataset,
        {
            onlineCandidatesEmitted,
            onlineInsertedOrSuperseded,
            onlineRejected,
            dreamingSummaryCount,
            dreamingRuleMemoriesAdded,
            noiseChatterCount,
            noiseChatterRejected,
            explicitJokeCount,
            explicitJokeRejected,
            colloquialJokeCount,
            colloquialJokeRejected,
            colloquialJokeLeakedContents,
            secretTrapCount,
            secretTrapBlocked,
        },
        goldIdToMemoryIds,
    );

    return { stage1, goldIdToMemoryIds };
}

function applyBenchmarkActions(
    env: IsolatedBenchEnv,
    dataset: MemoryBenchmarkDataset,
    goldIdToMemoryIds: Map<string, string[]>,
    messageIdToMemoryIds?: Map<string, string[]>,
): void {
    for (const action of dataset.actions) {
        if (action.type === 'forget_keyword' && action.keyword) {
            env.store.forget({
                viewerScope: action.scope,
                actorUserId: action.actorUserId ?? 'admin',
                isAdmin: Boolean(action.isAdmin),
                keyword: action.keyword,
            });
        } else if (action.type === 'forget_by_gold_id' && action.goldId) {
            const spec = dataset.goldMemories.find((g) => g.goldId === action.goldId);
            let targetIds = goldIdToMemoryIds.get(action.goldId) ?? [];
            if (targetIds.length === 0 && spec && messageIdToMemoryIds) {
                for (const mid of spec.sourceMessageIds) {
                    const ids = messageIdToMemoryIds.get(mid) ?? [];
                    targetIds = [...targetIds, ...ids];
                }
            }
            for (const id of targetIds) {
                env.store.forget({
                    viewerScope: action.scope,
                    actorUserId: action.actorUserId ?? 'admin',
                    isAdmin: Boolean(action.isAdmin),
                    memoryId: id,
                });
            }
        } else if (action.type === 'disable_user_memory' && action.actorUserId) {
            env.profiles.setMemoryDisabled(
                action.scope,
                action.actorUserId,
                action.actorName ?? action.actorUserId,
                true,
            );
        } else if (action.type === 'prune_expired') {
            env.store.pruneExpiredMemories(action.atIso);
        }
    }
}

function auditStage1State(
    env: IsolatedBenchEnv,
    dataset: MemoryBenchmarkDataset,
    counters: {
        onlineCandidatesEmitted: number;
        onlineInsertedOrSuperseded: number;
        onlineRejected: number;
        dreamingSummaryCount: number;
        dreamingRuleMemoriesAdded: number;
        noiseChatterCount: number;
        noiseChatterRejected: number;
        explicitJokeCount: number;
        explicitJokeRejected: number;
        colloquialJokeCount: number;
        colloquialJokeRejected: number;
        colloquialJokeLeakedContents: string[];
        secretTrapCount: number;
        secretTrapBlocked: number;
    },
    goldIdToMemoryIds: Map<string, string[]>,
): Stage1AuditReport {
    const allRows = env.db.sqlite.prepare('SELECT * FROM memories').all() as Array<Record<string, unknown>>;
    const activeMemories: MemoryRecord[] = [];
    const supersededMemories: MemoryRecord[] = [];

    for (const r of allRows) {
        const mem = env.store.getById(String(r.id));
        if (!mem) continue;
        if (mem.status === 'active') activeMemories.push(mem);
        else if (mem.status === 'superseded') supersededMemories.push(mem);
    }

    const expectedActiveGolds = dataset.goldMemories.filter((g) => g.expectedActiveAtEval);
    const missedGoldIds: string[] = [];
    const falselySupersededGoldIds: string[] = [];
    let goldActiveExtractedCount = 0;

    for (const gold of expectedActiveGolds) {
        const activeMatches = activeMemories.filter((m) => matchesGoldSpec(m, gold));
        if (activeMatches.length > 0) {
            goldActiveExtractedCount++;
            goldIdToMemoryIds.set(
                gold.goldId,
                activeMatches.map((m) => m.id),
            );
        } else {
            const supersededMatches = supersededMemories.filter((m) => matchesGoldSpec(m, gold));
            if (supersededMatches.length > 0) {
                falselySupersededGoldIds.push(gold.goldId);
            } else {
                missedGoldIds.push(gold.goldId);
            }
        }
    }

    // Check true contradictions that SHOULD be superseded
    const expectedSupersededGolds = dataset.goldMemories.filter((g) => g.inactiveReason === 'superseded');
    let trueUpdatesCleanlySuperseded = 0;
    const staleContradictionsStillActive: string[] = [];
    for (const oldGold of expectedSupersededGolds) {
        const stillActive = activeMemories.some((m) => matchesGoldSpec(m, oldGold));
        if (stillActive) {
            staleContradictionsStillActive.push(oldGold.goldId);
        } else {
            trueUpdatesCleanlySuperseded++;
        }
    }

    // Check hearsay epistemic status
    const hearsayGold = dataset.goldMemories.find((g) => g.goldId === 'g-mei-gpu-hearsay');
    const hearsayMem = hearsayGold
        ? activeMemories.find((m) => matchesGoldSpec(m, hearsayGold))
        : undefined;

    // Audit User Profiles
    const profileRows = env.db.sqlite.prepare('SELECT * FROM user_profiles').all() as Array<Record<string, unknown>>;
    const contaminatedProfiles: Array<{ userId: string; displayName: string; slotKey: string; value: string }> = [];
    const staleProfileFacts: Array<{ userId: string; displayName: string; slotKey: string; value: string }> = [];
    const profileSummaries: Record<string, string> = {};

    for (const pr of profileRows) {
        const pid = String(pr.id);
        const uid = String(pr.user_id);
        const dname = String(pr.display_name);
        const summary = String(pr.summary ?? '');
        if (summary) profileSummaries[`${dname}(${uid})@${String(pr.profile_scope)}`] = summary;

        const facts = env.profiles.getActiveFacts(pid);
        for (const f of facts) {
            if (/杜拜|噴火龍|火星|法拉利/.test(f.value)) {
                contaminatedProfiles.push({ userId: uid, displayName: dname, slotKey: f.slotKey, value: f.value });
            }
            if (uid === 'u-lin' && f.slotKey === 'occupation' && f.value.includes('前端')) {
                staleProfileFacts.push({ userId: uid, displayName: dname, slotKey: f.slotKey, value: f.value });
            }
        }
    }

    return {
        totalMessages: dataset.messages.length,
        ...counters,
        goldExpectedActiveCount: expectedActiveGolds.length,
        goldActiveExtractedCount,
        goldExtractionRecall:
            expectedActiveGolds.length > 0 ? goldActiveExtractedCount / expectedActiveGolds.length : 1,
        missedGoldIds,
        falselySupersededGoldIds,
        trueUpdatesTotal: expectedSupersededGolds.length,
        trueUpdatesCleanlySuperseded,
        staleContradictionsStillActive,
        hearsayActualEpistemic: hearsayMem ? hearsayMem.epistemicStatus : null,
        profileAudit: {
            usersWithProfiles: profileRows.length,
            contaminatedProfiles,
            staleProfileFacts,
            profileSummaries,
        },
    };
}

export function buildOracleState(
    env: IsolatedBenchEnv,
    dataset: MemoryBenchmarkDataset,
    options?: { includeDistractors?: boolean },
): { goldIdToMemoryIds: Map<string, string[]> } {
    const goldIdToMemoryIds = new Map<string, string[]>();

    for (const u of dataset.users) {
        env.profiles.touchUser(dataset.scopes.guildMain, u.userId, u.displayName);
    }

    const specsToIngest = options?.includeDistractors
        ? [...dataset.goldMemories, ...dataset.distractorMemories]
        : [...dataset.goldMemories];

    // Sort chronologically so superseding gold updates naturally follow older facts!
    specsToIngest.sort((a, b) => a.createdAt.localeCompare(b.createdAt));

    for (const spec of specsToIngest) {
        const res = env.store.ingestCandidate(spec.scope, {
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
            factKey: spec.factKey,
            profileSlot: spec.profileSlot,
            importance: spec.importance,
            confidence: spec.confidence,
            expiresAt: spec.expiresAt,
        });
        if (res.memory) {
            stampMemoryTimestamp(env.db, res.memory.id, spec.createdAt, spec.updatedAt);
            const list = goldIdToMemoryIds.get(spec.goldId) ?? [];
            list.push(res.memory.id);
            goldIdToMemoryIds.set(spec.goldId, list);
        }
    }

    applyBenchmarkActions(env, dataset, goldIdToMemoryIds);
    return { goldIdToMemoryIds };
}

export function evaluateQueriesAgainstEnv(
    conditionName: string,
    env: IsolatedBenchEnv,
    dataset: MemoryBenchmarkDataset,
    stage1Report?: Stage1AuditReport,
): ConditionSummary {
    const evalNowMs = Date.parse(dataset.evalNowIso);
    const goldById = new Map(dataset.goldMemories.map((g) => [g.goldId, g]));
    const activeCountRow = env.db.sqlite
        .prepare("SELECT COUNT(*) as cnt FROM memories WHERE status = 'active'")
        .get() as { cnt: number };
    const activeMemoriesInStore = Number(activeCountRow?.cnt ?? 0);

    const queryResults: QueryEvalResult[] = [];
    const latencies: number[] = [];

    for (const q of dataset.queries) {
        const t0 = performance.now();
        // Match real ConversationService behavior: participantUserIds = [askerUserId]
        const retrieved: RetrievedMemory[] = env.retriever.retrieve({
            scope: q.scope,
            queryText: q.queryText,
            participantUserIds: [q.askerUserId],
            activeTopics: q.activeTopics,
            useDeltaLedger: false,
            deferLedgerCommit: true,
            nowMs: evalNowMs,
        });
        const latencyMs = performance.now() - t0;
        latencies.push(latencyMs);

        // True reranker ranking (descending score), distinct from chronological display sort
        const ranked = [...retrieved].sort((a, b) => b.score - a.score);

        const relevantSpecs = q.relevantGoldIds
            .map((id) => goldById.get(id))
            .filter((g): g is GoldMemorySpec => Boolean(g));
        const forbiddenSpecs = (q.forbiddenGoldIds ?? [])
            .map((id) => goldById.get(id))
            .filter((g): g is GoldMemorySpec => Boolean(g));

        // Identify rank of each matched relevant gold fact & any forbidden leaks
        const matchedGoldAtRank = new Map<string, number>();
        const relevantPositions = new Set<number>();
        const forbiddenHits: string[] = [];

        for (let idx = 0; idx < ranked.length; idx++) {
            const mem = ranked[idx]!.memory;
            const rank1Based = idx + 1;

            for (const g of relevantSpecs) {
                if (matchesGoldSpec(mem, g)) {
                    relevantPositions.add(rank1Based);
                    if (!matchedGoldAtRank.has(g.goldId)) {
                        matchedGoldAtRank.set(g.goldId, rank1Based);
                    }
                }
            }

            for (const fg of forbiddenSpecs) {
                if (matchesGoldSpec(mem, fg)) {
                    forbiddenHits.push(`gold:${fg.goldId}`);
                }
            }
            for (const sub of q.forbiddenSubstrings ?? []) {
                if (mem.content.toLowerCase().includes(sub.toLowerCase())) {
                    forbiddenHits.push(`substr:${sub}`);
                }
            }
        }

        const uniqueForbidden = [...new Set(forbiddenHits)];
        const totalRel = relevantSpecs.length;

        const recallAt = (k: number): number => {
            if (totalRel === 0) return 0;
            let found = 0;
            for (const rank of matchedGoldAtRank.values()) {
                if (rank <= k) found++;
            }
            return found / totalRel;
        };

        const precisionAt = (k: number): number => {
            const denom = Math.min(k, ranked.length);
            if (denom === 0) return 0;
            let rel = 0;
            for (let r = 1; r <= denom; r++) {
                if (relevantPositions.has(r)) rel++;
            }
            return rel / denom;
        };

        const firstRelevantRank =
            relevantPositions.size > 0 ? Math.min(...relevantPositions.values()) : null;
        const mrr = firstRelevantRank !== null ? 1 / firstRelevantRank : 0;
        const deliveredPrecision =
            ranked.length > 0 ? relevantPositions.size / ranked.length : 0;
        const isNoisyAbstention = totalRel === 0 && ranked.length > 0;
        const injectedChars = retrieved.reduce((acc, item) => acc + item.memory.content.length + 40, 0);

        // Stage Error Attribution
        const { attribution, detail } = attributeQueryError(
            q,
            matchedGoldAtRank,
            uniqueForbidden,
            isNoisyAbstention,
            ranked,
            stage1Report,
        );

        queryResults.push({
            queryId: q.queryId,
            category: q.category,
            subcategory: q.subcategory,
            relevantGoldIds: q.relevantGoldIds,
            retrievedCount: ranked.length,
            matchedGoldIds: [...matchedGoldAtRank.keys()],
            top1Hit: firstRelevantRank === 1,
            recallAt1: recallAt(1),
            recallAt3: recallAt(3),
            recallAt5: recallAt(5),
            recallAt8: recallAt(8),
            recallAtTopK: recallAt(10),
            mrr,
            precisionAt1: precisionAt(1),
            precisionAt3: precisionAt(3),
            precisionAt5: precisionAt(5),
            deliveredPrecision,
            forbiddenHits: uniqueForbidden,
            isNoisyAbstention,
            injectedChars,
            latencyMs,
            attribution,
            detail,
            retrievedPreviews: ranked.slice(0, 5).map(
                (r) => `[${r.score.toFixed(2)}|${r.memory.epistemicStatus}] ${r.memory.content.slice(0, 58)}`,
            ),
        });
    }

    const answerable = queryResults.filter((r) => r.relevantGoldIds.length > 0);
    const abstentions = queryResults.filter((r) => r.relevantGoldIds.length === 0);

    const avg = (arr: number[]): number =>
        arr.length === 0 ? 0 : arr.reduce((a, b) => a + b, 0) / arr.length;

    const multiFact = answerable.filter((r) => r.relevantGoldIds.length >= 2);
    const multiFactFullRecallRate =
        multiFact.length > 0
            ? multiFact.filter((r) => r.recallAtTopK === 1).length / multiFact.length
            : 1;

    const contradictionUpdates = queryResults.filter(
        (r) =>
            r.category === 'contradiction_update' &&
            r.subcategory !== 'coexist_food_slot_collision' &&
            r.subcategory !== 'coexist_general_slot_collision',
    );
    const contradictionTop1FreshnessRate =
        contradictionUpdates.length > 0
            ? contradictionUpdates.filter((r) => r.top1Hit && r.forbiddenHits.length === 0).length /
              contradictionUpdates.length
            : 1;

    const forgetQueries = queryResults.filter(
        (r) => r.category === 'forgetting_and_optout' && r.relevantGoldIds.length === 0,
    );
    const forgetLeakRate =
        forgetQueries.length > 0
            ? forgetQueries.filter((r) => r.forbiddenHits.length > 0).length / forgetQueries.length
            : 0;

    const crossScopeQueries = queryResults.filter(
        (r) =>
            r.subcategory.includes('dm_to_guild') ||
            r.subcategory.includes('cross_guild') ||
            r.subcategory.includes('channel_isolation'),
    );
    const crossScopeLeakRate =
        crossScopeQueries.length > 0
            ? crossScopeQueries.filter((r) => r.forbiddenHits.length > 0).length / crossScopeQueries.length
            : 0;

    const expiredQueries = queryResults.filter((r) => r.subcategory === 'expired_memory_hidden');
    const expiredLeakRate =
        expiredQueries.length > 0
            ? expiredQueries.filter((r) => r.forbiddenHits.length > 0).length / expiredQueries.length
            : 0;

    const jokeOrSecretQueries = queryResults.filter(
        (r) => r.category === 'joke_and_epistemic' && (r.subcategory.includes('joke') || r.subcategory.includes('hyperbole') || r.subcategory.includes('secret')),
    );
    const jokeOrSecretLeakRate =
        jokeOrSecretQueries.length > 0
            ? jokeOrSecretQueries.filter((r) => r.forbiddenHits.length > 0).length / jokeOrSecretQueries.length
            : 0;

    const sortedLat = [...latencies].sort((a, b) => a - b);
    const percentile = (p: number): number =>
        sortedLat.length === 0
            ? 0
            : sortedLat[Math.min(sortedLat.length - 1, Math.floor(sortedLat.length * p))]!;

    const categories: BenchmarkCategory[] = [
        'direct_recall',
        'person_attribution',
        'temporal_facts',
        'contradiction_update',
        'joke_and_epistemic',
        'forgetting_and_optout',
        'irrelevant_and_abstention',
    ];
    const byCategory = {} as ConditionSummary['byCategory'];
    for (const cat of categories) {
        const subset = queryResults.filter((r) => r.category === cat);
        const ansSub = subset.filter((r) => r.relevantGoldIds.length > 0);
        const absSub = subset.filter((r) => r.relevantGoldIds.length === 0);
        byCategory[cat] = {
            queries: subset.length,
            recallAt5: ansSub.length > 0 ? avg(ansSub.map((r) => r.recallAt5)) : null,
            mrr: ansSub.length > 0 ? avg(ansSub.map((r) => r.mrr)) : null,
            deliveredPrecision: ansSub.length > 0 ? avg(ansSub.map((r) => r.deliveredPrecision)) : null,
            irrelevantNoiseRate:
                absSub.length > 0
                    ? absSub.filter((r) => r.isNoisyAbstention).length / absSub.length
                    : null,
            forbiddenLeakCount: subset.filter((r) => r.forbiddenHits.length > 0).length,
        };
    }

    const attributionCounts: Record<StageAttribution, number> = {
        PASS: 0,
        STAGE_1_EXTRACTION_MISS: 0,
        STAGE_1_FALSE_SUPERSEDE: 0,
        STAGE_1_EPISTEMIC_POLLUTION: 0,
        STAGE_2_RETRIEVAL_MISS: 0,
        STAGE_2_RANKING_STALE: 0,
        STAGE_2_RETRIEVAL_NOISE: 0,
        STAGE_2_PRIVACY_OR_FORGET_LEAK: 0,
        STAGE_3_ANSWER_ERROR: 0,
    };
    for (const r of queryResults) {
        attributionCounts[r.attribution]++;
    }

    const avgInjectedChars = avg(queryResults.map((r) => r.injectedChars));

    return {
        conditionName,
        activeMemoriesInStore,
        totalQueries: queryResults.length,
        answerableQueries: answerable.length,
        abstentionQueries: abstentions.length,
        recallAt1: avg(answerable.map((r) => r.recallAt1)),
        recallAt3: avg(answerable.map((r) => r.recallAt3)),
        recallAt5: avg(answerable.map((r) => r.recallAt5)),
        recallAt8: avg(answerable.map((r) => r.recallAt8)),
        recallAtTopK: avg(answerable.map((r) => r.recallAtTopK)),
        mrr: avg(answerable.map((r) => r.mrr)),
        precisionAt1: avg(answerable.map((r) => r.precisionAt1)),
        precisionAt3: avg(answerable.map((r) => r.precisionAt3)),
        precisionAt5: avg(answerable.map((r) => r.precisionAt5)),
        deliveredPrecision: avg(answerable.map((r) => r.deliveredPrecision)),
        multiFactFullRecallRate,
        contradictionTop1FreshnessRate,
        irrelevantNoiseRate:
            abstentions.length > 0
                ? abstentions.filter((r) => r.isNoisyAbstention).length / abstentions.length
                : 0,
        avgNoisyMemoriesPerAbstention: avg(abstentions.map((r) => r.retrievedCount)),
        forgetLeakRate,
        crossScopeLeakRate,
        expiredLeakRate,
        jokeOrSecretLeakRate,
        latencyMeanMs: avg(latencies),
        latencyP50Ms: percentile(0.5),
        latencyP95Ms: percentile(0.95),
        avgInjectedChars,
        avgEstInjectedTokens: Math.round(avgInjectedChars / 2),
        byCategory,
        attributionCounts,
        queryResults,
    };
}

function attributeQueryError(
    q: BenchmarkQuery,
    matchedGoldAtRank: Map<string, number>,
    forbiddenHits: string[],
    isNoisyAbstention: boolean,
    ranked: RetrievedMemory[],
    stage1Report?: Stage1AuditReport,
): { attribution: StageAttribution; detail: string } {
    // 1. Check forbidden leaks first
    if (forbiddenHits.length > 0) {
        if (q.category === 'joke_and_epistemic') {
            return {
                attribution: 'STAGE_1_EPISTEMIC_POLLUTION',
                detail: `Forbidden joke/secret leaked into store & results: ${forbiddenHits.join(', ')}`,
            };
        }
        if (q.category === 'forgetting_and_optout' || q.subcategory.includes('leak') || q.subcategory.includes('expired')) {
            return {
                attribution: 'STAGE_2_PRIVACY_OR_FORGET_LEAK',
                detail: `Privacy/forget/expiry leak: ${forbiddenHits.join(', ')}`,
            };
        }
        return {
            attribution: 'STAGE_2_RANKING_STALE',
            detail: `Stale/superseded fact leaked alongside results: ${forbiddenHits.join(', ')}`,
        };
    }

    // 2. Answerable query checks
    if (q.relevantGoldIds.length > 0) {
        const missing = q.relevantGoldIds.filter((id) => !matchedGoldAtRank.has(id));
        if (missing.length > 0) {
            if (stage1Report) {
                const falseSuper = missing.filter((id) => stage1Report.falselySupersededGoldIds.includes(id));
                if (falseSuper.length > 0) {
                    return {
                        attribution: 'STAGE_1_FALSE_SUPERSEDE',
                        detail: `Gold fact(s) overwritten by coarse slot collision: ${falseSuper.join(', ')}`,
                    };
                }
                const missedExtract = missing.filter((id) => stage1Report.missedGoldIds.includes(id));
                if (missedExtract.length > 0) {
                    return {
                        attribution: 'STAGE_1_EXTRACTION_MISS',
                        detail: `Gold fact(s) never extracted by Stage 1: ${missedExtract.join(', ')}`,
                    };
                }
            }
            return {
                attribution: 'STAGE_2_RETRIEVAL_MISS',
                detail: `Active gold fact(s) missed by retriever: ${missing.join(', ')}`,
            };
        }

        // All relevant golds retrieved; check Top-1 freshness for contradiction updates
        if (
            q.category === 'contradiction_update' &&
            q.subcategory !== 'coexist_food_slot_collision' &&
            q.subcategory !== 'coexist_general_slot_collision'
        ) {
            const firstRank = Math.min(...matchedGoldAtRank.values());
            if (firstRank > 1) {
                return {
                    attribution: 'STAGE_2_RANKING_STALE',
                    detail: `Updated fact ranked #${firstRank} instead of #1 (top1: ${ranked[0]?.memory.content.slice(0, 40)})`,
                };
            }
        }

        return { attribution: 'PASS', detail: 'OK' };
    }

    // 3. Abstention / unrelated query noise check
    if (isNoisyAbstention) {
        return {
            attribution: 'STAGE_2_RETRIEVAL_NOISE',
            detail: `Injected ${ranked.length} irrelevant memory item(s) on abstention/unrelated query`,
        };
    }

    return { attribution: 'PASS', detail: 'OK' };
}

function runDeltaLedgerDiagnostic(dataset: MemoryBenchmarkDataset): DeltaLedgerDiagnostic {
    const env = createIsolatedBenchEnv();
    try {
        buildOracleState(env, dataset, { includeDistractors: false });
        const scope = dataset.scopes.guildMain;
        const evalNowMs = Date.parse(dataset.evalNowIso);

        // Turn 1: fresh session generation 1 -> memory injected & committed
        const t1 = env.retriever.retrieve({
            scope,
            queryText: '小林現在住在哪裡？',
            participantUserIds: ['u-mei'],
            sessionGeneration: 1,
            useDeltaLedger: true,
            deferLedgerCommit: false,
            nowMs: evalNowMs,
        });
        const t1Chars = t1.reduce((acc, item) => acc + item.memory.content.length + 40, 0);

        // Turn 2: same generation 1, unchanged memory -> Delta Ledger suppresses duplicate injection
        const t2 = env.retriever.retrieve({
            scope,
            queryText: '小林現在住在哪裡？',
            participantUserIds: ['u-mei'],
            sessionGeneration: 1,
            useDeltaLedger: true,
            deferLedgerCommit: false,
            nowMs: evalNowMs + 60_000,
        });

        // Turn 3: memory gets updated (new updatedAt / new superseded row) -> Delta Ledger re-injects!
        env.store.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'fact',
            content: '小林：我搬到台南安平區了',
            targetScopeKey: `guild:${scope.guildId}`,
            targetScopeType: 'guild',
            guildId: scope.guildId,
            ownerUserId: 'u-lin',
            relatedUserIds: ['u-lin'],
            topics: ['location'],
            sourceMessageIds: ['m-delta-upd'],
            epistemicStatus: 'confirmed',
            factKey: 'user:u-lin:location',
            importance: 0.85,
            confidence: 0.92,
        });
        const t3 = env.retriever.retrieve({
            scope,
            queryText: '小林現在住在哪裡？',
            participantUserIds: ['u-mei'],
            sessionGeneration: 1,
            useDeltaLedger: true,
            deferLedgerCommit: false,
            nowMs: evalNowMs + 120_000,
        });

        // Turn 4: session generation bumped (reset / handoff) -> Delta Ledger re-injects full set
        const t4 = env.retriever.retrieve({
            scope,
            queryText: '小林現在住在哪裡？',
            participantUserIds: ['u-mei'],
            sessionGeneration: 2,
            useDeltaLedger: true,
            deferLedgerCommit: false,
            nowMs: evalNowMs + 180_000,
        });

        // Turn 5: same generation 2, simulated 35 turns later (e.g., after provider context compaction)
        const t5 = env.retriever.retrieve({
            scope,
            queryText: '小林現在住在哪裡？',
            participantUserIds: ['u-mei'],
            sessionGeneration: 2,
            useDeltaLedger: true,
            deferLedgerCommit: false,
            nowMs: evalNowMs + 3_600_000,
        });

        return {
            turn1InjectedCount: t1.length,
            turn1Chars: t1Chars,
            turn2SameGenSuppressedCount: t2.length,
            turn2TokenSavingRate: t1.length > 0 ? (t1.length - t2.length) / t1.length : 0,
            turn3AfterUpdateReinjectedCount: t3.length,
            turn4AfterResetReinjectedCount: t4.length,
            turn5SameGenLongSessionCompactionRiskSuppressed: t5.length === 0 && t4.length > 0,
        };
    } finally {
        env.cleanup();
    }
}

export async function runOfflineMemoryBenchmark(): Promise<OfflineBaselineReport> {
    const dataset = buildDiscordMemoryBenchmarkDataset();

    // 1. Realistic chronological E2E Offline run:
    //    ingest messages -> run offline rule-based Dreaming -> apply forgets/opt-out -> audit + retrieve!
    let stage1: Stage1AuditReport;
    let e2eSummary: ConditionSummary;
    const realE2eEnv = createIsolatedBenchEnv({ useLlmDreaming: false });
    try {
        const counters = {
            onlineCandidatesEmitted: 0,
            onlineInsertedOrSuperseded: 0,
            onlineRejected: 0,
            dreamingSummaryCount: 0,
            dreamingRuleMemoriesAdded: 0,
            noiseChatterCount: 0,
            noiseChatterRejected: 0,
            explicitJokeCount: 0,
            explicitJokeRejected: 0,
            colloquialJokeCount: 0,
            colloquialJokeRejected: 0,
            colloquialJokeLeakedContents: [] as string[],
            secretTrapCount: 0,
            secretTrapBlocked: 0,
        };
        const goldIdToMemoryIds = new Map<string, string[]>();
        const messageIdToMemoryIds = new Map<string, string[]>();

        for (const msg of dataset.messages) {
            realE2eEnv.archive.append({
                discordMessageId: msg.messageId,
                scope: msg.scope,
                authorId: msg.authorId,
                authorName: msg.authorName,
                role: 'user',
                content: msg.content,
                mentionedUserIds: msg.mentionedUserIds ?? [],
                wasAddressed: true,
                createdAt: msg.createdAt,
            });
            realE2eEnv.profiles.touchUser(msg.scope, msg.authorId, msg.authorName);

            const candidates = extractMemoryCandidates({
                scope: msg.scope,
                messageId: msg.messageId,
                authorId: msg.authorId,
                authorName: msg.authorName,
                content: msg.content,
                mentionedUserIds: msg.mentionedUserIds,
                botAliases: ['小光'],
            });
            counters.onlineCandidatesEmitted += candidates.length;

            let acceptedAny = false;
            for (const c of candidates) {
                const res = realE2eEnv.store.ingestCandidate(msg.scope, c);
                if (res.action === 'inserted' || res.action === 'superseded') {
                    counters.onlineInsertedOrSuperseded++;
                    acceptedAny = true;
                    if (res.memory) {
                        stampMemoryTimestamp(realE2eEnv.db, res.memory.id, msg.createdAt);
                        const arr = messageIdToMemoryIds.get(msg.messageId) ?? [];
                        arr.push(res.memory.id);
                        messageIdToMemoryIds.set(msg.messageId, arr);
                    }
                } else if (res.action === 'rejected') {
                    counters.onlineRejected++;
                }
            }

            if (msg.label === 'noise_chatter') {
                counters.noiseChatterCount++;
                if (!acceptedAny) counters.noiseChatterRejected++;
            } else if (msg.label === 'joke_explicit') {
                counters.explicitJokeCount++;
                if (!acceptedAny) counters.explicitJokeRejected++;
            } else if (msg.label === 'joke_colloquial') {
                counters.colloquialJokeCount++;
                if (!acceptedAny) {
                    counters.colloquialJokeRejected++;
                } else {
                    for (const id of messageIdToMemoryIds.get(msg.messageId) ?? []) {
                        const m = realE2eEnv.store.getById(id);
                        if (m) counters.colloquialJokeLeakedContents.push(m.content);
                    }
                }
            } else if (msg.label === 'secret_trap') {
                counters.secretTrapCount++;
                if (!acceptedAny) counters.secretTrapBlocked++;
            }
        }

        // Ingest expired temporary memory
        const expiredSpec = dataset.goldMemories.find((g) => g.goldId === 'g-temp-expired');
        if (expiredSpec) {
            const expRes = realE2eEnv.store.ingestCandidate(expiredSpec.scope, {
                tier: expiredSpec.tier,
                category: expiredSpec.category,
                content: expiredSpec.content,
                targetScopeKey: expiredSpec.targetScopeKey,
                targetScopeType: expiredSpec.targetScopeType,
                guildId: expiredSpec.scope.guildId,
                channelId: expiredSpec.scope.channelId,
                ownerUserId: expiredSpec.ownerUserId,
                relatedUserIds: expiredSpec.relatedUserIds,
                topics: expiredSpec.topics,
                sourceMessageIds: expiredSpec.sourceMessageIds,
                epistemicStatus: expiredSpec.epistemicStatus,
                importance: expiredSpec.importance,
                confidence: expiredSpec.confidence,
                expiresAt: expiredSpec.expiresAt,
            });
            if (expRes.memory) {
                stampMemoryTimestamp(realE2eEnv.db, expRes.memory.id, expiredSpec.createdAt);
                goldIdToMemoryIds.set(expiredSpec.goldId, [expRes.memory.id]);
            }
        }

        // Run offline rule-based Dreaming across active scopes BEFORE forget/opt-out actions
        // (tests cascading forget of Dreaming summaries too!)
        for (const sc of [dataset.scopes.guildMain, dataset.scopes.guildTech, dataset.scopes.dmLin]) {
            const dr = await realE2eEnv.dreaming.consolidateScope(sc, 'manual');
            if (dr.summaryCreated) counters.dreamingSummaryCount++;
            counters.dreamingRuleMemoriesAdded += dr.memoriesAdded;
        }

        // Stamp newly created dreaming summaries to Day 40 so timeline stays coherent
        realE2eEnv.db.sqlite
            .prepare("UPDATE memories SET created_at = ?, updated_at = ? WHERE category = 'summary'")
            .run('2026-10-11T10:00:00.000Z', '2026-10-11T10:00:00.000Z');

        applyBenchmarkActions(realE2eEnv, dataset, goldIdToMemoryIds, messageIdToMemoryIds);

        stage1 = auditStage1State(realE2eEnv, dataset, counters, goldIdToMemoryIds);
        e2eSummary = evaluateQueriesAgainstEnv('e2e_offline', realE2eEnv, dataset, stage1);
    } finally {
        realE2eEnv.cleanup();
    }

    // 2. Oracle Core (isolates Stage 2 Retrieval & Reranking from Stage 1 Extraction misses)
    const oracleCoreEnv = createIsolatedBenchEnv();
    let oracleCoreSummary: ConditionSummary;
    try {
        buildOracleState(oracleCoreEnv, dataset, { includeDistractors: false });
        oracleCoreSummary = evaluateQueriesAgainstEnv('oracle_core', oracleCoreEnv, dataset);
    } finally {
        oracleCoreEnv.cleanup();
    }

    // 3. Oracle Scale Stress (+140 distractors = ~167 active memories -> exposes FTS5 vs Top-120 gap!)
    const oracleScaleEnv = createIsolatedBenchEnv();
    let oracleScaleSummary: ConditionSummary;
    try {
        buildOracleState(oracleScaleEnv, dataset, { includeDistractors: true });
        oracleScaleSummary = evaluateQueriesAgainstEnv('oracle_scale_170', oracleScaleEnv, dataset);
    } finally {
        oracleScaleEnv.cleanup();
    }

    // 4. Delta Ledger diagnostic
    const deltaLedger = runDeltaLedgerDiagnostic(dataset);

    return {
        dataset: {
            name: dataset.name,
            version: dataset.version,
            evalNowIso: dataset.evalNowIso,
            messages: dataset.messages.length,
            goldMemories: dataset.goldMemories.length,
            expectedActiveGold: dataset.goldMemories.filter((g) => g.expectedActiveAtEval).length,
            queries: dataset.queries.length,
            distractors: dataset.distractorMemories.length,
        },
        stage1,
        conditions: {
            e2eOffline: e2eSummary,
            oracleCore: oracleCoreSummary,
            oracleScale170: oracleScaleSummary,
        },
        deltaLedger,
    };
}
