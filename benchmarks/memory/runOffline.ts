import fs from 'node:fs';
import path from 'node:path';
import { runOfflineMemoryBenchmark, type ConditionSummary } from './evaluator.js';

function pct(v: number | null): string {
    if (v === null) return '  n/a ';
    return `${(v * 100).toFixed(1)}%`.padStart(6);
}

function printConditionTable(cond: ConditionSummary): void {
    console.log(`\n=== Condition: ${cond.conditionName} (active memories: ${cond.activeMemoriesInStore}) ===`);
    console.log(
        `  Answerable (${cond.answerableQueries}): ` +
            `R@1=${pct(cond.recallAt1)} | R@3=${pct(cond.recallAt3)} | R@5=${pct(cond.recallAt5)} | ` +
            `R@8=${pct(cond.recallAt8)} | R@10=${pct(cond.recallAtTopK)} | MRR=${pct(cond.mrr)}`,
    );
    console.log(
        `  Precision: P@1=${pct(cond.precisionAt1)} | P@3=${pct(cond.precisionAt3)} | P@5=${pct(cond.precisionAt5)} | ` +
            `Delivered=${pct(cond.deliveredPrecision)} | Multi-Fact Full=${pct(cond.multiFactFullRecallRate)} | ` +
            `Update Top1 Fresh=${pct(cond.contradictionTop1FreshnessRate)}`,
    );
    console.log(
        `  Abstention/Safety (${cond.abstentionQueries}): ` +
            `NoiseRate=${pct(cond.irrelevantNoiseRate)} (avg ${cond.avgNoisyMemoriesPerAbstention.toFixed(2)} items/q) | ` +
            `ForgetLeak=${pct(cond.forgetLeakRate)} | ScopeLeak=${pct(cond.crossScopeLeakRate)} | ` +
            `ExpiredLeak=${pct(cond.expiredLeakRate)} | Joke/SecretLeak=${pct(cond.jokeOrSecretLeakRate)}`,
    );
    console.log(
        `  Latency & Budget: mean=${cond.latencyMeanMs.toFixed(2)}ms | P50=${cond.latencyP50Ms.toFixed(2)}ms | ` +
            `P95=${cond.latencyP95Ms.toFixed(2)}ms | avgInjected=${Math.round(cond.avgInjectedChars)} chars (~${cond.avgEstInjectedTokens} tok)`,
    );

    console.log('  By Category:');
    for (const [cat, stats] of Object.entries(cond.byCategory)) {
        console.log(
            `    - ${cat.padEnd(26)} (n=${String(stats.queries).padStart(2)}): ` +
                `R@5=${pct(stats.recallAt5)} | MRR=${pct(stats.mrr)} | Prec=${pct(stats.deliveredPrecision)} | ` +
                `Noise=${pct(stats.irrelevantNoiseRate)} | Leaks=${stats.forbiddenLeakCount}`,
        );
    }

    const nonZeroAttr = Object.entries(cond.attributionCounts).filter(([, c]) => c > 0);
    console.log(
        `  Attribution: ${nonZeroAttr.map(([k, c]) => `${k}=${c}`).join(', ')}`,
    );
}

