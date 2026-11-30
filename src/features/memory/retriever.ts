import type { BotDatabase } from '../../shared/db/database.js';
import type { AppLogger as Logger } from '../../shared/logging/index.js';
import { resolveReadableScopes, type ConversationScope } from '../../shared/security/scope.js';
import { extractTopics } from './extractor.js';
import type { UserProfileStore } from './profiles.js';
import { mapMemoryRow, type MemoryStore } from './store.js';
import type { MemoryRecord, RetrievedMemory } from './types.js';

export interface RecallOptions {
  scope: ConversationScope;
  queryText: string;
  participantUserIds?: string[];
  activeTopics?: string[];
  excludeMessageIds?: string[];
  topK?: number;
  budgetChars?: number;
  minRelevanceScore?: number;
  sessionGeneration?: number;
  useDeltaLedger?: boolean;
  /**
   * When true, filters against the Delta Ledger without marking memories as injected yet.
   * Caller must invoke `retriever.ledger.commit(...)` + `memoryStore.markRecalled(...)`
   * ONLY AFTER the provider turn actually succeeds (prevents losing memories on failure/cancel).
   */
  deferLedgerCommit?: boolean;
  nowMs?: number;
}

/**
 * Tracks which memory IDs have already been injected into a live provider session
 * so subsequent turns send only newly matched or updated memories (prevents prompt bloat).
 */
export class RecallLedger {
  private readonly injected = new Map<string, { generation: number; versions: Map<string, string> }>();

  public filterDelta(
    scopeKey: string,
    generation: number,
    items: RetrievedMemory[],
    options: { commit?: boolean } = {},
  ): RetrievedMemory[] {
    const shouldCommit = options.commit !== false;
    const entry = this.injected.get(scopeKey);
    if (!entry || entry.generation !== generation) {
      if (shouldCommit) {
        this.commit(scopeKey, generation, items);
      }
      return items;
    }

    const delta: RetrievedMemory[] = [];
    for (const item of items) {
      const seenVersion = entry.versions.get(item.memory.id);
      if (seenVersion !== item.memory.updatedAt) {
        delta.push(item);
        if (shouldCommit) {
          entry.versions.set(item.memory.id, item.memory.updatedAt);
        }
      }
    }
    return delta;
  }

  public commit(scopeKey: string, generation: number, items: RetrievedMemory[]): void {
    const existing = this.injected.get(scopeKey);
    if (!existing || existing.generation !== generation) {
      const versions = new Map<string, string>();
      for (const item of items) {
        versions.set(item.memory.id, item.memory.updatedAt);
      }
      this.injected.set(scopeKey, { generation, versions });
      return;
    }
    for (const item of items) {
      existing.versions.set(item.memory.id, item.memory.updatedAt);
    }
  }

  public clearScope(scopeKey: string): void {
    this.injected.delete(scopeKey);
  }

  public clearMatching(scopePrefix: string): void {
    for (const key of this.injected.keys()) {
      if (key === scopePrefix || key.startsWith(`${scopePrefix}:`)) {
        this.injected.delete(key);
      }
    }
  }
}

export function extractBigramsAndTokens(text: string): Set<string> {
  const out = new Set<string>();
  const lower = text.toLowerCase();

  // Alphanumeric / Latin words (len >= 2)
  for (const m of lower.matchAll(/[a-z0-9_]{2,}/g)) {
    out.add(m[0]);
  }

  // CJK sequences -> bigrams (+ unigrams for short <=2 char sequences)
  for (const m of lower.matchAll(/[\u4e00-\u9fff]+/g)) {
    const seg = m[0];
    if (seg.length <= 2) {
      out.add(seg);
      for (const ch of seg) out.add(ch);
    } else {
      for (let i = 0; i < seg.length - 1; i++) {
        out.add(seg.slice(i, i + 2));
      }
    }
  }
  return out;
}

function buildFtsQueries(queryText: string): { trigramTerms: string[]; unicodeTerms: string[] } {
  const trigramTerms: string[] = [];
  const unicodeTerms: string[] = [];

  for (const m of queryText.matchAll(/[\u4e00-\u9fff]{3,}/g)) {
    const seg = m[0];
    // Slide 3-char windows up to 8 terms so compound Chinese sentences match sub-concepts
    if (seg.length <= 6) {
      trigramTerms.push(seg);
    }
    for (let i = 0; i <= seg.length - 3 && trigramTerms.length < 10; i += 2) {
      trigramTerms.push(seg.slice(i, i + 3));
    }
  }

  for (const m of queryText.toLowerCase().matchAll(/[a-z0-9_]{2,}|[\u4e00-\u9fff]{1,4}/g)) {
    if (unicodeTerms.length < 12) {
      unicodeTerms.push(m[0]);
    }
  }

  return {
    trigramTerms: [...new Set(trigramTerms)],
    unicodeTerms: [...new Set(unicodeTerms)],
  };
}

