import crypto from 'node:crypto';
import type { AppConfig } from '../../shared/config/schema.js';
import type { AppLogger as Logger } from '../../shared/logging/index.js';
import { buildSanitizedAgentEnv, ensureIsolatedSandboxCwd } from '../../shared/security/index.js';
import { StdioJsonRpcClient } from './jsonrpcStdio.js';
import { probeBinaryVersion, runStreamingProcess } from './processRunner.js';
import {
  classifyProviderError,
  ProviderError,
  type AgentProvider,
  type CreateSessionInput,
  type ModelInfo,
  type ProviderAvailability,
  type ProviderCapabilities,
  type ProviderSessionHandle,
  type ReasoningEffort,
  type ResumeSessionInput,
  type SendMessageRequest,
  type SendMessageResult,
  type StreamCallbacks,
  type UsageStats,
} from './types.js';

const AGY_CHAT_DENY_SETTINGS = JSON.stringify({
  toolPermission: 'strict',
  allowNonWorkspaceAccess: false,
  enableTerminalSandbox: true,
  disableSlashCommands: true,
  permissions: {
    allow: [],
    deny: [
      'command(*)',
      'unsandboxed(*)',
      'write_file(*)',
      'read_file(*)',
      'read_url(*)',
      'execute_url(*)',
      'download_url(*)',
      'mcp(*)',
    ],
  },
});

const EXECUTOR_ERROR_BANNER_RE = /^⚠\s*agent executor error:\s*(.+)$/i;

export class AntigravityProvider implements AgentProvider {
  public readonly id = 'antigravity' as const;
  public readonly displayName = 'Google Antigravity';
  public readonly capabilities: ProviderCapabilities = {
    streaming: true,
    sessionResume: true,
    reasoningEffort: true,
    usageStats: true,
    toolRestrictionMode: 'policy_deny',
    supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  };

  private readonly sandboxCwd: string;
  private cachedModels: ModelInfo[] = [];

  constructor(
    private readonly config: AppConfig,
    private readonly logger: Logger,
  ) {
    this.sandboxCwd = ensureIsolatedSandboxCwd(config.paths.sandboxCwd);
  }

  public async init(): Promise<void> {
    ensureIsolatedSandboxCwd(this.sandboxCwd);
  }

  public async checkAvailability(): Promise<ProviderAvailability> {
    const checkedAt = new Date().toISOString();
    if (!this.config.providers.antigravity.enabled) {
      return { available: false, reason: 'disabled in config', checkedAt };
    }
    const probe = await probeBinaryVersion(this.config.providers.antigravity.binary, ['--version']);
    if (!probe.ok) {
      return { available: false, reason: probe.output || 'agy binary not found', checkedAt };
    }
    return { available: true, version: probe.output, checkedAt };
  }

