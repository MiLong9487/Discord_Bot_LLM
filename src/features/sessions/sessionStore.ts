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
  personaRevision: string;
  handoffSummary: string | null;
  needsHandoff: boolean;
  turnCount: number;
  lastActiveAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface RetiredProviderSession {
  scopeKey: string;
  provider: ProviderId;
  providerSessionId: string;
  reason:
    | 'reset'
    | 'provider_switch'
    | 'persona_changed'
    | 'invalidated'
    | 'guild_invalidated'
    | 'replaced';
}

export type OnSessionRetiredCallback = (retired: RetiredProviderSession) => void;

export class SessionStore {
  constructor(
    private readonly db: BotDatabase,
    private readonly onSessionRetired?: OnSessionRetiredCallback,
  ) {}

  private notifyRetired(retired: RetiredProviderSession): void {
    if (!retired.providerSessionId || !this.onSessionRetired) return;
    try {
      this.onSessionRetired(retired);
    } catch {
      // Best-effort cleanup hook must never break session state transitions
    }
  }

  public get(scopeKey: string): SessionRecord | null {
    const row = this.db.sqlite
      .prepare('SELECT * FROM sessions WHERE scope_key = ?')
      .get(scopeKey) as Record<string, unknown> | undefined;
    return row ? mapSessionRow(row) : null;
  }

