import http from 'node:http';
import https from 'node:https';
import type { Readable } from 'node:stream';
import zlib from 'node:zlib';
import {
    sanitizeUrlForLog,
    validateExternalUrl,
    type HostnameLookupFn,
} from './urlGuard.js';

export type FetchLike = typeof fetch;

export interface SafeHttpFetchOptions {
    timeoutMs: number;
    maxBytes: number;
    maxRedirects?: number;
    allowedDomains?: readonly string[];
    blockedDomains?: readonly string[];
    headers?: Record<string, string>;
    acceptContentType?: (contentType: string | null) => boolean;
    fetchImpl?: FetchLike;
    lookup?: HostnameLookupFn;
    signal?: AbortSignal;
    onDiagnostic?: (reason: string, safeUrl: string) => void;
}

export interface SafeHttpFetchResult {
    ok: true;
    finalUrl: string;
    status: number;
    contentType: string | null;
    body: Buffer;
}

export interface SafeHttpFetchFailure {
    ok: false;
    reason: string;
}

export type SafeHttpResponse = SafeHttpFetchResult | SafeHttpFetchFailure;

export interface PinnedHttpRequestOptions {
    url: URL;
    resolvedIp: string;
    family: 4 | 6;
    headers?: Record<string, string>;
    maxBytes: number;
    acceptContentType?: (contentType: string | null) => boolean;
    signal: AbortSignal;
}

type PinnedHopResult =
    | { kind: 'redirect'; status: number; location: string | null }
    | { kind: 'ok'; status: number; contentType: string | null; body: Buffer }
    | { kind: 'error'; reason: string };

function createDecompressionStream(
    encodingHeader: string | undefined,
    source: Readable,
): { stream: Readable; cleanup: () => void } | null {
    const enc = encodingHeader?.split(',')[0]?.trim().toLowerCase() ?? '';
    if (!enc || enc === 'identity') {
        return { stream: source, cleanup: () => {} };
    }
    if (enc === 'gzip' || enc === 'x-gzip') {
        const gunzip = zlib.createGunzip();
        source.pipe(gunzip);
        return { stream: gunzip, cleanup: () => gunzip.destroy() };
    }
    if (enc === 'deflate') {
        const inflate = zlib.createInflate();
        source.pipe(inflate);
        return { stream: inflate, cleanup: () => inflate.destroy() };
    }
    if (enc === 'br') {
        const brotli = zlib.createBrotliDecompress();
        source.pipe(brotli);
        return { stream: brotli, cleanup: () => brotli.destroy() };
    }
    return null;
}

/**
 * Performs a single HTTP(S) GET pinned directly to an already-validated IP address.
 * - Eliminates DNS Rebinding / TOCTOU by never re-resolving hostnames at socket connect time.
 * - Preserves exact HTTP `Host` header and HTTPS TLS SNI + full certificate verification.
 * - Bypasses environment HTTP(S)_PROXY settings by connecting directly via node:http/https.
 * - Enforces byte limits on BOTH compressed wire payload AND decompressed output (zip-bomb defense).
 */
