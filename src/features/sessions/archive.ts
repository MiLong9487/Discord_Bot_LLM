import type { BotDatabase } from '../../shared/db/database.js';
import type { ConversationScope } from '../../shared/security/scope.js';

export interface ArchivedMessage {
  id: number;
  discordMessageId: string;
  scopeKey: string;
  scopeType: ConversationScope['scopeType'];
  guildId: string | null;
  channelId: string | null;
  threadId: string | null;
  authorId: string;
  authorName: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  replyToMessageId: string | null;
  mentionedUserIds: string[];
  wasAddressed: boolean;
  dreamedAt: string | null;
  deletedAt: string | null;
  createdAt: string;
}

export interface AppendMessageInput {
  discordMessageId: string;
  scope: ConversationScope;
  authorId: string;
  authorName: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  /** Discord UI reply target (only set when the Discord message actually quotes another message). */
  replyToMessageId?: string;
  /** Internal source user message IDs that produced this assistant bubble (supports multi-bubble & coalesced batches). */
  sourceMessageIds?: string[];
  mentionedUserIds?: string[];
  wasAddressed?: boolean;
  retentionDays?: number;
  createdAt?: string;
}

export class ConversationArchive {
  constructor(
    private readonly db: BotDatabase,
    private readonly defaultRetentionDays: number = 90,
  ) {}

