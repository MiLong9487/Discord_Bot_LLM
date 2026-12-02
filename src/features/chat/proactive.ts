import type { AppConfig } from '../../shared/config/schema.js';
import type { BotDatabase } from '../../shared/db/database.js';
import type { AppLogger as Logger } from '../../shared/logging/index.js';
import { evaluateScopePolicy, parseScopeKey, type ConversationScope } from '../../shared/security/index.js';
import type { GroupChatterState } from './chatterState.js';

export interface ProactiveChannelPolicy {
  scopeKey: string;
  enabled: boolean;
  idleMinutes: number;
  cooldownMinutes: number;
  dailyMax: number;
  activeStartHour: number;
  activeEndHour: number;
}

export interface ProactiveEligibilityInput {
  policy: ProactiveChannelPolicy;
  nowMs: number;
  timezone: string;
  isBusy: boolean;
  lastUserMessageAtMs: number;
  lastBotReplyAtMs: number;
  lastProactiveAtMs: number;
  /** Optional timestamp of last proactive attempt (including [SILENT] declines) used for cooldown throttling. */
  lastProactiveCooldownAtMs?: number;
  proactiveCountToday: number;
  maxFreshHours: number;
}

export type ProactiveTriggerOutcome = 'sent' | 'silent' | 'skipped' | boolean | void;

export function getLocalDateKey(nowMs: number, timezone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      timeZone: timezone,
    }).formatToParts(new Date(nowMs));
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {
    // Fallback to UTC date below
  }
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function getLocalHour(nowMs: number, timezone: string): number {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      hour: 'numeric',
      hour12: false,
      timeZone: timezone,
    }).formatToParts(new Date(nowMs));
    const hourStr = parts.find((p) => p.type === 'hour')?.value ?? '12';
    const h = Number.parseInt(hourStr, 10);
    return Number.isFinite(h) ? h % 24 : 12;
  } catch {
    return new Date(nowMs).getUTCHours();
  }
}

export function isWithinActiveHours(hour: number, startHour: number, endHour: number): boolean {
  if (startHour <= endHour) {
    return hour >= startHour && hour < endHour;
  }
  return hour >= startHour || hour < endHour;
}

export function evaluateProactiveEligibility(
  input: ProactiveEligibilityInput,
): { eligible: boolean; reason: string } {
  if (!input.policy.enabled) return { eligible: false, reason: 'disabled' };
  if (input.isBusy) return { eligible: false, reason: 'channel_busy' };

  const localHour = getLocalHour(input.nowMs, input.timezone);
  if (!isWithinActiveHours(localHour, input.policy.activeStartHour, input.policy.activeEndHour)) {
    return { eligible: false, reason: 'outside_active_hours' };
  }

  if (input.lastUserMessageAtMs <= 0) {
    return { eligible: false, reason: 'no_user_history' };
  }

  // Hard no-monologue rule: NEVER speak proactively twice in a row with no human message in between.
  // Normal replies answering a human do NOT block proactive speaking once the channel goes idle.
  if (input.lastProactiveAtMs > 0 && input.lastProactiveAtMs >= input.lastUserMessageAtMs) {
    return { eligible: false, reason: 'no_monologue_guard' };
  }

  const lastActivityAtMs = Math.max(input.lastUserMessageAtMs, input.lastBotReplyAtMs);
  const idleMs = input.nowMs - lastActivityAtMs;
  if (idleMs < input.policy.idleMinutes * 60_000) {
    return { eligible: false, reason: 'not_idle_enough' };
  }

  const humanAgeMs = input.nowMs - input.lastUserMessageAtMs;
  if (humanAgeMs > input.maxFreshHours * 3_600_000) {
    return { eligible: false, reason: 'channel_too_stale' };
  }

  const cooldownRefMs = Math.max(input.lastProactiveAtMs, input.lastProactiveCooldownAtMs ?? 0);
  if (
    cooldownRefMs > 0 &&
    input.nowMs - cooldownRefMs < input.policy.cooldownMinutes * 60_000
  ) {
    return { eligible: false, reason: 'proactive_cooldown' };
  }

  if (input.proactiveCountToday >= input.policy.dailyMax) {
    return { eligible: false, reason: 'daily_cap_reached' };
  }

  return { eligible: true, reason: 'eligible' };
}

export class ProactiveScheduler {
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private activeSweep: Promise<string | null> | null = null;
  private readonly lastSentMs = new Map<string, number>();
  private readonly lastAttemptMs = new Map<string, number>();
  private readonly dailyCounters = new Map<string, { dateKey: string; count: number }>();

