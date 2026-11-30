import type { AppConfig } from '../config/schema.js';
import type { ConversationScope } from './scope.js';

export interface ScopePolicyResult {
    allowed: boolean;
    reason?: string;
}

/**
 * Single source of truth for Guild / Channel / Thread / DM allowlist & ignored-channel policy.
 * Enforced consistently across MessageCreate, Slash/Autocomplete/Component Interactions,
 * Proactive scheduling, and Background Dreaming.
 *
 * Precedence:
 * 1. DM -> governed by `security.allowDm`.
 * 2. Guild Allowlist (if non-empty) -> guild must be listed.
 * 3. Ignored Channels -> blocks channel or parent channel (for Threads).
 * 4. Channel Allowlist (if non-empty) -> channel or parent channel (for Threads) must be listed.
 */
export function evaluateScopePolicy(
    scope: ConversationScope,
    discordConfig: Pick<
        AppConfig['discord'],
        'allowedGuildIds' | 'allowedChannelIds' | 'ignoredChannelIds'
    >,
    securityConfig: Pick<AppConfig['security'], 'allowDm'>,
): ScopePolicyResult {
    if (scope.scopeType === 'dm') {
        return securityConfig.allowDm
            ? { allowed: true }
            : { allowed: false, reason: 'dm_disabled' };
    }

    if (
        discordConfig.allowedGuildIds.length > 0 &&
        (!scope.guildId || !discordConfig.allowedGuildIds.includes(scope.guildId))
    ) {
        return { allowed: false, reason: 'guild_not_in_allowlist' };
    }

    const activeChannelId = scope.threadId ?? scope.channelId;
    if (
        activeChannelId &&
        (discordConfig.ignoredChannelIds.includes(activeChannelId) ||
            (scope.parentChannelId && discordConfig.ignoredChannelIds.includes(scope.parentChannelId)))
    ) {
        return { allowed: false, reason: 'channel_ignored' };
    }

    if (discordConfig.allowedChannelIds.length > 0) {
        const directAllowed = Boolean(activeChannelId && discordConfig.allowedChannelIds.includes(activeChannelId));
        const parentAllowed = Boolean(
            scope.parentChannelId && discordConfig.allowedChannelIds.includes(scope.parentChannelId),
        );
        if (!directAllowed && !parentAllowed) {
            return { allowed: false, reason: 'channel_not_in_allowlist' };
        }
    }

    return { allowed: true };
}
