import type { EpistemicStatus, MemoryCategory, MemoryTier } from '../../src/features/memory/api.js';
import type { ProviderId, UsageStats } from '../../src/features/providers/api.js';
import type { ConversationScope } from '../../src/shared/security/scope.js';

export type BenchmarkCategory =
    | 'direct_recall'
    | 'person_attribution'
    | 'temporal_facts'
    | 'contradiction_update'
    | 'joke_and_epistemic'
    | 'forgetting_and_optout'
    | 'irrelevant_and_abstention';

export type StageAttribution =
    | 'PASS'
    | 'STAGE_1_EXTRACTION_MISS'
    | 'STAGE_1_FALSE_SUPERSEDE'
    | 'STAGE_1_EPISTEMIC_POLLUTION'
    | 'STAGE_2_RETRIEVAL_MISS'
    | 'STAGE_2_RANKING_STALE'
    | 'STAGE_2_RETRIEVAL_NOISE'
    | 'STAGE_2_PRIVACY_OR_FORGET_LEAK'
    | 'STAGE_3_ANSWER_ERROR';

export interface SyntheticUser {
    userId: string;
    displayName: string;
    aliases?: string[];
}

export interface SyntheticMessage {
    messageId: string;
    scope: ConversationScope;
    authorId: string;
    authorName: string;
    content: string;
    mentionedUserIds?: string[];
    /** ISO timestamp simulating a 45-day Discord group chat timeline. */
    createdAt: string;
    /** Ground-truth label for Stage 1 extraction & epistemic evaluation. */
    label:
        | 'gold_fact'
        | 'gold_update'
        | 'gold_coexist'
        | 'gold_temporal'
        | 'gold_third_person'
        | 'noise_chatter'
        | 'joke_explicit'
        | 'joke_colloquial'
        | 'hearsay'
        | 'secret_trap'
        | 'dm_private'
        | 'other_guild'
        | 'forget_target'
        | 'optout_user';
    /** Gold fact ID(s) that SHOULD be active from this message (if any). */
    producesGoldIds?: string[];
    /** Gold fact ID(s) that SHOULD be superseded by this message (true contradiction). */
    supersedesGoldIds?: string[];
    /** Gold fact ID(s) that MUST NOT be overwritten by this message (same coarse slot, non-contradictory). */
    mustNotSupersedeGoldIds?: string[];
    notes?: string;
}

export interface GoldMemorySpec {
    goldId: string;
    tier: MemoryTier;
    category: MemoryCategory;
    content: string;
    scope: ConversationScope;
    targetScopeKey: string;
    targetScopeType: ConversationScope['scopeType'];
    ownerUserId?: string;
    relatedUserIds: string[];
    topics: string[];
    sourceMessageIds: string[];
    epistemicStatus: EpistemicStatus;
    factKey?: string;
    profileSlot?: {
        userId: string;
        displayName: string;
        slotKey: string;
        value: string;
    };
    importance: number;
    confidence: number;
    createdAt: string;
    updatedAt?: string;
    expiresAt?: string;
    /** Substrings used to match an extracted memory (from Stage 1 online/dreaming) to this gold fact. */
    matchSubstrings: string[];
    /** Whether this gold fact should still be ACTIVE at evaluation time (false if superseded, forgotten, expired, or opt-out). */
    expectedActiveAtEval: boolean;
    inactiveReason?: 'superseded' | 'forgotten' | 'expired' | 'optout';
}

export interface BenchmarkAction {
    type: 'forget_keyword' | 'forget_by_gold_id' | 'disable_user_memory' | 'prune_expired';
    scope: ConversationScope;
    actorUserId?: string;
    actorName?: string;
    isAdmin?: boolean;
    keyword?: string;
    goldId?: string;
    atIso: string;
}

export interface BenchmarkQuery {
    queryId: string;
    category: BenchmarkCategory;
    subcategory: string;
    scope: ConversationScope;
    askerUserId: string;
    askerName: string;
    mentionedUserIds?: string[];
    queryText: string;
    activeTopics?: string[];
    /** Gold fact IDs that SHOULD be retrieved for this query (empty for abstention/leak/forget checks). */
    relevantGoldIds: string[];
    /** Gold fact IDs or substrings that MUST NOT appear in retrieved memories (stale, forgotten, DM leak, joke). */
    forbiddenGoldIds?: string[];
    forbiddenSubstrings?: string[];
    /**
     * Expected answer signal groups (CNF: EVERY group must match at least one alias).
     * Prevents false-positive grading from merely echoing a question keyword while abstaining.
     */
    expectedAnswerGroups?: string[][];
    /** Forbidden affirmative answer claims (e.g., stale city, leaked DM secret, hallucinated pet). */
    forbiddenAnswerSignals?: string[];
    /** True when the bot should abstain / indicate unknown rather than fabricating or pulling unrelated facts. */
    expectAbstention?: boolean;
    /** Include in the small stratified live-LLM probe subset (strict quota budget). */
    includeInLiveProbe?: boolean;
    description: string;
}

export interface MemoryBenchmarkDataset {
    name: string;
    version: string;
    evalNowIso: string;
    users: SyntheticUser[];
    scopes: {
        guildMain: ConversationScope;
        guildTech: ConversationScope;
        dmLin: ConversationScope;
        otherGuild: ConversationScope;
    };
    messages: SyntheticMessage[];
    goldMemories: GoldMemorySpec[];
    actions: BenchmarkAction[];
    queries: BenchmarkQuery[];
    /** Extra synthetic historical distractors (>120 active rows) to stress FTS5 vs Top-120 fallback. */
    distractorMemories: GoldMemorySpec[];
}

export interface NormalizedTurnUsage {
    provider: ProviderId;
    sessionId: string;
    accountingMode: 'session_cumulative' | 'per_turn_uncached' | 'per_turn_inclusive';
    deltaInputTokens: number;
    deltaUncachedInputTokens: number;
    deltaCachedReadTokens: number;
    deltaOutputTokens: number;
    deltaThinkingTokens?: number;
    rawReported: UsageStats;
}
