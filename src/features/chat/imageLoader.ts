import { redactSecrets, type AppLogger } from '../../shared/logging/index.js';
import { validateExternalUrl, type HostnameLookupFn } from '../../shared/security/index.js';
import type { FetchLike } from './linkReader.js';

export type SupportedImageMimeType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';

export interface ImageAttachmentRef {
    url: string;
    name?: string;
    contentType?: string;
    size?: number;
}

export interface LoadedImageInput {
    mimeType: SupportedImageMimeType;
    base64Data: string;
    name?: string;
    bytes: number;
}

export interface FetchSafeDiscordImagesOptions {
    maxImages: number;
    maxBytes: number;
    timeoutMs: number;
    maxRedirects?: number;
    fetchImpl?: FetchLike;
    lookup?: HostnameLookupFn;
    logger?: AppLogger;
    signal?: AbortSignal;
}

const TRUSTED_DISCORD_MEDIA_DOMAINS = [
    'cdn.discordapp.com',
    'media.discordapp.net',
    'images-ext-1.discordapp.net',
    'images-ext-2.discordapp.net',
];

const SUPPORTED_IMAGE_EXTENSIONS = /\.(?:png|jpe?g|webp|gif)$/i;

export function isSupportedImageAttachment(ref: ImageAttachmentRef): boolean {
    if (!ref.url) return false;
    const ct = ref.contentType?.split(';')[0]?.trim().toLowerCase() ?? '';
    if (ct === 'image/png' || ct === 'image/jpeg' || ct === 'image/jpg' || ct === 'image/webp' || ct === 'image/gif') {
        return true;
    }
    if (!ct && ref.name && SUPPORTED_IMAGE_EXTENSIONS.test(ref.name)) {
        return true;
    }
    try {
        const parsed = new URL(ref.url);
        if (!ct && SUPPORTED_IMAGE_EXTENSIONS.test(parsed.pathname)) {
            return true;
        }
    } catch {
        return false;
    }
    return false;
}

/**
 * Verifies real image binary magic bytes so disguised HTML/script/binary payloads are never forwarded.
 */
export function detectImageMimeFromMagic(bytes: Uint8Array): SupportedImageMimeType | null {
    if (bytes.byteLength < 12) return null;

    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
        bytes[0] === 0x89 &&
        bytes[1] === 0x50 &&
        bytes[2] === 0x4e &&
        bytes[3] === 0x47 &&
        bytes[4] === 0x0d &&
        bytes[5] === 0x0a &&
        bytes[6] === 0x1a &&
        bytes[7] === 0x0a
    ) {
        return 'image/png';
    }

    // JPEG: FF D8 FF
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
        return 'image/jpeg';
    }

    // GIF: GIF87a or GIF89a
    if (
        bytes[0] === 0x47 &&
        bytes[1] === 0x49 &&
        bytes[2] === 0x46 &&
        bytes[3] === 0x38 &&
        (bytes[4] === 0x37 || bytes[4] === 0x39) &&
        bytes[5] === 0x61
    ) {
        return 'image/gif';
    }

    // WEBP: RIFF....WEBP
    if (
        bytes[0] === 0x52 &&
        bytes[1] === 0x49 &&
        bytes[2] === 0x46 &&
        bytes[3] === 0x46 &&
        bytes[8] === 0x57 &&
        bytes[9] === 0x45 &&
        bytes[10] === 0x42 &&
        bytes[11] === 0x50
    ) {
        return 'image/webp';
    }

    return null;
}

async function readBinaryBounded(response: Response, maxBytes: number): Promise<Uint8Array | null> {
    const contentLengthHeader = response.headers.get('content-length');
    if (contentLengthHeader) {
        const declared = Number.parseInt(contentLengthHeader, 10);
        if (Number.isFinite(declared) && declared > maxBytes) {
            await response.body?.cancel().catch(() => {});
            return null;
        }
    }

    if (!response.body) {
        const buf = new Uint8Array(await response.arrayBuffer());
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

    const combined = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return combined;
}

async function fetchSingleDiscordImage(
    ref: ImageAttachmentRef,
    options: FetchSafeDiscordImagesOptions,
): Promise<LoadedImageInput | null> {
    if (!isSupportedImageAttachment(ref)) return null;
    if (ref.size !== undefined && ref.size > options.maxBytes) {
        options.logger?.debug('Skipped oversized Discord image attachment', {
            name: ref.name,
            size: ref.size,
            maxBytes: options.maxBytes,
        });
        return null;
    }

    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    const maxRedirects = options.maxRedirects ?? 2;
    const controller = new AbortController();
    const onParentAbort = (): void => controller.abort(options.signal?.reason);
    if (options.signal) {
        if (options.signal.aborted) return null;
        options.signal.addEventListener('abort', onParentAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(new Error('Image fetch timeout')), options.timeoutMs);

    try {
        let currentUrl = ref.url;
        let response: Response | null = null;

        for (let hop = 0; hop <= maxRedirects; hop++) {
            const check = await validateExternalUrl(currentUrl, {
                allowedDomains: TRUSTED_DISCORD_MEDIA_DOMAINS,
                lookup: options.lookup,
            });
            if (!check.ok) {
                options.logger?.debug('Blocked non-Discord or unsafe image URL', {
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
                    'user-agent': 'DiscordBotLLM-ImageReader/1.0 (+read-only)',
                    accept: 'image/png, image/jpeg, image/webp, image/gif',
                },
            });

            if (response.status >= 300 && response.status < 400) {
                const location = response.headers.get('location');
                await response.body?.cancel().catch(() => {});
                if (!location || hop === maxRedirects) return null;
                currentUrl = new URL(location, check.url).toString();
                continue;
            }
            break;
        }

        if (!response || !response.ok) {
            await response?.body?.cancel().catch(() => {});
            return null;
        }

        const bytes = await readBinaryBounded(response, options.maxBytes);
        if (!bytes || bytes.byteLength === 0) return null;

        const detectedMime = detectImageMimeFromMagic(bytes);
        if (!detectedMime) {
            options.logger?.debug('Rejected image attachment with unrecognized magic bytes', {
                name: ref.name,
            });
            return null;
        }

        return {
            mimeType: detectedMime,
            base64Data: Buffer.from(bytes).toString('base64'),
            name: ref.name,
            bytes: bytes.byteLength,
        };
    } catch (err) {
        options.logger?.debug('Discord image fetch failed', {
            name: ref.name,
            reason: err instanceof Error ? err.message : String(err),
        });
        return null;
    } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onParentAbort);
    }
}

/**
 * Downloads and verifies up to `maxImages` Discord CDN image attachments with SSRF,
 * domain allowlist, byte-size cap, and binary magic-byte verification.
 */
export async function fetchSafeDiscordImages(
    refs: readonly ImageAttachmentRef[],
    options: FetchSafeDiscordImagesOptions,
): Promise<LoadedImageInput[]> {
    if (options.maxImages <= 0 || refs.length === 0) return [];
    const seen = new Set<string>();
    const loaded: LoadedImageInput[] = [];

    for (const ref of refs) {
        if (options.signal?.aborted) break;
        if (!ref.url || seen.has(ref.url)) continue;
        seen.add(ref.url);
        const img = await fetchSingleDiscordImage(ref, options);
        if (img) {
            loaded.push(img);
            if (loaded.length >= options.maxImages) break;
        }
    }

    return loaded;
}
