export type ScopeType = 'dm' | 'guild' | 'channel' | 'thread';

export interface ConversationScope {
    readonly scopeKey: string;
    readonly scopeType: ScopeType;
    readonly guildId?: string;
    readonly channelId?: string;
    readonly threadId?: string;
    readonly parentChannelId?: string;
    readonly userId?: string;
}

export class ScopeViolationError extends Error {
    override name = 'ScopeViolationError';
}

function assertSnowflakeLike(id: string, field: string): void {
    if (typeof id !== 'string' || id.trim().length === 0 || /[:\s/\\]/.test(id)) {
        throw new ScopeViolationError(`Invalid ${field}: ${String(id)}`);
    }
}

export function makeDmScope(userId: string): ConversationScope {
    assertSnowflakeLike(userId, 'userId');
    return {
        scopeKey: `dm:${userId}`,
        scopeType: 'dm',
        userId,
    };
}

export function makeGuildScope(guildId: string): ConversationScope {
    assertSnowflakeLike(guildId, 'guildId');
    return {
        scopeKey: `guild:${guildId}`,
        scopeType: 'guild',
        guildId,
    };
}

export function makeChannelScope(guildId: string, channelId: string): ConversationScope {
    assertSnowflakeLike(guildId, 'guildId');
    assertSnowflakeLike(channelId, 'channelId');
    return {
        scopeKey: `guild:${guildId}:channel:${channelId}`,
        scopeType: 'channel',
        guildId,
        channelId,
    };
}

export function makeThreadScope(
    guildId: string,
    threadId: string,
    parentChannelId?: string,
): ConversationScope {
    assertSnowflakeLike(guildId, 'guildId');
    assertSnowflakeLike(threadId, 'threadId');
    if (parentChannelId) assertSnowflakeLike(parentChannelId, 'parentChannelId');
    return {
        scopeKey: `guild:${guildId}:thread:${threadId}`,
        scopeType: 'thread',
        guildId,
        channelId: parentChannelId ?? threadId,
        threadId,
        parentChannelId,
    };
}

export function parseScopeKey(scopeKey: string): ConversationScope | null {
    if (scopeKey.startsWith('dm:')) {
        return makeDmScope(scopeKey.slice(3));
    }
    const threadMatch = /^guild:([^:]+):thread:([^:]+)$/.exec(scopeKey);
    if (threadMatch) {
        return makeThreadScope(threadMatch[1]!, threadMatch[2]!);
    }
    const chanMatch = /^guild:([^:]+):channel:([^:]+)$/.exec(scopeKey);
    if (chanMatch) {
        return makeChannelScope(chanMatch[1]!, chanMatch[2]!);
    }
    const guildMatch = /^guild:([^:]+)$/.exec(scopeKey);
    if (guildMatch) {
        return makeGuildScope(guildMatch[1]!);
    }
    return null;
}

export function makeProfileScope(scope: ConversationScope, userId: string): string {
    assertSnowflakeLike(userId, 'userId');
    if (scope.scopeType === 'dm') {
        if (scope.userId && scope.userId !== userId) {
            throw new ScopeViolationError(`Cannot access user ${userId} profile inside DM scope ${scope.scopeKey}`);
        }
        return `dm:${userId}`;
    }
    if (!scope.guildId) {
        throw new ScopeViolationError(`Missing guildId for non-DM scope ${scope.scopeKey}`);
    }
    return `guild:${scope.guildId}`;
}

/**
 * Authoritative code-enforced visibility resolver.
 * DM scopes NEVER see guild/channel/other-DM data.
 * Guild/Channel/Thread scopes NEVER see DM data or other guilds' data.
 */
export function resolveReadableScopes(scope: ConversationScope): string[] {
    switch (scope.scopeType) {
        case 'dm':
            return [scope.scopeKey];
        case 'guild':
            return [scope.scopeKey];
        case 'channel': {
            const scopes = [scope.scopeKey];
            if (scope.guildId) scopes.push(`guild:${scope.guildId}`);
            return scopes;
        }
        case 'thread': {
            const scopes = [scope.scopeKey];
            if (scope.guildId && scope.parentChannelId) {
                scopes.push(`guild:${scope.guildId}:channel:${scope.parentChannelId}`);
            }
            if (scope.guildId) scopes.push(`guild:${scope.guildId}`);
            return scopes;
        }
    }
}

export function assertScopeWritable(originScope: ConversationScope, targetScopeKey: string): void {
    if (originScope.scopeType === 'dm') {
        if (targetScopeKey !== originScope.scopeKey) {
            throw new ScopeViolationError(
                `DM scope ${originScope.scopeKey} cannot write to ${targetScopeKey}`,
            );
        }
        return;
    }

    if (targetScopeKey.startsWith('dm:')) {
        throw new ScopeViolationError(
            `Guild scope ${originScope.scopeKey} cannot write to DM scope ${targetScopeKey}`,
        );
    }
    const expectedGuildPrefix = `guild:${originScope.guildId}`;
    if (
        targetScopeKey !== expectedGuildPrefix &&
        !targetScopeKey.startsWith(`${expectedGuildPrefix}:`)
    ) {
        throw new ScopeViolationError(
            `Cross-guild write denied: ${originScope.scopeKey} -> ${targetScopeKey}`,
        );
    }
}

export function assertScopeReadable(viewerScope: ConversationScope, recordScopeKey: string): void {
    const allowed = resolveReadableScopes(viewerScope);
    if (!allowed.includes(recordScopeKey)) {
        throw new ScopeViolationError(
            `Scope read denied: ${viewerScope.scopeKey} cannot read ${recordScopeKey}`,
        );
    }
}
