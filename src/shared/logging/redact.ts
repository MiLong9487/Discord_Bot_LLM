const SECRET_PATTERNS: RegExp[] = [
    // URL embedded credentials: https://user:pass@host
    /(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi,
    // Discord webhook / interaction callback URL tokens
    /(\/(?:webhooks|interactions)\/\d+\/)[^\s/?#"'<>]+/gi,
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
    /(Bearer\s+)[A-Za-z0-9._~+/-]{12,}=*/gi,
    // Sensitive URL query params
    /([?&](?:token|api_key|apikey|access_token|key)=)[^&#\s]+/gi,
    // PEM private key blocks
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    // Generic key=value / password: ... (stop before URL delimiters &/#)
    /((?:token|secret|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key|cookie)\s*[:=]\s*["']?)([^\s"',;&#]{8,})/gi,
];

const SENSITIVE_KEY_RE = /authorization|cookie|token|secret|password|passwd|api.?key|credential|requestbody/i;

export function redactSecrets(input: string): string {
    let out = input;
    for (let i = 0; i < SECRET_PATTERNS.length; i++) {
        const pattern = SECRET_PATTERNS[i]!;
        if (i === 0) {
            out = out.replace(pattern, '$1[REDACTED]@');
        } else if (i === 1 || i === 7 || i === 8 || i === 10) {
            out = out.replace(pattern, '$1[REDACTED]');
        } else {
            out = out.replace(pattern, '[REDACTED]');
        }
    }
    return out;
}

export function sanitizeForLog(value: unknown, seen = new WeakSet<object>(), depth = 0): unknown {
    if (typeof value === 'string') return redactSecrets(value);
    if (value === null || value === undefined || typeof value !== 'object') return value;
    if (depth > 8) return '[MAX_DEPTH]';
    if (seen.has(value)) return '[Circular]';

    seen.add(value);
    try {
        if (Array.isArray(value)) {
            return value.map(item => sanitizeForLog(item, seen, depth + 1));
        }

        const out: Record<string, unknown> = value instanceof Error
            ? {
                name: value.name,
                message: redactSecrets(value.message),
                ...(value.stack ? { stack: redactSecrets(value.stack) } : {}),
            }
            : {};

        for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
            out[key] = SENSITIVE_KEY_RE.test(key)
                ? '[REDACTED]'
                : sanitizeForLog(item, seen, depth + 1);
        }

        if (value instanceof Error && value.cause !== undefined) {
            out.cause = sanitizeForLog(value.cause, seen, depth + 1);
        }

        return out;
    } finally {
        seen.delete(value);
    }
}
