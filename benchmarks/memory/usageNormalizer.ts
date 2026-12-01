import type { ProviderId, UsageStats } from '../../src/features/providers/api.js';
import type { NormalizedTurnUsage } from './types.js';

/**
 * Normalizes usage telemetry across heterogeneous CLI providers so benchmarks NEVER
 * double-count session-cumulative counters or mix inclusive vs exclusive input token totals.
 *
 * Verified provider semantics (from production DB + rollout JSONL inspection):
 * - `antigravity`: `ev.result.usage` is SESSION-CUMULATIVE (`inputTokens` excludes `cachedTokens`;
 *   `outputTokens` includes `thinkingTokens`). Must diff against prior turn on same sessionId!
 * - `claude`: `ev.usage` is PER-TURN (`inputTokens` excludes `cache_read_input_tokens` and
 *   `cache_creation_input_tokens`).
 * - `codex`: `last_token_usage` is PER-TURN (`inputTokens` INCLUDES `cachedTokens`, and
 *   `outputTokens` INCLUDES reasoning tokens).
 */
export class ProviderUsageTracker {
    private readonly agySessionHighWater = new Map<string, UsageStats>();
    private readonly records: NormalizedTurnUsage[] = [];

    public record(provider: ProviderId, sessionId: string, usage: UsageStats | undefined): NormalizedTurnUsage | null {
        if (!usage) return null;

        if (provider === 'antigravity') {
            const key = sessionId || `__stateless_${this.records.length}`;
            const prev = sessionId ? this.agySessionHighWater.get(key) : undefined;
            const isMonotonicContinuation =
                Boolean(prev) &&
                usage.inputTokens >= prev!.inputTokens &&
                usage.outputTokens >= prev!.outputTokens &&
                (usage.cachedTokens ?? 0) >= (prev!.cachedTokens ?? 0);

            const deltaInput = isMonotonicContinuation
                ? usage.inputTokens - prev!.inputTokens
                : usage.inputTokens;
            const deltaOutput = isMonotonicContinuation
                ? usage.outputTokens - prev!.outputTokens
                : usage.outputTokens;
            const deltaCached = isMonotonicContinuation
                ? (usage.cachedTokens ?? 0) - (prev!.cachedTokens ?? 0)
                : (usage.cachedTokens ?? 0);
            const deltaThinking =
                usage.thinkingTokens !== undefined
                    ? isMonotonicContinuation && prev?.thinkingTokens !== undefined
                        ? Math.max(0, usage.thinkingTokens - prev.thinkingTokens)
                        : usage.thinkingTokens
                    : undefined;

            if (sessionId) {
                this.agySessionHighWater.set(key, { ...usage });
            }

            const normalized: NormalizedTurnUsage = {
                provider,
                sessionId,
                accountingMode: 'session_cumulative',
                deltaInputTokens: deltaInput + deltaCached,
                deltaUncachedInputTokens: deltaInput,
                deltaCachedReadTokens: deltaCached,
                deltaOutputTokens: deltaOutput,
                deltaThinkingTokens: deltaThinking,
                rawReported: { ...usage },
            };
            this.records.push(normalized);
            return normalized;
        }

        if (provider === 'codex') {
            const cached = usage.cachedTokens ?? 0;
            const uncached = Math.max(0, usage.inputTokens - cached);
            const normalized: NormalizedTurnUsage = {
                provider,
                sessionId,
                accountingMode: 'per_turn_inclusive',
                deltaInputTokens: usage.inputTokens,
                deltaUncachedInputTokens: uncached,
                deltaCachedReadTokens: cached,
                deltaOutputTokens: usage.outputTokens,
                deltaThinkingTokens: usage.thinkingTokens,
                rawReported: { ...usage },
            };
            this.records.push(normalized);
            return normalized;
        }

        // claude & mock: per-turn, inputTokens excludes cached read tokens
        const cached = usage.cachedTokens ?? 0;
        const normalized: NormalizedTurnUsage = {
            provider,
            sessionId,
            accountingMode: 'per_turn_uncached',
            deltaInputTokens: usage.inputTokens + cached,
            deltaUncachedInputTokens: usage.inputTokens,
            deltaCachedReadTokens: cached,
            deltaOutputTokens: usage.outputTokens,
            deltaThinkingTokens: usage.thinkingTokens,
            rawReported: { ...usage },
        };
        this.records.push(normalized);
        return normalized;
    }

    public getRecords(): readonly NormalizedTurnUsage[] {
        return this.records;
    }

    public summarize(): {
        turns: number;
        totalInputTokens: number;
        totalUncachedInputTokens: number;
        totalCachedReadTokens: number;
        totalOutputTokens: number;
        totalThinkingTokens: number;
        byProvider: Record<
            string,
            {
                turns: number;
                accountingMode: string;
                totalInputTokens: number;
                totalUncachedInputTokens: number;
                totalCachedReadTokens: number;
                totalOutputTokens: number;
            }
        >;
    } {
        const byProvider: Record<
            string,
            {
                turns: number;
                accountingMode: string;
                totalInputTokens: number;
                totalUncachedInputTokens: number;
                totalCachedReadTokens: number;
                totalOutputTokens: number;
            }
        > = {};

        let totalInputTokens = 0;
        let totalUncachedInputTokens = 0;
        let totalCachedReadTokens = 0;
        let totalOutputTokens = 0;
        let totalThinkingTokens = 0;

        for (const r of this.records) {
            totalInputTokens += r.deltaInputTokens;
            totalUncachedInputTokens += r.deltaUncachedInputTokens;
            totalCachedReadTokens += r.deltaCachedReadTokens;
            totalOutputTokens += r.deltaOutputTokens;
            totalThinkingTokens += r.deltaThinkingTokens ?? 0;

            const bucket = byProvider[r.provider] ?? {
                turns: 0,
                accountingMode: r.accountingMode,
                totalInputTokens: 0,
                totalUncachedInputTokens: 0,
                totalCachedReadTokens: 0,
                totalOutputTokens: 0,
            };
            bucket.turns++;
            bucket.totalInputTokens += r.deltaInputTokens;
            bucket.totalUncachedInputTokens += r.deltaUncachedInputTokens;
            bucket.totalCachedReadTokens += r.deltaCachedReadTokens;
            bucket.totalOutputTokens += r.deltaOutputTokens;
            byProvider[r.provider] = bucket;
        }

        return {
            turns: this.records.length,
            totalInputTokens,
            totalUncachedInputTokens,
            totalCachedReadTokens,
            totalOutputTokens,
            totalThinkingTokens,
            byProvider,
        };
    }
}
