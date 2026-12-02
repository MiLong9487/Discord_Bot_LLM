import { buildCjkBigramTokens } from '../../shared/db/cjkBigram.js';
import type { BotDatabase } from '../../shared/db/database.js';
import type { AppLogger as Logger } from '../../shared/logging/index.js';
import { resolveReadableScopes, type ConversationScope } from '../../shared/security/scope.js';
import { extractTopics } from './extractor.js';
import type { UserProfileStore } from './profiles.js';
import { mapMemoryRow, type MemoryStore } from './store.js';
import { resolveQueryTargetUsers } from './targetResolver.js';
import type { MemoryRecord, RetrievedMemory } from './types.js';

export interface RecallOptions {
  scope: ConversationScope;
  queryText: string;
  /** Legacy caller field; treated as `askerUserIds` when `askerUserIds` is omitted. */
  participantUserIds?: string[];
  /** Speakers who sent the incoming message(s) — NOT automatically treated as queried subjects! */
  askerUserIds?: string[];
  /** Explicit queried target user IDs; auto-resolved from queryText/mentions/scope profiles when omitted. */
  targetUserIds?: string[];
  /** Discord mentioned user IDs on the incoming message(s) (bot self-mentions are excluded automatically). */
  mentionedUserIds?: string[];
  /** Bot's own user ID so `<@botId>` is never misclassified as a human query target. */
  botUserId?: string;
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

const FUNCTIONAL_STOP_TOKENS = new Set<string>([
  // Universal Chinese conversational glue / question particles (non-domain, non-entity)
  '什麼', '怎麼', '是不', '不是', '有沒', '沒有', '可以', '這個', '那個', '大家',
  '一下', '真的', '應該', '已經', '現在', '之前', '最近', '今天', '昨天', '明天',
  '如果', '因為', '所以', '但是', '還是', '或者', '知道', '覺得', '請問', '哈哈',
  '呵呵', '早安', '晚安', '午安', '來著', '多少', '哪個', '哪種', '哪些', '哪裡',
  '幾號', '幾月', '時候', '一個', '一樣', '一起', '我們', '你們', '他們', '她們',
  '平常', '上次', '之後', '後來', '好像', '可能', '大概', '其實', '對了', '幫我',
  '記得', '印象', '紀錄', '記錄', '還有', '還在', '不要', '不會', '會不', '突然',
  '嗎', '呢', '啊', '喔', '哦', '吧', '啦', '的', '了', '在', '是', '有', '都',
  '就', '也', '跟', '和', '與', '把', '被', '讓', '對', '給', '從', '到', '去',
  '來', '很', '超', '最', '太', '好', '不', '我', '你', '他', '她', '它', '誰',
  // Universal English stop words
  'the', 'and', 'for', 'are', 'was', 'were', 'this', 'that', 'with', 'from',
  'what', 'who', 'where', 'when', 'how', 'does', 'did', 'about', 'your', 'you',
  'has', 'have', 'had', 'not', 'but', 'can', 'will', 'still', 'just', 'now',
  'really', 'know', 'remember', 'mention',
]);

const ATTRIBUTE_INTENT_RULES: ReadonlyArray<{
  queryRe: RegExp;
  matchesMemory: (mem: MemoryRecord) => boolean;
}> = [
  {
    queryRe: /(?:住哪|住在|哪個城市|搬到|搬去|居住|所在地|\bwhere\b.*\blive\b|\bcity\b)/i,
    matchesMemory: (m) =>
      Boolean(m.factKey?.includes(':location')) ||
      m.topics.includes('location') ||
      /(?:住在|搬到|搬去|居住)/.test(m.content),
  },
  {
    queryRe: /(?:職業|工作|做什麼|上班|轉職|\bjob\b|\bwork\b|\boccupation\b)/i,
    matchesMemory: (m) =>
      Boolean(m.factKey?.includes(':occupation')) ||
      m.topics.includes('occupation') ||
      /(?:工程師|架構師|設計|經理|工作|轉職|職業|PM\b)/i.test(m.content),
  },
  {
    queryRe: /(?:寵物|養了|養什麼|養的|\bpet\b|\bcat\b|\bdog\b|貓|狗|犬)/i,
    matchesMemory: (m) =>
      Boolean(m.factKey?.includes(':pet')) ||
      m.topics.includes('寵物') ||
      /(?:養了|有養|寵物|貓|狗)/.test(m.content),
  },
  {
    queryRe: /(?:生日|幾月幾號|\bbirthday\b)/i,
    matchesMemory: (m) =>
      Boolean(m.factKey?.includes(':birthday')) || m.topics.includes('birthday') || m.content.includes('生日'),
  },
  {
    queryRe: /(?:愛喝|喝什麼|飲料|咖啡|茶|\bdrink\b|\bcoffee\b|\btea\b)/i,
    matchesMemory: (m) =>
      Boolean(
        m.factKey?.includes(':pref:drink') ||
          m.factKey?.includes(':avoid:drink') ||
          m.factKey?.includes(':temp_avoid:drink'),
      ) || m.topics.includes('飲料'),
  },
  {
    queryRe: /(?:愛吃|吃什麼|不吃|討厭吃|配料|料理|食物|麵食|過敏|\bfood\b|\beat\b|\ballerg)/i,
    matchesMemory: (m) =>
      Boolean(
        m.factKey?.includes(':pref:food') ||
          m.factKey?.includes(':avoid:food') ||
          m.factKey?.includes(':temp_avoid:food') ||
          m.factKey?.includes(':allergy'),
      ) ||
      m.topics.includes('美食') ||
      m.topics.includes('過敏'),
  },
  {
    queryRe: /(?:玩什麼|遊戲|排位|\bgame\b|\bplay\b)/i,
    matchesMemory: (m) =>
      Boolean(m.factKey?.includes(':pref:game') || m.factKey?.includes(':avoid:game')) ||
      m.topics.includes('遊戲'),
  },
  {
    queryRe: /(?:編輯器|寫程式|開發工具|專案|\beditor\b|\bide\b|\bcode\b)/i,
    matchesMemory: (m) =>
      m.topics.includes('技術與工作') ||
      Boolean(m.factKey?.includes(':pref:editor') || m.factKey?.includes(':avoid:editor')),
  },
  {
    queryRe: /(?:行程|計畫|安排|進度|要去|活動|約好|\bplan\b|\bschedule\b|\btrip\b)/i,
    matchesMemory: (m) => m.category === 'commitment' || m.category === 'event',
  },
  {
    queryRe: /(?:討厭|不喜歡|最愛|喜歡|偏好|\blike\b|\bprefer\b|\bhate\b)/i,
    matchesMemory: (m) => m.category === 'preference',
  },
];

function stripPersonSurfacesForContent(queryText: string, matchedPersonTokens: readonly string[]): string {
  let out = queryText.replace(/<@!?[A-Za-z0-9_-]{2,32}>/g, ' ');
  for (const surface of matchedPersonTokens) {
    if (!surface) continue;
    const escaped = surface.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(escaped, 'gi'), ' ');
  }
  return out;
}

