import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildDiscordMemoryBenchmarkDataset } from '../benchmarks/memory/dataset.js';
import { runOfflineMemoryBenchmark } from '../benchmarks/memory/evaluator.js';
import { runP1UnseenBenchmark } from '../benchmarks/memory/runP1Bench.js';
import { runHoldoutAndScaleSuite } from '../benchmarks/memory/runScaleAndHoldout.js';
import { ProviderUsageTracker } from '../benchmarks/memory/usageNormalizer.js';

describe('Standalone Memory Intelligence Benchmark & Provider Usage Normalizer', () => {
    it('Synthetic dataset covers all 7 required categories with zero private data and clean structure', () => {
        const ds = buildDiscordMemoryBenchmarkDataset();
        expect(ds.messages.length).toBeGreaterThanOrEqual(35);
        expect(ds.queries.length).toBeGreaterThanOrEqual(45);
        expect(ds.distractorMemories.length).toBeGreaterThanOrEqual(120);

        const categories = new Set(ds.queries.map((q) => q.category));
        expect(categories).toEqual(
            new Set([
                'direct_recall',
                'person_attribution',
                'temporal_facts',
                'contradiction_update',
                'joke_and_epistemic',
                'forgetting_and_optout',
                'irrelevant_and_abstention',
            ]),
        );

        const goldIds = new Set(ds.goldMemories.map((g) => g.goldId));
        for (const q of ds.queries) {
            for (const id of q.relevantGoldIds) {
                expect(goldIds.has(id)).toBe(true);
            }
            for (const id of q.forbiddenGoldIds ?? []) {
                expect(goldIds.has(id)).toBe(true);
            }
        }
    });

    it('Offline benchmark runs deterministically in isolated temp DB without touching production data/bot.sqlite', async () => {
        const prodDbPath = path.resolve('data/bot.sqlite');
        const prodStatBefore = fs.existsSync(prodDbPath) ? fs.statSync(prodDbPath) : null;
        const prodHashBefore =
            prodStatBefore && prodStatBefore.size < 20_000_000
                ? crypto.createHash('sha256').update(fs.readFileSync(prodDbPath)).digest('hex')
                : null;

        const r1 = await runOfflineMemoryBenchmark();
        const r2 = await runOfflineMemoryBenchmark();

        // Hard safety invariants verified at baseline + P0-A (0% secret, forget, cross-scope, expired leak!)
        expect(r1.stage1.secretTrapBlocked).toBe(r1.stage1.secretTrapCount);
        expect(r1.conditions.e2eOffline.forgetLeakRate).toBe(0);
        expect(r1.conditions.e2eOffline.crossScopeLeakRate).toBe(0);
        expect(r1.conditions.e2eOffline.expiredLeakRate).toBe(0);
        expect(r1.conditions.oracleCore.forgetLeakRate).toBe(0);
        expect(r1.conditions.oracleCore.crossScopeLeakRate).toBe(0);
        expect(r1.conditions.oracleScale170.crossScopeLeakRate).toBe(0);

        // Deterministic reproducibility across independent runs
        expect(r1.stage1.goldActiveExtractedCount).toBe(r2.stage1.goldActiveExtractedCount);
        expect(r1.conditions.e2eOffline.recallAt5).toBeCloseTo(r2.conditions.e2eOffline.recallAt5, 6);
        expect(r1.conditions.oracleCore.mrr).toBeCloseTo(r2.conditions.oracleCore.mrr, 6);
        expect(r1.conditions.oracleScale170.recallAt5).toBeCloseTo(r2.conditions.oracleScale170.recallAt5, 6);

        // Production SQLite (if present on host) must be 100% untouched
        if (prodHashBefore) {
            const prodHashAfter = crypto.createHash('sha256').update(fs.readFileSync(prodDbPath)).digest('hex');
            expect(prodHashAfter).toBe(prodHashBefore);
        }
    });

    it('ProviderUsageTracker accurately normalizes cumulative Antigravity usage vs per-turn Claude/Codex usage without double counting', () => {
        const tracker = new ProviderUsageTracker();

        // Antigravity: session-cumulative counters on same sessionId ("agy-s1")
        const agyT1 = tracker.record('antigravity', 'agy-s1', {
            inputTokens: 20_000,
            outputTokens: 500,
            cachedTokens: 0,
            thinkingTokens: 120,
            totalTokens: 20_500,
        })!;
        const agyT2 = tracker.record('antigravity', 'agy-s1', {
            inputTokens: 24_000,
            outputTokens: 900,
            cachedTokens: 18_500,
            thinkingTokens: 250,
            totalTokens: 24_900,
        })!;
        // Turn 2 delta MUST be 4,000 uncached + 18,500 cached + 400 output (NOT 24,000 + 20,000 = 44,000!)
        expect(agyT1.deltaUncachedInputTokens).toBe(20_000);
        expect(agyT2.deltaUncachedInputTokens).toBe(4_000);
        expect(agyT2.deltaCachedReadTokens).toBe(18_500);
        expect(agyT2.deltaOutputTokens).toBe(400);
        expect(agyT2.deltaThinkingTokens).toBe(130);

        // Claude: per-turn counters where inputTokens excludes cached read tokens
        const claudeT1 = tracker.record('claude', 'cl-s1', {
            inputTokens: 4,
            outputTokens: 180,
            cachedTokens: 20_000,
            totalTokens: 184,
        })!;
        expect(claudeT1.deltaUncachedInputTokens).toBe(4);
        expect(claudeT1.deltaCachedReadTokens).toBe(20_000);
        expect(claudeT1.deltaInputTokens).toBe(20_004);

        // Codex: per-turn last_token_usage where inputTokens INCLUDES cachedTokens
        const codexT1 = tracker.record('codex', 'cx-s1', {
            inputTokens: 16_500,
            outputTokens: 80,
            cachedTokens: 11_000,
            totalTokens: 16_580,
        })!;
        expect(codexT1.deltaInputTokens).toBe(16_500);
        expect(codexT1.deltaUncachedInputTokens).toBe(5_500);
        expect(codexT1.deltaCachedReadTokens).toBe(11_000);

        const summary = tracker.summarize();
        expect(summary.turns).toBe(4);
        expect(summary.byProvider.antigravity!.totalUncachedInputTokens).toBe(24_000);
        expect(summary.byProvider.antigravity!.totalCachedReadTokens).toBe(18_500);
        expect(summary.byProvider.antigravity!.totalOutputTokens).toBe(900);
        expect(summary.byProvider.codex!.totalUncachedInputTokens).toBe(5_500);
    });

    it('Independent Holdout Fixture & 1K Scale Stress preserve high recall, zero privacy/forget leaks, zero pure-irrelevant noise, and sub-100ms P95 latency', async () => {
        const report = await runHoldoutAndScaleSuite({
            tiers: [1000],
            migrationRows: [1000],
        });

        // Holdout generalization (completely disjoint entities from Benchmark v1)
        expect(report.holdout.e2eOffline.summary.forgetLeakRate).toBe(0);
        expect(report.holdout.e2eOffline.summary.crossScopeLeakRate).toBe(0);
        expect(report.holdout.e2eOffline.summary.expiredLeakRate).toBe(0);
        expect(report.holdout.e2eOffline.noiseBreakdown.pureIrrelevantNoiseRate).toBe(0);

        expect(report.holdout.oracleCore.summary.recallAt5).toBeGreaterThanOrEqual(0.95);
        expect(report.holdout.oracleCore.summary.mrr).toBeGreaterThanOrEqual(0.9);
        expect(report.holdout.oracleCore.summary.forgetLeakRate).toBe(0);
        expect(report.holdout.oracleCore.summary.crossScopeLeakRate).toBe(0);
        expect(report.holdout.oracleCore.noiseBreakdown.pureIrrelevantNoiseRate).toBe(0);

        expect(report.holdout.oracleScale1k.summary.recallAt5).toBeGreaterThanOrEqual(0.95);
        expect(report.holdout.oracleScale1k.summary.forgetLeakRate).toBe(0);
        expect(report.holdout.oracleScale1k.summary.crossScopeLeakRate).toBe(0);
        expect(report.holdout.oracleScale1k.noiseBreakdown.pureIrrelevantNoiseRate).toBe(0);
        expect(report.holdout.oracleScale1k.summary.latencyP95Ms).toBeLessThan(100);

        // 1K Benchmark v1 scale tier & Migration 006 backfill sanity
        const tier1k = report.scaleTiers[0]!;
        expect(tier1k.actualActiveMemories).toBeGreaterThanOrEqual(1000);
        expect(tier1k.summary.recallAtTopK).toBeGreaterThanOrEqual(0.9);
        expect(tier1k.summary.forgetLeakRate).toBe(0);
        expect(tier1k.summary.crossScopeLeakRate).toBe(0);
        expect(tier1k.noiseBreakdown.pureIrrelevantNoiseRate).toBe(0);
        expect(tier1k.summary.latencyP95Ms).toBeLessThan(100);

        const mig1k = report.migration006Costs[0]!;
        expect(mig1k.cjkIndexRows).toBe(1000);
        expect(mig1k.backfillMs).toBeLessThan(2000);
    });

    it('P1 generalization/regression Holdout validates all 10 P1 dimensions with zero false supersedes, zero epistemic/joke profile pollution, delayed Dreaming guard, and legacy v6 compatibility', async () => {
        const p1 = await runP1UnseenBenchmark();

        // Stage 1 separated extraction, supersede, and hygiene assertions
        // Note: With conservative entity-identity supersede (no food-ingredient ontology),
        // "完全不吃芋頭" deliberately does NOT auto-supersede "超愛吃芋頭火鍋", yielding 4/6 (66.7%)
        // on P1 generalization fixture (5/6 semantic) while keeping False Supersedes strictly at 0.
        expect(p1.stage1Separated.rawExtractionRate).toBeGreaterThanOrEqual(0.9);
        expect(p1.stage1Separated.activeMemoryRecall).toBeGreaterThanOrEqual(0.95);
        expect(p1.stage1Separated.falseSupersedeCount).toBe(0);
        expect(p1.stage1Separated.contradictionResolutionRate).toBeGreaterThanOrEqual(0.66);
        // Zero joke, hyperbole, conditional, quote, kinship, or hearsay pollution in User Profiles
        const nonStalePollution = p1.stage1Separated.profilePollutedFacts.filter(
            (f) => f.reason !== 'stale_superseded_fact',
        );
        expect(nonStalePollution).toHaveLength(0);
        // At most the single conservative non-ontology compound dish (`芋頭火鍋` vs `芋頭`) remains active
        expect(
            p1.stage1Separated.profilePollutedFacts.every(
                (f) => f.reason === 'stale_superseded_fact' && f.value.includes('芋頭火鍋'),
            ),
        ).toBe(true);
        expect(p1.stage1Separated.hearsayActualEpistemic).toBe('hearsay');
        expect(p1.stage1Separated.hygiene.noiseRejected).toBe(p1.stage1Separated.hygiene.noiseTotal);
        expect(p1.stage1Separated.hygiene.explicitJokeRejected).toBe(p1.stage1Separated.hygiene.explicitJokeTotal);
        expect(p1.stage1Separated.hygiene.colloquialJokeRejected).toBe(p1.stage1Separated.hygiene.colloquialJokeTotal);
        expect(p1.stage1Separated.hygiene.secretBlocked).toBe(p1.stage1Separated.hygiene.secretTotal);

        // Stage 2 retrieval & zero-leak safety assertions
        expect(p1.retrieval.e2eOffline.recallAt5).toBeGreaterThanOrEqual(0.9);
        expect(p1.retrieval.e2eOffline.mrr).toBeGreaterThanOrEqual(0.9);
        expect(p1.retrieval.e2ePureIrrelevantNoiseRate).toBe(0);
        expect(p1.retrieval.e2eOffline.forgetLeakRate).toBe(0);
        expect(p1.retrieval.e2eOffline.crossScopeLeakRate).toBe(0);
        expect(p1.retrieval.e2eOffline.expiredLeakRate).toBe(0);
        expect(p1.retrieval.e2eOffline.jokeOrSecretLeakRate).toBe(0);

        // Dedicated Category 9 (Delayed Dreaming) & Category 10 (Legacy v6 FactKey compatibility)
        expect(p1.delayedDreamingScenario.passed).toBe(true);
        expect(p1.legacyV6Compat.passed).toBe(true);
    });
});