function escapeFtsPhrase(term: string): string {
  return `"${term.replaceAll('"', '""')}"`;
}

export class MemoryRetriever {
  public readonly ledger = new RecallLedger();

  constructor(
    private readonly db: BotDatabase,
    private readonly store: MemoryStore,
    private readonly profiles: UserProfileStore,
    private readonly defaults: {
      topK: number;
      budgetChars: number;
      minRelevanceScore: number;
      enableDeltaLedger: boolean;
    },
    private readonly logger?: Logger,
  ) {}

  public retrieve(options: RecallOptions): RetrievedMemory[] {
    const allowedScopes = resolveReadableScopes(options.scope);
    const placeholders = allowedScopes.map(() => '?').join(',');
    const nowMs = options.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const topK = options.topK ?? this.defaults.topK;
    const budgetChars = options.budgetChars ?? this.defaults.budgetChars;
    const minScore = options.minRelevanceScore ?? this.defaults.minRelevanceScore;
    const participantSet = new Set(options.participantUserIds ?? []);
    const queryTopics = new Set([
      ...(options.activeTopics ?? []),
      ...extractTopics(options.queryText),
    ]);
    const excludeMsgSet = new Set(options.excludeMessageIds ?? []);

    // Step 1: Collect candidate IDs + FTS5 BM25 scores strictly within allowedScopes
    const ftsScores = new Map<string, number>();
    const { trigramTerms, unicodeTerms } = buildFtsQueries(options.queryText);

    if (trigramTerms.length > 0) {
      const ftsMatch = trigramTerms.map(escapeFtsPhrase).join(' OR ');
      try {
        const rows = this.db.sqlite
          .prepare(
            `SELECT memory_id, bm25(memories_fts_trigram) AS rank
             FROM memories_fts_trigram
             WHERE memories_fts_trigram MATCH ?
               AND scope_key IN (${placeholders})
             ORDER BY rank ASC
             LIMIT 40`,
          )
          .all(ftsMatch, ...allowedScopes) as Array<{ memory_id: string; rank: number }>;
        for (const r of rows) {
          // SQLite bm25 is negative (more negative = better)
          const normalized = 1 / (1 + Math.exp(r.rank * 0.25));
          ftsScores.set(r.memory_id, Math.max(ftsScores.get(r.memory_id) ?? 0, normalized));
        }
      } catch (err) {
        this.logger?.debug('FTS5 trigram query skipped due to syntax edge case', {
          scopeKey: options.scope.scopeKey,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (unicodeTerms.length > 0) {
      const ftsMatch = unicodeTerms.map(escapeFtsPhrase).join(' OR ');
      try {
        const rows = this.db.sqlite
          .prepare(
            `SELECT memory_id, bm25(memories_fts_unicode) AS rank
             FROM memories_fts_unicode
             WHERE memories_fts_unicode MATCH ?
               AND scope_key IN (${placeholders})
             ORDER BY rank ASC
             LIMIT 40`,
          )
          .all(ftsMatch, ...allowedScopes) as Array<{ memory_id: string; rank: number }>;
        for (const r of rows) {
          const normalized = 1 / (1 + Math.exp(r.rank * 0.25));
          ftsScores.set(r.memory_id, Math.max(ftsScores.get(r.memory_id) ?? 0, normalized));
        }
      } catch (err) {
        this.logger?.debug('FTS5 unicode query skipped due to syntax edge case', {
          scopeKey: options.scope.scopeKey,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // Step 2: Load candidate rows strictly constrained by allowedScopes & active status
    // Include FTS matches + recent high-importance/person memories within scope (capped at 120)
    const candidateRows = this.db.sqlite
      .prepare(
        `SELECT * FROM memories
         WHERE scope_key IN (${placeholders})
           AND status = 'active'
           AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY importance DESC, updated_at DESC
         LIMIT 120`,
      )
      .all(...allowedScopes, nowIso) as Array<Record<string, unknown>>;

    const byId = new Map<string, MemoryRecord>();
    for (const row of candidateRows) {
      const m = mapMemoryRow(row);
      byId.set(m.id, m);
    }

    // Ensure any FTS-matched active & unexpired rows outside top-120 importance are also loaded
    const missingFtsIds = [...ftsScores.keys()].filter((id) => !byId.has(id));
    if (missingFtsIds.length > 0) {
      const idPh = missingFtsIds.map(() => '?').join(',');
      const extraRows = this.db.sqlite
        .prepare(
          `SELECT * FROM memories
           WHERE id IN (${idPh})
             AND scope_key IN (${placeholders})
             AND status = 'active'
             AND (expires_at IS NULL OR expires_at > ?)`,
        )
        .all(...missingFtsIds, ...allowedScopes, nowIso) as Array<Record<string, unknown>>;
      for (const row of extraRows) {
        const m = mapMemoryRow(row);
        byId.set(m.id, m);
      }
    }

    const queryTokens = extractBigramsAndTokens(options.queryText);
    const scored: RetrievedMemory[] = [];

    for (const mem of byId.values()) {
      // Respect user memory_disabled opt-out
      if (mem.ownerUserId && this.profiles.isMemoryDisabled(options.scope, mem.ownerUserId)) {
        continue;
      }

      // Skip memories whose sole source message is already present in immediate working context
      if (
        excludeMsgSet.size > 0 &&
        mem.sourceMessageIds.length > 0 &&
        mem.sourceMessageIds.every((mid) => excludeMsgSet.has(mid))
      ) {
        continue;
      }

      const memTokens = extractBigramsAndTokens(`${mem.content} ${mem.topics.join(' ')}`);
      const lexicalOverlap = computeOverlap(queryTokens, memTokens);
      const ftsScore = ftsScores.get(mem.id) ?? 0;

      const keyword = Math.min(1, Math.max(ftsScore, lexicalOverlap));

      const personHit =
        (mem.ownerUserId && participantSet.has(mem.ownerUserId)) ||
        mem.relatedUserIds.some((u) => participantSet.has(u));
      const person = personHit ? 1.0 : 0.0;

      const topicHit = mem.topics.some((t) => queryTopics.has(t));
      const topic = topicHit ? 1.0 : 0.0;

      const ageDays = Math.max(0, (nowMs - Date.parse(mem.updatedAt)) / 86_400_000);
      const recency =
        mem.epistemicStatus === 'explicit' ? 1.0 : Math.exp(-ageDays / 30);

      const epistemicPenalty =
        mem.epistemicStatus === 'hearsay'
          ? 0.85
          : mem.epistemicStatus === 'speculation'
            ? 0.65
            : mem.epistemicStatus === 'joke'
              ? 0.75
              : 1.0;

      // Multi-factor weighted score (normalized to ~[0, 1])
      const rawScore =
        0.30 * keyword +
        0.18 * lexicalOverlap +
        0.16 * person +
        0.10 * topic +
        0.10 * recency +
        0.10 * mem.importance +
        0.06 * mem.confidence;

      const finalScore = rawScore * epistemicPenalty;

      // Relevance gate: require at least a signal (keyword/person/topic) OR high-importance explicit memory
      const hasTopicalSignal = keyword > 0.05 || topic > 0 || (person > 0 && mem.importance >= 0.7);
      if (!hasTopicalSignal && mem.epistemicStatus !== 'explicit') continue;
      if (finalScore < minScore) continue;

      scored.push({
        memory: mem,
        score: finalScore,
        breakdown: {
          keyword,
          lexicalOverlap,
          person,
          topic,
          recency,
          importance: mem.importance,
          confidence: mem.confidence,
        },
      });
    }

    scored.sort((a, b) => b.score - a.score);

    // Apply Top-K and strict Context Budget packing (even the first item respects budgetChars)
    const packed: RetrievedMemory[] = [];
    let usedChars = 0;
    const overheadPerItem = 40;
    for (const item of scored) {
      if (packed.length >= topK) break;
      const lineLen = item.memory.content.length + overheadPerItem;
      if (usedChars + lineLen > budgetChars) {
        if (packed.length === 0) {
          const maxContentChars = Math.max(24, budgetChars - overheadPerItem);
          const clippedContent =
            item.memory.content.length > maxContentChars
              ? `${item.memory.content.slice(0, maxContentChars - 1)}…`
              : item.memory.content;
          packed.push({
            ...item,
            memory: { ...item.memory, content: clippedContent },
          });
          usedChars += clippedContent.length + overheadPerItem;
        }
        continue;
      }
      packed.push(item);
      usedChars += lineLen;
    }

    // Optional delta ledger per session generation
    const useDelta = options.useDeltaLedger ?? this.defaults.enableDeltaLedger;
    const deferCommit = Boolean(options.deferLedgerCommit);
    const finalItems =
      useDelta && options.sessionGeneration !== undefined
        ? this.ledger.filterDelta(options.scope.scopeKey, options.sessionGeneration, packed, {
            commit: !deferCommit,
          })
        : packed;

    // Re-sort chronologically so the model reads timeline coherently
    finalItems.sort((a, b) => a.memory.createdAt.localeCompare(b.memory.createdAt));

    // Update recall stats immediately only when ledger commit is not deferred
    if (!deferCommit) {
      this.store.markRecalled(finalItems.map((i) => i.memory.id));
    }
    return finalItems;
  }
}

function computeOverlap(queryTokens: Set<string>, memTokens: Set<string>): number {
  if (queryTokens.size === 0 || memTokens.size === 0) return 0;
  let hits = 0;
  for (const t of queryTokens) {
    if (memTokens.has(t)) hits++;
  }
  return hits / Math.min(queryTokens.size, 8);
}
