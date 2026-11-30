import { redactSecrets, type AppLogger } from '../../shared/logging/index.js';
import {
    safeHttpFetch,
    sanitizeUrlForLog,
    type FetchLike,
    type HostnameLookupFn,
} from '../../shared/security/index.js';

export type { FetchLike };

export interface LinkedPageSummary {
    url: string;
    title?: string;
    snippet: string;
}

export interface FetchSafeLinkedPagesOptions {
    timeoutMs: number;
    maxChars: number;
    maxBytes?: number;
    maxRedirects?: number;
    allowedDomains?: readonly string[];
    blockedDomains?: readonly string[];
    fetchImpl?: FetchLike;
    lookup?: HostnameLookupFn;
    logger?: AppLogger;
    signal?: AbortSignal;
}

const RAW_URL_RE = /https?:\/\/[^\s<>"'`，。！？；：（）【】《》「」『』、]+/gi;
const TRAILING_PUNCT_RE = /[.,!?;:\]}'"，。！？；：）】》]+$/;

function trimUrlTrailingPunctuation(raw: string): string {
    let url = raw.replace(TRAILING_PUNCT_RE, '');
    while (url.endsWith(')')) {
        const opens = (url.match(/\(/g) ?? []).length;
        const closes = (url.match(/\)/g) ?? []).length;
        if (closes > opens) {
            url = url.slice(0, -1).replace(TRAILING_PUNCT_RE, '');
        } else {
            break;
        }
    }
    return url;
}

/**
 * Extracts up to `maxUrls` unique HTTP(S) URLs from incoming message text.
 */
export function extractHttpUrls(text: string, maxUrls: number): string[] {
    if (maxUrls <= 0 || !text) return [];
    const seen = new Set<string>();
    const results: string[] = [];
    for (const match of text.matchAll(RAW_URL_RE)) {
        const candidate = trimUrlTrailingPunctuation(match[0]);
        if (!candidate || seen.has(candidate)) continue;
        try {
            const parsed = new URL(candidate);
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
            const normalized = parsed.toString();
            if (seen.has(normalized)) continue;
            seen.add(normalized);
            results.push(normalized);
            if (results.length >= maxUrls) break;
        } catch {
            // Skip malformed URLs
        }
    }
    return results;
}

function decodeHtmlEntities(input: string): string {
    return input
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, "'")
        .replace(/&#(\d+);/g, (_m, dec: string) => {
            const code = Number.parseInt(dec, 10);
            return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
        })
        .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
            const code = Number.parseInt(hex, 16);
            return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
        });
}

/**
 * Converts HTML into plain readable text and extracts `<title>` when present.
 */
export function stripHtmlToReadableText(html: string): { title?: string; text: string } {
    const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
    const title = titleMatch?.[1]
        ? decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, ' ').trim()
        : undefined;

    const cleaned = html
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<(script|style|noscript|svg|iframe|template)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<(?:br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article)\b[^>]*>/gi, '\n')
        .replace(/<[^>]+>/g, ' ');

    const decoded = decodeHtmlEntities(cleaned)
        .replace(/[ \t\r\f\v]+/g, ' ')
        .replace(/\n[ \t]+/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();

    return {
        title: title && title.length > 0 ? title.slice(0, 180) : undefined,
        text: decoded,
    };
}

function isReadableContentType(contentType: string | null): boolean {
    if (!contentType) return true;
    const mime = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
    return (
        mime.startsWith('text/') ||
        mime === 'application/json' ||
        mime === 'application/xml' ||
        mime === 'application/xhtml+xml' ||
        mime === 'application/rss+xml' ||
        mime === 'application/atom+xml'
    );
}

async function fetchSingleSafeUrl(
    rawUrl: string,
    options: FetchSafeLinkedPagesOptions,
): Promise<LinkedPageSummary | null> {
    const res = await safeHttpFetch(rawUrl, {
        timeoutMs: options.timeoutMs,
        maxBytes: options.maxBytes ?? 262_144,
        maxRedirects: options.maxRedirects ?? 3,
        allowedDomains: options.allowedDomains,
        blockedDomains: options.blockedDomains,
        acceptContentType: isReadableContentType,
        headers: {
            'user-agent': 'DiscordBotLLM-LinkReader/1.0 (+read-only)',
            accept: 'text/html, text/plain, application/json;q=0.8',
        },
        fetchImpl: options.fetchImpl,
        lookup: options.lookup,
        signal: options.signal,
        onDiagnostic: (reason, safeUrl) => {
            options.logger?.debug('Skipped unsafe or failed link fetch', { reason, url: safeUrl });
        },
    });

    if (!res.ok) return null;

    const rawBody = res.body.toString('utf8');
    const isHtml =
        !res.contentType ||
        res.contentType.toLowerCase().includes('html') ||
        /<html[\s>]|<body[\s>]|<title[\s>]/i.test(rawBody.slice(0, 1024));

    const extracted = isHtml
        ? stripHtmlToReadableText(rawBody)
        : { text: rawBody.replace(/\s+/g, ' ').trim() };

    const safeSnippet = redactSecrets(extracted.text).slice(0, options.maxChars).trim();
    if (!safeSnippet && !extracted.title) {
        return null;
    }

    return {
        url: redactSecrets(sanitizeUrlForLog(res.finalUrl)),
        title: extracted.title ? redactSecrets(extracted.title) : undefined,
        snippet: safeSnippet || '(頁面無可讀文字內容)',
    };
}

/**
 * Fetches read-only plain-text summaries for public HTTP(S) links via shared SSRF-safe transport.
 * Intended to be invoked ONLY when `config.tools.readLinks` is explicitly enabled.
 */
export async function fetchSafeLinkedPages(
    urls: readonly string[],
    options: FetchSafeLinkedPagesOptions,
): Promise<LinkedPageSummary[]> {
    if (urls.length === 0) return [];
    const results: LinkedPageSummary[] = [];
    for (const url of urls) {
        if (options.signal?.aborted) break;
        const page = await fetchSingleSafeUrl(url, options);
        if (page) {
            results.push(page);
        }
    }
    return results;
}
