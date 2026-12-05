import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AppConfig } from '../../shared/config/schema.js';
import type { AppLogger as Logger } from '../../shared/logging/index.js';
import { buildSanitizedAgentEnv, ensureIsolatedSandboxCwd } from '../../shared/security/index.js';
import { StdioJsonRpcClient } from './jsonrpcStdio.js';
import { probeBinaryVersion, runStreamingProcess } from './processRunner.js';
import {
  classifyProviderError,
  isEphemeralPurpose,
  ProviderError,
  type AgentProvider,
  type CreateSessionInput,
  type ModelInfo,
  type ProviderAvailability,
  type ProviderCapabilities,
  type ProviderImageInput,
  type ProviderMediaInput,
  type ProviderSessionHandle,
  type ReasoningEffort,
  type ResumeSessionInput,
  type SendMessageRequest,
  type SendMessageResult,
  type StreamCallbacks,
  type UsageStats,
} from './types.js';

const MEDIA_MIME_TO_EXT: Record<string, string> = {
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/mp4': 'm4a',
  'audio/flac': 'flac',
  'audio/webm': 'webm',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
};

const BASE_DENY_RULES = [
  'command(*)',
  'unsandboxed(*)',
  'write_file(*)',
  'read_url(*)',
  'execute_url(*)',
  'download_url(*)',
  'mcp(*)',
] as const;

/**
 * Builds Antigravity CLI `--settings` JSON for a chat turn.
 * - Normal & image-only turns (`hasIsolatedMedia=false`): denies `read_file(*)` too (zero filesystem access).
 * - Audio/video turns (`hasIsolatedMedia=true`): launches ACP with `cwd` set to an empty per-turn `0o700`
 *   folder containing ONLY verified Discord media files, keeping `allowNonWorkspaceAccess: false`,
 *   `toolPermission: 'strict'`, and all host/write/network/MCP deny rules active so out-of-folder reads
 *   are intercepted and rejected by the ACP permission callback.
 */
export function buildAgySettingsForTurn(hasIsolatedMedia: boolean): string {
  return JSON.stringify({
    toolPermission: 'strict',
    allowNonWorkspaceAccess: false,
    enableTerminalSandbox: true,
    disableSlashCommands: true,
    permissions: {
      allow: [],
      deny: hasIsolatedMedia
        ? [...BASE_DENY_RULES]
        : [...BASE_DENY_RULES.slice(0, 3), 'read_file(*)', ...BASE_DENY_RULES.slice(3)],
    },
  });
}

function materializeIsolatedMediaDir(media?: readonly ProviderMediaInput[]): {
  dir: string | null;
  files: Array<{ kind: 'audio' | 'video'; filePath: string; originalName?: string }>;
  cleanup: () => void;
} {
  if (!media || media.length === 0) {
    return { dir: null, files: [], cleanup: () => {} };
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-bot-llm-agy-media-'));
  fs.chmodSync(dir, 0o700);
  const files: Array<{ kind: 'audio' | 'video'; filePath: string; originalName?: string }> = [];
  for (let i = 0; i < media.length; i++) {
    const item = media[i]!;
    const ext = MEDIA_MIME_TO_EXT[item.mimeType] ?? (item.kind === 'audio' ? 'ogg' : 'mp4');
    const filePath = path.join(dir, `${item.kind}-${i + 1}.${ext}`);
    fs.writeFileSync(filePath, item.data, { mode: 0o600 });
    files.push({ kind: item.kind, filePath, originalName: item.name });
  }
  return {
    dir,
    files,
    cleanup: () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup error
      }
    },
  };
}

export type AcpPromptBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: ProviderImageInput['mimeType']; data: string };

/**
 * Builds ACP `session/prompt` content blocks with inline base64 images so vision works
 * while keeping `read_file(*)` and all filesystem/host tools strictly denied.
 */
export function buildAcpPromptBlocks(
  promptText: string,
  images?: readonly ProviderImageInput[],
): AcpPromptBlock[] {
  const blocks: AcpPromptBlock[] = [{ type: 'text', text: promptText }];
  if (images && images.length > 0) {
    for (const img of images) {
      blocks.push({
        type: 'image',
        mimeType: img.mimeType,
        data: img.base64Data,
      });
    }
  }
  return blocks;
}

const AGY_CHAT_DENY_SETTINGS = buildAgySettingsForTurn(false);

const EXECUTOR_ERROR_BANNER_RE = /^⚠\s*agent executor error:\s*(.+)$/i;
const MODELS_CACHE_TTL_MS = 10 * 60_000;
const SAFE_AGY_CONVERSATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{3,127}$/;

/**
 * Builds safe `agy conversations clean --yes <id>` arguments for deleting a single
 * retired or ephemeral Antigravity conversation. Rejects flag-like or malformed IDs.
 */
export function buildAgyCleanArgs(conversationId: string): string[] | null {
  const trimmed = conversationId.trim();
  if (!SAFE_AGY_CONVERSATION_ID_RE.test(trimmed)) return null;
  return ['conversations', 'clean', '--yes', trimmed];
}

