import { redactSecrets, type AppLogger } from '../../shared/logging/index.js';
import { validateExternalUrl, type HostnameLookupFn } from '../../shared/security/index.js';

export interface LinkedPageSummary {
    url: string;
    title?: string;
    snippet: string;
}

export type FetchLike = typeof fetch;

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
    // Strip unmatched trailing ')' so "(https://example.com)" works while preserving balanced "(wiki)"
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

async function readBodyBounded(response: Response, maxBytes: number): Promise<string> {
    if (!response.body) {
        const text = await response.text();
        return text.slice(0, maxBytes);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: false });
    let bytesRead = 0;
    let out = '';

    try {
        while (bytesRead < maxBytes) {
            const { value, done } = await reader.read();
            if (done) break;
            if (!value) continue;
            const remaining = maxBytes - bytesRead;
            const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
            bytesRead += slice.byteLength;
            out += decoder.decode(slice, { stream: true });
            if (bytesRead >= maxBytes) {
                await reader.cancel().catch(() => {});
                break;
            }
        }
        out += decoder.decode();
    } finally {
        reader.releaseLock();
    }
    return out;
}

async function fetchSingleSafeUrl(
    rawUrl: string,
    options: FetchSafeLinkedPagesOptions,
): Promise<LinkedPageSummary | null> {
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    const maxBytes = options.maxBytes ?? 262_144;
    const maxRedirects = options.maxRedirects ?? 3;

    const controller = new AbortController();
    const onParentAbort = (): void => controller.abort(options.signal?.reason);
    if (options.signal) {
        if (options.signal.aborted) return null;
        options.signal.addEventListener('abort', onParentAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(new Error('Link fetch timeout')), options.timeoutMs);

    try {
        let currentUrl = rawUrl;
        let response: Response | null = null;

        for (let hop = 0; hop <= maxRedirects; hop++) {
            const check = await validateExternalUrl(currentUrl, {
                allowedDomains: options.allowedDomains,
                blockedDomains: options.blockedDomains,
                lookup: options.lookup,
            });
            if (!check.ok) {
                options.logger?.debug('Skipped unsafe or disallowed link', {
                    reason: check.reason,
                    url: redactSecrets(currentUrl),
                });
                return null;
            }

            response = await fetchImpl(check.url.toString(), {
                method: 'GET',
                redirect: 'manual',
                signal: controller.signal,
                headers: {
                    'user-agent': 'DiscordBotLLM-LinkReader/1.0 (+read-only)',
                    accept: 'text/html, text/plain, application/json;q=0.8',
                },
            });

            if (response.status >= 300 && response.status < 400) {
                const location = response.headers.get('location');
                await response.body?.cancel().catch(() => {});
                if (!location || hop === maxRedirects) {
                    return null;
                }
                currentUrl = new URL(location, check.url).toString();
                continue;
            }
            break;
        }

        if (!response || !response.ok) {
            await response?.body?.cancel().catch(() => {});
            return null;
        }

        const contentType = response.headers.get('content-type');
        if (!isReadableContentType(contentType)) {
            await response.body?.cancel().catch(() => {});
            return null;
        }

        const rawBody = await readBodyBounded(response, maxBytes);
        const isHtml =
            !contentType ||
            contentType.toLowerCase().includes('html') ||
            /<html[\s>]|<body[\s>]|<title[\s>]/i.test(rawBody.slice(0, 1024));

        const extracted = isHtml
            ? stripHtmlToReadableText(rawBody)
            : { text: rawBody.replace(/\s+/g, ' ').trim() };

        const safeSnippet = redactSecrets(extracted.text).slice(0, options.maxChars).trim();
        if (!safeSnippet && !extracted.title) {
            return null;
        }

        return {
            url: redactSecrets(currentUrl),
            title: extracted.title ? redactSecrets(extracted.title) : undefined,
            snippet: safeSnippet || '(頁面無可讀文字內容)',
        };
    } catch (err) {
        options.logger?.debug('Link fetch failed', {
            url: redactSecrets(rawUrl),
            reason: err instanceof Error ? err.message : String(err),
        });
        return null;
    } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onParentAbort);
    }
}

/**
 * Fetches read-only plain-text summaries for public HTTP(S) links with strict SSRF protection.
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
