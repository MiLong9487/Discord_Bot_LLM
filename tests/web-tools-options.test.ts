import { describe, expect, it, vi } from 'vitest';
import { executeStatusAction } from '../src/commands/status/index.js';
import {
    extractHttpUrls,
    fetchSafeLinkedPages,
    stripHtmlToReadableText,
    type FetchLike,
} from '../src/features/chat/api.js';
import {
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
        await h2.cleanup();
    });
});