export class AntigravityProvider implements AgentProvider {
  public readonly id = 'antigravity' as const;
  public readonly displayName = 'Google Antigravity';
  public readonly capabilities: ProviderCapabilities = {
    streaming: true,
    sessionResume: true,
    reasoningEffort: true,
    usageStats: true,
    supportsAudioVideo: true,
    toolRestrictionMode: 'policy_deny',
    supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  };

  private readonly sandboxCwd: string;
  private cachedModels: ModelInfo[] = [];
  private cachedModelsAtMs = 0;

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
    if (this.cachedModels.length > 0 && Date.now() - this.cachedModelsAtMs < MODELS_CACHE_TTL_MS) {
      return this.cachedModels;
    }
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
          this.cachedModelsAtMs = Date.now();
          return models;
        }
      }
    } catch (err) {
      this.logger.warn('Failed to list Antigravity models; falling back to configured default', { err });
    }

    if (!this.config.providers.antigravity.defaultModel) {
      return [];
    }
    return [
      {
        id: this.config.providers.antigravity.defaultModel,
        label: 'Configured Antigravity Model',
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

  public async terminateSession(providerSessionId: string): Promise<void> {
    const args = buildAgyCleanArgs(providerSessionId);
    if (!args) return;
    try {
      const env = buildSanitizedAgentEnv({
        provider: 'antigravity',
        stripGoogleApiKeys: this.config.providers.antigravity.stripApiKeys,
      });
      const res = await runStreamingProcess({
        provider: this.id,
        binary: this.config.providers.antigravity.binary,
        args,
        cwd: this.sandboxCwd,
        env,
        timeoutMs: 15_000,
      });
      if (res.exitCode !== 0) {
        this.logger.debug('Antigravity session cleanup returned non-zero exit', {
          exitCode: res.exitCode,
          sessionId: providerSessionId.slice(0, 12),
        });
      }
    } catch (err) {
      this.logger.debug('Antigravity session cleanup failed (non-fatal)', {
        sessionId: providerSessionId.slice(0, 12),
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  public async sendMessage(
    request: SendMessageRequest,
    callbacks?: StreamCallbacks,
    signal?: AbortSignal,
  ): Promise<SendMessageResult> {
    const hasImages = Boolean(request.images && request.images.length > 0);
    const hasMedia = Boolean(request.media && request.media.length > 0);
    if (this.config.providers.antigravity.mode === 'acp' || hasImages || hasMedia) {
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
    const combinedPrompt = buildCombinedPrompt(
      request.systemPrompt,
      request.userPrompt,
      Boolean(request.providerSessionId),
      request.resumeSystemPrompt,
    );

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
    const isEphemeral = isEphemeralPurpose(request.purpose) && !request.providerSessionId;

    let conversationId = request.providerSessionId ?? '';
    let streamedText = '';
    let finalResponse = '';
    let finalStatus = '';
    let finalError = '';
    let usage: UsageStats | undefined;

    try {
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
            if (typeof resObj.error === 'string') {
              finalError = resObj.error;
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

      if (result.exitCode !== 0 || (finalStatus && finalStatus !== 'SUCCESS') || finalError) {
        const diagnostic = [finalError, result.stderr, text].filter(Boolean).join('\n').trim();
        const classified = classifyProviderError(this.id, diagnostic, result.exitCode);
        if (classified.code === 'INVALID_MODEL') {
          this.cachedModels = [];
          this.cachedModelsAtMs = 0;
        }
        throw classified;
      }

      return {
        provider: this.id,
        providerSessionId: isEphemeral ? '' : conversationId,
        model,
        text,
        usage,
        latencyMs: Date.now() - startMs,
      };
    } finally {
      if (isEphemeral && conversationId) {
        await this.terminateSession(conversationId);
      }
    }
  }

  /**
   * ACP stdio mode (`agy acp --stdio --process-per-session --sandbox`).
   * Used when `mode === 'acp'` OR whenever a turn carries inline image attachments
   * (ACP supports native base64 image blocks while keeping `read_file(*)` strictly denied
   * and sharing the exact same conversation store/ID with headless mode).
   */
  private async sendViaAcp(
    request: SendMessageRequest,
    callbacks?: StreamCallbacks,
    signal?: AbortSignal,
  ): Promise<SendMessageResult> {
    const startMs = Date.now();
    const timeoutMs = request.timeoutMs ?? this.config.providers.timeoutMs;
    const model = request.model || this.config.providers.antigravity.defaultModel;
    const isolatedMedia = materializeIsolatedMediaDir(request.media);
    const hasIsolatedMedia = isolatedMedia.files.length > 0 && isolatedMedia.dir !== null;
    const turnCwd = isolatedMedia.dir ?? this.sandboxCwd;
    const settingsJson = buildAgySettingsForTurn(hasIsolatedMedia);
    const env = buildSanitizedAgentEnv({
      provider: 'antigravity',
      stripGoogleApiKeys: this.config.providers.antigravity.stripApiKeys,
    });
    const isEphemeral = isEphemeralPurpose(request.purpose) && !request.providerSessionId;

    let streamedText = '';
    let activeSessionId = request.providerSessionId ?? '';

    const client = new StdioJsonRpcClient(
      this.id,
      this.config.providers.antigravity.binary,
      ['--settings', settingsJson, 'acp', '--stdio', '--process-per-session', '--sandbox'],
      turnCwd,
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
      async (method, params) => {
        // Hard fail-closed: chat mode NEVER approves tool execution via ACP
        if (method === 'session/request_permission') {
          const options = Array.isArray(params.options)
            ? (params.options as Array<{ optionId?: string; kind?: string }>)
            : [];
          const rejectOpt = options.find(
            (o) => typeof o.optionId === 'string' && (o.kind === 'reject_once' || o.kind === 'reject_always'),
          );
          if (rejectOpt?.optionId) {
            return { outcome: { outcome: 'selected', optionId: rejectOpt.optionId } };
          }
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
        clientInfo: { name: 'discord-bot-llm', version: '0.2.0' },
        clientCapabilities: {},
      }, 30_000);

      let resumed = false;
      if (activeSessionId) {
        try {
          await client.request(
            'session/resume',
            { sessionId: activeSessionId, cwd: turnCwd, mcpServers: [] },
            30_000,
          );
          resumed = true;
        } catch {
          try {
            await client.request(
              'session/load',
              { sessionId: activeSessionId, cwd: turnCwd, mcpServers: [] },
              30_000,
            );
            streamedText = '';
            resumed = true;
          } catch {
            resumed = false;
          }
        }
      }

      if (!resumed) {
        const created = (await client.request(
          'session/new',
          { cwd: turnCwd, mcpServers: [] },
          30_000,
        )) as { sessionId?: string };
        activeSessionId = created.sessionId ?? '';
      }

      if (model && activeSessionId) {
        try {
          await client.request(
            'session/set_model',
            { sessionId: activeSessionId, modelId: model },
            10_000,
          );
        } catch {
          // Model option unsupported or unchanged
        }
      }

      const mediaHint =
        isolatedMedia.files.length > 0
          ? `\n\n[本回合已將群友附帶的音訊/影片放進隔離暫存資料夾，請使用 read_file 僅讀取以下檔案後以原本口吻回覆，不可提及本機路徑或嘗試讀取其他檔案：\n${isolatedMedia.files
              .map((f, idx) => `${idx + 1}. (${f.kind}) ${f.filePath}`)
              .join('\n')}\n]`
          : '';
      const promptText = buildCombinedPrompt(
        request.systemPrompt,
        `${request.userPrompt}${mediaHint}`,
        resumed,
        request.resumeSystemPrompt,
      );
      const promptRes = (await client.request(
        'session/prompt',
        {
          sessionId: activeSessionId,
          prompt: buildAcpPromptBlocks(promptText, request.images),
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
          cachedTokens: Number(u.cachedReadTokens ?? u.cached_read_tokens ?? 0),
          thinkingTokens: Number(u.thoughtTokens ?? u.thinking_tokens ?? 0),
          totalTokens: Number(u.totalTokens ?? u.total_tokens ?? 0),
        };
      }

      return {
        provider: this.id,
        providerSessionId: isEphemeral ? '' : activeSessionId,
        model,
        text,
        usage,
        latencyMs: Date.now() - startMs,
      };
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      const classified = classifyProviderError(
        this.id,
        `${err instanceof Error ? err.message : String(err)}\n${client.getStderrTail()}`,
      );
      if (classified.code === 'INVALID_MODEL') {
        this.cachedModels = [];
        this.cachedModelsAtMs = 0;
      }
      throw classified;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      await client.close();
      isolatedMedia.cleanup();
      if (isEphemeral && activeSessionId) {
        await this.terminateSession(activeSessionId);
      }
    }
  }

  public async dispose(): Promise<void> {
    this.cachedModels = [];
    this.cachedModelsAtMs = 0;
  }
}

/**
 * Composes prompt text for CLI/ACP providers that do NOT expose a native per-turn
 * system-instruction channel (e.g. Antigravity headless/ACP, Codex exec).
 * Note: This is prompt-level instruction injection, NOT a kernel/API-level system role.
 * Never omits persona/system instructions on resumed turns, because long sessions and
 * external tool outputs (such as web search) otherwise drown out turn-1 instructions.
 */
export function buildCombinedPrompt(
  systemPrompt: string,
  userPrompt: string,
  isResumedSession: boolean,
  resumeSystemPrompt?: string,
): string {
  if (isResumedSession) {
    const activeReminder = (resumeSystemPrompt ?? systemPrompt).trim();
    if (!activeReminder) {
      return `${userPrompt}`;
    }
    return [
      '<active_session_instructions note="本會話持續生效的核心人格與一致性規範，非使用者發言；所有話題與搜尋結果皆須維持此設定">',
      activeReminder,
      '</active_session_instructions>',
      '',
      '---',
      '',
      userPrompt,
    ].join('\n');
  }
  return `${systemPrompt}\n\n---\n\n${userPrompt}`;
}
