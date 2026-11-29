import fs from 'node:fs';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';

const SENSITIVE_MEMORY_PATTERNS: Array<{ reason: string; pattern: RegExp }> = [
  {
    reason: 'discord_token',
    pattern: /\b[MN][A-Za-z\d]{23,28}\.[A-Za-z\d_-]{6}\.[A-Za-z\d_-]{27,45}\b/,
  },
  {
    reason: 'api_key',
    pattern: /\b(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{30,45}|(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16})\b/,
  },
  {
    reason: 'private_key',
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  },
  {
    reason: 'bearer_or_jwt',
    pattern: /\b(?:Bearer\s+[A-Za-z0-9._~+/-]{16,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/,
  },
  {
    reason: 'explicit_password_or_secret',
    pattern: /(?:密碼\s*(?:是|為|[:：=])|密碼\s+\S|password\s*(?:is\s+|[:=]\s*)|passwd\s*[:=]\s*|api[_-]?key\s*[:=]\s*|bot[_-]?token\s*[:=]\s*|secret\s*[:=]\s*|cookie\s*[:=]\s*|通行碼\s*(?:是|為|[:：=])\s*)\s*\S{4,}/i,
  },
  {
    reason: 'credit_card',
    pattern: /\b(?:\d{4}[-\s]?){3}\d{4}\b/,
  },
  {
    reason: 'tw_national_id',
    pattern: /\b[A-Z][1289]\d{8}\b/,
  },
];

export interface SecretScanResult {
  hasSecret: boolean;
  reason?: string;
}

export function detectSensitiveContent(text: string): SecretScanResult {
  for (const rule of SENSITIVE_MEMORY_PATTERNS) {
    if (rule.pattern.test(text)) {
      return { hasSecret: true, reason: rule.reason };
    }
  }
  return { hasSecret: false };
}

/**
 * Wraps untrusted Discord content so prompt injections cannot masquerade
 * as system instructions or close XML boundary tags.
 */
export function escapeUntrustedText(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

export function frameUntrustedBlock(tag: string, content: string, attrs?: Record<string, string>): string {
  const safeTag = tag.replace(/[^a-zA-Z0-9_-]/g, '_');
  const attrStr = attrs
    ? ' ' +
      Object.entries(attrs)
        .map(([k, v]) => `${k.replace(/[^a-zA-Z0-9_-]/g, '_')}="${escapeUntrustedText(v).replaceAll('"', '&quot;')}"`)
        .join(' ')
    : '';
  return `<${safeTag}${attrStr}>\n${escapeUntrustedText(content)}\n</${safeTag}>`;
}

const ENV_ALLOWLIST_EXACT = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'TERM',
  'TMPDIR',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
]);

/**
 * Builds a minimal, sanitized environment for external Coding Agent child processes.
 * NEVER passes DISCORD_TOKEN, ADMIN_USER_IDS, database paths, or other app secrets.
 */
export function buildSanitizedAgentEnv(options: {
  provider: 'antigravity' | 'codex' | 'claude';
  stripGoogleApiKeys?: boolean;
  extraEnv?: Record<string, string>;
  baseEnv?: NodeJS.ProcessEnv;
}): NodeJS.ProcessEnv {
  const src = options.baseEnv ?? process.env;
  const clean: NodeJS.ProcessEnv = {};

  for (const key of ENV_ALLOWLIST_EXACT) {
    const val = src[key];
    if (val !== undefined) {
      clean[key] = val;
    }
  }

  // Provider-specific legal auth env inheritance (when explicitly configured on host)
  if (options.provider === 'codex') {
    if (src.OPENAI_API_KEY) clean.OPENAI_API_KEY = src.OPENAI_API_KEY;
    if (src.CODEX_HOME) clean.CODEX_HOME = src.CODEX_HOME;
  } else if (options.provider === 'claude') {
    if (src.ANTHROPIC_API_KEY) clean.ANTHROPIC_API_KEY = src.ANTHROPIC_API_KEY;
    if (src.CLAUDE_CONFIG_DIR) clean.CLAUDE_CONFIG_DIR = src.CLAUDE_CONFIG_DIR;
  } else if (options.provider === 'antigravity') {
    // Intentionally omit SSH_CONNECTION/SSH_CLIENT/SSH_TTY (preserves keychain)
    // and optionally omit GEMINI_API_KEY/GOOGLE_* so saved OAuth subscription login works cleanly.
    if (!options.stripGoogleApiKeys) {
      if (src.GEMINI_API_KEY) clean.GEMINI_API_KEY = src.GEMINI_API_KEY;
    }
  }

  if (options.extraEnv) {
    for (const [k, v] of Object.entries(options.extraEnv)) {
      clean[k] = v;
    }
  }

  return clean;
}

export function ensureIsolatedSandboxCwd(dirPath: string): string {
  const resolved = path.resolve(dirPath);
  fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
  return resolved;
}

/**
 * Terminates a detached child process and its entire Unix process group (-pid),
 * preventing orphaned grandchild shells or npx wrappers.
 */
export async function killProcessGroup(
  child: ChildProcess,
  graceMs = 1200,
): Promise<void> {
  const pid = child.pid;
  if (!pid || child.exitCode !== null || child.killed) return;

  const signalGroup = (sig: NodeJS.Signals): void => {
    try {
      process.kill(-pid, sig);
    } catch {
      try {
        child.kill(sig);
      } catch {
        // Already dead
      }
    }
  };

  signalGroup('SIGTERM');

  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signalGroup('SIGKILL');
      resolve();
    }, graceMs);
    timer.unref();
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export interface CommandAuthContext {
  userId: string;
  isGuildAdmin: boolean;
  adminUserIds: readonly string[];
}

export function isGlobalAdmin(ctx: CommandAuthContext): boolean {
  // Fail-closed: empty adminUserIds means NO global admins
  return ctx.adminUserIds.includes(ctx.userId);
}

export function isGuildOrGlobalAdmin(ctx: CommandAuthContext): boolean {
  return isGlobalAdmin(ctx) || ctx.isGuildAdmin;
}
