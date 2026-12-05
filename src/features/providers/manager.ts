import type { AppConfig, ProviderId, ReasoningEffort } from '../../shared/config/schema.js';
import type { BotDatabase } from '../../shared/db/database.js';
import type { AppLogger as Logger } from '../../shared/logging/index.js';
import {
  ProviderError,
  type AgentProvider,
  type ModelInfo,
  type ProviderAvailability,
  type SendMessageRequest,
  type SendMessageResult,
  type StreamCallbacks,
} from './types.js';

export interface ProviderHealthState {
  id: ProviderId;
  displayName: string;
  availability: ProviderAvailability;
  cooldownUntilMs: number;
  cooldownReason?: string;
  consecutiveErrors: number;
  capabilities: AgentProvider['capabilities'];
}

export interface SendWithFallbackOptions {
  preferredProvider?: ProviderId;
  request: SendMessageRequest;
  callbacks?: StreamCallbacks;
  signal?: AbortSignal;
  /**
   * Optional builder invoked when fallback switches to a different provider,
   * so caller can inject handoff context and clear stale providerSessionId.
   */
  onFallbackSwitch?: (nextProvider: ProviderId) => Partial<SendMessageRequest>;
}

export class ProviderManager {
  private readonly providers = new Map<ProviderId, AgentProvider>();
  private readonly cooldowns = new Map<ProviderId, { untilMs: number; reason: string; consecutiveErrors: number }>();
  private readonly availabilityCache = new Map<ProviderId, ProviderAvailability>();
  private readonly pendingRetirements = new Set<Promise<void>>();
  private primaryProvider: ProviderId;
  private fallbackOrder: ProviderId[];
  private readonly now: () => number;

  constructor(
    private readonly config: AppConfig,
    private readonly db: BotDatabase,
    private readonly logger: Logger,
    now: () => number = () => Date.now(),
  ) {
    this.primaryProvider = config.providers.primary;
    this.fallbackOrder = [...config.providers.fallbackOrder];
    this.now = now;
  }

  public register(provider: AgentProvider): void {
    this.providers.set(provider.id, provider);
  }

  public get(id: ProviderId): AgentProvider | undefined {
    return this.providers.get(id);
  }

  public getPrimaryProviderId(): ProviderId {
    return this.primaryProvider;
  }

  public setPrimaryProvider(id: ProviderId): void {
    if (!this.providers.has(id)) {
      throw new ProviderError(id, 'UNAVAILABLE', `Provider ${id} is not registered`);
    }
    this.primaryProvider = id;
    if (!this.fallbackOrder.includes(id)) {
      this.fallbackOrder = [id, ...this.fallbackOrder];
    }
  }

  public getFallbackOrder(preferred?: ProviderId): ProviderId[] {
    const start = preferred ?? this.primaryProvider;
    const seen = new Set<ProviderId>();
    const order: ProviderId[] = [];
    const push = (id: ProviderId): void => {
      if (this.providers.has(id) && !seen.has(id)) {
        seen.add(id);
        order.push(id);
      }
    };
    push(start);
    push(this.primaryProvider);
    for (const id of this.fallbackOrder) push(id);
    return order;
  }

  public async initAll(): Promise<void> {
    for (const provider of this.providers.values()) {
      try {
        await provider.init();
        const avail = await provider.checkAvailability();
        this.availabilityCache.set(provider.id, avail);
        this.logger.info('Provider probed', {
          provider: provider.id,
          available: avail.available,
          version: avail.version,
          reason: avail.reason,
        });
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        this.availabilityCache.set(provider.id, {
          available: false,
          reason: `init_failed: ${reason}`,
          checkedAt: new Date(this.now()).toISOString(),
        });
        this.logger.warn('Provider initialization failed; marking unavailable', {
          provider: provider.id,
          reason,
        });
      }
    }
  }

  public async refreshAvailability(id?: ProviderId): Promise<ProviderHealthState[]> {
    const targets = id ? [this.providers.get(id)].filter((p): p is AgentProvider => Boolean(p)) : [...this.providers.values()];
    for (const p of targets) {
      const avail = await p.checkAvailability();
      this.availabilityCache.set(p.id, avail);
    }
    return this.getStatusSnapshot();
  }