function extractContentTokens(text: string): Set<string> {
  const raw = extractBigramsAndTokens(text);
  const filtered = new Set<string>();
  for (const token of raw) {
    if (FUNCTIONAL_STOP_TOKENS.has(token)) continue;
    // Skip single CJK characters unless they come from a standalone 1-char noun segment (already guarded by stop set)
    if (token.length === 1 && /^[\u4e00-\u9fff]$/.test(token)) {
      // Retain meaningful standalone 1-char content tokens (e.g. 貓, 狗, 茶, 辣) only if not stop
      if (['貓', '狗', '犬', '茶', '酒', '辣', '魚', '蝦', '牛', '豬'].includes(token)) {
        filtered.add(token);
      }
      continue;
    }
    filtered.add(token);
  }
  // Also retain a small set of high-signal single-character CJK entity nouns embedded inside clauses
  // (e.g. "養的貓" -> "貓", "買的狗" -> "狗") so 1-char nouns still connect cleanly.
  for (const ch of ['貓', '狗', '犬', '茶', '酒']) {
    if (text.includes(ch)) filtered.add(ch);
  }
  return filtered;
}

function matchesAttributeIntent(queryText: string, mem: MemoryRecord): boolean {
  for (const rule of ATTRIBUTE_INTENT_RULES) {
    if (rule.queryRe.test(queryText) && rule.matchesMemory(mem)) {
      return true;
    }
  }
  return false;
}

