import { redactSecrets, type AppLogger } from '../../shared/logging/index.js';
import { validateExternalUrl, type HostnameLookupFn } from '../../shared/security/index.js';
import type { FetchLike } from './linkReader.js';

export type SupportedAudioMimeType =
    | 'audio/ogg'
    | 'audio/mpeg'
    | 'audio/wav'
    | 'audio/mp4'
    | 'audio/flac'
    | 'audio/webm';

export type SupportedVideoMimeType =
    | 'video/mp4'
    | 'video/webm'
    | 'video/quicktime';

export type MediaKind = 'audio' | 'video';

export interface MediaAttachmentRef {
    url: string;
    name?: string;
    contentType?: string;
    size?: number;
}

export interface LoadedMediaInput {
    kind: MediaKind;
    mimeType: SupportedAudioMimeType | SupportedVideoMimeType;
    data: Buffer;
    name?: string;
    bytes: number;
}

export interface FetchSafeDiscordMediaOptions {
    allowAudio: boolean;
    allowVideo: boolean;
    maxAudio: number;
    audioMaxBytes: number;
    maxVideo: number;
    videoMaxBytes: number;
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

const AUDIO_EXTENSIONS = /\.(?:ogg|opus|mp3|wav|m4a|flac|weba)$/i;
const VIDEO_EXTENSIONS = /\.(?:mp4|webm|mov|m4v)$/i;

export function classifyMediaAttachmentRef(ref: MediaAttachmentRef): MediaKind | null {
    if (!ref.url) return null;
    const ct = ref.contentType?.split(';')[0]?.trim().toLowerCase() ?? '';
    if (
        ct === 'audio/ogg' ||
        ct === 'audio/opus' ||
        ct === 'audio/mpeg' ||
        ct === 'audio/mp3' ||
        ct === 'audio/wav' ||
        ct === 'audio/x-wav' ||
        ct === 'audio/wave' ||
        ct === 'audio/mp4' ||
        ct === 'audio/x-m4a' ||
        ct === 'audio/m4a' ||
        ct === 'audio/flac' ||
        ct === 'audio/webm'
    ) {
        return 'audio';
    }
    if (
        ct === 'video/mp4' ||
        ct === 'video/webm' ||
        ct === 'video/quicktime'
    ) {
        return 'video';
    }

    const nameHint = ref.name ?? '';
    if (nameHint && AUDIO_EXTENSIONS.test(nameHint)) return 'audio';
    if (nameHint && VIDEO_EXTENSIONS.test(nameHint)) return 'video';

    try {
        const pathname = new URL(ref.url).pathname;
        if (AUDIO_EXTENSIONS.test(pathname)) return 'audio';
        if (VIDEO_EXTENSIONS.test(pathname)) return 'video';
    } catch {
        return null;
    }
    return null;
}

export function isSupportedMediaAttachment(ref: MediaAttachmentRef): boolean {
    return classifyMediaAttachmentRef(ref) !== null;
}

/**
 * Verifies real binary audio/video magic bytes so disguised HTML/script/text files are never accepted.
 */
export function detectMediaFromMagic(
    bytes: Uint8Array,
    hintKind?: MediaKind | null,
): { kind: MediaKind; mimeType: SupportedAudioMimeType | SupportedVideoMimeType } | null {
    if (bytes.byteLength < 12) return null;

    // Ogg container (Discord voice messages & .ogg/.opus audio): "OggS"
    if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) {
        return { kind: 'audio', mimeType: 'audio/ogg' };
    }

    // WAV: "RIFF"...."WAVE"
    if (
        bytes[0] === 0x52 &&
        bytes[1] === 0x49 &&
        bytes[2] === 0x46 &&
        bytes[3] === 0x46 &&
        bytes[8] === 0x57 &&
        bytes[9] === 0x41 &&
        bytes[10] === 0x56 &&
        bytes[11] === 0x45
    ) {
        return { kind: 'audio', mimeType: 'audio/wav' };
    }

    // FLAC: "fLaC"
    if (bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) {
        return { kind: 'audio', mimeType: 'audio/flac' };
    }

    // MP3: "ID3" tag or MPEG audio frame sync
    if (
        (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) ||
        (bytes[0] === 0xff && (bytes[1] === 0xfb || bytes[1] === 0xf3 || bytes[1] === 0xf2))
    ) {
        return { kind: 'audio', mimeType: 'audio/mpeg' };
    }