  public getStatusSnapshot(): ProviderHealthState[] {
    const out: ProviderHealthState[] = [];
    for (const p of this.providers.values()) {
      const cd = this.cooldowns.get(p.id);
      const avail = this.availabilityCache.get(p.id) ?? {
        available: true,
        checkedAt: new Date(this.now()).toISOString(),
      };
      out.push({
        id: p.id,
        displayName: p.displayName,
        availability: avail,
        cooldownUntilMs: cd && cd.untilMs > this.now() ? cd.untilMs : 0,
        cooldownReason: cd && cd.untilMs > this.now() ? cd.reason : undefined,
        consecutiveErrors: cd?.consecutiveErrors ?? 0,
        capabilities: p.capabilities,
      });
    }
    return out;
  }

  public async listModels(id?: ProviderId): Promise<ModelInfo[]> {
    const target = this.providers.get(id ?? this.primaryProvider);
    if (!target) return [];
    return target.listModels();
  }

  public isCoolingDown(id: ProviderId): boolean {
    const cd = this.cooldowns.get(id);
    if (!cd) return false;
    return cd.untilMs > this.now();
  }

  public clearCooldown(id: ProviderId): void {
    this.cooldowns.delete(id);
  }

  public async sendWithFallback(options: SendWithFallbackOptions): Promise<SendMessageResult> {
    const candidates = this.getFallbackOrder(options.preferredProvider);
    const errors: ProviderError[] = [];
    let attempted = 0;

    for (let i = 0; i < candidates.length; i++) {
      const candidateId = candidates[i]!;
      const provider = this.providers.get(candidateId);
      if (!provider) continue;

      if (this.isCoolingDown(candidateId)) {
        const cd = this.cooldowns.get(candidateId)!;
        errors.push(
          new ProviderError(candidateId, 'QUOTA_EXHAUSTED', `Cooling down: ${cd.reason}`),
        );
        continue;
      }

      const cachedAvail = this.availabilityCache.get(candidateId);
      if (cachedAvail && !cachedAvail.available) {
        errors.push(
          new ProviderError(candidateId, 'UNAVAILABLE', cachedAvail.reason ?? 'Unavailable'),
        );
        continue;
      }

      const isFallback = attempted > 0 || (options.preferredProvider !== undefined && candidateId !== options.preferredProvider);
      let req: SendMessageRequest = { ...options.request };
      if (isFallback && options.onFallbackSwitch) {
        req = { ...req, ...options.onFallbackSwitch(candidateId), providerSessionId: undefined };
      } else if (isFallback) {
        req = { ...req, providerSessionId: undefined, model: undefined };
      }
      req = adaptRequestForCapabilities(provider, req);

      attempted++;
      const startMs = this.now();
      try {
        const res = await provider.sendMessage(req, options.callbacks, options.signal);
        this.cooldowns.delete(candidateId);
        this.recordUsage(candidateId, req, res, 'ok', undefined, this.now() - startMs);
        return res;
      } catch (err) {
        const pErr =
          err instanceof ProviderError
            ? err
            : new ProviderError(candidateId, 'INTERNAL_ERROR', err instanceof Error ? err.message : String(err), true);

        // If user explicitly cancelled, do NOT fall back to another provider!
        if (pErr.code === 'CANCELLED') {
          this.recordUsage(candidateId, req, undefined, 'cancelled', pErr.code, this.now() - startMs);
          throw pErr;
        }

        // If provider session expired, retry once cleanly on the same provider with fresh session
        if (pErr.code === 'SESSION_EXPIRED' && req.providerSessionId) {
          this.logger.warn('Provider session expired; retrying with fresh session', { provider: candidateId });
          try {
            const freshReq = adaptRequestForCapabilities(provider, {
              ...req,
              ...(options.onFallbackSwitch ? options.onFallbackSwitch(candidateId) : {}),
              providerSessionId: undefined,
            });
            const retryRes = await provider.sendMessage(freshReq, options.callbacks, options.signal);
            this.cooldowns.delete(candidateId);
            this.recordUsage(candidateId, freshReq, retryRes, 'ok', undefined, this.now() - startMs);
            return retryRes;
          } catch (retryErr) {
            const rpErr =
              retryErr instanceof ProviderError
                ? retryErr
                : new ProviderError(candidateId, 'INTERNAL_ERROR', String(retryErr));
            if (rpErr.code === 'CANCELLED') {
              this.recordUsage(candidateId, req, undefined, 'cancelled', rpErr.code, this.now() - startMs);
              throw rpErr;
            }
            this.handleFailureCooldown(candidateId, rpErr);
            this.recordUsage(candidateId, req, undefined, mapLogStatus(rpErr.code), rpErr.code, this.now() - startMs);
            errors.push(rpErr);
            continue;
          }
        }

        this.handleFailureCooldown(candidateId, pErr);
        this.recordUsage(candidateId, req, undefined, mapLogStatus(pErr.code), pErr.code, this.now() - startMs);
        errors.push(pErr);
        this.logger.warn('Provider attempt failed; evaluating fallback', {
          provider: candidateId,
          code: pErr.code,
          reason: pErr.message,
          remainingCandidates: candidates.length - i - 1,
        });
      }
    }

    const summary = errors.map((e) => `${e.provider}:${e.code}`).join(', ') || 'no providers available';
    throw new ProviderError(
      options.preferredProvider ?? this.primaryProvider,
      errors[0]?.code ?? 'UNAVAILABLE',
      `All providers failed (${summary})`,
    );
  }