  public getOrCreate(
    scope: ConversationScope,
    defaults: { provider: ProviderId; model?: string; effort?: ReasoningEffort; personaRevision?: string },
  ): SessionRecord {
    const existing = this.get(scope.scopeKey);
    if (existing) return existing;

    const now = new Date().toISOString();
    this.db.sqlite
      .prepare(
        `INSERT INTO sessions
         (scope_key, scope_type, guild_id, channel_id, thread_id, user_id, generation, active_provider, provider_session_id, model, effort, persona_revision, handoff_summary, needs_handoff, turn_count, last_active_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, NULL, ?, ?, ?, NULL, 0, 0, ?, ?, ?)`,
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
        defaults.personaRevision ?? '',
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
    personaRevision?: string;
    expectedGeneration?: number;
  }): { updated: boolean; session: SessionRecord | null } {
    const prev = this.get(input.scopeKey);
    const now = new Date().toISOString();
    const nextSessionId = input.providerSessionId || null;
    const sql =
      input.expectedGeneration !== undefined
        ? `UPDATE sessions
           SET active_provider = ?,
               provider_session_id = ?,
               model = COALESCE(?, model),
               effort = COALESCE(?, effort),
               persona_revision = COALESCE(?, persona_revision),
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
               persona_revision = COALESCE(?, persona_revision),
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
            nextSessionId,
            input.model ?? null,
            input.effort ?? null,
            input.personaRevision ?? null,
            now,
            now,
            input.scopeKey,
            input.expectedGeneration,
          ]
        : [
            input.activeProvider,
            nextSessionId,
            input.model ?? null,
            input.effort ?? null,
            input.personaRevision ?? null,
            now,
            now,
            input.scopeKey,
          ];
    const info = this.db.sqlite.prepare(sql).run(...params);
    const updated = Number(info.changes ?? 0) > 0;
    if (
      updated &&
      prev?.providerSessionId &&
      (prev.activeProvider !== input.activeProvider || prev.providerSessionId !== nextSessionId)
    ) {
      this.notifyRetired({
        scopeKey: input.scopeKey,
        provider: prev.activeProvider,
        providerSessionId: prev.providerSessionId,
        reason: 'replaced',
      });
    }
    return {
      updated,
      session: this.get(input.scopeKey),
    };
  }

  /**
   * Invalidates all active provider sessions whose recorded persona revision differs from
   * `currentRevision` (e.g. after `/persona reload`, `/persona set`, or restart with edited files).
   * Preserves ALL long-term memories and marks `needs_handoff = 1` for seamless continuity.
   */
  public invalidateStalePersonaSessions(currentRevision: string): string[] {
    const rows = this.db.sqlite
      .prepare(
        `SELECT scope_key, active_provider, provider_session_id FROM sessions
         WHERE provider_session_id IS NOT NULL AND persona_revision != ?`,
      )
      .all(currentRevision) as Array<{
      scope_key: string;
      active_provider: string;
      provider_session_id: string | null;
    }>;
    if (rows.length === 0) return [];
    const now = new Date().toISOString();
    this.db.sqlite
      .prepare(
        `UPDATE sessions
         SET generation = generation + 1,
             provider_session_id = NULL,
             persona_revision = ?,
             handoff_summary = NULL,
             needs_handoff = 1,
             updated_at = ?
         WHERE provider_session_id IS NOT NULL AND persona_revision != ?`,
      )
      .run(currentRevision, now, currentRevision);
    for (const r of rows) {
      if (r.provider_session_id) {
        this.notifyRetired({
          scopeKey: String(r.scope_key),
          provider: String(r.active_provider) as ProviderId,
          providerSessionId: String(r.provider_session_id),
          reason: 'persona_changed',
        });
      }
    }
    return rows.map((r) => String(r.scope_key));
  }

  /**
   * Refreshes a single scope if its active provider session belongs to a stale persona revision.
   * Returns the updated SessionRecord and whether the provider session was invalidated.
   */
  public syncScopePersonaRevision(
    scopeKey: string,
    currentRevision: string,
  ): { session: SessionRecord | null; invalidated: boolean } {
    const existing = this.get(scopeKey);
    if (!existing) return { session: null, invalidated: false };
    if (existing.personaRevision === currentRevision) {
      return { session: existing, invalidated: false };
    }
    const now = new Date().toISOString();
    if (existing.providerSessionId) {
      this.db.sqlite
        .prepare(
          `UPDATE sessions
           SET generation = generation + 1,
               provider_session_id = NULL,
               persona_revision = ?,
               handoff_summary = NULL,
               needs_handoff = 1,
               updated_at = ?
           WHERE scope_key = ?`,
        )
        .run(currentRevision, now, scopeKey);
      this.notifyRetired({
        scopeKey,
        provider: existing.activeProvider,
        providerSessionId: existing.providerSessionId,
        reason: 'persona_changed',
      });
      return { session: this.get(scopeKey), invalidated: true };
    }
    this.db.sqlite
      .prepare('UPDATE sessions SET persona_revision = ?, updated_at = ? WHERE scope_key = ?')
      .run(currentRevision, now, scopeKey);
    return { session: this.get(scopeKey), invalidated: false };
  }

  /**
   * Invalidates a single scope's live provider session & handoff without touching long-term memories.
   * Used after `/memory forget` or `/memory disable` so stale provider-side context is not resumed.
   */
  public invalidateScope(scopeKey: string): boolean {
    const existing = this.get(scopeKey);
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
    const changed = Number(info.changes ?? 0) > 0;
    if (changed && existing?.providerSessionId) {
      this.notifyRetired({
        scopeKey,
        provider: existing.activeProvider,
        providerSessionId: existing.providerSessionId,
        reason: 'invalidated',
      });
    }
    return changed;
  }

  /**
   * Invalidates all live provider sessions belonging to a guild (e.g. after forgetting guild-scoped
   * memory or disabling personal memory in a guild) and returns all affected scope keys.
   */
  public invalidateGuild(guildId: string): string[] {
    const rows = this.db.sqlite
      .prepare('SELECT scope_key, active_provider, provider_session_id FROM sessions WHERE guild_id = ?')
      .all(guildId) as Array<{
      scope_key: string;
      active_provider: string;
      provider_session_id: string | null;
    }>;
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
    for (const r of rows) {
      if (r.provider_session_id) {
        this.notifyRetired({
          scopeKey: String(r.scope_key),
          provider: String(r.active_provider) as ProviderId,
          providerSessionId: String(r.provider_session_id),
          reason: 'guild_invalidated',
        });
      }
    }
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
    if (current.providerSessionId) {
      this.notifyRetired({
        scopeKey: scope.scopeKey,
        provider: current.activeProvider,
        providerSessionId: current.providerSessionId,
        reason: 'reset',
      });
    }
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
    if (providerChanged && current.providerSessionId) {
      this.notifyRetired({
        scopeKey: scope.scopeKey,
        provider: current.activeProvider,
        providerSessionId: current.providerSessionId,
        reason: 'provider_switch',
      });
    }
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
    personaRevision: typeof row.persona_revision === 'string' ? row.persona_revision : '',
    handoffSummary: row.handoff_summary ? String(row.handoff_summary) : null,
    needsHandoff: Number(row.needs_handoff) === 1,
    turnCount: Number(row.turn_count),
    lastActiveAt: String(row.last_active_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}
