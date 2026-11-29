const SILENT_SENTINEL_RE = /^\s*(?:\[(?:SILENT|靜默|静默)\]|[(（[\s]*SKIP\b[)）\]\s]*)\s*$/i;
const LEADING_SKIP_RE = /^\s*(?:\[(?:SILENT|靜默|静默)\]|SKIP)\b/i;

export interface FormattedReply {
  silent: boolean;
  reason?: string;
  bubbles: string[];
  rawClean: string;
}

/**
 * Post-processes raw model output into safe, natural Discord message bubbles:
 * - Filters [SILENT] / SKIP outputs
 * - Detects & aborts runaway 6-gram repetition loops
 * - Guards against near-duplicate rapid double replies
 * - Splits short casual chat naturally into 1..maxBubbles while keeping code blocks/lists intact
 * - Enforces Discord's 2000-character message limit safely
 */
export function formatDiscordReply(
  rawText: string,
  options: {
    maxBubbles?: number;
    maxCharsPerBubble?: number;
    previousReply?: { text: string; atMs: number; targetUserId?: string };
    targetUserId?: string;
    nowMs?: number;
  } = {},
): FormattedReply {
  const maxBubbles = options.maxBubbles ?? 3;
  const maxChars = Math.min(options.maxCharsPerBubble ?? 1900, 2000);
  const cleaned = rawText.trim();

  if (cleaned.length === 0) {
    return { silent: true, reason: 'empty', bubbles: [], rawClean: '' };
  }

  const firstLine = cleaned.split(/\r?\n/).find((l) => l.trim().length > 0) ?? '';
  if (SILENT_SENTINEL_RE.test(cleaned) || LEADING_SKIP_RE.test(firstLine)) {
    return { silent: true, reason: 'model_silent_sentinel', bubbles: [], rawClean: '' };
  }

  if (hasRunawayRepetition(cleaned)) {
    return { silent: true, reason: 'repetition_loop_detected', bubbles: [], rawClean: '' };
  }

  // Rapid duplicate reply guard (same target user within 20s and >= 75% bigram similarity)
  if (options.previousReply && options.nowMs !== undefined) {
    const sameTarget =
      !options.targetUserId ||
      !options.previousReply.targetUserId ||
      options.previousReply.targetUserId === options.targetUserId;
    const age = options.nowMs - options.previousReply.atMs;
    if (sameTarget && age >= 0 && age < 20_000 && bigramSimilarity(cleaned, options.previousReply.text) >= 0.75) {
      return { silent: true, reason: 'duplicate_reply_suppressed', bubbles: [], rawClean: '' };
    }
  }

  const looksStructured =
    cleaned.includes('```') ||
    /^#{1,6}\s/m.test(cleaned) ||
    /^[-*+]\s/m.test(cleaned) ||
    /^\d+\.\s/m.test(cleaned) ||
    /\|.+\|/.test(cleaned);

  let bubbles: string[];

  if (!looksStructured && cleaned.length <= 260 && maxBubbles > 1) {
    // Natural casual segmentation on newlines first, then sentence boundaries
    const rawParts = cleaned
      .split(/\n+/)
      .flatMap((line) => splitCasualSentences(line))
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    // Merge tiny trailing fragments (<=3 chars) back into previous bubble
    const merged: string[] = [];
    for (const part of rawParts) {
      if (merged.length > 0 && part.length <= 3) {
        merged[merged.length - 1] = `${merged[merged.length - 1]}${part}`;
      } else {
        merged.push(part);
      }
    }

    // Cap to maxBubbles by joining overflow onto the final bubble (NEVER silently truncate!)
    if (merged.length > maxBubbles) {
      bubbles = [
        ...merged.slice(0, maxBubbles - 1),
        merged.slice(maxBubbles - 1).join('\n'),
      ];
    } else {
      bubbles = merged;
    }
  } else {
    bubbles = splitByCharLimit(cleaned, maxChars);
  }

  // Final safety pass ensuring every bubble fits Discord's hard 2000-char limit
  const safeBubbles = bubbles.flatMap((b) => splitByCharLimit(b, maxChars));

  return {
    silent: false,
    bubbles: safeBubbles,
    rawClean: cleaned,
  };
}

function splitCasualSentences(line: string): string[] {
  const parts: string[] = [];
  let buf = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    buf += ch;
    if ('。！？!?'.includes(ch) && buf.trim().length >= 8) {
      parts.push(buf.trim());
      buf = '';
    }
  }
  if (buf.trim().length > 0) parts.push(buf.trim());
  return parts;
}

export function splitByCharLimit(text: string, maxChars = 1900): string[] {
  if (text.length <= maxChars) return [text];
  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > maxChars) {
    let splitIdx = remaining.lastIndexOf('\n\n', maxChars);
    if (splitIdx < maxChars * 0.4) {
      splitIdx = remaining.lastIndexOf('\n', maxChars);
    }
    if (splitIdx < maxChars * 0.4) {
      splitIdx = maxChars;
    }
    chunks.push(remaining.slice(0, splitIdx).trim());
    remaining = remaining.slice(splitIdx).trim();
  }
  if (remaining.length > 0) chunks.push(remaining);
  return chunks;
}

export function hasRunawayRepetition(text: string): boolean {
  if (text.length < 160) return false;
  const counts = new Map<string, number>();
  for (let i = 0; i <= text.length - 6; i++) {
    const gram = text.slice(i, i + 6);
    if (/^\s+$/.test(gram)) continue;
    const next = (counts.get(gram) ?? 0) + 1;
    if (next >= 22) return true;
    counts.set(gram, next);
  }
  return false;
}

function bigramSimilarity(a: string, b: string): number {
  const norm = (s: string): Set<string> => {
    const clean = s.replace(/\s+/g, '').toLowerCase();
    const set = new Set<string>();
    for (let i = 0; i < clean.length - 1; i++) {
      set.add(clean.slice(i, i + 2));
    }
    return set;
  };
  const sa = norm(a);
  const sb = norm(b);
  if (sa.size === 0 || sb.size === 0) return a.trim() === b.trim() ? 1 : 0;
  let inter = 0;
  for (const g of sa) {
    if (sb.has(g)) inter++;
  }
  return (2 * inter) / (sa.size + sb.size);
}