  constructor(
    private readonly config: AppConfig,
    private readonly db: BotDatabase,
    private readonly chatter: GroupChatterState,
    private readonly isScopeBusy: (scopeKey: string) => boolean,
    private readonly onTrigger: (scope: ConversationScope) => Promise<ProactiveTriggerOutcome>,
    private readonly logger: Logger,
    private readonly rng: () => number = () => Math.random(),
  ) {}

  public start(): void {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => {
      void this.sweep().catch((err) => {
        this.logger.warn('Proactive sweep failed', { err });
      });
    }, this.config.proactive.checkIntervalMs);
    this.timer.unref();
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.activeSweep) {
      await this.activeSweep.catch(() => {});
    }
  }

  public setChannelProactive(
    scope: ConversationScope,
    enabled: boolean,
    overrides?: Partial<Omit<ProactiveChannelPolicy, 'scopeKey' | 'enabled'>>,
  ): ProactiveChannelPolicy {
    const now = new Date().toISOString();
    const idleMinutes = overrides?.idleMinutes ?? this.config.proactive.idleMinutes;
    const cooldownMinutes = overrides?.cooldownMinutes ?? this.config.proactive.cooldownMinutes;
    const dailyMax = overrides?.dailyMax ?? this.config.proactive.dailyMaxPerChannel;
    const activeStartHour = overrides?.activeStartHour ?? this.config.proactive.activeStartHour;
    const activeEndHour = overrides?.activeEndHour ?? this.config.proactive.activeEndHour;

    this.db.sqlite
      .prepare(
        `INSERT INTO scope_settings
         (scope_key, scope_type, guild_id, channel_id, proactive_enabled, proactive_idle_minutes, proactive_cooldown_minutes, proactive_daily_max, proactive_active_start_hour, proactive_active_end_hour, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope_key) DO UPDATE SET
           proactive_enabled = excluded.proactive_enabled,
           proactive_idle_minutes = excluded.proactive_idle_minutes,
           proactive_cooldown_minutes = excluded.proactive_cooldown_minutes,
           proactive_daily_max = excluded.proactive_daily_max,
           proactive_active_start_hour = excluded.proactive_active_start_hour,
           proactive_active_end_hour = excluded.proactive_active_end_hour,
           updated_at = excluded.updated_at`,
      )
      .run(
        scope.scopeKey,
        scope.scopeType,
        scope.guildId ?? null,
        scope.channelId ?? null,
        enabled ? 1 : 0,
        idleMinutes,
        cooldownMinutes,
        dailyMax,
        activeStartHour,
        activeEndHour,
        now,
      );

    return {
      scopeKey: scope.scopeKey,
      enabled,
      idleMinutes,
      cooldownMinutes,
      dailyMax,
      activeStartHour,
      activeEndHour,
    };
  }

  public listEnabledPolicies(): ProactiveChannelPolicy[] {
    const rows = this.db.sqlite
      .prepare(
        `SELECT * FROM scope_settings
         WHERE proactive_enabled = 1 AND scope_type IN ('channel', 'thread')`,
      )
      .all() as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      scopeKey: String(r.scope_key),
      enabled: Number(r.proactive_enabled) === 1,
      idleMinutes: Number(r.proactive_idle_minutes),
      cooldownMinutes: Number(r.proactive_cooldown_minutes),
      dailyMax: Number(r.proactive_daily_max),
      activeStartHour: Number(r.proactive_active_start_hour),
      activeEndHour: Number(r.proactive_active_end_hour),
    }));
  }

  public async sweep(nowMs = Date.now()): Promise<string | null> {
    if (this.stopped || this.activeSweep) return null;

    const run = (async (): Promise<string | null> => {
      const policies = this.listEnabledPolicies();
      if (policies.length === 0) return null;
      const todayKey = getLocalDateKey(nowMs, this.config.bot.timezone);

      for (const policy of policies) {
        if (this.stopped) return null;
        const scope = parseScopeKey(policy.scopeKey);
        if (!scope) continue;
        if (!evaluateScopePolicy(scope, this.config.discord, this.config.security).allowed) {
          continue;
        }

        const ledger = this.chatter.getOrCreate(policy.scopeKey);
        const persisted = this.readPersistedScopeActivity(policy.scopeKey, nowMs, todayKey);
        const daily = this.dailyCounters.get(policy.scopeKey);
        const inMemCountToday = daily && daily.dateKey === todayKey ? daily.count : 0;
        const countToday = Math.max(inMemCountToday, persisted.proactiveTurnsToday);

        const lastUserMessageAtMs = Math.max(ledger.lastUserMessageAtMs, persisted.lastUserMs);
        const lastBotReplyAtMs = Math.max(ledger.lastBotReplyAtMs, persisted.lastBotMs);
        const lastProactiveAtMs = Math.max(
          this.lastSentMs.get(policy.scopeKey) ?? 0,
          persisted.lastProactiveMs,
        );
        const lastProactiveCooldownAtMs = Math.max(
          this.lastAttemptMs.get(policy.scopeKey) ?? 0,
          lastProactiveAtMs,
        );

        const check = evaluateProactiveEligibility({
          policy,
          nowMs,
          timezone: this.config.bot.timezone,
          isBusy: this.isScopeBusy(policy.scopeKey),
          lastUserMessageAtMs,
          lastBotReplyAtMs,
          lastProactiveAtMs,
          lastProactiveCooldownAtMs,
          proactiveCountToday: countToday,
          maxFreshHours: this.config.proactive.maxFreshHours,
        });

        if (!check.eligible) continue;
        if (this.rng() > this.config.proactive.triggerChance) continue;

        let outcome: ProactiveTriggerOutcome;
        try {
          outcome = await this.onTrigger(scope);
        } catch (err) {
          this.lastAttemptMs.set(policy.scopeKey, nowMs);
          this.logger.warn('Proactive trigger failed', { scopeKey: policy.scopeKey, err });
          return policy.scopeKey;
        }

        if (outcome === 'skipped') {
          continue;
        }

        this.lastAttemptMs.set(policy.scopeKey, nowMs);
        if (outcome === 'silent' || outcome === false) {
          return policy.scopeKey;
        }

        this.lastSentMs.set(policy.scopeKey, nowMs);
        this.dailyCounters.set(policy.scopeKey, { dateKey: todayKey, count: countToday + 1 });
        return policy.scopeKey;
      }

      return null;
    })();

    this.activeSweep = run;
    try {
      return await run;
    } finally {
      if (this.activeSweep === run) {
        this.activeSweep = null;
      }
    }
  }

  private readPersistedScopeActivity(
    scopeKey: string,
    nowMs: number,
    todayKey: string,
  ): {
    lastUserMs: number;
    lastBotMs: number;
    lastProactiveMs: number;
    proactiveTurnsToday: number;
  } {
    const summary = this.db.sqlite
      .prepare(
        `SELECT
           MAX(CASE WHEN role = 'user' THEN created_at END) AS last_user_at,
           MAX(CASE WHEN role = 'assistant' THEN created_at END) AS last_bot_at,
           MAX(CASE WHEN role = 'assistant' AND author_id = 'bot:proactive' THEN created_at END) AS last_proactive_at
         FROM messages
         WHERE scope_key = ? AND deleted_at IS NULL`,
      )
      .get(scopeKey) as
      | { last_user_at: string | null; last_bot_at: string | null; last_proactive_at: string | null }
      | undefined;

    const lastUserMs = parseIsoToMs(summary?.last_user_at);
    const lastBotMs = parseIsoToMs(summary?.last_bot_at);
    const lastProactiveMs = parseIsoToMs(summary?.last_proactive_at);

    let proactiveTurnsToday = 0;
    if (lastProactiveMs > 0) {
      const lookbackIso = new Date(nowMs - 48 * 3_600_000).toISOString();
      const rows = this.db.sqlite
        .prepare(
          `SELECT created_at FROM messages
           WHERE scope_key = ? AND deleted_at IS NULL AND role = 'assistant' AND author_id = 'bot:proactive' AND created_at >= ?
           ORDER BY created_at ASC`,
        )
        .all(scopeKey, lookbackIso) as Array<{ created_at: string }>;

      let lastClusterMs = -Infinity;
      for (const row of rows) {
        const ts = parseIsoToMs(row.created_at);
        if (ts <= 0) continue;
        if (getLocalDateKey(ts, this.config.bot.timezone) !== todayKey) continue;
        if (ts - lastClusterMs > 30_000) {
          proactiveTurnsToday++;
        }
        lastClusterMs = ts;
      }
    }

    return { lastUserMs, lastBotMs, lastProactiveMs, proactiveTurnsToday };
  }
}

function parseIsoToMs(value: unknown): number {
  if (typeof value !== 'string' || value.length === 0) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}
