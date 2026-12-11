import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AppConfig } from '../../shared/config/schema.js';
import type { AppLogger as Logger } from '../../shared/logging/index.js';
import { buildSanitizedAgentEnv, ensureIsolatedSandboxCwd } from '../../shared/security/index.js';
import { probeBinaryVersion, runStreamingProcess } from './processRunner.js';
import {
  classifyProviderError,
  isEphemeralPurpose,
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

const CLAUDE_DISALLOWED_TOOLS_ALL =
  'Bash,Edit,Write,Read,Glob,Grep,WebFetch,WebSearch,NotebookEdit,Task,Agent,TodoWrite';
const CLAUDE_DISALLOWED_TOOLS_EXCEPT_SEARCH =
  'Bash,Edit,Write,Read,Glob,Grep,WebFetch,NotebookEdit,Task,Agent,TodoWrite';
const CLAUDE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Encodes a working directory path into Claude Code's `~/.claude/projects/<encoded>` folder name.
 */
export function encodeClaudeProjectDirName(cwd: string): string {
  return path.resolve(cwd).replace(/[^a-zA-Z0-9-]/g, '-');
}

/**
 * Resolves the exact on-disk transcript file and optional subdirectory for a single
 * Claude Code session strictly scoped to the bot's isolated `sandboxCwd`.
 * Rejects any non-UUID session ID to guarantee zero path traversal or cross-project deletion.
 */
export function resolveClaudeSessionPaths(
  sandboxCwd: string,
  sessionId: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): { projectDir: string; transcriptFile: string; sessionDir: string } | null {
  const trimmed = sessionId.trim();
  if (!CLAUDE_UUID_RE.test(trimmed)) return null;
  const claudeConfigDir =
    (baseEnv.CLAUDE_CONFIG_DIR ?? '').trim() || path.join(os.homedir(), '.claude');
  const projectDir = path.join(
    claudeConfigDir,
    'projects',
    encodeClaudeProjectDirName(sandboxCwd),
  );
  const transcriptFile = path.join(projectDir, `${trimmed}.jsonl`);
  const sessionDir = path.join(projectDir, trimmed);
  if (path.dirname(transcriptFile) !== projectDir || path.dirname(sessionDir) !== projectDir) {
    return null;
  }
  return { projectDir, transcriptFile, sessionDir };
}

/**
 * Builds Claude Code session persistence flags: disables disk persistence for one-shot tasks.
 */
export function buildClaudeSessionArgs(options: {
  providerSessionId?: string;
  purpose?: SendMessageRequest['purpose'];
}): string[] {
  if (options.providerSessionId) {
    return ['--resume', options.providerSessionId];
  }
  if (isEphemeralPurpose(options.purpose)) {
    return ['--no-session-persistence'];
  }
  return [];
}

/**
 * Builds strict Claude Code CLI tool-restriction arguments.
 * Host/file/shell/WebFetch/agent tools are ALWAYS disallowed; WebSearch is enabled ONLY when opted in.
 */
export function buildClaudeToolArgs(allowWebSearch: boolean): string[] {
  if (allowWebSearch) {
    return [
      '--tools',
      'WebSearch',
      '--allowedTools',
      'WebSearch',
      '--disallowedTools',
      CLAUDE_DISALLOWED_TOOLS_EXCEPT_SEARCH,
    ];
  }
  return ['--tools', '', '--disallowedTools', CLAUDE_DISALLOWED_TOOLS_ALL];
}

/**
 * Builds a single-line NDJSON user message payload for `claude -p --input-format stream-json`
 * containing text plus inline base64 image blocks (no temp files required).
 */
export function buildClaudeStreamJsonUserMessage(
  userPrompt: string,
  images: readonly ProviderImageInput[],
): string {
  const content: Array<Record<string, unknown>> = [{ type: 'text', text: userPrompt }];
  for (const img of images) {
    content.push({
      type: 'image',
      source: {
        type: 'base64',
        media_type: img.mimeType,
        data: img.base64Data,
      },
    });
  }
  return `${JSON.stringify({
    type: 'user',
    message: {
      role: 'user',
      content,
    },
  })}\n`;
}

export class ClaudeCodeProvider implements AgentProvider {
  public readonly id = 'claude' as const;
  public readonly displayName = 'Anthropic Claude Code';
  public readonly capabilities: ProviderCapabilities = {
    streaming: true,
    sessionResume: true,
    reasoningEffort: true,
    usageStats: true,
    supportsAudioVideo: false,
    toolRestrictionMode: 'schema_disabled',
    supportedEfforts: ['low', 'medium', 'high'],
  };

  private readonly sandboxCwd: string;
  private readonly emptyMcpConfigPath: string;

  constructor(
    private readonly config: AppConfig,
    private readonly logger: Logger,
  ) {
    this.sandboxCwd = ensureIsolatedSandboxCwd(config.paths.sandboxCwd);
    this.emptyMcpConfigPath = path.join(this.sandboxCwd, '.empty-mcp.json');
  }

  public async init(): Promise<void> {
    ensureIsolatedSandboxCwd(this.sandboxCwd);
    if (!fs.existsSync(this.emptyMcpConfigPath)) {
      fs.writeFileSync(this.emptyMcpConfigPath, JSON.stringify({ mcpServers: {} }), {
        encoding: 'utf8',
        mode: 0o600,
      });
    }
  }

  public async checkAvailability(): Promise<ProviderAvailability> {
    const checkedAt = new Date().toISOString();
    if (!this.config.providers.claude.enabled) {
      return { available: false, reason: 'disabled in config', checkedAt };
    }
    const probe = await probeBinaryVersion(this.config.providers.claude.binary, ['--version']);
    if (!probe.ok) {
      return { available: false, reason: probe.output || 'claude binary not found', checkedAt };
    }
    return { available: true, version: probe.output, checkedAt };
  }

  public async listModels(): Promise<ModelInfo[]> {
    return [
      { id: 'sonnet', label: 'Claude Sonnet (Default)', supportedEfforts: ['low', 'medium', 'high'], isDefault: true },
      { id: 'opus', label: 'Claude Opus', supportedEfforts: ['low', 'medium', 'high'] },
      { id: 'haiku', label: 'Claude Haiku', supportedEfforts: ['low', 'medium'] },
    ];
  }

  public async createSession(input: CreateSessionInput): Promise<ProviderSessionHandle> {
    return {
      provider: this.id,
      providerSessionId: '',
      model: input.model ?? this.config.providers.claude.defaultModel,
      effort: input.effort ?? this.config.providers.claude.defaultEffort,
      createdAt: new Date().toISOString(),
    };
  }

  public async resumeSession(input: ResumeSessionInput): Promise<ProviderSessionHandle> {
    return {
      provider: this.id,
      providerSessionId: input.providerSessionId,
      model: input.model ?? this.config.providers.claude.defaultModel,
      effort: input.effort ?? this.config.providers.claude.defaultEffort,
      createdAt: new Date().toISOString(),
    };
  }

  public async terminateSession(providerSessionId: string): Promise<void> {
    const targets = resolveClaudeSessionPaths(this.sandboxCwd, providerSessionId);
    if (!targets) return;
    try {
      fs.rmSync(targets.transcriptFile, { force: true });
      fs.rmSync(targets.sessionDir, { recursive: true, force: true });
      const indexPath = path.join(targets.projectDir, 'sessions-index.json');
      if (fs.existsSync(indexPath)) {
        const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as {
          entries?: Array<{ sessionId?: string }>;
          [key: string]: unknown;
        };
        if (Array.isArray(parsed.entries)) {
          const filtered = parsed.entries.filter((e) => e?.sessionId !== providerSessionId.trim());
          if (filtered.length !== parsed.entries.length) {
            fs.writeFileSync(indexPath, JSON.stringify({ ...parsed, entries: filtered }, null, 2), {
              encoding: 'utf8',
              mode: 0o600,
            });
          }
        }
      }
    } catch (err) {
      this.logger.debug('Claude Code session cleanup failed (non-fatal)', {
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
    await this.init();
    const startMs = Date.now();
    const timeoutMs = request.timeoutMs ?? this.config.providers.timeoutMs;
    const model = request.model || this.config.providers.claude.defaultModel || 'sonnet';
    const rawEffort = request.effort || this.config.providers.claude.defaultEffort;
    const claudeEffort = rawEffort === 'xhigh' || rawEffort === 'max' ? 'high' : rawEffort;

    const allowWebSearch = request.allowWebSearch === true && request.purpose === 'chat';
    const hasImages = Boolean(request.images && request.images.length > 0);
    const stdinData = hasImages
      ? buildClaudeStreamJsonUserMessage(request.userPrompt, request.images!)
      : undefined;

    const args: string[] = hasImages
      ? ['-p', '--input-format', 'stream-json']
      : ['-p', request.userPrompt];

    args.push(
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      ...buildClaudeToolArgs(allowWebSearch),
      '--permission-mode',
      'dontAsk',
      '--disable-slash-commands',
      '--strict-mcp-config',
      '--mcp-config',
      this.emptyMcpConfigPath,
      '--system-prompt',
      request.systemPrompt,
      '--system-prompt-snapshot',
      'off',
      '--model',
      model,
    );

    const isEphemeral = isEphemeralPurpose(request.purpose) && !request.providerSessionId;
    if (claudeEffort) {
      args.push('--effort', claudeEffort);
    }

    args.push(
      ...buildClaudeSessionArgs({
        providerSessionId: request.providerSessionId,
        purpose: request.purpose,
      }),
    );

    const env = buildSanitizedAgentEnv({ provider: 'claude' });
    let sessionId = request.providerSessionId ?? '';
    let streamedText = '';
    let finalText = '';
    let usage: UsageStats | undefined;
    let errorDetail = '';

    const res = await runStreamingProcess({
      provider: this.id,
      binary: this.config.providers.claude.binary,
      args,
      cwd: this.sandboxCwd,
      env,
      stdinData,
      timeoutMs,
      signal,
      onStdoutLine: (line) => {
        let ev: Record<string, unknown>;
        try {
          ev = JSON.parse(line) as Record<string, unknown>;
        } catch {
          return;
        }

        if (typeof ev.session_id === 'string' && ev.session_id.length > 0) {
          sessionId = ev.session_id;
        }

        // Streaming partial event
        if (ev.type === 'stream_event' && ev.event && typeof ev.event === 'object') {
          const inner = ev.event as Record<string, unknown>;
          if (inner.type === 'content_block_delta' && inner.delta && typeof inner.delta === 'object') {
            const delta = inner.delta as Record<string, unknown>;
            if (delta.type === 'text_delta' && typeof delta.text === 'string') {
              streamedText += delta.text;
              callbacks?.onTextDelta?.(delta.text);
            }
          }
        } else if (ev.type === 'result') {
          if (ev.is_error === true) {
            errorDetail = String(ev.result ?? ev.error ?? 'claude error');
          } else if (typeof ev.result === 'string') {
            finalText = ev.result;
          }
          if (ev.usage && typeof ev.usage === 'object') {
            const u = ev.usage as Record<string, unknown>;
            const inp = Number(u.input_tokens ?? 0);
            const out = Number(u.output_tokens ?? 0);
            const cached = Number(u.cache_read_input_tokens ?? 0);
            usage = {
              inputTokens: inp,
              outputTokens: out,
              cachedTokens: cached,
              totalTokens: inp + out,
            };
          }
        }
      },
    });

    if (res.exitCode !== 0 || errorDetail) {
      this.logger.warn('Claude Code turn failed', { exitCode: res.exitCode });
      throw classifyProviderError(this.id, `${errorDetail}\n${res.stderr}`, res.exitCode);
    }

    return {
      provider: this.id,
      providerSessionId: isEphemeral ? '' : sessionId,
      model,
      text: (finalText || streamedText).trim(),
      usage,
      latencyMs: Date.now() - startMs,
    };
  }

  public async dispose(): Promise<void> {
    // Nothing persistent to release
  }
}