export function executePinnedHttpRequest(options: PinnedHttpRequestOptions): Promise<PinnedHopResult> {
    return new Promise<PinnedHopResult>(resolve => {
        if (options.signal.aborted) {
            resolve({ kind: 'error', reason: 'aborted' });
            return;
        }

        const isHttps = options.url.protocol === 'https:';
        const defaultPort = isHttps ? 443 : 80;
        const port = options.url.port ? Number.parseInt(options.url.port, 10) : defaultPort;
        const pathWithQuery = `${options.url.pathname}${options.url.search}`;

        const reqHeaders: Record<string, string> = {
            'accept-encoding': 'gzip, deflate, br',
            connection: 'close',
            ...(options.headers ?? {}),
            host: options.url.host,
        };

        let settled = false;
        const finish = (res: PinnedHopResult): void => {
            if (settled) return;
            settled = true;
            options.signal.removeEventListener('abort', onAbort);
            resolve(res);
        };

        const req = isHttps
            ? https.request({
                  host: options.resolvedIp,
                  port,
                  family: options.family,
                  path: pathWithQuery,
                  method: 'GET',
                  servername: options.url.hostname,
                  rejectUnauthorized: true,
                  agent: false,
                  headers: reqHeaders,
              })
            : http.request({
                  host: options.resolvedIp,
                  port,
                  family: options.family,
                  path: pathWithQuery,
                  method: 'GET',
                  agent: false,
                  headers: reqHeaders,
              });

        const onAbort = (): void => {
            req.destroy();
            finish({ kind: 'error', reason: 'aborted_or_timeout' });
        };
        options.signal.addEventListener('abort', onAbort, { once: true });

        req.on('error', err => {
            finish({ kind: 'error', reason: err.message || 'network_error' });
        });

        req.on('response', res => {
            const status = res.statusCode ?? 0;

            if (status >= 300 && status < 400) {
                const rawLoc = res.headers.location;
                const location = Array.isArray(rawLoc) ? (rawLoc[0] ?? null) : (rawLoc ?? null);
                res.resume();
                res.destroy();
                finish({ kind: 'redirect', status, location });
                return;
            }

            if (status < 200 || status >= 300) {
                res.resume();
                res.destroy();
                finish({ kind: 'error', reason: `http_${status}` });
                return;
            }

            const rawCt = res.headers['content-type'];
            const contentType = Array.isArray(rawCt) ? (rawCt[0] ?? null) : (rawCt ?? null);
            if (options.acceptContentType && !options.acceptContentType(contentType)) {
                res.destroy();
                finish({ kind: 'error', reason: 'disallowed_content_type' });
                return;
            }

            const rawLen = res.headers['content-length'];
            const lenStr = Array.isArray(rawLen) ? rawLen[0] : rawLen;
            if (lenStr) {
                const declared = Number.parseInt(lenStr, 10);
                if (Number.isFinite(declared) && declared > options.maxBytes) {
                    res.destroy();
                    finish({ kind: 'error', reason: 'content_length_exceeded' });
                    return;
                }
            }

            // Cap compressed wire bytes as well to stop oversized compressed streams early
            let wireBytes = 0;
            res.on('data', (chunk: Buffer) => {
                wireBytes += chunk.byteLength;
                if (wireBytes > options.maxBytes) {
                    res.destroy();
                    req.destroy();
                    finish({ kind: 'error', reason: 'wire_size_exceeded' });
                }
            });

            const rawEnc = res.headers['content-encoding'];
            const encHeader = Array.isArray(rawEnc) ? rawEnc[0] : rawEnc;
            const decoded = createDecompressionStream(encHeader, res);
            if (!decoded) {
                res.destroy();
                finish({ kind: 'error', reason: 'unsupported_content_encoding' });
                return;
            }

            const chunks: Buffer[] = [];
            let decodedBytes = 0;

            decoded.stream.on('data', (chunk: Buffer | Uint8Array) => {
                if (settled) return;
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                decodedBytes += buf.byteLength;
                if (decodedBytes > options.maxBytes) {
                    decoded.cleanup();
                    res.destroy();
                    req.destroy();
                    finish({ kind: 'error', reason: 'decoded_size_exceeded' });
                    return;
                }
                chunks.push(buf);
            });

            decoded.stream.on('error', err => {
                decoded.cleanup();
                res.destroy();
                finish({ kind: 'error', reason: err.message || 'decode_error' });
            });

            decoded.stream.on('end', () => {
                finish({
                    kind: 'ok',
                    status,
                    contentType,
                    body: Buffer.concat(chunks, decodedBytes),
                });
            });
        });

        req.end();
    });
}

async function readFetchResponseBounded(response: Response, maxBytes: number): Promise<Buffer | null> {
    const contentLengthHeader = response.headers.get('content-length');
    if (contentLengthHeader) {
        const declared = Number.parseInt(contentLengthHeader, 10);
        if (Number.isFinite(declared) && declared > maxBytes) {
            await response.body?.cancel().catch(() => {});
            return null;
        }
    }

    if (!response.body) {
        const buf = Buffer.from(await response.arrayBuffer());
        return buf.byteLength <= maxBytes ? buf : null;
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;

    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (!value) continue;
            total += value.byteLength;
            if (total > maxBytes) {
                await reader.cancel().catch(() => {});
                return null;
            }
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }

    return Buffer.concat(chunks, total);
}

