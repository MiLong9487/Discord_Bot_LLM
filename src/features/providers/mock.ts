import crypto from 'node:crypto';
import {
  ProviderError,
  type AgentProvider,
  type CreateSessionInput,
  type ModelInfo,
  type ProviderAvailability,
  type ProviderCapabilities,
  type ProviderId,
  type ProviderSessionHandle,
  type ResumeSessionInput,
  type SendMessageRequest,
  type SendMessageResult,
  type StreamCallbacks,
} from './types.js';

export type MockResponder = (
  request: SendMessageRequest,
  meta: { providerId: ProviderId; sessionId: string; callIndex: number },
) => Promise<string> | string;

export interface MockProviderOptions {
  id?: ProviderId;
  displayName?: string;
  available?: boolean;
  delayMs?: number;
  responder?: MockResponder;
  failWith?: () => ProviderError | null;
  capabilities?: Partial<ProviderCapabilities>;
}

export interface RecordedProviderCall {
  request: SendMessageRequest;
  sessionId: string;
  timestamp: string;
}

export class MockProvider implements AgentProvider {
  public readonly id: ProviderId;
  public readonly displayName: string;
  public readonly capabilities: ProviderCapabilities;

  public available: boolean;
  public delayMs: number;
  public responder: MockResponder;
  public failWith?: () => ProviderError | null;
  public readonly calls: RecordedProviderCall[] = [];
  public readonly terminatedSessions: string[] = [];
  private readonly activeSessions = new Set<string>();

  constructor(options: MockProviderOptions = {}) {
    this.id = options.id ?? 'mock';
    this.displayName = options.displayName ?? `Mock (${this.id})`;
    this.capabilities = {
      streaming: true,
      sessionResume: true,
      reasoningEffort: true,
      usageStats: true,
      supportsAudioVideo: true,
      toolRestrictionMode: 'mock',
      supportedEfforts: ['low', 'medium', 'high'],
      ...options.capabilities,
    };
    this.available = options.available ?? true;
    this.delayMs = options.delayMs ?? 0;
    this.failWith = options.failWith;
    this.responder =
      options.responder ??
      ((req) => {
        const memoryHit = req.userPrompt.includes('<recalled_memories>') ? ' [mem]' : '';
        return `收到啦${memoryHit}（by ${this.id}）`;
      });
  }

  public async init(): Promise<void> {}

  public async checkAvailability(): Promise<ProviderAvailability> {
    return {
      available: this.available,
      version: 'mock-1.0.0',
      reason: this.available ? undefined : 'mock marked unavailable',
      checkedAt: new Date().toISOString(),
    };
  }

  public async listModels(): Promise<ModelInfo[]> {
    return [
      { id: `${this.id}-default`, label: `${this.displayName} Default`, supportedEfforts: ['low', 'medium', 'high'], isDefault: true },
      { id: `${this.id}-fast`, label: `${this.displayName} Fast`, supportedEfforts: ['low', 'medium'] },
    ];
  }

  public async createSession(input: CreateSessionInput): Promise<ProviderSessionHandle> {
    const sid = `${this.id}-sess-${crypto.randomUUID().slice(0, 8)}`;
    this.activeSessions.add(sid);
    return {
      provider: this.id,
      providerSessionId: sid,
      model: input.model ?? `${this.id}-default`,
      effort: input.effort ?? 'medium',
      createdAt: new Date().toISOString(),
    };
  }

  public async resumeSession(input: ResumeSessionInput): Promise<ProviderSessionHandle> {
    this.activeSessions.add(input.providerSessionId);
    return {
      provider: this.id,
      providerSessionId: input.providerSessionId,
      model: input.model ?? `${this.id}-default`,
      effort: input.effort ?? 'medium',
      createdAt: new Date().toISOString(),
    };
  }

  public async terminateSession(providerSessionId: string): Promise<void> {
    if (providerSessionId) {
      this.terminatedSessions.push(providerSessionId);
    }
    this.activeSessions.delete(providerSessionId);
  }

  public async sendMessage(
    request: SendMessageRequest,
    callbacks?: StreamCallbacks,
    signal?: AbortSignal,
  ): Promise<SendMessageResult> {
    const startMs = Date.now();
    if (!this.available) {
      throw new ProviderError(this.id, 'UNAVAILABLE', `${this.id} is unavailable`);
    }
    if (this.failWith) {
      const injected = this.failWith();
      if (injected) throw injected;
    }

    if (this.delayMs > 0) {
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new ProviderError(this.id, 'CANCELLED', 'Cancelled'));
          return;
        }
        const onAbort = (): void => {
          clearTimeout(timer);
          reject(new ProviderError(this.id, 'CANCELLED', 'Cancelled'));
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, this.delayMs);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }

    if (signal?.aborted) {
      throw new ProviderError(this.id, 'CANCELLED', 'Cancelled');
    }

    const sessionId =
      request.providerSessionId && request.providerSessionId.length > 0
        ? request.providerSessionId
        : `${this.id}-sess-${crypto.randomUUID().slice(0, 8)}`;
    this.activeSessions.add(sessionId);

    const callIndex = this.calls.length;
    this.calls.push({
      request,
      sessionId,
      timestamp: new Date().toISOString(),
    });

    const text = await this.responder(request, {
      providerId: this.id,
      sessionId,
      callIndex,
    });

    if (callbacks?.onTextDelta && text.length > 0) {
      const midpoint = Math.ceil(text.length / 2);
      callbacks.onTextDelta(text.slice(0, midpoint));
      if (midpoint < text.length) callbacks.onTextDelta(text.slice(midpoint));
    }

    const inputTokens = Math.ceil((request.systemPrompt.length + request.userPrompt.length) / 3);
    const outputTokens = Math.ceil(text.length / 3);

    return {
      provider: this.id,
      providerSessionId: sessionId,
      model: request.model ?? `${this.id}-default`,
      text,
      usage: {
        inputTokens,
        outputTokens,
        cachedTokens: request.providerSessionId ? Math.floor(inputTokens * 0.5) : 0,
        totalTokens: inputTokens + outputTokens,
      },
      latencyMs: Date.now() - startMs,
    };
  }

  public async dispose(): Promise<void> {
    this.activeSessions.clear();
  }
}
