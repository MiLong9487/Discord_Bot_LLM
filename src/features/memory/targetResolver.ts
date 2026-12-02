import type { ConversationScope } from '../../shared/security/scope.js';
import type { UserProfileRecord } from './types.js';

export interface QueryTargetResolutionInput {
    queryText: string;
    scope: ConversationScope;
    askerUserIds?: readonly string[];
    mentionedUserIds?: readonly string[];
    explicitTargetUserIds?: readonly string[];
    botUserId?: string;
    profilesInScope: readonly UserProfileRecord[];
}

export interface QueryTargetResolution {
    /** Users unambiguously targeted by the query (excluding bot self-mentions). */
    targetUserIds: string[];
    /** Users matched via an ambiguous displayName/alias shared by >=2 distinct users in scope (never merged). */
    ambiguousUserIds: string[];
    /** Original speaker(s) of the incoming message(s), strictly separated from targetUserIds. */
    askerUserIds: string[];
    /** Matched person name/alias surface strings so lexical overlap won't confuse names with topic keywords. */
    matchedPersonTokens: string[];
    /** Query text with bot self-mentions stripped. */
    cleanedQueryText: string;
    /** True when the query contains first-person singular self-reference cues (e.g. "我...", "我的...", "my ..."). */
    hasSelfReferenceCue: boolean;
    /** True when the query explicitly asks about stored memories/history of a person (retrospective lookup). */
    hasRetrospectiveCue: boolean;
    /** True when the query asks about the group at large / open "who" lookup without locking to the asker. */
    isGroupWideQuery: boolean;
}

const DISCORD_MENTION_RE = /<@!?([A-Za-z0-9_-]{2,32})>/g;

/** Singular first-person self-reference ONLY (strictly excludes plural `我們` via `我(?!們)`!). */
const SINGULAR_SELF_RE =
    /(?:^|[\s，,。！？!?])(?:我的|我(?!們)(?:養|住|搬|喜歡|愛|討厭|不吃|不喝|工作|職業|之前|現在|最近|昨晚|昨天|今天|今晚|明天|下週|下個月|這週末|以前|託你|叫你|問你|上次|對|是|有|的))|(?:記得我)|\b(?:i|i'm|i've|my|mine)\b/i;

/** Polite assistant-directed request ("幫我查", "remind me") — only binds asker if not asking about others/group. */
const POLITE_BOT_ASK_RE = /(?:幫我(?:查|找|記|看)|\b(?:remind|tell)\s+me\b)/i;

