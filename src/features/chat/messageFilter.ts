export { evaluateScopePolicy, type ScopePolicyResult } from '../../shared/security/index.js';

export interface CompiledMessageIgnoreRules {
    prefixes: readonly string[];
    patterns: readonly RegExp[];
}

export function compileMessageIgnoreRules(
    prefixes: readonly string[],
    patterns: readonly string[],
): CompiledMessageIgnoreRules {
    return {
        prefixes: prefixes.filter(p => p.length > 0),
        patterns: patterns.map(p => new RegExp(p)),
    };
}

/**
 * Generic configurable non-chat filter (prefixes & regex patterns).
 * Never hardcodes any external bot's command names.
 */
export function shouldIgnoreNonChatMessage(
    content: string,
    rules: CompiledMessageIgnoreRules,
): { ignored: boolean; reason?: string } {
    const trimmed = content.trim();
    if (trimmed.length === 0) return { ignored: false };

    for (const prefix of rules.prefixes) {
        if (trimmed.startsWith(prefix)) {
            return { ignored: true, reason: 'ignored_message_prefix' };
        }
    }

    for (const pattern of rules.patterns) {
        if (pattern.test(trimmed)) {
            return { ignored: true, reason: 'ignored_message_pattern' };
        }
    }

    return { ignored: false };
}

export interface TriggerAnalysisInput {
    content: string;
    botId: string;
    mentionedUserIds: readonly string[];
    mentionedHumanIds: readonly string[];
    replyToMessageId?: string;
    replyAuthorId?: string;
    isOwnedOutboundMessage: (messageId: string) => boolean;
}

export interface TriggerAnalysisResult {
    /** True ONLY when the user actively wrote `<@botId>` or `<@!botId>` in text (never from reply auto-ping). */
    explicitBotMention: boolean;
    /** True ONLY when replying to a Discord message ID persisted as owned by THIS AI backend. */
    repliesToOwnedAi: boolean;
    /** True when replying to a message sent by another backend sharing the same Bot ID. */
    repliesToForeignSharedBot: boolean;
    /** True when the message mentions another human user (excluding bot ID). */
    mentionsOtherHumans: boolean;
    /** True when replying directly to another human user's message (even with reply ping OFF). */
    repliesToOtherHuman: boolean;
    /** When replying to another backend's message without active @mention, suppress implicit follow-up/interject. */
    suppressImplicitTrigger: boolean;
}

/**
 * Cleanly separates true active `@mention` from Discord's reply-induced auto-mention,
 * and validates Reply Triggers strictly against persistent AI Outbound Message Ownership.
 */
export function analyzeIncomingTriggers(input: TriggerAnalysisInput): TriggerAnalysisResult {
    const escapedBotId = input.botId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const activeMentionRe = new RegExp(`<@!?${escapedBotId}>`);
    const explicitBotMention = input.botId.length > 0 && activeMentionRe.test(input.content);

    const repliesToOwnedAi = Boolean(
        input.replyToMessageId && input.isOwnedOutboundMessage(input.replyToMessageId),
    );

    const repliesToForeignSharedBot = Boolean(
        input.replyToMessageId &&
            input.botId.length > 0 &&
            input.replyAuthorId === input.botId &&
            !repliesToOwnedAi,
    );

    const repliesToOtherHuman = Boolean(
        input.replyToMessageId &&
            !repliesToOwnedAi &&
            !repliesToForeignSharedBot &&
            input.replyAuthorId &&
            input.replyAuthorId !== input.botId,
    );

    // Reply auto-mention adds replyAuthorId to mentions.users; treat other humans as explicit mentions.
    const mentionsOtherHumans = input.mentionedHumanIds.some(uid => uid !== input.botId);

    const suppressImplicitTrigger = repliesToForeignSharedBot && !explicitBotMention;

    return {
        explicitBotMention,
        repliesToOwnedAi,
        repliesToForeignSharedBot,
        mentionsOtherHumans,
        repliesToOtherHuman,
        suppressImplicitTrigger,
    };
}