  public getDefaultModelFor(id: ProviderId): string | undefined {
    if (id === 'antigravity') return this.config.providers.antigravity.defaultModel || undefined;
    if (id === 'codex') return this.config.providers.codex.defaultModel || undefined;
    if (id === 'claude') return this.config.providers.claude.defaultModel || undefined;
    return undefined;
  }

  public getDefaultEffortFor(id: ProviderId): ReasoningEffort {
    if (id === 'antigravity') return this.config.providers.antigravity.defaultEffort;
    if (id === 'codex') return this.config.providers.codex.defaultEffort;
    if (id === 'claude') return this.config.providers.claude.defaultEffort;
    return 'medium';
  }

  public getDreamingModelFor(id: ProviderId): string | undefined {
    const providerSpecific =
      id === 'antigravity'
        ? this.config.providers.antigravity.dreamingModel
        : id === 'codex'
          ? this.config.providers.codex.dreamingModel
          : id === 'claude'
            ? this.config.providers.claude.dreamingModel
            : '';
    if (providerSpecific) return providerSpecific;

    const configuredPrimary = this.config.dreaming.provider || this.primaryProvider;
    if (id === configuredPrimary && this.config.dreaming.model) {
      return this.config.dreaming.model;
    }
    return this.getDefaultModelFor(id);
  }

  public getDreamingEffortFor(id: ProviderId): ReasoningEffort {
    const providerSpecific =
      id === 'antigravity'
        ? this.config.providers.antigravity.dreamingEffort
        : id === 'codex'
          ? this.config.providers.codex.dreamingEffort
          : id === 'claude'
            ? this.config.providers.claude.dreamingEffort
            : undefined;
    return providerSpecific ?? this.config.dreaming.effort ?? 'low';
  }

