import type { ConversationScope, ScopeType } from '../../shared/security/scope.js';
import type { MemoryCategory, MemoryTier } from './types.js';

export interface TargetScopeDecision {
    targetScopeKey: string;
    targetScopeType: ScopeType;
}

/**
 * Single authoritative target-scope resolver shared by Online Extraction, `/memory add`,
 * and Dreaming Consolidation so identical memories never split across guild vs channel scopes.
 *
 * Rules:
 * - DM scopes ALWAYS stay strictly in `dm:<userId>` (never promoted).
 * - Channel/Thread-bound memories (`channelBound: true`), episodic/self memories, or unowned
 *   entries NEVER get promoted to Guild scope — even if categorized as `explicit`.
 * - Only user-owned (`ownerUserId` present) semantic personal facts/preferences/explicit entries
 *   originating inside a Guild scope resolve to `guild:<guildId>` (preserving existing `/memory add`
 *   and `extractor.ts` guild-wide personal memory semantics without widening DM or cross-guild bounds).
 */
export function resolveMemoryTargetScope(
    originScope: ConversationScope,
    input: {
        tier: MemoryTier;
        category: MemoryCategory;
        ownerUserId?: string;
        channelBound?: boolean;
    },
): TargetScopeDecision {
    if (originScope.scopeType === 'dm') {
        return { targetScopeKey: originScope.scopeKey, targetScopeType: 'dm' };
    }

    const isPersonalSemantic =
        input.tier === 'semantic' &&
        Boolean(input.ownerUserId) &&
        (input.category === 'fact' || input.category === 'preference' || input.category === 'explicit');

    if (!input.channelBound && isPersonalSemantic && originScope.guildId) {
        return {
            targetScopeKey: `guild:${originScope.guildId}`,
            targetScopeType: 'guild',
        };
    }

    return {
        targetScopeKey: originScope.scopeKey,
        targetScopeType: originScope.scopeType,
    };
}
