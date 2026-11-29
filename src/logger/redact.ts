const SECRET_PATTERNS: RegExp[] = [
  // Discord Bot tokens (base64.timestamp.hmac)
  /\b[MN][A-Za-z\d]{23,28}\.[A-Za-z\d_-]{6}\.[A-Za-z\d_-]{27,45}\b/g,
  // OpenAI / Anthropic / Stripe-like API keys
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g,
  // Google API keys
  /\bAIza[0-9A-Za-z_-]{30,45}\b/g,
  // GitHub tokens
  /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}\b/g,
  // AWS access keys
  /\bAKIA[0-9A-Z]{16}\b/g,
  // Bearer tokens
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi,
  // PEM private key headers
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  // Generic key=value / password: ...
  /((?:token|secret|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key|cookie)\s*[:=]\s*["']?)([^\s"',;]{8,})/gi,
];

export function redactSecrets(input: string): string {
  let out = input;
  for (let i = 0; i < SECRET_PATTERNS.length; i++) {
    const pattern = SECRET_PATTERNS[i]!;
    if (i === SECRET_PATTERNS.length - 1) {
      out = out.replace(pattern, '$1[REDACTED]');
    } else {
      out = out.replace(pattern, '[REDACTED]');
    }
  }
  return out;
}

export function sanitizeForLog(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[MAX_DEPTH]';
  if (typeof value === 'string') return redactSecrets(value);
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactSecrets(value.message),
      stack: value.stack ? redactSecrets(value.stack) : undefined,
    };
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeForLog(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (/(?:token|secret|password|apikey|api_key|authorization|cookie|credential)/i.test(k)) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = sanitizeForLog(v, depth + 1);
    }
  }
  return out;
}
