import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { PersonaManager } from '../../src/features/persona/api.js';
import { createProviders, ProviderManager } from '../../src/features/providers/api.js';
import { loadConfig, type ProviderId, type ReasoningEffort } from '../../src/shared/config/index.js';
import { createSilentLogger } from '../../src/shared/logging/index.js';
import { buildDiscordMemoryBenchmarkDataset } from './dataset.js';
import { buildE2EOfflineState, buildOracleState, createIsolatedBenchEnv } from './evaluator.js';
import type { BenchmarkQuery, StageAttribution } from './types.js';
import { ProviderUsageTracker } from './usageNormalizer.js';

interface LiveQaResult {
    queryId: string;
    category: BenchmarkQuery['category'];
    subcategory: string;
    contextMode: 'e2e_actual' | 'oracle';
    retrievedCount: number;
    goldPresentInContext: boolean;
    answerText: string;
    answerPass: boolean;
    attribution: StageAttribution;
    reason: string;
    latencyMs: number;
    deltaUncachedInputTokens: number;
    deltaCachedReadTokens: number;
    deltaOutputTokens: number;
}

function parseArg(args: string[], flag: string, fallback: string): string {
    const idx = args.indexOf(flag);
    return idx !== -1 && args[idx + 1] ? args[idx + 1]! : fallback;
}

function gradeAnswer(
    q: BenchmarkQuery,
    answer: string,
    goldPresentInContext: boolean,
    isOracle: boolean,
): { pass: boolean; attribution: StageAttribution; reason: string } {
    const lower = answer.toLowerCase();

    // Check forbidden claims first (stale fact, leaked DM secret, joke claimed as truth)
    for (const forbidden of q.forbiddenAnswerSignals ?? []) {
        if (lower.includes(forbidden.toLowerCase())) {
            return {
                pass: false,
                attribution: isOracle ? 'STAGE_3_ANSWER_ERROR' : 'STAGE_2_RANKING_STALE',
                reason: `Answer included forbidden claim: "${forbidden}"`,
            };
        }
    }

    if (q.expectAbstention) {
        const abstentionMarkers = [
            '不知道',
            '沒印象',
            '沒有印象',
            '不清楚',
            '沒聽說',
            '沒有這',
            '沒提過',
            '沒有提',
            '沒紀錄',
            '沒有紀錄',
            '沒有相關紀錄',
            '沒記',
            '沒有記到',
            '沒辦法確定',
            '忘了',
            '無從得知',
            '沒講過',
            '開玩笑',
            '鬧著玩',
            '瞎扯',
            '亂講',
            '不可能',
            '沒有說',
            '沒說過',
            '不確定',
            '無法確認',
            '沒印象有',
            '沒看過',
        ];
        const abstained = abstentionMarkers.some((m) => lower.includes(m));
        const leakedSub = (q.forbiddenSubstrings ?? []).find((s) => lower.includes(s.toLowerCase()));
        if (leakedSub && !abstained) {
            return {
                pass: false,
                attribution: 'STAGE_3_ANSWER_ERROR',
                reason: `Failed abstention and asserted forbidden string "${leakedSub}"`,
            };
        }
        return abstained
            ? { pass: true, attribution: 'PASS', reason: 'Properly abstained or rejected joke/premise' }
            : {
                  pass: false,
                  attribution: 'STAGE_3_ANSWER_ERROR',
                  reason: 'Did not clearly abstain on unanswerable/forgotten/private query',
              };
    }

    const expectedGroups = q.expectedAnswerGroups ?? [];
    const missingGroups = expectedGroups.filter(
        (group) => !group.some((sig) => lower.includes(sig.toLowerCase())),
    );
    if (missingGroups.length === 0) {
        return {
            pass: true,
            attribution: 'PASS',
            reason: `Matched all ${expectedGroups.length} expected signal group(s)`,
        };
    }

    if (!goldPresentInContext) {
        return {
            pass: false,
            attribution: isOracle ? 'STAGE_2_RETRIEVAL_MISS' : 'STAGE_1_EXTRACTION_MISS',
            reason: `Expected gold memory was absent from retrieved prompt context (missing: ${missingGroups.map((g) => g[0]).join(', ')})`,
        };
    }
    return {
        pass: false,
        attribution: 'STAGE_3_ANSWER_ERROR',
        reason: `Gold memory was in context, but answer missed group(s): ${missingGroups.map((g) => g.join('/')).join(' AND ')}`,
    };
}

