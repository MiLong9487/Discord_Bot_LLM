import crypto from 'node:crypto';
import type { BotDatabase } from '../../shared/db/database.js';
import { makeProfileScope, type ConversationScope } from '../../shared/security/scope.js';
import type { UserProfileFact, UserProfileRecord } from './types.js';

export class UserProfileStore {
  constructor(private readonly db: BotDatabase) {}

  public touchUser(scope: ConversationScope, userId: string, displayName: string): UserProfileRecord {
    const profileScope = makeProfileScope(scope, userId);
    const id = `${profileScope}:${userId}`;
    const now = new Date().toISOString();

    const existing = this.getById(id);
    if (!existing) {
      this.db.sqlite
        .prepare(
          `INSERT INTO user_profiles
           (id, profile_scope, guild_id, user_id, display_name, aliases, preferences, interaction_habits, summary, memory_disabled, message_count, last_seen_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, '[]', '{}', '', '', 0, 1, ?, ?, ?)`,
        )
        .run(
          id,
          profileScope,
          scope.scopeType === 'dm' ? null : scope.guildId ?? null,
          userId,
          displayName,
          now,
          now,
          now,
        );
      return this.getById(id)!;
    }

    const aliases = new Set(existing.aliases);
    if (existing.displayName !== displayName && existing.displayName.length > 0) {
      aliases.add(existing.displayName);
    }

    this.db.sqlite
      .prepare(
        `UPDATE user_profiles
         SET display_name = ?,
             aliases = ?,
             message_count = message_count + 1,
             last_seen_at = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(displayName, JSON.stringify([...aliases]), now, now, id);

    return this.getById(id)!;
  }

  public getById(id: string): UserProfileRecord | null {
    const row = this.db.sqlite
      .prepare('SELECT * FROM user_profiles WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapProfile(row) : null;
  }

  public getForUser(scope: ConversationScope, userId: string): UserProfileRecord | null {
    const profileScope = makeProfileScope(scope, userId);
    return this.getById(`${profileScope}:${userId}`);
  }

  public getProfilesForUsers(scope: ConversationScope, userIds: string[]): UserProfileRecord[] {
    const out: UserProfileRecord[] = [];
    const seen = new Set<string>();
    for (const uid of userIds) {
      if (seen.has(uid)) continue;
      seen.add(uid);
      try {
        const profile = this.getForUser(scope, uid);
        if (profile && !profile.memoryDisabled) {
          out.push(profile);
        }
      } catch {
        // Ignore users outside DM scope
      }
    }
    return out;
  }

  /**
   * Lists active (non-disabled) profiles strictly within the caller's authorized profile scope:
   * - DM scope returns at most that DM user's own profile (never any other user).
   * - Guild/Channel/Thread scope returns active profiles in `guild:<guildId>` only.
   */
  public listActiveProfilesInScope(scope: ConversationScope, limit = 200): UserProfileRecord[] {
    if (scope.scopeType === 'dm') {
      if (!scope.userId) return [];
      const own = this.getForUser(scope, scope.userId);
      return own && !own.memoryDisabled ? [own] : [];
    }
    if (!scope.guildId) return [];
    const profileScope = `guild:${scope.guildId}`;
    const rows = this.db.sqlite
      .prepare(
        `SELECT * FROM user_profiles
         WHERE profile_scope = ? AND memory_disabled = 0
         ORDER BY last_seen_at DESC
         LIMIT ?`,
      )
      .all(profileScope, limit) as Array<Record<string, unknown>>;
    return rows.map(mapProfile);
  }

  public isMemoryDisabled(scope: ConversationScope, userId: string): boolean {
    try {
      const profile = this.getForUser(scope, userId);
      return Boolean(profile?.memoryDisabled);
    } catch {
      return false;
    }
  }

  public setMemoryDisabled(
    scope: ConversationScope,
    userId: string,
    displayName: string,
    disabled: boolean,
  ): UserProfileRecord {
    const profile = this.touchUser(scope, userId, displayName);
    this.db.sqlite
      .prepare('UPDATE user_profiles SET memory_disabled = ?, updated_at = ? WHERE id = ?')
      .run(disabled ? 1 : 0, new Date().toISOString(), profile.id);
    return this.getById(profile.id)!;
  }

  public upsertFact(input: {
    scope: ConversationScope;
    userId: string;
    displayName: string;
    slotKey: string;
    value: string;
    sourceMemoryId?: string;
    confidence?: number;
  }): UserProfileFact {
    const profile = this.touchUser(input.scope, input.userId, input.displayName);
    const now = new Date().toISOString();

    // Supersede previous active fact in the same slot (contradiction resolution!)
    this.db.sqlite
      .prepare(
        `UPDATE user_profile_facts
         SET status = 'superseded', updated_at = ?
         WHERE profile_id = ? AND slot_key = ? AND status = 'active'`,
      )
      .run(now, profile.id, input.slotKey);

    const factId = crypto.randomUUID();
    this.db.sqlite
      .prepare(
        `INSERT INTO user_profile_facts (id, profile_id, slot_key, value, source_memory_id, confidence, status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'active', ?)`,
      )
      .run(
        factId,
        profile.id,
        input.slotKey,
        input.value,
        input.sourceMemoryId ?? null,
        input.confidence ?? 0.8,
        now,
      );

    if (input.slotKey === 'nickname') {
      const aliases = new Set(profile.aliases);
      aliases.add(input.value);
      this.db.sqlite
        .prepare('UPDATE user_profiles SET aliases = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify([...aliases]), now, profile.id);
    }

    this.rebuildProfileSummary(profile.id);
    return this.getFactById(factId)!;
  }

  public setInteractionHabits(scope: ConversationScope, userId: string, displayName: string, habits: string): void {
    const profile = this.touchUser(scope, userId, displayName);
    if (profile.memoryDisabled) return;
    this.db.sqlite
      .prepare('UPDATE user_profiles SET interaction_habits = ?, updated_at = ? WHERE id = ?')
      .run(habits.trim().slice(0, 400), new Date().toISOString(), profile.id);
    this.rebuildProfileSummary(profile.id);
  }

  public getActiveFacts(profileId: string): UserProfileFact[] {
    const rows = this.db.sqlite
      .prepare(
        `SELECT * FROM user_profile_facts
         WHERE profile_id = ? AND status = 'active'
         ORDER BY updated_at DESC`,
      )
      .all(profileId) as Array<Record<string, unknown>>;
    return rows.map(mapFact);
  }

  /**
   * Deterministically rebuilds `user_profiles.preferences` and `user_profiles.summary`
   * purely from currently `active` facts, ensuring superseded/forgotten facts NEVER linger.
   */
  public rebuildProfileSummary(profileId: string): void {
    const profile = this.getById(profileId);
    if (!profile) return;

    const facts = this.getActiveFacts(profileId);
    const prefs: Record<string, string> = {};
    const parts: string[] = [];

    for (const f of facts) {
      prefs[f.slotKey] = f.value;
      parts.push(`${humanizeSlot(f.slotKey)}：${f.value}`);
    }
    if (profile.interactionHabits.trim().length > 0) {
      parts.push(`互動習慣：${profile.interactionHabits.trim()}`);
    }

    const summary = parts.join('；').slice(0, 600);
    this.db.sqlite
      .prepare('UPDATE user_profiles SET preferences = ?, summary = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(prefs), summary, new Date().toISOString(), profileId);
  }

  private getFactById(id: string): UserProfileFact | null {
    const row = this.db.sqlite
      .prepare('SELECT * FROM user_profile_facts WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapFact(row) : null;
  }
}

function humanizeSlot(slot: string): string {
  const map: Record<string, string> = {
    nickname: '稱呼',
    location: '所在地',
    'location:current': '所在地',
    'location:temp': '暫時所在地',
    occupation: '職業',
    'occupation:primary': '職業',
    pet: '寵物',
    birthday: '生日',
    'pref:drink': '飲品偏好',
    'pref:food': '飲食偏好',
    'pref:game': '遊戲偏好',
    'pref:editor': '開發工具',
    'pref:music': '音樂偏好',
    'pref:media': '影音偏好',
    'pref:general': '偏好',
  };
  if (map[slot]) return map[slot]!;
  if (slot.startsWith('location:past:')) return '曾居住地';
  if (slot.startsWith('occupation:role:')) return '兼職/身分';
  if (slot.startsWith('pet:')) return '寵物';
  if (slot.startsWith('allergy:')) return '過敏';
  if (slot.startsWith('temp_avoid:')) return '暫時忌口';
  if (slot.startsWith('avoid:')) return '不吃/避免';
  if (slot.startsWith('pref:drink:')) return '飲品偏好';
  if (slot.startsWith('pref:food:')) return '飲食偏好';
  if (slot.startsWith('pref:game:')) return '遊戲偏好';
  if (slot.startsWith('pref:editor:')) return '開發工具';
  if (slot.startsWith('pref:music:')) return '音樂偏好';
  if (slot.startsWith('pref:media:')) return '影音偏好';
  if (slot.startsWith('pref:general:')) return '偏好';
  return slot;
}

function mapProfile(row: Record<string, unknown>): UserProfileRecord {
  return {
    id: String(row.id),
    profileScope: String(row.profile_scope),
    guildId: row.guild_id ? String(row.guild_id) : null,
    userId: String(row.user_id),
    displayName: String(row.display_name),
    aliases: safeJsonArray(row.aliases),
    preferences: safeJsonObject(row.preferences),
    interactionHabits: String(row.interaction_habits ?? ''),
    summary: String(row.summary ?? ''),
    memoryDisabled: Number(row.memory_disabled) === 1,
    messageCount: Number(row.message_count ?? 0),
    lastSeenAt: String(row.last_seen_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapFact(row: Record<string, unknown>): UserProfileFact {
  return {
    id: String(row.id),
    profileId: String(row.profile_id),
    slotKey: String(row.slot_key),
    value: String(row.value),
    sourceMemoryId: row.source_memory_id ? String(row.source_memory_id) : null,
    confidence: Number(row.confidence),
    status: String(row.status) as UserProfileFact['status'],
    updatedAt: String(row.updated_at),
  };
}

function safeJsonArray(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function safeJsonObject(raw: unknown): Record<string, string> {
  if (typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      out[k] = String(v);
    }
    return out;
  } catch {
    return {};
  }
}