  public async listModels(): Promise<ModelInfo[]> {
    if (this.cachedModels.length > 0) return this.cachedModels;
    try {
      const env = buildSanitizedAgentEnv({
        provider: 'antigravity',
        stripGoogleApiKeys: this.config.providers.antigravity.stripApiKeys,
      });
      const res = await runStreamingProcess({
        provider: 'antigravity',
        binary: this.config.providers.antigravity.binary,
        args: ['models'],
        cwd: this.sandboxCwd,
        env,
        timeoutMs: 30_000,
      });
      if (res.exitCode === 0) {
        const models: ModelInfo[] = [];
        const seen = new Set<string>();
        const combined = `${res.stdout}\n${res.stderr}`;
        for (const rawLine of combined.split(/[\r\n]+/)) {
          // Strip ANSI/spinner control sequences
          const line = rawLine.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏\s]+/, '').trim();
          const match = /^([a-z0-9][a-z0-9._-]+)(?:\t+|\s{2,})(.+)$/.exec(line);
          if (match && !seen.has(match[1]!)) {
            seen.add(match[1]!);
            models.push({
              id: match[1]!,
              label: match[2]!.trim(),
              supportedEfforts: this.capabilities.supportedEfforts,
              isDefault: match[1] === this.config.providers.antigravity.defaultModel,
            });
          }
        }
        if (models.length > 0) {
          this.cachedModels = models;
          return models;
        }
      }
    } catch (err) {
      this.logger.warn('Failed to list Antigravity models; falling back to defaults', { err });
    }

    return [
      {
        id: this.config.providers.antigravity.defaultModel || 'gemini-3.8-flash-medium',
        label: 'Default Antigravity Model',
        supportedEfforts: this.capabilities.supportedEfforts,
        isDefault: true,
      },
    ];
  }

  public async createSession(input: CreateSessionInput): Promise<ProviderSessionHandle> {
    // Headless agy allocates a real conversation_id on the first turn; return empty sentinel until turn 1 completes.
    return {
      provider: this.id,
      providerSessionId: '',
      model: input.model ?? this.config.providers.antigravity.defaultModel,
      effort: input.effort ?? this.config.providers.antigravity.defaultEffort,
      createdAt: new Date().toISOString(),
    };
  }

  public async resumeSession(input: ResumeSessionInput): Promise<ProviderSessionHandle> {
    return {
      provider: this.id,
      providerSessionId: input.providerSessionId,
      model: input.model ?? this.config.providers.antigravity.defaultModel,
      effort: input.effort ?? this.config.providers.antigravity.defaultEffort,
      createdAt: new Date().toISOString(),
    };
  }

  public async terminateSession(_providerSessionId: string): Promise<void> {
    // Headless turns are per-invocation; no persistent daemon per session to tear down.
  }

  public async sendMessage(
    request: SendMessageRequest,
    callbacks?: StreamCallbacks,
    signal?: AbortSignal,
  ): Promise<SendMessageResult> {
    if (this.config.providers.antigravity.mode === 'acp') {
      return this.sendViaAcp(request, callbacks, signal);
    }
    return this.sendViaHeadless(request, callbacks, signal);
  }

  private async sendViaHeadless(
    request: SendMessageRequest,
    callbacks?: StreamCallbacks,
    signal?: AbortSignal,
  ): Promise<SendMessageResult> {
    const startMs = Date.now();
    const model = request.model || this.config.providers.antigravity.defaultModel;
    const effort: ReasoningEffort = request.effort || this.config.providers.antigravity.defaultEffort;
    const timeoutMs = request.timeoutMs ?? this.config.providers.timeoutMs;
    const combinedPrompt = buildCombinedPrompt(request.systemPrompt, request.userPrompt, Boolean(request.providerSessionId));

    const args: string[] = [
      '-p',
      combinedPrompt,
      '--output-format',
      'stream-json',
      '--disable-slash-commands',
      '--sandbox',
      '--settings',
      AGY_CHAT_DENY_SETTINGS,
      '--print-timeout',
      `${Math.max(5, Math.ceil(timeoutMs / 1000))}s`,
    ];

    if (model) {
      args.push('--model', model);
    }
    if (effort) {
      args.push('--effort', effort);
    }
    if (request.providerSessionId) {
      args.push('--conversation', request.providerSessionId);
    }
    if (request.jsonSchema) {
      args.push('--json-schema', JSON.stringify(request.jsonSchema));
    }

    const env = buildSanitizedAgentEnv({
      provider: 'antigravity',
      stripGoogleApiKeys: this.config.providers.antigravity.stripApiKeys,
    });

    let conversationId = request.providerSessionId ?? '';
    let streamedText = '';
    let finalResponse = '';
    let finalStatus = '';
    let usage: UsageStats | undefined;

    const result = await runStreamingProcess({
      provider: this.id,
      binary: this.config.providers.antigravity.binary,
      args,
      cwd: this.sandboxCwd,
      env,
      timeoutMs: timeoutMs + 5000,
      signal,
      onStdoutLine: (line) => {
        let ev: Record<string, unknown>;
        try {
          ev = JSON.parse(line) as Record<string, unknown>;
        } catch {
          return;
        }

        if (typeof ev.conversation_id === 'string' && ev.conversation_id.length > 0) {
          conversationId = ev.conversation_id;
        }

        if (ev.event === 'step_update' && ev.step_update && typeof ev.step_update === 'object') {
          const step = ev.step_update as Record<string, unknown>;
          if (typeof step.conversation_id === 'string' && step.conversation_id.length > 0) {
            conversationId = step.conversation_id;
          }
          if (step.step_type === 'tool' && step.tool_name === 'search_web' && step.state === 'DONE') {
            this.logger.debug('Antigravity search_web tool completed', {
              durationSeconds: step.duration_seconds,
            });
          }
          if (step.step_type === 'agent_response' && typeof step.text_delta === 'string') {
            streamedText += step.text_delta;
            callbacks?.onTextDelta?.(step.text_delta);
          }
        } else if (ev.event === 'result' && ev.result && typeof ev.result === 'object') {
          const resObj = ev.result as Record<string, unknown>;
          if (typeof resObj.conversation_id === 'string' && resObj.conversation_id.length > 0) {
            conversationId = resObj.conversation_id;
          }
          if (typeof resObj.status === 'string') {
            finalStatus = resObj.status;
          }
          if (typeof resObj.response === 'string') {
            finalResponse = resObj.response;
          }
          if (resObj.usage && typeof resObj.usage === 'object') {
            const u = resObj.usage as Record<string, unknown>;
            usage = {
              inputTokens: Number(u.input_tokens ?? 0),
              outputTokens: Number(u.output_tokens ?? 0),
              cachedTokens: Number(u.cache_read_tokens ?? 0),
              thinkingTokens: Number(u.thinking_tokens ?? 0),
              totalTokens: Number(u.total_tokens ?? 0),
            };
          }
        }
      },
    });

    const text = (finalResponse || streamedText).trim();
    const bannerMatch = EXECUTOR_ERROR_BANNER_RE.exec(text);
    if (bannerMatch) {
      throw classifyProviderError(this.id, bannerMatch[1] ?? text, result.exitCode);
    }

    if (result.exitCode !== 0 || (finalStatus && finalStatus !== 'SUCCESS')) {
      const diagnostic = `${result.stderr}\n${text}`.trim();
      throw classifyProviderError(this.id, diagnostic, result.exitCode);
    }

    return {
      provider: this.id,
      providerSessionId: conversationId,
      model,
      text,
      usage,
      latencyMs: Date.now() - startMs,
    };
  }

  /**
   * Optional ACP stdio mode (`agy acp --stdio --process-per-session --sandbox`).
   * Strictly rejects every `session/request_permission` callback in chat mode.
   */
  private async sendViaAcp(
    request: SendMessageRequest,
    callbacks?: StreamCallbacks,
    signal?: AbortSignal,
  ): Promise<SendMessageResult> {
    const startMs = Date.now();
    const timeoutMs = request.timeoutMs ?? this.config.providers.timeoutMs;
    const scopeHash = crypto.createHash('sha256').update(request.scopeKey).digest('hex').slice(0, 10);
    const appDataDir = `${this.config.providers.antigravity.appDataDirPrefix}-${scopeHash}`;
    const env = buildSanitizedAgentEnv({
      provider: 'antigravity',
      stripGoogleApiKeys: this.config.providers.antigravity.stripApiKeys,
    });

    let streamedText = '';
    let activeSessionId = request.providerSessionId ?? '';

    const client = new StdioJsonRpcClient(
      this.id,
      this.config.providers.antigravity.binary,
      ['--settings', AGY_CHAT_DENY_SETTINGS, 'acp', '--stdio', '--process-per-session', '--sandbox', '--app-data-dir', appDataDir],
      this.sandboxCwd,
      env,
      (method, params) => {
        if (method !== 'session/update') return;
        const update = params.update as Record<string, unknown> | undefined;
        if (!update) return;
        if (update.sessionUpdate === 'agent_message_chunk') {
          const content = update.content as { type?: string; text?: string } | undefined;
          if (content?.type === 'text' && typeof content.text === 'string') {
            streamedText += content.text;
            callbacks?.onTextDelta?.(content.text);
          }
        }
      },
      async (method) => {
        // Hard fail-closed: chat mode NEVER approves tool execution via ACP
        if (method === 'session/request_permission') {
          return { outcome: { outcome: 'cancelled' } };
        }
        throw new Error(`Unsupported ACP server request in chat mode: ${method}`);
      },
    );

    const onAbort = (): void => {
      if (activeSessionId) {
        client.notify('session/cancel', { sessionId: activeSessionId });
      }
      void client.close();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      client.start();
      await client.request('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'discord-bot-llm', version: '0.1.0' },
        clientCapabilities: {},
      }, 30_000);

      let resumed = false;
      if (activeSessionId) {
        try {
          await client.request('session/resume', { sessionId: activeSessionId, cwd: this.sandboxCwd }, 30_000);
          resumed = true;
        } catch (err) {
          const msg = err instanceof Error ? err.message : '';
          if (msg.includes('session/load')) {
            try {
              await client.request('session/load', { sessionId: activeSessionId, cwd: this.sandboxCwd }, 30_000);
              streamedText = '';
              resumed = true;
            } catch {
              resumed = false;
            }
          }
        }
      }

      if (!resumed) {
        const created = (await client.request(
          'session/new',
          { cwd: this.sandboxCwd, mcpServers: [] },
          30_000,
        )) as { sessionId?: string };
        activeSessionId = created.sessionId ?? '';
      }

      if (request.model && activeSessionId) {
        try {
          await client.request(
            'session/set_config_option',
            { sessionId: activeSessionId, configId: 'model', value: request.model },
            8000,
          );
        } catch {
          // Model option unsupported or unchanged
        }
      }

      const promptText = buildCombinedPrompt(request.systemPrompt, request.userPrompt, resumed);
      const promptRes = (await client.request(
        'session/prompt',
        {
          sessionId: activeSessionId,
          prompt: [{ type: 'text', text: promptText }],
        },
        timeoutMs,
      )) as { usage?: Record<string, unknown> };

      const text = streamedText.trim();
      const bannerMatch = EXECUTOR_ERROR_BANNER_RE.exec(text);
      if (bannerMatch) {
        throw classifyProviderError(this.id, bannerMatch[1] ?? text);
      }

      let usage: UsageStats | undefined;
      if (promptRes?.usage) {
        const u = promptRes.usage;
        usage = {
          inputTokens: Number(u.inputTokens ?? u.input_tokens ?? 0),
          outputTokens: Number(u.outputTokens ?? u.output_tokens ?? 0),
          totalTokens: Number(u.totalTokens ?? u.total_tokens ?? 0),
        };
      }

      return {
        provider: this.id,
        providerSessionId: activeSessionId,
        model: request.model,
        text,
        usage,
        latencyMs: Date.now() - startMs,
      };
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      throw classifyProviderError(this.id, `${err instanceof Error ? err.message : String(err)}\n${client.getStderrTail()}`);
    } finally {
      signal?.removeEventListener('abort', onAbort);
      await client.close();
    }
  }

  public async dispose(): Promise<void> {
    this.cachedModels = [];
  }
}

export function buildCombinedPrompt(
  systemPrompt: string,
  userPrompt: string,
  isResumedSession: boolean,
): string {
  if (isResumedSession) {
    // Keep system reminders compact on resumed turns while preserving untrusted data boundaries
    return `${userPrompt}`;
  }
  return `${systemPrompt}\n\n---\n\n${userPrompt}`;
}
