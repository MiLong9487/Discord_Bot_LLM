import type { ProviderId, ReasoningEffort } from '../../shared/config/schema.js';
import type { BotDatabase } from '../../shared/db/database.js';
import type { ConversationScope } from '../../shared/security/scope.js';

export interface SessionRecord {
  scopeKey: string;
  scopeType: ConversationScope['scopeType'];
  guildId: string | null;
  channelId: string | null;
  threadId: string | null;
  userId: string | null;
  generation: number;
  activeProvider: ProviderId;
  providerSessionId: string | null;
  model: string | null;
  effort: ReasoningEffort | null;
  handoffSummary: string | null;
  needsHandoff: boolean;
  turnCount: number;
  lastActiveAt: string;
  createdAt: string;
  updatedAt: string;
}

export class SessionStore {
  constructor(private readonly db: BotDatabase) {}

  public get(scopeKey: string): SessionRecord | null {
    const row = this.db.sqlite
      .prepare('SELECT * FROM sessions WHERE scope_key = ?')
      .get(scopeKey) as Record<string, unknown> | undefined;
    return row ? mapSessionRow(row) : null;
  }

  public getOrCreate(
    scope: ConversationScope,
    defaults: { provider: ProviderId; model?: string; effort?: ReasoningEffort },
  ): SessionRecord {
    const existing = this.get(scope.scopeKey);
    if (existing) return existing;

    const now = new Date().toISOString();
    this.db.sqlite
      .prepare(
        `INSERT INTO sessions
         (scope_key, scope_type, guild_id, channel_id, thread_id, user_id, generation, active_provider, provider_session_id, model, effort, handoff_summary, needs_handoff, turn_count, last_active_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, NULL, ?, ?, NULL, 0, 0, ?, ?, ?)`,
      )
      .run(
        scope.scopeKey,
        scope.scopeType,
        scope.guildId ?? null,
        scope.channelId ?? null,
        scope.threadId ?? null,
        scope.userId ?? null,
        defaults.provider,
        defaults.model ?? null,
        defaults.effort ?? null,
        now,
        now,
        now,
      );

    return this.get(scope.scopeKey)!;
  }

  public updateAfterTurn(input: {
    scopeKey: string;
    activeProvider: ProviderId;
    providerSessionId: string;
    model?: string;
    effort?: ReasoningEffort;
    expectedGeneration?: number;
  }): { updated: boolean; session: SessionRecord | null } {
    const now = new Date().toISOString();
    const sql =
      input.expectedGeneration !== undefined
        ? `UPDATE sessions
           SET active_provider = ?,
               provider_session_id = ?,
               model = COALESCE(?, model),
               effort = COALESCE(?, effort),
               needs_handoff = 0,
               handoff_summary = NULL,
               turn_count = turn_count + 1,
               last_active_at = ?,
               updated_at = ?
           WHERE scope_key = ? AND generation = ?`
        : `UPDATE sessions
           SET active_provider = ?,
               provider_session_id = ?,
               model = COALESCE(?, model),
               effort = COALESCE(?, effort),
               needs_handoff = 0,
               handoff_summary = NULL,
               turn_count = turn_count + 1,
               last_active_at = ?,
               updated_at = ?
           WHERE scope_key = ?`;
    const params =
      input.expectedGeneration !== undefined
        ? [
            input.activeProvider,
            input.providerSessionId || null,
            input.model ?? null,
            input.effort ?? null,
            now,
            now,
            input.scopeKey,
            input.expectedGeneration,
          ]
        : [
            input.activeProvider,
            input.providerSessionId || null,
            input.model ?? null,
            input.effort ?? null,
            now,
            now,
            input.scopeKey,
          ];
    const info = this.db.sqlite.prepare(sql).run(...params);
    return {
      updated: Number(info.changes ?? 0) > 0,
      session: this.get(input.scopeKey),
    };
  }

  /**
   * Invalidates a single scope's live provider session & handoff without touching long-term memories.
   * Used after `/memory forget` or `/memory disable` so stale provider-side context is not resumed.
   */
  public invalidateScope(scopeKey: string): boolean {
    const now = new Date().toISOString();
    const info = this.db.sqlite
      .prepare(
        `UPDATE sessions
         SET generation = generation + 1,
             provider_session_id = NULL,
             handoff_summary = NULL,
             needs_handoff = 0,
             updated_at = ?
         WHERE scope_key = ?`,
      )
      .run(now, scopeKey);
    return Number(info.changes ?? 0) > 0;
  }

