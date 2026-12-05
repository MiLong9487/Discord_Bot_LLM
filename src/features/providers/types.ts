import type { ProviderId, ReasoningEffort } from '../../shared/config/schema.js';

export type { ProviderId, ReasoningEffort };

export type ProviderErrorCode =
  | 'QUOTA_EXHAUSTED'
  | 'RATE_LIMITED'
  | 'UNAVAILABLE'
  | 'INVALID_MODEL'
  | 'AUTH_ERROR'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'SESSION_EXPIRED'
  | 'INTERNAL_ERROR';

export class ProviderError extends Error {
  public readonly provider: ProviderId;
  public readonly code: ProviderErrorCode;
  public readonly retryable: boolean;

  constructor(
    provider: ProviderId,
    code: ProviderErrorCode,
    message: string,
    retryable = false,
  ) {
    super(message);
    this.name = 'ProviderError';
    this.provider = provider;
    this.code = code;
    this.retryable = retryable;
  }
}

export interface ProviderCapabilities {
  streaming: boolean;
  sessionResume: boolean;
  reasoningEffort: boolean;
  usageStats: boolean;
  supportsAudioVideo?: boolean;
  toolRestrictionMode: 'schema_disabled' | 'policy_deny' | 'sandbox_readonly' | 'mock';
  supportedEfforts: ReasoningEffort[];
}

export interface ProviderAvailability {
  available: boolean;
  version?: string;
  reason?: string;
  checkedAt: string;
}

export interface ModelInfo {
  id: string;
  label: string;
  supportedEfforts?: ReasoningEffort[];
  isDefault?: boolean;
}

export interface ProviderSessionHandle {
  provider: ProviderId;
  providerSessionId: string;
  model?: string;
  effort?: ReasoningEffort;
  createdAt: string;
}

export interface CreateSessionInput {
  scopeKey: string;
  model?: string;
  effort?: ReasoningEffort;
}

export interface ResumeSessionInput {
  scopeKey: string;
  providerSessionId: string;
  model?: string;
  effort?: ReasoningEffort;
}

export interface UsageStats {
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  thinkingTokens?: number;
  totalTokens: number;
}

export interface ProviderImageInput {
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  base64Data: string;
  name?: string;
}

export interface ProviderMediaInput {
  kind: 'audio' | 'video';
  mimeType: string;
  data: Buffer;
  name?: string;
}

export interface SendMessageRequest {
  scopeKey: string;
  providerSessionId?: string;
  systemPrompt: string;
  /**
   * Optional per-turn persona/instruction reminder for resumed sessions on CLI/ACP providers
   * without a native system-instruction parameter (defaults to `systemPrompt` when omitted).
   */
  resumeSystemPrompt?: string;
  userPrompt: string;
  images?: ProviderImageInput[];
  media?: ProviderMediaInput[];
  model?: string;
  effort?: ReasoningEffort;
  timeoutMs?: number;
  purpose?: 'chat' | 'decision_gate' | 'dreaming' | 'probe';
  allowWebSearch?: boolean;
  jsonSchema?: Record<string, unknown>;
}

export interface StreamCallbacks {
  onTextDelta?: (delta: string) => void;
}

export interface SendMessageResult {
  provider: ProviderId;
  providerSessionId: string;
  model?: string;
  text: string;
  usage?: UsageStats;
  latencyMs: number;
}

export interface AgentProvider {
  readonly id: ProviderId;
  readonly displayName: string;
  readonly capabilities: ProviderCapabilities;

  init(): Promise<void>;
  checkAvailability(): Promise<ProviderAvailability>;
  listModels(): Promise<ModelInfo[]>;
  createSession(input: CreateSessionInput): Promise<ProviderSessionHandle>;
  resumeSession(input: ResumeSessionInput): Promise<ProviderSessionHandle>;
  terminateSession(providerSessionId: string): Promise<void>;
  sendMessage(
    request: SendMessageRequest,
    callbacks?: StreamCallbacks,
    signal?: AbortSignal,
  ): Promise<SendMessageResult>;
  dispose(): Promise<void>;
}

export type RequestPurpose = NonNullable<SendMessageRequest['purpose']>;

/**
 * Returns true for one-shot background/diagnostic turns whose CLI sessions
 * will never be resumed and should not clutter the user's local resume picker.
 */
export function isEphemeralPurpose(purpose?: SendMessageRequest['purpose']): boolean {
  return purpose === 'dreaming' || purpose === 'decision_gate' || purpose === 'probe';
}

export function classifyProviderError(
  provider: ProviderId,
  rawText: string,
  exitCode?: number | null,
): ProviderError {
  const lower = rawText.toLowerCase();

  if (
    lower.includes('quota') ||
    lower.includes('resource_exhausted') ||
    lower.includes('insufficient_quota') ||
    lower.includes('credit balance') ||
    lower.includes('credits exhausted') ||
    lower.includes('usage limit') ||
    lower.includes('plan limit')
  ) {
    return new ProviderError(provider, 'QUOTA_EXHAUSTED', `${provider} quota exhausted`, false);
  }

  if (
    lower.includes('rate limit') ||
    lower.includes('rate_limit') ||
    lower.includes('too many requests') ||
    lower.includes('http 429') ||
    lower.includes('status 429') ||
    lower.includes('overloaded')
  ) {
    return new ProviderError(provider, 'RATE_LIMITED', `${provider} rate limited`, true);
  }

  if (
    lower.includes('unauthorized') ||
    lower.includes('authentication') ||
    lower.includes('not logged in') ||
    lower.includes('login required') ||
    lower.includes('invalid api key') ||
    lower.includes('-32000')
  ) {
    return new ProviderError(provider, 'AUTH_ERROR', `${provider} authentication required`, false);
  }

  if (
    lower.includes('session not found') ||
    lower.includes('conversation not found') ||
    lower.includes('no rollout found') ||
    lower.includes('unknown thread') ||
    lower.includes('-32002')
  ) {
    return new ProviderError(provider, 'SESSION_EXPIRED', `${provider} session expired or not found`, true);
  }

  if (
    lower.includes('invalid model selection') ||
    lower.includes('not recognized as a known model') ||
    lower.includes('model_not_found') ||
    lower.includes('model not found') ||
    lower.includes('unknown model') ||
    lower.includes('unsupported model')
  ) {
    return new ProviderError(provider, 'INVALID_MODEL', `${provider} invalid or unavailable model`, false);
  }

  if (
    lower.includes('enoent') ||
    lower.includes('command not found') ||
    lower.includes('spawn')
  ) {
    return new ProviderError(provider, 'UNAVAILABLE', `${provider} binary unavailable`, false);
  }

  return new ProviderError(
    provider,
    'INTERNAL_ERROR',
    `${provider} failed${exitCode !== undefined && exitCode !== null ? ` (exit ${exitCode})` : ''}`,
    true,
  );
}
