import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AppConfig } from '../../shared/config/schema.js';
import type { AppLogger as Logger } from '../../shared/logging/index.js';
import { buildSanitizedAgentEnv, ensureIsolatedSandboxCwd } from '../../shared/security/index.js';
import { buildCombinedPrompt } from './antigravity.js';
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
  type ProviderSessionHandle,
  type ResumeSessionInput,
  type SendMessageRequest,
  type SendMessageResult,
  type StreamCallbacks,
  type UsageStats,
} from './types.js';

const MIME_TO_EXT: Record<ProviderImageInput['mimeType'], string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

function materializeTempImages(images?: readonly ProviderImageInput[]): {
  paths: string[];
  cleanup: () => void;
} {
  if (!images || images.length === 0) {
    return { paths: [], cleanup: () => {} };
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-bot-llm-codex-img-'));
  fs.chmodSync(dir, 0o700);
  const paths: string[] = [];
  for (let i = 0; i < images.length; i++) {
    const img = images[i]!;
    const ext = MIME_TO_EXT[img.mimeType] ?? 'png';
    const filePath = path.join(dir, `image-${i + 1}.${ext}`);
    fs.writeFileSync(filePath, Buffer.from(img.base64Data, 'base64'), { mode: 0o600 });
    paths.push(filePath);
  }
  return {
    paths,
    cleanup: () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup failure
      }
    },
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Builds safe `codex delete --force <uuid>` arguments for permanently deleting a retired Codex session.
 * Rejects non-UUID values so flag injection or ambiguous name matching cannot occur.
 */
export function buildCodexDeleteArgs(sessionId: string): string[] | null {
  const trimmed = sessionId.trim();
  if (!UUID_RE.test(trimmed)) return null;
  return ['delete', '--force', trimmed];
}

/**
 * Builds Codex CLI web_search configuration override flags.
 * Always keeps read-only sandbox and never-approve policies intact.
 */
export function buildCodexWebSearchArgs(allowWebSearch: boolean): string[] {
  return ['-c', allowWebSearch ? 'web_search="live"' : 'web_search="disabled"'];
}

export class CodexProvider implements AgentProvider {
  public readonly id = 'codex' as const;
  public readonly displayName = 'OpenAI Codex';
  public readonly capabilities: ProviderCapabilities = {
    streaming: true,
    sessionResume: true,
    reasoningEffort: true,
    usageStats: true,
    supportsAudioVideo: false,
    toolRestrictionMode: 'sandbox_readonly',
    supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
  };

  private readonly sandboxCwd: string;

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
    if (!this.config.providers.codex.enabled) {
      return { available: false, reason: 'disabled in config', checkedAt };
    }
    const probe = await probeBinaryVersion(this.config.providers.codex.binary, ['--version']);
    if (!probe.ok) {
      return { available: false, reason: probe.output || 'codex binary not found', checkedAt };
    }
    return { available: true, version: probe.output, checkedAt };
  }

  public async listModels(): Promise<ModelInfo[]> {
    return [
      { id: 'gpt-5.4', label: 'GPT-5.4 (Codex)', supportedEfforts: ['low', 'medium', 'high', 'xhigh'], isDefault: true },
      { id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex', supportedEfforts: ['low', 'medium', 'high'] },
      { id: 'o4-mini', label: 'o4-mini', supportedEfforts: ['low', 'medium', 'high'] },
    ];
  }

  public async createSession(input: CreateSessionInput): Promise<ProviderSessionHandle> {
    return {
      provider: this.id,
      providerSessionId: '',
      model: input.model ?? this.config.providers.codex.defaultModel,
      effort: input.effort ?? this.config.providers.codex.defaultEffort,
      createdAt: new Date().toISOString(),
    };
  }

  public async resumeSession(input: ResumeSessionInput): Promise<ProviderSessionHandle> {
    return {
      provider: this.id,
      providerSessionId: input.providerSessionId,
      model: input.model ?? this.config.providers.codex.defaultModel,
      effort: input.effort ?? this.config.providers.codex.defaultEffort,
      createdAt: new Date().toISOString(),
    };
  }

  public async terminateSession(providerSessionId: string): Promise<void> {
    const args = buildCodexDeleteArgs(providerSessionId);
    if (!args) return;
    try {
      const env = buildSanitizedAgentEnv({ provider: 'codex' });
      const res = await runStreamingProcess({
        provider: this.id,
        binary: this.config.providers.codex.binary,
        args,
        cwd: this.sandboxCwd,
        env,
        timeoutMs: 15_000,
      });
      if (res.exitCode !== 0) {
        this.logger.debug('Codex session deletion returned non-zero exit', {
          exitCode: res.exitCode,
          sessionId: providerSessionId.slice(0, 12),
        });
      }
    } catch (err) {
      this.logger.debug('Codex session deletion failed (non-fatal)', {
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
    if (this.config.providers.codex.mode === 'exec') {
      return this.sendViaExec(request, callbacks, signal);
    }
    try {
      return await this.sendViaAppServer(request, callbacks, signal);
    } catch (err) {
      if (
        err instanceof ProviderError &&
        (err.code === 'UNAVAILABLE' ||
          err.code === 'INVALID_MODEL' ||
          err.code === 'QUOTA_EXHAUSTED' ||
          err.code === 'AUTH_ERROR' ||
          err.code === 'CANCELLED')
      ) {
        throw err;
      }
      this.logger.warn('codex app-server failed; falling back to codex exec', { err });
      return this.sendViaExec(request, callbacks, signal);
    }
  }

  private async sendViaAppServer(
    request: SendMessageRequest,
    callbacks?: StreamCallbacks,
    signal?: AbortSignal,
  ): Promise<SendMessageResult> {
    const startMs = Date.now();
    const timeoutMs = request.timeoutMs ?? this.config.providers.timeoutMs;
    const model = request.model || this.config.providers.codex.defaultModel || undefined;
    const effort = request.effort || this.config.providers.codex.defaultEffort;

    const env = buildSanitizedAgentEnv({
      provider: 'codex',
      extraEnv: {
        CODEX_CONFIG: JSON.stringify({ features: { hooks: false }, approvals_reviewer: 'user' }),
      },
    });

    let threadId = request.providerSessionId ?? '';
    let turnId = '';
    let streamedText = '';
    let usage: UsageStats | undefined;
    let resolveTurn!: () => void;
    let rejectTurn!: (err: Error) => void;
    const turnDone = new Promise<void>((res, rej) => {
      resolveTurn = res;
      rejectTurn = rej;
    });

    const isEphemeral = isEphemeralPurpose(request.purpose) && !request.providerSessionId;
    const allowWebSearch = request.allowWebSearch === true && request.purpose === 'chat';

    const client = new StdioJsonRpcClient(
      this.id,
      this.config.providers.codex.binary,
      ['app-server', '--stdio', '-c', 'features.hooks=false', ...buildCodexWebSearchArgs(allowWebSearch)],
      this.sandboxCwd,
      env,
      (method, params) => {
        const eventThread = (params.threadId ?? params.thread_id) as string | undefined;
        if (threadId && eventThread && eventThread !== threadId) return;

        if (method === 'item/agentMessage/delta') {
          const delta = typeof params.delta === 'string' ? params.delta : '';
          if (delta) {
            streamedText += delta;
            callbacks?.onTextDelta?.(delta);
          }
        } else if (method === 'item/completed') {
          const item = params.item as Record<string, unknown> | undefined;
          if (item?.type === 'agentMessage' && typeof item.text === 'string' && !streamedText) {
            streamedText = item.text;
          }
        } else if (method === 'thread/tokenUsage/updated') {
          const tu = (params.tokenUsage as Record<string, unknown> | undefined)?.last as
            | Record<string, unknown>
            | undefined;
          if (tu) {
            const input = Number(tu.inputTokens ?? 0);
            const output = Number(tu.outputTokens ?? 0);
            usage = {
              inputTokens: input,
              outputTokens: output,
              cachedTokens: Number(tu.cachedInputTokens ?? 0),
              totalTokens: input + output,
            };
          }
        } else if (method === 'turn/completed') {
          resolveTurn();
        } else if (method === 'turn/aborted') {
          rejectTurn(new ProviderError(this.id, 'CANCELLED', 'Codex turn aborted'));
        } else if (method === 'turn/failed') {
          const errMsg = JSON.stringify(params.error ?? params);
          rejectTurn(classifyProviderError(this.id, errMsg));
        }
      },
      async (method) => {
        // Strictly reject ALL tool/command/file approval requests in Discord chat mode
        if (method.includes('Approval') || method.includes('requestApproval')) {
          return { decision: 'decline', approved: false };
        }
        return { cancelled: true };
      },
    );

    const onAbort = (): void => {
      if (threadId && turnId) {
        void client.request('turn/interrupt', { threadId, turnId }, 4000).catch(() => {});
      }
      rejectTurn(new ProviderError(this.id, 'CANCELLED', 'Cancelled by caller'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      onAbort();
      rejectTurn(new ProviderError(this.id, 'TIMEOUT', `Codex timed out after ${timeoutMs}ms`, true));
    }, timeoutMs);
    timer.unref();

    const tempImages = materializeTempImages(request.images);

    try {
      client.start();
      await client.request(
        'initialize',
        {
          clientInfo: { name: 'discord-bot-llm', version: '0.1.0' },
          capabilities: { experimentalApi: true },
        },
        20_000,
      );
      client.notify('initialized', {});

      let resumed = false;
      if (threadId) {
        try {
          await client.request(
            'thread/resume',
            {
              threadId,
              cwd: this.sandboxCwd,
              approvalPolicy: 'never',
              sandbox: 'read-only',
              excludeTurns: true,
              ...(request.systemPrompt ? { developerInstructions: request.systemPrompt } : {}),
            },
            20_000,
          );
          resumed = true;
        } catch {
          resumed = false;
          threadId = '';
        }
      }

      if (!resumed) {
        const started = (await client.request(
          'thread/start',
          {
            cwd: this.sandboxCwd,
            approvalPolicy: 'never',
            sandbox: 'read-only',
            ephemeral: isEphemeral,
            ...(model ? { model } : {}),
            ...(request.systemPrompt ? { developerInstructions: request.systemPrompt } : {}),
          },
          20_000,
        )) as { thread?: { id?: string }; threadId?: string };
        threadId = started.thread?.id ?? started.threadId ?? '';
      }

      // `developerInstructions` is already delivered natively as developer-role instructions on
      // `thread/start` and `thread/resume`; send ONLY `userPrompt` in `turn/start.input` so we
      // never duplicate the full persona text into user-turn history.
      const turnInput: Array<Record<string, unknown>> = [
        { type: 'text', text: request.userPrompt, text_elements: [] },
        ...tempImages.paths.map((imgPath) => ({ type: 'localImage', path: imgPath })),
      ];
      const turnStarted = (await client.request(
        'turn/start',
        {
          threadId,
          cwd: this.sandboxCwd,
          approvalPolicy: 'never',
          sandboxPolicy: { type: 'readOnly' },
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          input: turnInput,
        },
        30_000,
      )) as { turn?: { id?: string }; turnId?: string };
      turnId = turnStarted.turn?.id ?? turnStarted.turnId ?? '';

      await turnDone;

      return {
        provider: this.id,
        providerSessionId: isEphemeral ? '' : threadId,
        model,
        text: streamedText.trim(),
        usage,
        latencyMs: Date.now() - startMs,
      };
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      throw classifyProviderError(this.id, `${err instanceof Error ? err.message : String(err)}\n${client.getStderrTail()}`);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      await client.close();
      tempImages.cleanup();
    }
  }

  private async sendViaExec(
    request: SendMessageRequest,
    callbacks?: StreamCallbacks,
    signal?: AbortSignal,
  ): Promise<SendMessageResult> {
    const startMs = Date.now();
    const timeoutMs = request.timeoutMs ?? this.config.providers.timeoutMs;
    const model = request.model || this.config.providers.codex.defaultModel || undefined;
    const effort = request.effort || this.config.providers.codex.defaultEffort;
    const promptText = buildCombinedPrompt(
      request.systemPrompt,
      request.userPrompt,
      Boolean(request.providerSessionId),
      request.resumeSystemPrompt,
    );

    const isEphemeral = isEphemeralPurpose(request.purpose) && !request.providerSessionId;
    const args: string[] = request.providerSessionId
      ? ['exec', 'resume', request.providerSessionId]
      : ['exec'];

    const allowWebSearch = request.allowWebSearch === true && request.purpose === 'chat';
    const tempImages = materializeTempImages(request.images);

    args.push(
      '--json',
      '--sandbox',
      'read-only',
      '--skip-git-repo-check',
      '-c',
      'approval_policy="never"',
      '-c',
      'features.hooks=false',
      ...buildCodexWebSearchArgs(allowWebSearch),
    );
    if (isEphemeral) {
      args.push('--ephemeral');
    }
    for (const imgPath of tempImages.paths) {
      args.push('--image', imgPath);
    }
    if (model) args.push('--model', model);
    if (effort) args.push('-c', `model_reasoning_effort="${effort}"`);
    args.push(promptText);

    const env = buildSanitizedAgentEnv({ provider: 'codex' });
    let threadId = request.providerSessionId ?? '';
    let text = '';
    let usage: UsageStats | undefined;

    let res;
    try {
      res = await runStreamingProcess({
        provider: this.id,
        binary: this.config.providers.codex.binary,
        args,
        cwd: this.sandboxCwd,
        env,
        timeoutMs,
        signal,
        onStdoutLine: (line) => {
          let ev: Record<string, unknown>;
          try {
            ev = JSON.parse(line) as Record<string, unknown>;
          } catch {
            return;
          }
          if (typeof ev.thread_id === 'string') threadId = ev.thread_id;
          if (ev.type === 'item.completed' && ev.item && typeof ev.item === 'object') {
            const item = ev.item as Record<string, unknown>;
            if (item.type === 'agent_message' && typeof item.text === 'string') {
              text += item.text;
              callbacks?.onTextDelta?.(item.text);
            }
          } else if (ev.type === 'turn.completed' && ev.usage && typeof ev.usage === 'object') {
            const u = ev.usage as Record<string, unknown>;
            const inp = Number(u.input_tokens ?? 0);
            const out = Number(u.output_tokens ?? 0);
            usage = {
              inputTokens: inp,
              outputTokens: out,
              cachedTokens: Number(u.cached_input_tokens ?? 0),
              totalTokens: inp + out,
            };
          }
        },
      });
    } finally {
      tempImages.cleanup();
    }

    if (res.exitCode !== 0) {
      throw classifyProviderError(this.id, `${res.stderr}\n${res.stdout}`, res.exitCode);
    }

    return {
      provider: this.id,
      providerSessionId: isEphemeral ? '' : threadId,
      model,
      text: text.trim(),
      usage,
      latencyMs: Date.now() - startMs,
    };
  }

  public async dispose(): Promise<void> {
    // No persistent background resources
  }
}