/** Open-person / group-wide "who" lookup — MUST NOT lock retrieval to the speaker! */
const OPEN_GROUP_QUERY_RE =
    /(?:有誰|誰(?:有|對|住|是|在|愛|喜歡|討厭|養|用|玩|喝|吃|會|去|要|說|提|辦|買)|哪位|哪個(?:人|群友|朋友)|群(?:裡|內|組)?(?:有誰|誰|有人)|有沒有人|大家(?:裡面|裡|中)?(?:有誰|誰))|\b(?:who(?:'s|\s+(?:is|in|here|has|lives|likes|plays|uses|mentioned|was|said))|anyone(?:\s+here|\s+in)?|anybody|which\s+(?:member|person|one))\b/i;

/** Plural group pronouns ("我們", "大家", "群裡", "we", "our"). */
const PLURAL_GROUP_PRONOUN_RE =
    /(?:我們|咱們|群裡|群內|群組|大家|\b(?:we|our|us|everyone|everybody)\b)/i;

const RETROSPECTIVE_RE =
    /(?:還?記得|記不記得|印象中|之前(?:說|提|託|聊|講)|有沒有(?:紀錄|記錄|記到)|幫我查|什麼紀錄|remember\b|did\s+(?:i|we|he|she|they)\s+mention)/i;

const PURE_ASCII_WORD_RE = /^[a-z0-9_.-]+$/i;

function escapeRegex(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isBotMentionId(id: string, botUserId?: string): boolean {
    if (!id) return true;
    if (botUserId && id === botUserId) return true;
    return id === 'bot';
}

/**
 * Resolves WHO a query is asking about strictly within `profilesInScope` (never widens Scope!).
 * - Separates `askerUserIds` from `targetUserIds` to eliminate speaker bias.
 * - Excludes bot self-mentions (`botUserId` / `'bot'`).
 * - Detects ambiguous display names / aliases across multiple members without merging distinct users.
 */
export function resolveQueryTargetUsers(input: QueryTargetResolutionInput): QueryTargetResolution {
    const askerUserIds = Array.from(new Set((input.askerUserIds ?? []).filter(Boolean)));
    const targetSet = new Set<string>();
    const ambiguousSet = new Set<string>();
    const matchedPersonTokens = new Set<string>();

    // Strip bot self-mentions from query text before lexical/name scanning
    const cleanedQueryText = input.queryText.replace(DISCORD_MENTION_RE, (full, id: string) =>
        isBotMentionId(id, input.botUserId) ? ' ' : full,
    );

    const allowedProfileIds = new Set(input.profilesInScope.map((p) => p.userId));
    const canReferenceUserId = (uid: string): boolean => {
        if (isBotMentionId(uid, input.botUserId)) return false;
        if (input.scope.scopeType === 'dm') {
            return Boolean(input.scope.userId && uid === input.scope.userId);
        }
        return true;
    };

    // 1. Explicit caller-provided targetUserIds
    for (const uid of input.explicitTargetUserIds ?? []) {
        if (canReferenceUserId(uid)) {
            targetSet.add(uid);
        }
    }

    // 2. Discord @mention metadata (`mentionedUserIds`) + inline `<@id>` tokens (excluding bot!)
    for (const uid of input.mentionedUserIds ?? []) {
        if (canReferenceUserId(uid)) {
            targetSet.add(uid);
        }
    }
    for (const m of cleanedQueryText.matchAll(DISCORD_MENTION_RE)) {
        const uid = m[1];
        if (uid && canReferenceUserId(uid) && (allowedProfileIds.size === 0 || allowedProfileIds.has(uid))) {
            targetSet.add(uid);
        }
    }

    // 3. Display names & known aliases strictly from active profiles in the authorized scope
    const surfaceToUsers = new Map<string, Set<string>>();
    const addSurface = (rawSurface: string | undefined, userId: string): void => {
        const s = rawSurface?.trim();
        if (!s || s.length < 2) return;
        const key = s.toLowerCase();
        const set = surfaceToUsers.get(key) ?? new Set<string>();
        set.add(userId);
        surfaceToUsers.set(key, set);
    };

    for (const profile of input.profilesInScope) {
        if (profile.memoryDisabled) continue;
        addSurface(profile.displayName, profile.userId);
        for (const alias of profile.aliases) {
            addSurface(alias, profile.userId);
        }
        if (profile.preferences.nickname) {
            addSurface(profile.preferences.nickname, profile.userId);
        }
    }

    // Match longest surfaces first to avoid short-substring shadowing
    const sortedSurfaces = [...surfaceToUsers.entries()].sort((a, b) => b[0].length - a[0].length);
    const lowerQuery = cleanedQueryText.toLowerCase();

    for (const [surfaceLower, userIds] of sortedSurfaces) {
        let matched = false;
        if (PURE_ASCII_WORD_RE.test(surfaceLower)) {
            const re = new RegExp(`(?<![a-z0-9_])${escapeRegex(surfaceLower)}(?![a-z0-9_])`, 'i');
            matched = re.test(lowerQuery);
        } else {
            matched = lowerQuery.includes(surfaceLower);
        }
        if (!matched) continue;

        matchedPersonTokens.add(surfaceLower);
        if (userIds.size === 1) {
            const soleId = [...userIds][0]!;
            if (canReferenceUserId(soleId)) {
                targetSet.add(soleId);
            }
        } else {
            // Ambiguous alias shared by multiple users: NEVER merge or pick arbitrarily!
            for (const uid of userIds) {
                if (canReferenceUserId(uid) && !targetSet.has(uid)) {
                    ambiguousSet.add(uid);
                }
            }
        }
    }

    // 4. Singular self-reference vs plural group pronouns & open-person group queries:
    //    - Singular self-reference ("我...", "我的...", "my...") binds `askerUserIds` when no other target is named.
    //    - Open group queries ("我們群裡有誰對花生過敏？", "誰住在高雄？", "anyone use Neovim?") MUST NOT bind
    //      `askerUserIds`, leaving `targetUserIds = []` so all readable members in scope are searched fairly!
    //    - Plural-only group queries ("我們群組每週三打什麼遊戲？") also avoid locking exclusively to `askerUserIds`
    //      when no named target is given, while plural + named target ("我們上次幫阿凱慶生") includes both.
    const hasSingularSelf = SINGULAR_SELF_RE.test(cleanedQueryText);
    const hasPoliteAsk = POLITE_BOT_ASK_RE.test(cleanedQueryText);
    const isOpenGroupQuery = OPEN_GROUP_QUERY_RE.test(cleanedQueryText);
    const hasPluralGroupCue = PLURAL_GROUP_PRONOUN_RE.test(cleanedQueryText);
    const hasRetrospectiveCue = RETROSPECTIVE_RE.test(cleanedQueryText);

    const isGroupWideQuery =
        input.scope.scopeType !== 'dm' &&
        targetSet.size === 0 &&
        ambiguousSet.size === 0 &&
        !hasSingularSelf &&
        (isOpenGroupQuery || hasPluralGroupCue);

    const hasSelfReferenceCue =
        !isGroupWideQuery &&
        (hasSingularSelf || (hasPoliteAsk && targetSet.size === 0 && !isOpenGroupQuery));

    if (askerUserIds.length > 0 && !isGroupWideQuery) {
        const shouldBindAsker =
            (hasSelfReferenceCue && (targetSet.size === 0 || (hasPluralGroupCue && !isOpenGroupQuery))) ||
            (targetSet.size > 0 && hasPluralGroupCue && !isOpenGroupQuery) ||
            (input.scope.scopeType === 'dm' &&
                (hasSingularSelf || hasPoliteAsk || hasRetrospectiveCue));
        if (shouldBindAsker) {
            for (const uid of askerUserIds) {
                if (canReferenceUserId(uid)) {
                    targetSet.add(uid);
                }
            }
        }
    }

    // Ensure no user appears in both unambiguous targets and ambiguous set
    for (const uid of targetSet) {
        ambiguousSet.delete(uid);
    }

    return {
        targetUserIds: [...targetSet],
        ambiguousUserIds: [...ambiguousSet],
        askerUserIds,
        matchedPersonTokens: [...matchedPersonTokens],
        cleanedQueryText,
        hasSelfReferenceCue,
        hasRetrospectiveCue,
        isGroupWideQuery,
    };
}
