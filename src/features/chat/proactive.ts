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
  proactiveCountToday: number;
  maxFreshHours: number;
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

  // Hard no-monologue rule: NEVER speak proactively twice in a row with no human message in between
  if (input.lastBotReplyAtMs >= input.lastUserMessageAtMs) {
    return { eligible: false, reason: 'no_monologue_guard' };
  }

  const idleMs = input.nowMs - input.lastUserMessageAtMs;
  if (idleMs < input.policy.idleMinutes * 60_000) {
    return { eligible: false, reason: 'not_idle_enough' };
  }
  if (idleMs > input.maxFreshHours * 3_600_000) {
    return { eligible: false, reason: 'channel_too_stale' };
  }

  if (
    input.lastProactiveAtMs > 0 &&
    input.nowMs - input.lastProactiveAtMs < input.policy.cooldownMinutes * 60_000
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
  private readonly lastTriggerMs = new Map<string, number>();
  private readonly dailyCounters = new Map<string, { dateKey: string; count: number }>();

  constructor(
    private readonly config: AppConfig,
    private readonly db: BotDatabase,
    private readonly chatter: GroupChatterState,
    private readonly isScopeBusy: (scopeKey: string) => boolean,
    private readonly onTrigger: (scope: ConversationScope) => Promise<void>,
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
      const todayKey = new Date(nowMs).toISOString().slice(0, 10);

      for (const policy of policies) {
        if (this.stopped) return null;
        const scope = parseScopeKey(policy.scopeKey);
        if (!scope) continue;
        if (!evaluateScopePolicy(scope, this.config.discord, this.config.security).allowed) {
          continue;
        }

        const ledger = this.chatter.getOrCreate(policy.scopeKey);
        const daily = this.dailyCounters.get(policy.scopeKey);
        const countToday = daily && daily.dateKey === todayKey ? daily.count : 0;

        const check = evaluateProactiveEligibility({
          policy,
          nowMs,
          timezone: this.config.bot.timezone,
          isBusy: this.isScopeBusy(policy.scopeKey),
          lastUserMessageAtMs: ledger.lastUserMessageAtMs,
          lastBotReplyAtMs: ledger.lastBotReplyAtMs,
          lastProactiveAtMs: this.lastTriggerMs.get(policy.scopeKey) ?? 0,
          proactiveCountToday: countToday,
          maxFreshHours: this.config.proactive.maxFreshHours,
        });

        if (!check.eligible) continue;
        if (this.rng() > this.config.proactive.triggerChance) continue;

        // Consume cooldown & daily quota BEFORE invoking agent (at most 1 channel per sweep)
        this.lastTriggerMs.set(policy.scopeKey, nowMs);
        this.dailyCounters.set(policy.scopeKey, { dateKey: todayKey, count: countToday + 1 });

        try {
          await this.onTrigger(scope);
        } catch (err) {
          this.logger.warn('Proactive trigger failed', { scopeKey: policy.scopeKey, err });
        }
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
}