    // EBML / WebM: 1A 45 DF A3
    if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
        if (hintKind === 'audio') {
            return { kind: 'audio', mimeType: 'audio/webm' };
        }
        return { kind: 'video', mimeType: 'video/webm' };
    }

    // ISO BMFF (MP4 / M4A / MOV): "ftyp" at offset 4..7
    if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
        const brand = String.fromCharCode(bytes[8]!, bytes[9]!, bytes[10]!, bytes[11]!);
        if (brand === 'qt  ') {
            return { kind: 'video', mimeType: 'video/quicktime' };
        }
        if (brand === 'M4A ' || brand === 'M4B ') {
            return { kind: 'audio', mimeType: 'audio/mp4' };
        }
        if (hintKind === 'audio') {
            return { kind: 'audio', mimeType: 'audio/mp4' };
        }
        return { kind: 'video', mimeType: 'video/mp4' };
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

async function fetchSingleDiscordMedia(
    ref: MediaAttachmentRef,
    expectedKind: MediaKind,
    maxBytes: number,
    options: FetchSafeDiscordMediaOptions,
): Promise<LoadedMediaInput | null> {
    if (ref.size !== undefined && ref.size > maxBytes) {
        options.logger?.debug('Skipped oversized Discord media attachment', {
            kind: expectedKind,
            name: ref.name,
            size: ref.size,
            maxBytes,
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
    const timer = setTimeout(() => controller.abort(new Error('Media fetch timeout')), options.timeoutMs);

    try {
        let currentUrl = ref.url;
        let response: Response | null = null;

        for (let hop = 0; hop <= maxRedirects; hop++) {
            const check = await validateExternalUrl(currentUrl, {
                allowedDomains: TRUSTED_DISCORD_MEDIA_DOMAINS,
                lookup: options.lookup,
            });
            if (!check.ok) {
                options.logger?.debug('Blocked non-Discord or unsafe media URL', {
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
                    'user-agent': 'DiscordBotLLM-MediaReader/1.0 (+read-only)',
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

        const bytes = await readBinaryBounded(response, maxBytes);
        if (!bytes || bytes.byteLength === 0) return null;

        const detected = detectMediaFromMagic(bytes, expectedKind);
        if (!detected) {
            options.logger?.debug('Rejected media attachment with unrecognized magic bytes', {
                name: ref.name,
            });
            return null;
        }

        // Enforce independent audio/video policy after magic-byte classification too!
        if (detected.kind === 'audio' && !options.allowAudio) return null;
        if (detected.kind === 'video' && !options.allowVideo) return null;

        return {
            kind: detected.kind,
            mimeType: detected.mimeType,
            data: Buffer.from(bytes),
            name: ref.name,
            bytes: bytes.byteLength,
        };
    } catch (err) {
        options.logger?.debug('Discord media fetch failed', {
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
 * Downloads and validates Discord CDN audio/video attachments with independent audio/video
 * switches, strict Discord CDN + SSRF enforcement, size caps, and magic-byte verification.
 */
export async function fetchSafeDiscordMedia(
    refs: readonly MediaAttachmentRef[],
    options: FetchSafeDiscordMediaOptions,
): Promise<LoadedMediaInput[]> {
    if ((!options.allowAudio && !options.allowVideo) || refs.length === 0) return [];

    const seen = new Set<string>();
    const results: LoadedMediaInput[] = [];
    let audioCount = 0;
    let videoCount = 0;

    for (const ref of refs) {
        if (options.signal?.aborted) break;
        if (!ref.url || seen.has(ref.url)) continue;
        seen.add(ref.url);

        const kind = classifyMediaAttachmentRef(ref);
        if (!kind) continue;
        if (kind === 'audio' && (!options.allowAudio || audioCount >= options.maxAudio)) continue;
        if (kind === 'video' && (!options.allowVideo || videoCount >= options.maxVideo)) continue;

        const maxBytes = kind === 'audio' ? options.audioMaxBytes : options.videoMaxBytes;
        const loaded = await fetchSingleDiscordMedia(ref, kind, maxBytes, options);
        if (!loaded) continue;

        if (loaded.kind === 'audio') {
            if (audioCount >= options.maxAudio) continue;
            audioCount++;
        } else {
            if (videoCount >= options.maxVideo) continue;
            videoCount++;
        }
        results.push(loaded);
    }

    return results;
}