/**
 * Shared SSRF-protected read-only HTTP(S) fetcher used across link, image, and media loaders.
 * Re-validates every redirect hop against domain rules and private/reserved IP blocks,
 * pins TCP connections to validated IPs when using the built-in transport, and cleans up
 * sockets/streams deterministically on timeout, cancellation, or size overflow.
 */
export async function safeHttpFetch(
    rawUrl: string,
    options: SafeHttpFetchOptions,
): Promise<SafeHttpResponse> {
    const maxRedirects = options.maxRedirects ?? 3;
    const controller = new AbortController();
    const onParentAbort = (): void => controller.abort(options.signal?.reason);
    if (options.signal) {
        if (options.signal.aborted) {
            return { ok: false, reason: 'aborted' };
        }
        options.signal.addEventListener('abort', onParentAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(new Error('HTTP fetch timeout')), options.timeoutMs);

    try {
        let currentUrl = rawUrl;

        for (let hop = 0; hop <= maxRedirects; hop++) {
            const check = await validateExternalUrl(currentUrl, {
                allowedDomains: options.allowedDomains,
                blockedDomains: options.blockedDomains,
                lookup: options.lookup,
            });
            if (!check.ok) {
                options.onDiagnostic?.(check.reason, sanitizeUrlForLog(currentUrl));
                return { ok: false, reason: check.reason };
            }

            if (options.fetchImpl) {
                const response = await options.fetchImpl(check.url.toString(), {
                    method: 'GET',
                    redirect: 'manual',
                    signal: controller.signal,
                    headers: options.headers,
                });

                if (response.status >= 300 && response.status < 400) {
                    const location = response.headers.get('location');
                    await response.body?.cancel().catch(() => {});
                    if (!location || hop === maxRedirects) {
                        return { ok: false, reason: 'redirect_limit_or_missing_location' };
                    }
                    currentUrl = new URL(location, check.url).toString();
                    continue;
                }

                if (!response.ok) {
                    await response.body?.cancel().catch(() => {});
                    return { ok: false, reason: `http_${response.status}` };
                }

                const contentType = response.headers.get('content-type');
                if (options.acceptContentType && !options.acceptContentType(contentType)) {
                    await response.body?.cancel().catch(() => {});
                    return { ok: false, reason: 'disallowed_content_type' };
                }

                const body = await readFetchResponseBounded(response, options.maxBytes);
                if (!body) {
                    return { ok: false, reason: 'size_exceeded' };
                }

                return {
                    ok: true,
                    finalUrl: check.url.toString(),
                    status: response.status,
                    contentType,
                    body,
                };
            }

            const hopResult = await executePinnedHttpRequest({
                url: check.url,
                resolvedIp: check.resolvedIp,
                family: check.family,
                headers: options.headers,
                maxBytes: options.maxBytes,
                acceptContentType: options.acceptContentType,
                signal: controller.signal,
            });

            if (hopResult.kind === 'redirect') {
                if (!hopResult.location || hop === maxRedirects) {
                    return { ok: false, reason: 'redirect_limit_or_missing_location' };
                }
                currentUrl = new URL(hopResult.location, check.url).toString();
                continue;
            }

            if (hopResult.kind === 'error') {
                options.onDiagnostic?.(hopResult.reason, sanitizeUrlForLog(currentUrl));
                return { ok: false, reason: hopResult.reason };
            }

            return {
                ok: true,
                finalUrl: check.url.toString(),
                status: hopResult.status,
                contentType: hopResult.contentType,
                body: hopResult.body,
            };
        }

        return { ok: false, reason: 'redirect_limit_exceeded' };
    } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        options.onDiagnostic?.(reason, sanitizeUrlForLog(rawUrl));
        return { ok: false, reason };
    } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onParentAbort);
    }
}