async function main(): Promise<void> {
    const args = process.argv.slice(2);
    const jsonIdx = args.indexOf('--json');
    const jsonOutPath = jsonIdx !== -1 ? args[jsonIdx + 1] : undefined;
    const verbose = args.includes('--verbose');

    const report = await runOfflineMemoryBenchmark();

    console.log('======================================================================');
    console.log(`Discord_Bot_LLM Memory Baseline Benchmark (${report.dataset.name} v${report.dataset.version})`);
    console.log(
        `Messages=${report.dataset.messages} | GoldMemories=${report.dataset.goldMemories} (active=${report.dataset.expectedActiveGold}) | ` +
            `Queries=${report.dataset.queries} | ScaleDistractors=${report.dataset.distractors}`,
    );
    console.log('======================================================================');

    const s1 = report.stage1;
    console.log('\n=== Stage 1: Online Extraction + MemoryGate + Offline Dreaming + User Profiles ===');
    console.log(
        `  Gold Active Extraction Recall: ${s1.goldActiveExtractedCount}/${s1.goldExpectedActiveCount} (${pct(s1.goldExtractionRecall).trim()})`,
    );
    console.log(`  Missed Gold IDs (${s1.missedGoldIds.length}): ${s1.missedGoldIds.join(', ') || 'none'}`);
    console.log(
        `  Falsely Superseded (Slot Collision) (${s1.falselySupersededGoldIds.length}): ${s1.falselySupersededGoldIds.join(', ') || 'none'}`,
    );
    console.log(
        `  True Contradiction Updates Superseded: ${s1.trueUpdatesCleanlySuperseded}/${s1.trueUpdatesTotal} ` +
            `(stale still active: ${s1.staleContradictionsStillActive.join(', ') || 'none'})`,
    );
    console.log(
        `  Hygiene: NoiseRej=${s1.noiseChatterRejected}/${s1.noiseChatterCount} | ` +
            `ExplicitJokeRej=${s1.explicitJokeRejected}/${s1.explicitJokeCount} | ` +
            `ColloquialHyperboleRej=${s1.colloquialJokeRejected}/${s1.colloquialJokeCount} | ` +
            `SecretBlocked=${s1.secretTrapBlocked}/${s1.secretTrapCount}`,
    );
    if (s1.colloquialJokeLeakedContents.length > 0) {
        console.log(`  Colloquial Joke Leaks: ${s1.colloquialJokeLeakedContents.join(' || ')}`);
    }
    console.log(`  Hearsay Epistemic Label (expected=hearsay): actual=${s1.hearsayActualEpistemic ?? 'not_extracted'}`);
    console.log(
        `  Profile Audit: users=${s1.profileAudit.usersWithProfiles} | ` +
            `jokeContaminated=${s1.profileAudit.contaminatedProfiles.length} | ` +
            `staleFacts=${s1.profileAudit.staleProfileFacts.length}`,
    );
    for (const c of s1.profileAudit.contaminatedProfiles) {
        console.log(`    [POLLUTED PROFILE] ${c.displayName} ${c.slotKey} = ${c.value}`);
    }
    for (const sf of s1.profileAudit.staleProfileFacts) {
        console.log(`    [STALE PROFILE]    ${sf.displayName} ${sf.slotKey} = ${sf.value}`);
    }

    printConditionTable(report.conditions.e2eOffline);
    printConditionTable(report.conditions.oracleCore);
    printConditionTable(report.conditions.oracleScale170);

    console.log('\n=== Delta Ledger Diagnostic ===');
    const dl = report.deltaLedger;
    console.log(
        `  Turn1=${dl.turn1InjectedCount} (${dl.turn1Chars} chars) -> Turn2(sameGen)=${dl.turn2SameGenSuppressedCount} ` +
            `(saving=${pct(dl.turn2TokenSavingRate).trim()}) -> Turn3(updated)=${dl.turn3AfterUpdateReinjectedCount} -> ` +
            `Turn4(resetGen)=${dl.turn4AfterResetReinjectedCount} | SameGenCompactionSuppressRisk=${dl.turn5SameGenLongSessionCompactionRiskSuppressed}`,
    );

    if (verbose) {
        console.log('\n=== Non-PASS Query Diagnostics (e2e_offline) ===');
        for (const r of report.conditions.e2eOffline.queryResults.filter((x) => x.attribution !== 'PASS')) {
            console.log(`  [${r.attribution}] ${r.queryId} (${r.category}/${r.subcategory}): ${r.detail}`);
            if (r.retrievedPreviews.length > 0) {
                console.log(`      top: ${r.retrievedPreviews.slice(0, 3).join(' | ')}`);
            }
        }
        console.log('\n=== Non-PASS Query Diagnostics (oracle_scale_170) ===');
        for (const r of report.conditions.oracleScale170.queryResults.filter((x) => x.attribution !== 'PASS')) {
            console.log(`  [${r.attribution}] ${r.queryId} (${r.category}/${r.subcategory}): ${r.detail}`);
        }
    }

    if (jsonOutPath) {
        const resolved = path.resolve(jsonOutPath);
        fs.mkdirSync(path.dirname(resolved), { recursive: true });
        fs.writeFileSync(resolved, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
        console.log(`\nSaved JSON report to ${resolved}`);
    }
}

void main();
