import type { AppLogger } from '../../shared/logging/index.js';
import {
    safeHttpFetch,
    type FetchLike,
    type HostnameLookupFn,
} from '../../shared/security/index.js';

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

function isImageContentType(contentType: string | null): boolean {
    if (!contentType) return true;
    const mime = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
    return mime.startsWith('image/') || mime === 'application/octet-stream';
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

    const res = await safeHttpFetch(ref.url, {
        timeoutMs: options.timeoutMs,
        maxBytes: options.maxBytes,
        maxRedirects: options.maxRedirects ?? 2,
        allowedDomains: TRUSTED_DISCORD_MEDIA_DOMAINS,
        acceptContentType: isImageContentType,
        headers: {
            'user-agent': 'DiscordBotLLM-ImageReader/1.0 (+read-only)',
            accept: 'image/png, image/jpeg, image/webp, image/gif',
        },
        fetchImpl: options.fetchImpl,
        lookup: options.lookup,
        signal: options.signal,
        onDiagnostic: (reason, safeUrl) => {
            options.logger?.debug('Blocked or failed Discord image fetch', { reason, url: safeUrl });
        },
    });

    if (!res.ok || res.body.byteLength === 0) return null;

    const detectedMime = detectImageMimeFromMagic(res.body);
    if (!detectedMime) {
        options.logger?.debug('Rejected image attachment with unrecognized magic bytes', {
            name: ref.name,
        });
        return null;
    }

    return {
        mimeType: detectedMime,
        base64Data: res.body.toString('base64'),
        name: ref.name,
        bytes: res.body.byteLength,
    };
}

/**
 * Downloads and verifies up to `maxImages` Discord CDN image attachments via shared SSRF-safe transport.
 */
export async function fetchSafeDiscordImages(
    refs: readonly ImageAttachmentRef[],
    options: FetchSafeDiscordImagesOptions,
): Promise<LoadedImageInput[]> {
    if (options.maxImages <= 0 || refs.length === 0) return [];
    const seen = new Set<string>();
    const loaded: LoadedImageInput[] = [];
    const maxAttempts = Math.max(options.maxImages * 2, options.maxImages + 2);
    let attempts = 0;

    for (const ref of refs) {
        if (options.signal?.aborted) break;
        if (attempts >= maxAttempts) break;
        if (!ref.url || seen.has(ref.url)) continue;
        seen.add(ref.url);
        attempts++;
        const img = await fetchSingleDiscordImage(ref, options);
        if (img) {
            loaded.push(img);
            if (loaded.length >= options.maxImages) break;
        }
    }

    return loaded;
}