  /**
   * Invalidates all live provider sessions belonging to a guild (e.g. after forgetting guild-scoped
   * memory or disabling personal memory in a guild) and returns all affected scope keys.
   */
  public invalidateGuild(guildId: string): string[] {
    const rows = this.db.sqlite
      .prepare('SELECT scope_key FROM sessions WHERE guild_id = ?')
      .all(guildId) as Array<{ scope_key: string }>;
    if (rows.length === 0) return [];
    const now = new Date().toISOString();
    this.db.sqlite
      .prepare(
        `UPDATE sessions
         SET generation = generation + 1,
             provider_session_id = NULL,
             handoff_summary = NULL,
             needs_handoff = 0,
             updated_at = ?
         WHERE guild_id = ?`,
      )
      .run(now, guildId);
    return rows.map((r) => String(r.scope_key));
  }

  /**
   * Resets the provider session generation while preserving ALL long-term memories.
   */
  public resetSession(scope: ConversationScope, defaultProvider: ProviderId, handoffSummary?: string): SessionRecord {
    const current = this.getOrCreate(scope, { provider: defaultProvider });
    const now = new Date().toISOString();
    this.db.sqlite
      .prepare(
        `UPDATE sessions
         SET generation = ?,
             provider_session_id = NULL,
             handoff_summary = ?,
             needs_handoff = ?,
             turn_count = 0,
             updated_at = ?
         WHERE scope_key = ?`,
      )
      .run(
        current.generation + 1,
        handoffSummary ?? null,
        handoffSummary ? 1 : 0,
        now,
        scope.scopeKey,
      );
    return this.get(scope.scopeKey)!;
  }

  /**
   * Switches active provider/model for a scope, marking needs_handoff so the new provider
   * seamlessly receives recent context and full long-term memory recall.
   */
  public switchProvider(
    scope: ConversationScope,
    provider: ProviderId,
    options: { model?: string; effort?: ReasoningEffort; handoffSummary?: string } = {},
  ): SessionRecord {
    const current = this.getOrCreate(scope, { provider });
    const now = new Date().toISOString();
    const providerChanged = current.activeProvider !== provider;
    this.db.sqlite
      .prepare(
        `UPDATE sessions
         SET active_provider = ?,
             provider_session_id = ?,
             generation = ?,
             model = ?,
             effort = COALESCE(?, effort),
             handoff_summary = COALESCE(?, handoff_summary),
             needs_handoff = ?,
             updated_at = ?
         WHERE scope_key = ?`,
      )
      .run(
        provider,
        providerChanged ? null : current.providerSessionId,
        providerChanged ? current.generation + 1 : current.generation,
        options.model !== undefined ? options.model : providerChanged ? null : current.model,
        options.effort ?? null,
        options.handoffSummary ?? null,
        providerChanged || Boolean(options.handoffSummary) ? 1 : current.needsHandoff ? 1 : 0,
        now,
        scope.scopeKey,
      );
    return this.get(scope.scopeKey)!;
  }

  public setModelAndEffort(
    scope: ConversationScope,
    defaultProvider: ProviderId,
    model?: string,
    effort?: ReasoningEffort,
  ): SessionRecord {
    this.getOrCreate(scope, { provider: defaultProvider });
    const now = new Date().toISOString();
    this.db.sqlite
      .prepare(
        `UPDATE sessions
         SET model = COALESCE(?, model),
             effort = COALESCE(?, effort),
             updated_at = ?
         WHERE scope_key = ?`,
      )
      .run(model ?? null, effort ?? null, now, scope.scopeKey);
    return this.get(scope.scopeKey)!;
  }

  public listAll(): SessionRecord[] {
    const rows = this.db.sqlite
      .prepare('SELECT * FROM sessions ORDER BY last_active_at DESC')
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapSessionRow);
  }
}

function mapSessionRow(row: Record<string, unknown>): SessionRecord {
  return {
    scopeKey: String(row.scope_key),
    scopeType: String(row.scope_type) as ConversationScope['scopeType'],
    guildId: row.guild_id ? String(row.guild_id) : null,
    channelId: row.channel_id ? String(row.channel_id) : null,
    threadId: row.thread_id ? String(row.thread_id) : null,
    userId: row.user_id ? String(row.user_id) : null,
    generation: Number(row.generation),
    activeProvider: String(row.active_provider) as ProviderId,
    providerSessionId: row.provider_session_id ? String(row.provider_session_id) : null,
    model: row.model ? String(row.model) : null,
    effort: row.effort ? (String(row.effort) as ReasoningEffort) : null,
    handoffSummary: row.handoff_summary ? String(row.handoff_summary) : null,
    needsHandoff: Number(row.needs_handoff) === 1,
    turnCount: Number(row.turn_count),
    lastActiveAt: String(row.last_active_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}
