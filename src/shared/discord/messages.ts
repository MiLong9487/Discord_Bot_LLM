export function splitDiscordMessage(content: string, maxLength = 1950): string[] {
    const safeLimit = Math.min(Math.max(1, maxLength), 2000);
    const trimmed = content.trim();
    if (trimmed.length <= safeLimit) {
        return trimmed.length > 0 ? [trimmed] : [];
    }

    const chunks: string[] = [];
    let remaining = trimmed;

    while (remaining.length > safeLimit) {
        let splitAt = remaining.lastIndexOf('\n\n', safeLimit);
        if (splitAt < safeLimit * 0.4) {
            splitAt = remaining.lastIndexOf('\n', safeLimit);
        }
        if (splitAt < safeLimit * 0.4) {
            splitAt = remaining.lastIndexOf(' ', safeLimit);
        }
        if (splitAt < safeLimit * 0.4) {
            splitAt = safeLimit;
        }
        chunks.push(remaining.slice(0, splitAt).trimEnd());
        remaining = remaining.slice(splitAt).trimStart();
    }

    if (remaining.length > 0) {
        chunks.push(remaining);
    }

    return chunks;
}
