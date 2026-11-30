import { describe, expect, it, vi } from 'vitest';
import { executeStatusAction } from '../src/commands/status/index.js';
import {
    detectImageMimeFromMagic,
    detectMediaFromMagic,
    extractHttpUrls,
    fetchSafeDiscordImages,
    fetchSafeDiscordMedia,
    fetchSafeLinkedPages,
    stripHtmlToReadableText,
    type FetchLike,
} from '../src/features/chat/api.js';
import {
    buildAcpPromptBlocks,
    buildAgySettingsForTurn,
    buildClaudeStreamJsonUserMessage,
    buildClaudeToolArgs,
    buildCodexWebSearchArgs,
    MockProvider,
} from '../src/features/providers/api.js';
import { loadConfig } from '../src/shared/config/index.js';
import {
    isPrivateOrReservedIp,
    makeChannelScope,
    validateExternalUrl,
    type HostnameLookupFn,
} from '../src/shared/security/index.js';
import { createMemoryAdapter, createTestHarness } from './helpers.js';

describe('Configurable Web Search & Link Reading Options', () => {
    it('Defaults both webSearch and readLinks to false and parses CHAT_* env toggles independently', () => {
        const defaults = loadConfig({ loadDotenv: false, configPath: '', env: {} });
        expect(defaults.tools.webSearch).toBe(false);
        expect(defaults.tools.readLinks).toBe(false);

        const searchOnly = loadConfig({
            loadDotenv: false,
            configPath: '',
            env: {
                CHAT_WEB_SEARCH: 'true',
                CHAT_READ_LINKS: 'false',
            },
        });
        expect(searchOnly.tools.webSearch).toBe(true);
        expect(searchOnly.tools.readLinks).toBe(false);

        const both = loadConfig({
            loadDotenv: false,
            configPath: '',
            env: {
                CHAT_WEB_SEARCH: 'false',
                CHAT_READ_LINKS: 'true',
                CHAT_LINK_ALLOWED_DOMAINS: 'example.com, wikipedia.org',
                CHAT_LINK_BLOCKED_DOMAINS: 'evil.example.com',
            },
        });
        expect(both.tools.webSearch).toBe(false);
        expect(both.tools.readLinks).toBe(true);
        expect(both.tools.allowedLinkDomains).toEqual(['example.com', 'wikipedia.org']);
        expect(both.tools.blockedLinkDomains).toEqual(['evil.example.com']);
    });

    it('Enforces strict SSRF defenses on URLs, IPs, DNS results, and redirects', async () => {
        expect(isPrivateOrReservedIp('127.0.0.1')).toBe(true);
        expect(isPrivateOrReservedIp('10.0.0.5')).toBe(true);
        expect(isPrivateOrReservedIp('169.254.169.254')).toBe(true);
        expect(isPrivateOrReservedIp('172.16.0.1')).toBe(true);
        expect(isPrivateOrReservedIp('192.168.1.1')).toBe(true);
        expect(isPrivateOrReservedIp('::1')).toBe(true);
        expect(isPrivateOrReservedIp('fc00::1')).toBe(true);
        expect(isPrivateOrReservedIp('fe80::1')).toBe(true);
        expect(isPrivateOrReservedIp('::ffff:127.0.0.1')).toBe(true);
        expect(isPrivateOrReservedIp('93.184.216.34')).toBe(false);
        expect(isPrivateOrReservedIp('2606:2800:220:1:248:1893:25c8:1946')).toBe(false);

        const publicLookup: HostnameLookupFn = async host => {
            if (host === 'rebind.example') return [{ address: '127.0.0.1', family: 4 }];
            if (host === 'metadata-alias.example') return [{ address: '169.254.169.254', family: 4 }];
            return [{ address: '93.184.216.34', family: 4 }];
        };

        const blockedCases = [
            'file:///etc/passwd',
            'ftp://example.com/file',
            'http://user:pass@example.com/',
            'http://localhost:8080/admin',
            'http://service.internal/secret',
            'http://127.0.0.1:3000/',
            'http://169.254.169.254/latest/meta-data/',
            'http://[::1]/',
            'http://rebind.example/secret',
            'http://metadata-alias.example/',
        ];
        for (const raw of blockedCases) {
            const res = await validateExternalUrl(raw, { lookup: publicLookup });
            expect(res.ok, `Expected SSRF guard to block ${raw}`).toBe(false);
        }

        const okPublic = await validateExternalUrl('https://docs.example.com/news', {
            allowedDomains: ['example.com'],
            lookup: publicLookup,
        });
        expect(okPublic.ok).toBe(true);

        const blockedByAllowlist = await validateExternalUrl('https://other.org/news', {
            allowedDomains: ['example.com'],
            lookup: publicLookup,
        });
        expect(blockedByAllowlist.ok).toBe(false);

        // Redirect from public URL to private localhost MUST be blocked before following!
        const fetchMock = vi.fn<FetchLike>(async url => {
            const u = String(url);
            if (u.startsWith('https://public.example/go')) {
                return new Response(null, {
                    status: 302,
                    headers: { location: 'http://127.0.0.1/internal-secret' },
                });
            }
            return new Response('SHOULD NEVER REACH', { status: 200 });
        });

        const pages = await fetchSafeLinkedPages(['https://public.example/go'], {
            timeoutMs: 3000,
            maxChars: 500,
            fetchImpl: fetchMock,
            lookup: publicLookup,
        });
        expect(pages).toHaveLength(0);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('Extracts clean URLs and strips HTML scripts/styles safely', () => {
        const urls = extractHttpUrls(
            '看看這篇 (https://en.wikipedia.org/wiki/Apex_Legends_(video_game)) 還有 https://example.com/a，重複 https://example.com/a',
            3,
        );
        expect(urls).toEqual([
            'https://en.wikipedia.org/wiki/Apex_Legends_(video_game)',
            'https://example.com/a',
        ]);

        const parsed = stripHtmlToReadableText(
            '<html><head><title>Patch Notes &amp; News</title><style>body{color:red}</style></head><body><script>alert(1)</script><h1>Season 25</h1><p>Buffed R-301.</p></body></html>',
        );
        expect(parsed.title).toBe('Patch Notes & News');
        expect(parsed.text).toContain('Season 25');
        expect(parsed.text).toContain('Buffed R-301.');
        expect(parsed.text).not.toContain('alert(1)');
        expect(parsed.text).not.toContain('color:red');
    });

    it('Provider CLI flag builders toggle web search cleanly without ever enabling host tools or WebFetch', () => {
        const claudeOff = buildClaudeToolArgs(false);
        expect(claudeOff).toContain('--tools');
        expect(claudeOff).toContain('');
        expect(claudeOff).not.toContain('--allowedTools');
        const claudeOffDisallowed = claudeOff[claudeOff.indexOf('--disallowedTools') + 1]!;
        expect(claudeOffDisallowed).toContain('WebSearch');
        expect(claudeOffDisallowed).toContain('WebFetch');
        expect(claudeOffDisallowed).toContain('Bash');

        const claudeOn = buildClaudeToolArgs(true);
        expect(claudeOn).toContain('--tools');
        expect(claudeOn).toContain('WebSearch');
        expect(claudeOn).toContain('--allowedTools');
        const claudeOnDisallowed = claudeOn[claudeOn.indexOf('--disallowedTools') + 1]!;
        expect(claudeOnDisallowed).not.toContain('WebSearch');
        expect(claudeOnDisallowed).toContain('WebFetch');
        expect(claudeOnDisallowed).toContain('Bash');
        expect(claudeOnDisallowed).toContain('Read');
        expect(claudeOnDisallowed).toContain('Write');

        expect(buildCodexWebSearchArgs(false)).toEqual(['-c', 'web_search="disabled"']);
        expect(buildCodexWebSearchArgs(true)).toEqual(['-c', 'web_search="live"']);
    });

    it('ConversationService respects webSearch=true + readLinks=false (no link fetching) vs readLinks=true (framed untrusted summary)', async () => {
        const publicLookup: HostnameLookupFn = async () => [{ address: '93.184.216.34', family: 4 }];
        const fetchMock = vi.fn<FetchLike>(async () =>
            new Response('<html><head><title>Apex Patch</title></head><body><p>New ranked split live today.</p></body></html>', {
                status: 200,
                headers: { 'content-type': 'text/html; charset=utf-8' },
            }),
        );

        // Case 1: webSearch=true, readLinks=false
        const mock1 = new MockProvider({ id: 'antigravity', responder: () => '剛剛幫你查了最新消息！' });
        const h1 = createTestHarness({
            providers: [mock1],
            primaryProvider: 'antigravity',
            fallbackOrder: ['antigravity'],
            toolsOverrides: { webSearch: true, readLinks: false },
            fetchImpl: fetchMock,
            urlLookup: publicLookup,
        });
        const scope = makeChannelScope('guild-tools', 'chan-tools');
        const out1 = createMemoryAdapter();

        await h1.runtime.conversation.handleIncomingMessage({
            messageId: 'tool-msg-1',
            scope,
            authorId: 'u1',
            authorName: 'Alice',
            authorIsBot: false,
            content: '<@bot> 幫我查今天新聞，順便有連結 https://example.com/patch',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            nowMs: 1_700_000_000_000,
            adapter: out1.adapter,
        });

        expect(fetchMock).not.toHaveBeenCalled();
        expect(mock1.calls).toHaveLength(1);
        expect(mock1.calls[0]!.request.allowWebSearch).toBe(true);
        expect(mock1.calls[0]!.request.systemPrompt).toContain('即時上網搜尋（已開啟）');
        expect(mock1.calls[0]!.request.systemPrompt).toContain('讀取連結內容（已關閉）');
        expect(mock1.calls[0]!.request.userPrompt).not.toContain('<untrusted_linked_pages');

        const status1 = executeStatusAction(h1.runtime, scope);
        expect(status1).toContain('上網搜尋 ✅ 開啟');
        expect(status1).toContain('讀取連結 ⛔ 關閉');
        await h1.cleanup();

        // Case 2: webSearch=false, readLinks=true
        const mock2 = new MockProvider({ id: 'antigravity', responder: () => '看了一下連結是在講新賽季！' });
        const h2 = createTestHarness({
            providers: [mock2],
            primaryProvider: 'antigravity',
            fallbackOrder: ['antigravity'],
            toolsOverrides: { webSearch: false, readLinks: true },
            fetchImpl: fetchMock,
            urlLookup: publicLookup,
        });
        const out2 = createMemoryAdapter();

        await h2.runtime.conversation.handleIncomingMessage({
            messageId: 'tool-msg-2',
            scope,
            authorId: 'u1',
            authorName: 'Alice',
            authorIsBot: false,
            content: '<@bot> 幫我看這篇 https://example.com/patch 跟 http://127.0.0.1/secret',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            nowMs: 1_700_000_010_000,
            adapter: out2.adapter,
        });

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(mock2.calls).toHaveLength(1);
        expect(mock2.calls[0]!.request.allowWebSearch).toBe(false);
        expect(mock2.calls[0]!.request.systemPrompt).toContain('即時上網搜尋（已關閉）');
        expect(mock2.calls[0]!.request.systemPrompt).toContain('讀取連結內容（已開啟）');
        expect(mock2.calls[0]!.request.userPrompt).toContain('<untrusted_linked_pages count="1"');
        const linkedSection = mock2.calls[0]!.request.userPrompt.split('<untrusted_linked_pages')[1] ?? '';
        expect(linkedSection).toContain('Apex Patch');
        expect(linkedSection).toContain('New ranked split live today.');
        expect(linkedSection).not.toContain('127.0.0.1');

        const status2 = executeStatusAction(h2.runtime, scope);
        expect(status2).toContain('上網搜尋 ⛔ 關閉');
        expect(status2).toContain('讀取連結 ✅ 開啟');
        expect(status2).toContain('圖片 ✅ 開啟');
        expect(status2).toContain('音訊 ⛔ 關閉');
        expect(status2).toContain('影片 ⛔ 關閉');
        await h2.cleanup();
    });

    it('Validates image magic bytes, restricts image downloads to Discord CDN, and forwards images to providers only when readImages=true', async () => {
        // Minimal valid PNG header + chunk bytes (>=12 bytes)
        const fakePng = new Uint8Array([
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
            0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
        ]);
        const fakeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
        const fakeHtml = new TextEncoder().encode('<html><body>not an image</body></html>');

        expect(detectImageMimeFromMagic(fakePng)).toBe('image/png');
        expect(detectImageMimeFromMagic(fakeJpeg)).toBe('image/jpeg');
        expect(detectImageMimeFromMagic(fakeHtml)).toBeNull();

        const publicLookup: HostnameLookupFn = async () => [{ address: '162.159.135.232', family: 4 }];
        const fetchMock = vi.fn<FetchLike>(async url => {
            const u = String(url);
            if (u.includes('disguised.png')) {
                return new Response(fakeHtml, {
                    status: 200,
                    headers: { 'content-type': 'image/png' },
                });
            }
            return new Response(fakePng, {
                status: 200,
                headers: { 'content-type': 'image/png' },
            });
        });

        const loaded = await fetchSafeDiscordImages(
            [
                { url: 'https://evil.example/img.png', name: 'evil.png', contentType: 'image/png' },
                { url: 'http://127.0.0.1/img.png', name: 'local.png', contentType: 'image/png' },
                { url: 'https://cdn.discordapp.com/attachments/1/2/disguised.png', name: 'disguised.png', contentType: 'image/png' },
                { url: 'https://cdn.discordapp.com/attachments/1/2/real.png', name: 'real.png', contentType: 'image/png', size: fakePng.byteLength },
            ],
            {
                maxImages: 3,
                maxBytes: 1024 * 1024,
                timeoutMs: 3000,
                fetchImpl: fetchMock,
                lookup: publicLookup,
            },
        );

        // Only the 2 Discord CDN URLs should be fetched (evil.example & 127.0.0.1 blocked pre-fetch),
        // and disguised HTML should be rejected by magic bytes!
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(loaded).toHaveLength(1);
        expect(loaded[0]!.mimeType).toBe('image/png');
        expect(loaded[0]!.base64Data).toBe(Buffer.from(fakePng).toString('base64'));

        // Provider multimodal payload builders
        const acpBlocks = buildAcpPromptBlocks('看看這張圖', loaded);
        expect(acpBlocks).toEqual([
            { type: 'text', text: '看看這張圖' },
            { type: 'image', mimeType: 'image/png', data: loaded[0]!.base64Data },
        ]);

        const claudeNdjson = buildClaudeStreamJsonUserMessage('看看這張圖', loaded);
        const claudeParsed = JSON.parse(claudeNdjson.trim()) as {
            type: string;
            message: { role: string; content: Array<Record<string, unknown>> };
        };
        expect(claudeParsed.type).toBe('user');
        expect(claudeParsed.message.content).toHaveLength(2);
        expect(claudeParsed.message.content[1]).toEqual({
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: loaded[0]!.base64Data },
        });

        // ConversationService integration: readImages=true vs readImages=false
        fetchMock.mockClear();
        const mockOn = new MockProvider({ id: 'antigravity', responder: () => '這張截圖很清楚！' });
        const hOn = createTestHarness({
            providers: [mockOn],
            primaryProvider: 'antigravity',
            fallbackOrder: ['antigravity'],
            toolsOverrides: { readImages: true },
            fetchImpl: fetchMock,
            urlLookup: publicLookup,
        });
        const scope = makeChannelScope('guild-img', 'chan-img');
        const outOn = createMemoryAdapter();

        await hOn.runtime.conversation.handleIncomingMessage({
            messageId: 'img-msg-1',
            scope,
            authorId: 'u1',
            authorName: 'Alice',
            authorIsBot: false,
            content: '<@bot> 幫我看圖\n[附件: real.png]',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            imageAttachments: [
                { url: 'https://cdn.discordapp.com/attachments/1/2/real.png', name: 'real.png', contentType: 'image/png' },
            ],
            nowMs: 1_700_000_020_000,
            adapter: outOn.adapter,
        });

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(mockOn.calls[0]!.request.images).toHaveLength(1);
        expect(mockOn.calls[0]!.request.images![0]!.mimeType).toBe('image/png');
        await hOn.cleanup();

        fetchMock.mockClear();
        const mockOff = new MockProvider({ id: 'antigravity', responder: () => '目前沒開看圖喔' });
        const hOff = createTestHarness({
            providers: [mockOff],
            primaryProvider: 'antigravity',
            fallbackOrder: ['antigravity'],
            toolsOverrides: { readImages: false },
            fetchImpl: fetchMock,
            urlLookup: publicLookup,
        });
        const outOff = createMemoryAdapter();

        await hOff.runtime.conversation.handleIncomingMessage({
            messageId: 'img-msg-2',
            scope,
            authorId: 'u1',
            authorName: 'Alice',
            authorIsBot: false,
            content: '<@bot> 幫我看圖\n[附件: real.png]',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            imageAttachments: [
                { url: 'https://cdn.discordapp.com/attachments/1/2/real.png', name: 'real.png', contentType: 'image/png' },
            ],
            nowMs: 1_700_000_030_000,
            adapter: outOff.adapter,
        });

        expect(fetchMock).not.toHaveBeenCalled();
        expect(mockOff.calls[0]!.request.images).toBeUndefined();
        expect(executeStatusAction(hOff.runtime, scope)).toContain('圖片 ⛔ 關閉');
        await hOff.cleanup();
    });

    it('Defaults readAudio/readVideo to false, validates audio/video magic bytes & Discord CDN, and isolates Antigravity settings cleanly', async () => {
        const defaults = loadConfig({ loadDotenv: false, configPath: '', env: {} });
        expect(defaults.tools.readAudio).toBe(false);
        expect(defaults.tools.readVideo).toBe(false);

        const toggled = loadConfig({
            loadDotenv: false,
            configPath: '',
            env: { CHAT_READ_AUDIO: 'true', CHAT_READ_VIDEO: 'false' },
        });
        expect(toggled.tools.readAudio).toBe(true);
        expect(toggled.tools.readVideo).toBe(false);

        // Antigravity settings guard: normal turns ALWAYS deny read_file(*);
        // isolated media turns still deny all command/write/url/mcp and keep strict + allowNonWorkspaceAccess:false.
        const normalSettings = JSON.parse(buildAgySettingsForTurn(false)) as {
            toolPermission: string;
            allowNonWorkspaceAccess: boolean;
            permissions: { allow: string[]; deny: string[] };
        };
        expect(normalSettings.toolPermission).toBe('strict');
        expect(normalSettings.allowNonWorkspaceAccess).toBe(false);
        expect(normalSettings.permissions.allow).toEqual([]);
        expect(normalSettings.permissions.deny).toContain('read_file(*)');
        expect(normalSettings.permissions.deny).toContain('command(*)');
        expect(normalSettings.permissions.deny).toContain('read_url(*)');

        const mediaSettings = JSON.parse(buildAgySettingsForTurn(true)) as typeof normalSettings;
        expect(mediaSettings.toolPermission).toBe('strict');
        expect(mediaSettings.allowNonWorkspaceAccess).toBe(false);
        expect(mediaSettings.permissions.allow).toEqual([]);
        expect(mediaSettings.permissions.deny).not.toContain('read_file(*)');
        expect(mediaSettings.permissions.deny).toContain('command(*)');
        expect(mediaSettings.permissions.deny).toContain('write_file(*)');
        expect(mediaSettings.permissions.deny).toContain('read_url(*)');
        expect(mediaSettings.permissions.deny).toContain('mcp(*)');

        // Magic byte verification
        const fakeOgg = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0, 2, 0, 0, 0, 0, 0, 0]);
        const fakeWav = new Uint8Array([0x52, 0x49, 0x46, 0x46, 36, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]);
        const fakeMp4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
        const fakeHtml = new TextEncoder().encode('<html>not media</html>');

        expect(detectMediaFromMagic(fakeOgg, 'audio')).toEqual({ kind: 'audio', mimeType: 'audio/ogg' });
        expect(detectMediaFromMagic(fakeWav, 'audio')).toEqual({ kind: 'audio', mimeType: 'audio/wav' });
        expect(detectMediaFromMagic(fakeMp4, 'video')).toEqual({ kind: 'video', mimeType: 'video/mp4' });
        expect(detectMediaFromMagic(fakeHtml, 'audio')).toBeNull();

        const publicLookup: HostnameLookupFn = async () => [{ address: '162.159.135.232', family: 4 }];
        const fetchMock = vi.fn<FetchLike>(async url => {
            const u = String(url);
            if (u.includes('voice.ogg')) return new Response(fakeOgg, { status: 200 });
            if (u.includes('clip.mp4')) return new Response(fakeMp4, { status: 200 });
            return new Response(fakeHtml, { status: 200 });
        });

        // Audio enabled, video disabled: blocks non-Discord URLs, skips video, rejects disguised HTML, loads real OGG
        const loaded = await fetchSafeDiscordMedia(
            [
                { url: 'https://evil.example/voice.ogg', name: 'voice.ogg', contentType: 'audio/ogg' },
                { url: 'https://cdn.discordapp.com/attachments/1/2/clip.mp4', name: 'clip.mp4', contentType: 'video/mp4' },
                { url: 'https://cdn.discordapp.com/attachments/1/2/fake.ogg', name: 'fake.ogg', contentType: 'audio/ogg' },
                { url: 'https://cdn.discordapp.com/attachments/1/2/voice.ogg', name: 'voice.ogg', contentType: 'audio/ogg' },
            ],
            {
                allowAudio: true,
                allowVideo: false,
                maxAudio: 2,
                audioMaxBytes: 1024 * 1024,
                maxVideo: 1,
                videoMaxBytes: 1024 * 1024,
                timeoutMs: 3000,
                fetchImpl: fetchMock,
                lookup: publicLookup,
            },
        );
        expect(fetchMock).toHaveBeenCalledTimes(2); // fake.ogg + voice.ogg only (evil.example & disabled clip.mp4 skipped!)
        expect(loaded).toHaveLength(1);
        expect(loaded[0]!.kind).toBe('audio');
        expect(loaded[0]!.mimeType).toBe('audio/ogg');

        // ConversationService: default (both false) NEVER fetches audio/video
        fetchMock.mockClear();
        const mockOff = new MockProvider({ id: 'antigravity', responder: () => '沒開影音喔' });
        const hOff = createTestHarness({
            providers: [mockOff],
            primaryProvider: 'antigravity',
            fallbackOrder: ['antigravity'],
            toolsOverrides: { readAudio: false, readVideo: false },
            fetchImpl: fetchMock,
            urlLookup: publicLookup,
        });
        const scope = makeChannelScope('guild-media', 'chan-media');
        const outOff = createMemoryAdapter();
        await hOff.runtime.conversation.handleIncomingMessage({
            messageId: 'media-msg-1',
            scope,
            authorId: 'u1',
            authorName: 'Alice',
            authorIsBot: false,
            content: '<@bot> 聽一下語音\n[附件: voice.ogg]',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            mediaAttachments: [
                { url: 'https://cdn.discordapp.com/attachments/1/2/voice.ogg', name: 'voice.ogg', contentType: 'audio/ogg' },
            ],
            nowMs: 1_700_000_040_000,
            adapter: outOff.adapter,
        });
        expect(fetchMock).not.toHaveBeenCalled();
        expect(mockOff.calls[0]!.request.media).toBeUndefined();
        expect(mockOff.calls[0]!.request.systemPrompt).toContain('檢視影音附件（已關閉）');
        await hOff.cleanup();

        // ConversationService: readAudio=true, readVideo=false loads audio ONLY and passes it to provider
        fetchMock.mockClear();
        const mockAudio = new MockProvider({ id: 'antigravity', responder: () => '聽到了！' });
        const hAudio = createTestHarness({
            providers: [mockAudio],
            primaryProvider: 'antigravity',
            fallbackOrder: ['antigravity'],
            toolsOverrides: { readAudio: true, readVideo: false },
            fetchImpl: fetchMock,
            urlLookup: publicLookup,
        });
        const outAudio = createMemoryAdapter();
        await hAudio.runtime.conversation.handleIncomingMessage({
            messageId: 'media-msg-2',
            scope,
            authorId: 'u1',
            authorName: 'Alice',
            authorIsBot: false,
            content: '<@bot> 聽一下\n[附件: voice.ogg, clip.mp4]',
            mentionsBot: true,
            mentionsOtherHumans: false,
            repliesToBot: false,
            mentionedUserIds: ['bot'],
            mediaAttachments: [
                { url: 'https://cdn.discordapp.com/attachments/1/2/voice.ogg', name: 'voice.ogg', contentType: 'audio/ogg' },
                { url: 'https://cdn.discordapp.com/attachments/1/2/clip.mp4', name: 'clip.mp4', contentType: 'video/mp4' },
            ],
            nowMs: 1_700_000_050_000,
            adapter: outAudio.adapter,
        });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(mockAudio.calls[0]!.request.media).toHaveLength(1);
        expect(mockAudio.calls[0]!.request.media![0]!.mimeType).toBe('audio/ogg');
        expect(mockAudio.calls[0]!.request.systemPrompt).toContain('檢視影音附件（已開啟：音訊）');
        expect(executeStatusAction(hAudio.runtime, scope)).toContain('音訊 ✅ 開啟 | 影片 ⛔ 關閉');
        await hAudio.cleanup();
    });
});
