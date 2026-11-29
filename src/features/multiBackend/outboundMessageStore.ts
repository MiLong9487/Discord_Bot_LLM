import type { BotDatabase } from '../../shared/db/database.js';

export interface RecordOutboundMessageInput {
    discordMessageId: string;
    scopeKey: string;
    channelId: string;
    guildId?: string | null;
    retentionDays?: number;
    createdAt?: string;
}

/**
 * Persists Discord message IDs emitted by THIS AI backend so Reply Triggers can reliably
 * distinguish our own AI messages from messages sent by other backends sharing the same Bot ID.
 */
export class OutboundMessageStore {
    private readonly recentCache = new Set<string>();
    private readonly cacheOrder: string[] = [];

    constructor(
        private readonly db: BotDatabase,
        private readonly defaultRetentionDays = 90,
        private readonly maxCacheSize = 2000,
    ) {}

    public recordSentMessage(input: RecordOutboundMessageInput): void {
        if (!input.discordMessageId || input.discordMessageId.trim().length === 0) return;

        const createdAt = input.createdAt ?? new Date().toISOString();
        const retentionDays = input.retentionDays ?? this.defaultRetentionDays;
        const expiresAt = new Date(Date.parse(createdAt) + retentionDays * 86_400_000).toISOString();

        this.db.sqlite
            .prepare(
                `INSERT OR REPLACE INTO ai_outbound_messages
                 (discord_message_id, scope_key, channel_id, guild_id, created_at, expires_at)
                 VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .run(
                input.discordMessageId,
                input.scopeKey,
                input.channelId,
                input.guildId ?? null,
                createdAt,
                expiresAt,
            );

        this.rememberInCache(input.discordMessageId);
    }

    public isOwnedMessage(discordMessageId: string): boolean {
        if (!discordMessageId) return false;
        if (this.recentCache.has(discordMessageId)) return true;

        const row = this.db.sqlite
            .prepare('SELECT 1 AS found FROM ai_outbound_messages WHERE discord_message_id = ? LIMIT 1')
            .get(discordMessageId) as { found?: number } | undefined;

        if (row?.found === 1) {
            this.rememberInCache(discordMessageId);
            return true;
        }
        return false;
    }

    public pruneExpired(nowIso = new Date().toISOString()): number {
        const res = this.db.sqlite
            .prepare('DELETE FROM ai_outbound_messages WHERE expires_at < ?')
            .run(nowIso);
        return Number(res.changes);
    }

    public count(): number {
        const row = this.db.sqlite
            .prepare('SELECT COUNT(*) AS cnt FROM ai_outbound_messages')
            .get() as { cnt?: number } | undefined;
        return Number(row?.cnt ?? 0);
    }

    private rememberInCache(messageId: string): void {
        if (this.recentCache.has(messageId)) return;
        this.recentCache.add(messageId);
        this.cacheOrder.push(messageId);
        while (this.cacheOrder.length > this.maxCacheSize) {
            const oldest = this.cacheOrder.shift();
            if (oldest) this.recentCache.delete(oldest);
        }
    }
}