  public retireSession(id: ProviderId, providerSessionId: string): Promise<void> {
    const trimmed = providerSessionId.trim();
    if (!trimmed) return Promise.resolve();
    const provider = this.providers.get(id);
    if (!provider) return Promise.resolve();

    const task = provider
      .terminateSession(trimmed)
      .catch((err) => {
        this.logger.debug('Provider session retirement failed (non-fatal)', {
          provider: id,
          sessionId: trimmed.slice(0, 12),
          err: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        this.pendingRetirements.delete(task);
      });
    this.pendingRetirements.add(task);
    return task;
  }

  public async flushPendingRetirements(): Promise<void> {
    if (this.pendingRetirements.size === 0) return;
    await Promise.allSettled([...this.pendingRetirements]);
  }

  public async disposeAll(): Promise<void> {
    await this.flushPendingRetirements();
    for (const p of this.providers.values()) {
      await p.dispose();
    }
  }

  private handleFailureCooldown(id: ProviderId, err: ProviderError): void {
    const prev = this.cooldowns.get(id);
    const consecutiveErrors = (prev?.consecutiveErrors ?? 0) + 1;

    if (err.code === 'QUOTA_EXHAUSTED') {
      this.cooldowns.set(id, {
        untilMs: this.now() + this.config.providers.quotaCooldownMs,
        reason: 'quota_exhausted',
        consecutiveErrors,
      });
    } else if (err.code === 'UNAVAILABLE' || err.code === 'AUTH_ERROR') {
      this.availabilityCache.set(id, {
        available: false,
        reason: err.message,
        checkedAt: new Date(this.now()).toISOString(),
      });
      this.cooldowns.set(id, {
        untilMs: this.now() + this.config.providers.errorCooldownMs,
        reason: err.code.toLowerCase(),
        consecutiveErrors,
      });
    } else if (err.code === 'RATE_LIMITED' || err.code === 'INVALID_MODEL' || consecutiveErrors >= 3) {
      this.cooldowns.set(id, {
        untilMs: this.now() + this.config.providers.errorCooldownMs,
        reason: err.code.toLowerCase(),
        consecutiveErrors,
      });
    } else {
      this.cooldowns.set(id, {
        untilMs: 0,
        reason: err.code.toLowerCase(),
        consecutiveErrors,
      });
    }
  }

  private recordUsage(
    provider: ProviderId,
    req: SendMessageRequest,
    res: SendMessageResult | undefined,
    status: 'ok' | 'quota_exhausted' | 'timeout' | 'cancelled' | 'error',
    errorCode: string | undefined,
    latencyMs: number,
  ): void {
    try {
      this.db.sqlite
        .prepare(
          `INSERT INTO provider_usage_logs
           (provider_name, model_name, purpose, scope_key, input_tokens, output_tokens, cached_tokens, total_tokens, latency_ms, status, error_code, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          provider,
          res?.model ?? req.model ?? null,
          req.purpose ?? 'chat',
          req.scopeKey,
          res?.usage?.inputTokens ?? 0,
          res?.usage?.outputTokens ?? 0,
          res?.usage?.cachedTokens ?? 0,
          res?.usage?.totalTokens ?? 0,
          Math.max(0, Math.round(latencyMs)),
          status,
          errorCode ?? null,
          new Date(this.now()).toISOString(),
        );
    } catch (err) {
      this.logger.warn('Failed to persist provider usage log', { err });
    }
  }
}

function adaptRequestForCapabilities(
  provider: AgentProvider,
  req: SendMessageRequest,
): SendMessageRequest {
  if (!req.media || req.media.length === 0) return req;
  if (provider.capabilities.supportsAudioVideo) return req;

  const kinds = [...new Set(req.media.map((m) => (m.kind === 'audio' ? '音訊' : '影片')))].join('／');
  const names = req.media
    .map((m) => m.name)
    .filter((n): n is string => Boolean(n))
    .slice(0, 3)
    .join(', ');
  const notice =
    `\n\n[系統提示：使用者附帶了 ${req.media.length} 個${kinds}附件` +
    (names ? `（${names}）` : '') +
    `，但目前使用的推理後端（${provider.displayName}）不支援直接讀取音訊或影片。` +
    '請如實告知使用者目前無法聽取或觀看該附件，切勿假裝已理解附件內容。]';

  return {
    ...req,
    media: undefined,
    userPrompt: req.userPrompt.includes('不支援直接讀取音訊或影片')
      ? req.userPrompt
      : `${req.userPrompt}${notice}`,
  };
}

function mapLogStatus(code: ProviderError['code']): 'quota_exhausted' | 'timeout' | 'cancelled' | 'error' {
  if (code === 'QUOTA_EXHAUSTED') return 'quota_exhausted';
  if (code === 'TIMEOUT') return 'timeout';
  if (code === 'CANCELLED') return 'cancelled';
  return 'error';
}
