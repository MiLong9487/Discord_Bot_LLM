/**
 * Unicode-safe CJK / Kana / Hangul bigram generator for native SQLite FTS5 indexing.
 * Uses `Array.from()` (codepoint iteration) so surrogate pairs (e.g. CJK Extension B)
 * are never split mid-codepoint.
 */
const CJK_RUN_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\u{20000}-\u{2ebef}]+/gu;

export function buildCjkBigramTokens(text: string): string[] {
    if (!text) return [];
    const out: string[] = [];
    const seen = new Set<string>();

    for (const match of text.matchAll(CJK_RUN_RE)) {
        const chars = Array.from(match[0]);
        if (chars.length === 1) {
            const ch = chars[0]!;
            if (!seen.has(ch)) {
                seen.add(ch);
                out.push(ch);
            }
            continue;
        }
        for (let i = 0; i < chars.length - 1; i++) {
            const bg = `${chars[i]!}${chars[i + 1]!}`;
            if (!seen.has(bg)) {
                seen.add(bg);
                out.push(bg);
            }
        }
    }

    return out;
}

export function buildCjkBigramIndexText(text: string): string {
    return buildCjkBigramTokens(text).join(' ');
}