export function extractBigramsAndTokens(text: string): Set<string> {
  const out = new Set<string>();
  const lower = text.toLowerCase();

  // Alphanumeric / Latin words (len >= 2)
  for (const m of lower.matchAll(/[a-z0-9_]{2,}/g)) {
    out.add(m[0]);
  }

  // Unicode-safe CJK / Kana / Hangul bigrams (+ single-char unigrams for <=2 char runs)
  for (const token of buildCjkBigramTokens(lower)) {
    out.add(token);
  }
  for (const m of lower.matchAll(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\u{20000}-\u{2ebef}]{1,2}/gu)) {
    for (const ch of Array.from(m[0])) {
      out.add(ch);
    }
  }
  return out;
}

function buildFtsQueries(queryText: string): {
  trigramTerms: string[];
  unicodeTerms: string[];
  cjkBigramTerms: string[];
} {
  const trigramTerms: string[] = [];
  const unicodeTerms: string[] = [];

  for (const m of queryText.matchAll(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\u{20000}-\u{2ebef}]{3,}/gu)) {
    const chars = Array.from(m[0]);
    if (chars.length <= 6) {
      trigramTerms.push(m[0]);
    }
    // Step by 1 (not 2) so adjacent 3-char sub-concepts are never skipped; strictly bounded at 16 terms
    for (let i = 0; i <= chars.length - 3 && trigramTerms.length < 16; i += 1) {
      trigramTerms.push(chars.slice(i, i + 3).join(''));
    }
  }

  for (const m of queryText.toLowerCase().matchAll(/[a-z0-9_]{2,}/g)) {
    if (FUNCTIONAL_STOP_TOKENS.has(m[0])) continue;
    if (unicodeTerms.length < 12) {
      unicodeTerms.push(m[0]);
    }
  }
  if (unicodeTerms.length < 12) {
    for (const m of queryText.toLowerCase().matchAll(/[\u4e00-\u9fff]{1,4}/g)) {
      if (unicodeTerms.length >= 12) break;
      unicodeTerms.push(m[0]);
    }
  }

  const rawBigrams = buildCjkBigramTokens(queryText);
  const filteredBigrams = rawBigrams.filter((t) => !FUNCTIONAL_STOP_TOKENS.has(t));
  const cjkBigramTerms = (filteredBigrams.length > 0 ? filteredBigrams : rawBigrams).slice(0, 16);

  return {
    trigramTerms: [...new Set(trigramTerms)],
    unicodeTerms: [...new Set(unicodeTerms)],
    cjkBigramTerms: [...new Set(cjkBigramTerms)],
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

    // Resolve queried target user(s) strictly within authorized scope profiles, separating asker vs target!
    const profilesInScope = this.profiles.listActiveProfilesInScope(options.scope);
    const targetResolution = resolveQueryTargetUsers({
      queryText: options.queryText,
      scope: options.scope,
      askerUserIds: options.askerUserIds ?? options.participantUserIds,
      mentionedUserIds: options.mentionedUserIds,
      explicitTargetUserIds: options.targetUserIds,
      botUserId: options.botUserId,
      profilesInScope,
    });
    const targetSet = new Set(targetResolution.targetUserIds);
    const ambiguousSet = new Set(targetResolution.ambiguousUserIds);
    const askerSet = new Set(targetResolution.askerUserIds);

    // Collect known display names / aliases for unambiguous target users so third-person memories
    // mentioning a target user by name (even if owned by another speaker) are NEVER excluded.
    const targetNameSurfaces: string[] = [];
    if (targetSet.size > 0) {
      for (const p of profilesInScope) {
        if (!targetSet.has(p.userId)) continue;
        if (p.displayName.trim().length >= 2) targetNameSurfaces.push(p.displayName.trim().toLowerCase());
        for (const a of p.aliases) {
          if (a.trim().length >= 2) targetNameSurfaces.push(a.trim().toLowerCase());
        }
      }
    }

    const contentOnlyQuery = stripPersonSurfacesForContent(
      targetResolution.cleanedQueryText,
      targetResolution.matchedPersonTokens,
    );
    const queryTopics = new Set([
      ...(options.activeTopics ?? []),
      ...extractTopics(contentOnlyQuery),
    ]);
    const excludeMsgSet = new Set(options.excludeMessageIds ?? []);

    // Step 1: Collect candidate IDs + FTS5 BM25 scores strictly within allowedScopes
    const ftsScores = new Map<string, number>();
    const { trigramTerms, unicodeTerms, cjkBigramTerms } = buildFtsQueries(contentOnlyQuery);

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

    if (cjkBigramTerms.length > 0) {
      const ftsMatch = cjkBigramTerms.map(escapeFtsPhrase).join(' OR ');
      try {
        const rows = this.db.sqlite
          .prepare(
            `SELECT memory_id, bm25(memories_fts_cjk) AS rank
             FROM memories_fts_cjk
             WHERE memories_fts_cjk MATCH ?
               AND scope_key IN (${placeholders})
             ORDER BY rank ASC
             LIMIT 50`,
          )
          .all(ftsMatch, ...allowedScopes) as Array<{ memory_id: string; rank: number }>;
        for (const r of rows) {
          const normalized = 1 / (1 + Math.exp(r.rank * 0.25));
          ftsScores.set(r.memory_id, Math.max(ftsScores.get(r.memory_id) ?? 0, normalized));
        }
      } catch (err) {
        this.logger?.debug('FTS5 cjk bigram query skipped due to syntax edge case', {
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

    // Step 2: Load bounded candidates strictly constrained by allowedScopes & active status:
    // (a) Recent/important baseline window (bounded LIMIT 120, NOT inflated)
    // (b) Bounded index scan for explicitly queried target users via `idx_memories_owner` (LIMIT 40)
    // (c) Any FTS-matched active & unexpired rows outside (a)+(b)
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

    const queriedOwnerIds = Array.from(new Set([...targetSet, ...ambiguousSet])).slice(0, 4);
    if (queriedOwnerIds.length > 0) {
      // Bounded per-target-user tiered index scan via `idx_memories_owner`:
      // durable `semantic` facts are fetched separately from `episodic` logs so high-volume
      // episodic chatter (1K–10K rows) can never evict a user's core semantic facts.
      const semanticStmt = this.db.sqlite.prepare(
        `SELECT * FROM memories
         WHERE owner_user_id = ?
           AND scope_key IN (${placeholders})
           AND status = 'active'
           AND tier = 'semantic'
           AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY importance DESC, updated_at DESC
         LIMIT 25`,
      );
      const episodicStmt = this.db.sqlite.prepare(
        `SELECT * FROM memories
         WHERE owner_user_id = ?
           AND scope_key IN (${placeholders})
           AND status = 'active'
           AND tier != 'semantic'
           AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY updated_at DESC
         LIMIT 15`,
      );
      for (const ownerId of queriedOwnerIds) {
        const semRows = semanticStmt.all(ownerId, ...allowedScopes, nowIso) as Array<Record<string, unknown>>;
        for (const row of semRows) {
          const m = mapMemoryRow(row);
          byId.set(m.id, m);
        }
        const epiRows = episodicStmt.all(ownerId, ...allowedScopes, nowIso) as Array<Record<string, unknown>>;
        for (const row of epiRows) {
          const m = mapMemoryRow(row);
          byId.set(m.id, m);
        }
      }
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

    const contentQueryTokens = extractContentTokens(contentOnlyQuery);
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

      const memContentTokens = extractContentTokens(`${mem.content} ${mem.topics.join(' ')}`);
      const lexicalOverlap = computeOverlap(contentQueryTokens, memContentTokens);
      const ftsScore = ftsScores.get(mem.id) ?? 0;

      // Guard against FTS matching solely on stop/glue text with zero substantive content token overlap
      const substantiveFts = lexicalOverlap > 0 ? ftsScore : ftsScore * 0.4;
      const keyword = Math.min(1, Math.max(substantiveFts, lexicalOverlap));

      const lowerMemContent = mem.content.toLowerCase();
      const mentionsTargetByName =
        targetNameSurfaces.length > 0 && targetNameSurfaces.some((s) => lowerMemContent.includes(s));
      const targetPersonHit =
        (mem.ownerUserId !== null && targetSet.has(mem.ownerUserId)) ||
        mem.relatedUserIds.some((u) => targetSet.has(u)) ||
        mentionsTargetByName;
      const ambiguousPersonHit =
        (mem.ownerUserId !== null && ambiguousSet.has(mem.ownerUserId)) ||
        mem.relatedUserIds.some((u) => ambiguousSet.has(u));
      const askerHit =
        (mem.ownerUserId !== null && askerSet.has(mem.ownerUserId)) ||
        mem.relatedUserIds.some((u) => askerSet.has(u));
      const isOtherPersonMemory =
        targetSet.size > 0 && Boolean(mem.ownerUserId) && !targetPersonHit;

      // When the query unambiguously asks about specific target user(s), exclude another user's
      // personal memory that neither belongs to nor mentions the queried target(s).
      if (isOtherPersonMemory) {
        continue;
      }

      const topicHit = mem.topics.some((t) => queryTopics.has(t));
      const attributeHit = matchesAttributeIntent(contentOnlyQuery, mem);
      const hasStrongContentHit = lexicalOverlap >= 0.12 || (ftsScore >= 0.55 && lexicalOverlap > 0);
      const hasTargetPersonSignal =
        targetPersonHit &&
        (hasStrongContentHit ||
          topicHit ||
          attributeHit ||
          (targetResolution.hasRetrospectiveCue && contentQueryTokens.size <= 3));
      const hasAmbiguousPersonSignal = ambiguousPersonHit && (hasStrongContentHit || topicHit || attributeHit);

      // Stage A — Decoupled Eligibility Gate:
      // Neither `explicit`, `importance`, `recency`, nor unrelated `asker` presence may bypass query relevance!
      const isEligible = hasStrongContentHit || hasTargetPersonSignal || hasAmbiguousPersonSignal;
      if (!isEligible) continue;

      // Stage B — Multi-factor Ranking Score (ONLY among eligible candidates!)
      const person = targetPersonHit
        ? 1.0
        : ambiguousPersonHit
          ? 0.45
          : targetSet.size === 0 && !targetResolution.isGroupWideQuery && askerHit
            ? 0.25
            : 0.0;
      const topic = attributeHit ? 1.0 : topicHit ? 0.6 : 0.0;
      const zeroLexSummaryPenalty =
        mem.tier === 'episodic' && mem.category === 'summary' && keyword === 0 ? 0.85 : 1.0;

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

      const personMismatchPenalty = isOtherPersonMemory ? 0.5 : 1.0;

      // Multi-factor weighted score (normalized to ~[0, 1])
      const rawScore =
        0.28 * keyword +
        0.18 * lexicalOverlap +
        0.22 * person +
        0.09 * topic +
        0.08 * recency +
        0.08 * mem.importance +
        0.05 * mem.confidence +
        (mem.epistemicStatus === 'explicit' ? 0.02 : 0.0);

      const finalScore = rawScore * epistemicPenalty * personMismatchPenalty * zeroLexSummaryPenalty;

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

    // Optional Delta Ledger filtering BEFORE Top-K & Context Budget packing (non-mutating):
    // - Prevents already-seen Top-K items from crowding out updated or newly-relevant unseen items.
    // - Cannot backfill unrelated noise because `scored` contains ONLY eligible candidates.
    // - Defers committing until AFTER packing so truncated unseen items (#K+1..) are never falsely marked seen.
    const useDelta = options.useDeltaLedger ?? this.defaults.enableDeltaLedger;
    const deferCommit = Boolean(options.deferLedgerCommit);
    const hasDeltaGeneration = useDelta && options.sessionGeneration !== undefined;
    const candidatesForPacking = hasDeltaGeneration
      ? this.ledger.filterDelta(options.scope.scopeKey, options.sessionGeneration!, scored, {
          commit: false,
        })
      : scored;

    // Apply Top-K and strict Context Budget packing (even the first item respects budgetChars)
    const finalItems: RetrievedMemory[] = [];
    let usedChars = 0;
    const overheadPerItem = 40;
    for (const item of candidatesForPacking) {
      if (finalItems.length >= topK) break;
      const lineLen = item.memory.content.length + overheadPerItem;
      if (usedChars + lineLen > budgetChars) {
        if (finalItems.length === 0) {
          const maxContentChars = Math.max(24, budgetChars - overheadPerItem);
          const clippedContent =
            item.memory.content.length > maxContentChars
              ? `${item.memory.content.slice(0, maxContentChars - 1)}…`
              : item.memory.content;
          finalItems.push({
            ...item,
            memory: { ...item.memory, content: clippedContent },
          });
          usedChars += clippedContent.length + overheadPerItem;
        }
        continue;
      }
      finalItems.push(item);
      usedChars += lineLen;
    }

    // Commit ONLY actually packed & returned items to Delta Ledger when commit is not deferred
    if (hasDeltaGeneration && !deferCommit) {
      this.ledger.commit(options.scope.scopeKey, options.sessionGeneration!, finalItems);
    }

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