  public append(input: AppendMessageInput): boolean {
    const createdAt = input.createdAt ?? new Date().toISOString();
    const retentionDays = input.retentionDays ?? this.defaultRetentionDays;
    const expiresAt = new Date(Date.parse(createdAt) + retentionDays * 86_400_000).toISOString();

    return this.db.transaction(() => {
      const result = this.db.sqlite
        .prepare(
          `INSERT OR IGNORE INTO messages
           (discord_message_id, scope_key, scope_type, guild_id, channel_id, thread_id, author_id, author_name, role, content, reply_to_message_id, mentioned_user_ids, was_addressed, expires_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.discordMessageId,
          input.scope.scopeKey,
          input.scope.scopeType,
          input.scope.guildId ?? null,
          input.scope.channelId ?? null,
          input.scope.threadId ?? null,
          input.authorId,
          input.authorName,
          input.role,
          input.content,
          input.replyToMessageId ?? null,
          JSON.stringify(input.mentionedUserIds ?? []),
          input.wasAddressed ? 1 : 0,
          expiresAt,
          createdAt,
        );

      const inserted = Number(result.changes) > 0;
      if (inserted && input.role === 'assistant' && input.sourceMessageIds && input.sourceMessageIds.length > 0) {
        const linkStmt = this.db.sqlite.prepare(
          `INSERT OR IGNORE INTO message_reply_sources
           (assistant_discord_message_id, source_discord_message_id)
           VALUES (?, ?)`,
        );
        for (const srcId of input.sourceMessageIds) {
          if (srcId) {
            linkStmt.run(input.discordMessageId, srcId);
          }
        }
      }

      return inserted;
    });
  }

  public getRecentByScope(scopeKey: string, limit = 16): ArchivedMessage[] {
    const rows = this.db.sqlite
      .prepare(
        `SELECT * FROM messages
         WHERE scope_key = ? AND deleted_at IS NULL
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(scopeKey, limit) as Array<Record<string, unknown>>;

    return rows.reverse().map(mapRow);
  }

  public getUndreamedByScope(scopeKey: string, limit = 40): ArchivedMessage[] {
    const rows = this.db.sqlite
      .prepare(
        `SELECT * FROM messages
         WHERE scope_key = ? AND dreamed_at IS NULL AND deleted_at IS NULL AND role = 'user'
         ORDER BY id ASC
         LIMIT ?`,
      )
      .all(scopeKey, limit) as Array<Record<string, unknown>>;

    return rows.map(mapRow);
  }

  public countUndreamedByScope(scopeKey: string): number {
    const row = this.db.sqlite
      .prepare(
        `SELECT COUNT(*) as cnt FROM messages
         WHERE scope_key = ? AND dreamed_at IS NULL AND deleted_at IS NULL AND role = 'user'`,
      )
      .get(scopeKey) as { cnt: number };
    return Number(row?.cnt ?? 0);
  }

  public listScopesWithUndreamed(minCount = 1): Array<{ scopeKey: string; count: number; lastCreatedAt: string }> {
    const rows = this.db.sqlite
      .prepare(
        `SELECT scope_key, COUNT(*) as cnt, MAX(created_at) as last_created_at
         FROM messages
         WHERE dreamed_at IS NULL AND deleted_at IS NULL AND role = 'user'
         GROUP BY scope_key
         HAVING cnt >= ?
         ORDER BY last_created_at ASC`,
      )
      .all(minCount) as Array<{ scope_key: string; cnt: number; last_created_at: string }>;

    return rows.map((r) => ({
      scopeKey: r.scope_key,
      count: Number(r.cnt),
      lastCreatedAt: r.last_created_at,
    }));
  }

  public markDreamed(messageIds: number[], dreamedAt = new Date().toISOString()): void {
    if (messageIds.length === 0) return;
    const placeholders = messageIds.map(() => '?').join(',');
    this.db.sqlite
      .prepare(`UPDATE messages SET dreamed_at = ? WHERE id IN (${placeholders})`)
      .run(dreamedAt, ...messageIds);
  }

  public getRedactedDiscordMessageIds(discordMessageIds: string[]): Set<string> {
    if (discordMessageIds.length === 0) return new Set();
    const placeholders = discordMessageIds.map(() => '?').join(',');
    const rows = this.db.sqlite
      .prepare(
        `SELECT discord_message_id FROM messages
         WHERE discord_message_id IN (${placeholders}) AND deleted_at IS NOT NULL`,
      )
      .all(...discordMessageIds) as Array<{ discord_message_id: string }>;
    return new Set(rows.map((r) => String(r.discord_message_id)));
  }

  public redactByDiscordMessageIds(discordMessageIds: string[]): number {
    if (discordMessageIds.length === 0) return 0;
    const placeholders = discordMessageIds.map(() => '?').join(',');
    const nowIso = new Date().toISOString();
    return this.db.transaction(() => {
      const res = this.db.sqlite
        .prepare(
          `UPDATE messages
           SET content = '[deleted by user]', deleted_at = ?
           WHERE deleted_at IS NULL
             AND (
               discord_message_id IN (${placeholders})
               OR (role = 'assistant' AND reply_to_message_id IN (${placeholders}))
               OR (
                 role = 'assistant'
                 AND discord_message_id IN (
                   SELECT assistant_discord_message_id
                   FROM message_reply_sources
                   WHERE source_discord_message_id IN (${placeholders})
                 )
               )
             )`,
        )
        .run(nowIso, ...discordMessageIds, ...discordMessageIds, ...discordMessageIds);
      this.db.sqlite
        .prepare(
          `DELETE FROM message_reply_sources
           WHERE source_discord_message_id IN (${placeholders})`,
        )
        .run(...discordMessageIds);
      return Number(res.changes);
    });
  }

  public pruneExpired(nowIso = new Date().toISOString()): number {
    return this.db.transaction(() => {
      this.db.sqlite
        .prepare(
          `DELETE FROM message_reply_sources
           WHERE assistant_discord_message_id IN (
             SELECT discord_message_id FROM messages WHERE expires_at IS NOT NULL AND expires_at < ?
           )
           OR source_discord_message_id IN (
             SELECT discord_message_id FROM messages WHERE expires_at IS NOT NULL AND expires_at < ?
           )`,
        )
        .run(nowIso, nowIso);
      const res = this.db.sqlite
        .prepare(`DELETE FROM messages WHERE expires_at IS NOT NULL AND expires_at < ?`)
        .run(nowIso);
      return Number(res.changes);
    });
  }
}

function mapRow(row: Record<string, unknown>): ArchivedMessage {
  return {
    id: Number(row.id),
    discordMessageId: String(row.discord_message_id),
    scopeKey: String(row.scope_key),
    scopeType: String(row.scope_type) as ConversationScope['scopeType'],
    guildId: row.guild_id ? String(row.guild_id) : null,
    channelId: row.channel_id ? String(row.channel_id) : null,
    threadId: row.thread_id ? String(row.thread_id) : null,
    authorId: String(row.author_id),
    authorName: String(row.author_name),
    role: String(row.role) as ArchivedMessage['role'],
    content: String(row.content),
    replyToMessageId: row.reply_to_message_id ? String(row.reply_to_message_id) : null,
    mentionedUserIds: safeParseStringArray(row.mentioned_user_ids),
    wasAddressed: Number(row.was_addressed) === 1,
    dreamedAt: row.dreamed_at ? String(row.dreamed_at) : null,
    deletedAt: row.deleted_at ? String(row.deleted_at) : null,
    createdAt: String(row.created_at),
  };
}

function safeParseStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}