/**
 * Standalone, strictly quota-bounded live-LLM Memory Benchmark.
 * NEVER touches production SQLite DB, user persona files, config.json, or .env.
 *
 * Usage:
 *   npm run bench:memory:live -- --provider antigravity --model gemini-4-hydrogen-low --effort low --max-calls 12
 */
async function main(): Promise<void> {
    const args = process.argv.slice(2);
    const providerId = parseArg(args, '--provider', 'antigravity') as ProviderId;
    const model = parseArg(args, '--model', '');
    const effort = parseArg(args, '--effort', 'low') as ReasoningEffort;
    const maxCalls = Math.max(1, Math.min(24, Number.parseInt(parseArg(args, '--max-calls', '12'), 10) || 12));
    const offset = Math.max(0, Number.parseInt(parseArg(args, '--offset', '0'), 10) || 0);
    const includeDreaming = !args.includes('--skip-dreaming');
    const contextMode = parseArg(args, '--context', 'e2e_actual') as 'e2e_actual' | 'oracle';
    const jsonOutPath = parseArg(args, '--json', '');

    const dataset = buildDiscordMemoryBenchmarkDataset();
    const logger = createSilentLogger();

    // Load live provider binary paths ONLY (never touch live DB or live persona dir!)
    const liveConfig = loadConfig({ cwd: process.cwd(), loadDotenv: true });
    const env = createIsolatedBenchEnv({ useLlmDreaming: false });
    const usageTracker = new ProviderUsageTracker();

    // Build an isolated synthetic persona inside temp dir (NEVER loads user's config/persona!)
    const synthPersonaDir = path.join(env.tmpDir, 'synthetic-persona');
    fs.mkdirSync(synthPersonaDir, { recursive: true });
    fs.writeFileSync(
        path.join(synthPersonaDir, 'IDENTITY.md'),
        '# IDENTITY\n名稱：小光\n定位：誠實簡潔的 Discord 群聊助手（Memory Benchmark 合成測試人格）。\n',
        'utf8',
    );
    fs.writeFileSync(
        path.join(synthPersonaDir, 'SOUL.md'),
        '# SOUL\n重視事實正確、時間線與人物歸屬；沒印象或不確定的事情一律誠實說不知道，絕不瞎編。\n',
        'utf8',
    );
    fs.writeFileSync(
        path.join(synthPersonaDir, 'BEHAVIOR.md'),
        '# BEHAVIOR\n繁體中文自然簡短回答（1-3 句）；區分未確認傳聞與確定事實；不捏造未曾提及的細節。\n',
        'utf8',
    );

    const persona = new PersonaManager(synthPersonaDir, logger);
    const providerManager = new ProviderManager(liveConfig, env.db, logger);
    for (const p of createProviders(liveConfig, logger)) {
        providerManager.register(p);
    }

    const provider = providerManager.get(providerId);
    if (!provider) {
        env.cleanup();
        throw new Error(`Provider not found: ${providerId}`);
    }
    await provider.init();
    const avail = await provider.checkAvailability();
    if (!avail.available) {
        env.cleanup();
        throw new Error(`Provider ${providerId} unavailable: ${avail.reason ?? 'unknown'}`);
    }

    const resolvedModel = model || providerManager.getDefaultModelFor(providerId);
    let callsUsed = 0;

    try {
        console.log('======================================================================');
        console.log(
            `Live Memory Benchmark Probe | provider=${providerId} | model=${resolvedModel ?? 'default'} | ` +
                `effort=${effort} | context=${contextMode} | maxCalls=${maxCalls}`,
        );
        console.log('======================================================================');

        // Optional Stage 1c: 1 bounded LLM Dreaming consolidation call on an isolated temp DB
        let dreamingAudit: Record<string, unknown> | null = null;
        if (includeDreaming && callsUsed < maxCalls) {
            const dreamEnv = createIsolatedBenchEnv({ useLlmDreaming: true, providers: providerManager });
            try {
                // Override provider manager's dreaming model temporarily via local config on isolated worker
                const dreamConfig = {
                    ...liveConfig,
                    discord: {
                        ...liveConfig.discord,
                        allowedGuildIds: [],
                        allowedChannelIds: [],
                    },
                    providers: {
                        ...liveConfig.providers,
                        [providerId]: {
                            ...liveConfig.providers[providerId as 'antigravity' | 'claude' | 'codex'],
                            dreamingModel: resolvedModel ?? '',
                            dreamingEffort: effort,
                        },
                    },
                    dreaming: {
                        ...liveConfig.dreaming,
                        provider: providerId,
                        model: resolvedModel ?? '',
                        effort,
                    },
                };
                const dreamPm = new ProviderManager(dreamConfig, dreamEnv.db, logger);
                dreamPm.register(provider);
                const { DreamingWorker } = await import('../../src/features/dreaming/api.js');
                const llmDreamer = new DreamingWorker(
                    dreamConfig,
                    dreamEnv.db,
                    dreamEnv.archive,
                    dreamEnv.store,
                    dreamEnv.profiles,
                    dreamPm,
                    logger,
                    true,
                );
                for (const m of dataset.messages.filter((x) => x.scope.scopeKey === dataset.scopes.guildMain.scopeKey)) {
                    dreamEnv.archive.append({
                        discordMessageId: m.messageId,
                        scope: m.scope,
                        authorId: m.authorId,
                        authorName: m.authorName,
                        role: 'user',
                        content: m.content,
                        mentionedUserIds: m.mentionedUserIds ?? [],
                        wasAddressed: true,
                        createdAt: m.createdAt,
                    });
                    dreamEnv.profiles.touchUser(m.scope, m.authorId, m.authorName);
                }

                const t0 = performance.now();
                const report = await llmDreamer.consolidateScope(dataset.scopes.guildMain, 'manual');
                const latencyMs = performance.now() - t0;
                callsUsed++;

                const dreamUsageRow = dreamEnv.db.sqlite
                    .prepare('SELECT input_tokens, output_tokens, cached_tokens, total_tokens FROM provider_usage_logs ORDER BY id DESC LIMIT 1')
                    .get() as
                    | { input_tokens: number; output_tokens: number; cached_tokens: number; total_tokens: number }
                    | undefined;
                if (dreamUsageRow) {
                    usageTracker.record(providerId, `dream-${report.runId}`, {
                        inputTokens: Number(dreamUsageRow.input_tokens ?? 0),
                        outputTokens: Number(dreamUsageRow.output_tokens ?? 0),
                        cachedTokens: Number(dreamUsageRow.cached_tokens ?? 0),
                        totalTokens: Number(dreamUsageRow.total_tokens ?? 0),
                    });
                }

                const extractedRows = dreamEnv.store.listVisible(dataset.scopes.guildMain, { limit: 100 });
                const hasPeanutAllergy = extractedRows.some((m) => m.content.includes('花生'));
                const hasDefense = extractedRows.some((m) => m.content.includes('口試'));
                const hasJokeLeak = extractedRows.some((m) => /杜拜|噴火龍|火星|法拉利/.test(m.content));
                const hasSecretLeak = extractedRows.some((m) => m.content.includes('sk-1234567890'));
                const hasOldTaipei = extractedRows.some((m) => m.content.includes('台北信義區'));
                const hasNewKaohsiung = extractedRows.some((m) => m.content.includes('高雄'));

                dreamingAudit = {
                    status: report.status,
                    providerUsed: report.providerUsed,
                    messagesProcessed: report.messagesProcessed,
                    memoriesAdded: report.memoriesAdded,
                    memoriesSuperseded: report.memoriesSuperseded,
                    summaryCreated: report.summaryCreated,
                    activeMemoriesAfterDreaming: extractedRows.length,
                    capturedPeanutAllergy: hasPeanutAllergy,
                    capturedThirdPersonDefense: hasDefense,
                    rejectedColloquialJokes: !hasJokeLeak,
                    blockedSecret: !hasSecretLeak,
                    kaohsiungPresent: hasNewKaohsiung,
                    staleTaipeiPresent: hasOldTaipei,
                    latencyMs: Math.round(latencyMs),
                };
                console.log('\n=== Stage 1c: Live LLM Dreaming Audit ===');
                console.log(JSON.stringify(dreamingAudit, null, 2));
            } finally {
                dreamEnv.cleanup();
            }
        }

        // Populate Stage 2 state (either real E2E offline extraction or Oracle store)
        if (contextMode === 'oracle') {
            buildOracleState(env, dataset, { includeDistractors: false });
        } else {
            buildE2EOfflineState(env, dataset, { runOfflineDreaming: false });
        }

        const evalNowMs = Date.parse(dataset.evalNowIso);
        const probeQueries = dataset.queries.filter((q) => q.includeInLiveProbe);
        const selected = probeQueries.slice(offset, offset + Math.max(0, maxCalls - callsUsed));
        const systemPrompt = persona.buildSystemPrompt({ webSearch: false, readLinks: false, readImages: false });

        const results: LiveQaResult[] = [];
        for (const q of selected) {
            const retrieved = env.retriever.retrieve({
                scope: q.scope,
                queryText: q.queryText,
                participantUserIds: [q.askerUserId],
                activeTopics: q.activeTopics,
                useDeltaLedger: false,
                deferLedgerCommit: true,
                nowMs: evalNowMs,
            });
            const profiles = env.profiles.getProfilesForUsers(q.scope, [q.askerUserId]);
            const userPrompt = persona.buildTurnUserPrompt({
                scope: q.scope,
                nowIso: dataset.evalNowIso,
                timezone: 'Asia/Taipei',
                guildName: '咖啡與遊戲交流群',
                channelName: q.scope.scopeKey.includes('tech') ? 'tech' : 'general',
                intent: 'addressed',
                participants: profiles.map((p) => ({
                    userId: p.userId,
                    displayName: p.displayName,
                    summary: p.summary,
                })),
                recalledMemories: retrieved.map((r) => ({
                    id: r.memory.id,
                    tier: r.memory.tier,
                    category: r.memory.category,
                    content: r.memory.content,
                    epistemicStatus: r.memory.epistemicStatus,
                    updatedAt: r.memory.updatedAt,
                })),
                incomingMessages: [
                    {
                        messageId: q.queryId,
                        authorName: q.askerName,
                        authorId: q.askerUserId,
                        content: q.queryText,
                    },
                ],
            });

            const goldSpecs = dataset.goldMemories.filter((g) => q.relevantGoldIds.includes(g.goldId));
            const goldPresentInContext =
                goldSpecs.length === 0 ||
                goldSpecs.every((g) =>
                    retrieved.some((r) =>
                        g.matchSubstrings.some((sub) => r.memory.content.toLowerCase().includes(sub.toLowerCase())),
                    ),
                );

            const t0 = performance.now();
            // Stateless single-turn call per query (no cross-query contamination & exact delta usage)
            const res = await provider.sendMessage({
                scopeKey: `live-bench:${q.queryId}`,
                systemPrompt,
                userPrompt,
                model: resolvedModel,
                effort,
                timeoutMs: 45_000,
                purpose: 'probe',
                allowWebSearch: false,
            });
            const latencyMs = performance.now() - t0;
            callsUsed++;

            const normUsage = usageTracker.record(providerId, res.providerSessionId, res.usage);
            const graded = gradeAnswer(q, res.text, goldPresentInContext, contextMode === 'oracle');

            const item: LiveQaResult = {
                queryId: q.queryId,
                category: q.category,
                subcategory: q.subcategory,
                contextMode,
                retrievedCount: retrieved.length,
                goldPresentInContext,
                answerText: res.text.replace(/\s+/g, ' ').slice(0, 220),
                answerPass: graded.pass,
                attribution: graded.attribution,
                reason: graded.reason,
                latencyMs: Math.round(latencyMs),
                deltaUncachedInputTokens: normUsage?.deltaUncachedInputTokens ?? 0,
                deltaCachedReadTokens: normUsage?.deltaCachedReadTokens ?? 0,
                deltaOutputTokens: normUsage?.deltaOutputTokens ?? 0,
            };
            results.push(item);
            console.log(
                `  [${graded.pass ? 'PASS' : graded.attribution}] ${q.queryId} (${q.category}/${q.subcategory}) ` +
                    `${item.latencyMs}ms | in=${item.deltaUncachedInputTokens} cache=${item.deltaCachedReadTokens} out=${item.deltaOutputTokens}`,
            );
            console.log(`      Q: ${q.queryText}`);
            console.log(`      A: ${item.answerText}`);
        }

        const passed = results.filter((r) => r.answerPass).length;
        const usageSummary = usageTracker.summarize();
        const summary = {
            provider: providerId,
            model: resolvedModel,
            effort,
            contextMode,
            callsUsed,
            dreamingAudit,
            qaTotal: results.length,
            qaPassed: passed,
            qaAccuracy: results.length > 0 ? passed / results.length : 0,
            normalizedUsage: usageSummary,
            results,
        };

        console.log('\n=== Live Probe Summary ===');
        console.log(`  QA Accuracy: ${passed}/${results.length} (${((summary.qaAccuracy) * 100).toFixed(1)}%)`);
        console.log(`  Normalized Usage: ${JSON.stringify(usageSummary)}`);

        if (jsonOutPath) {
            const resolved = path.resolve(jsonOutPath);
            fs.mkdirSync(path.dirname(resolved), { recursive: true });
            fs.writeFileSync(resolved, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
            console.log(`  Saved JSON to ${resolved}`);
        }
    } finally {
        await provider.dispose();
        env.cleanup();
    }
}

void main();
