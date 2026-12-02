import type { MemoryCandidate, MemoryRecord } from './types.js';

export type PreferenceStance = 'like' | 'dislike' | 'avoid' | 'temp_avoid' | 'allergy';
export type LocationSubtype = 'current' | 'temp' | 'past';
export type PreferenceDomain = 'drink' | 'food' | 'game' | 'editor' | 'music' | 'media' | 'general';

export interface ParsedFactKey {
    raw: string;
    userId: string;
    /** Normalized top-level family: location, occupation, birthday, nickname, pet, allergy, pref:<domain> */
    family: string;
    domain?: PreferenceDomain;
    stance?: PreferenceStance;
    subtype?: string;
    subjectSlug?: string;
    isLegacyCoarse: boolean;
}

export interface InferredFactSlot {
    factKey: string;
    profileSlotKey: string;
    profileValue: string;
    topics: string[];
    isExplicitTransition?: boolean;
}

export const EXPLICIT_CORRECTION_RE =
    /(?:更正|修正|寫錯|記錯|說錯|其實我(?:的生日|現在)|改(?:喝|吃|用|玩|叫|住|做|當|成)|換成|換工作|轉職|離職|辭職|搬到|搬去|遷到|遷去|戒掉|退坑|不再|已不再|早就不|沒在|switched\s+to|no\s+longer|stopped|quit|moved\s+to|actually\s+my)/i;

export const OCCUPATION_TRANSITION_RE =
    /(?:轉職|換工作|改做|改當|不再做|不再當|離職|辭職|離開.*職位|跳槽|switched\s+(?:to|career)|changed\s+(?:job|career)|no\s+longer\s+(?:work|a\s+))/i;

export const OCCUPATION_ADDITIVE_RE =
    /(?:兼職|副業|同時也是|同時在做|同時做|也有在做|也在做|還有做|假日做|額外接|斜槓|part[- ]?time|side\s+(?:gig|job|hustle)|also\s+(?:work|do))/i;

export const LOCATION_TEMP_RE =
    /(?:出差|旅遊|旅行|去玩|暫住|短期|這幾天在|這週在|下週在|本週在|目前暫時在|度假|實習|visiting|business\s+trip|staying\s+(?:temporarily|for\s+a\s+few))/i;

export const LOCATION_PAST_RE =
    /(?:以前住|曾經住|之前住|老家在|原本住|過去住|小時候住|念書時住|used\s+to\s+live|previously\s+lived|grew\s+up\s+in)/i;

export const TEMP_AVOID_RE =
    /(?:暫時不|先不(?:喝|吃|碰|玩|用)|最近(?:減肥|養生|感冒|喉嚨痛|腸胃不適)?(?:先|暫時)?不(?:喝|吃|碰)|這陣子不|這週不|這幾天不|temporarily\s+(?:avoid|not|off)|taking\s+a\s+break\s+from)/i;

export const ALLERGY_RE =
    /(?:對[^，,。！!？?\s]{1,16}(?:嚴重)?過敏|過敏(?:源|體質)?|不能碰|會起疹子|allergic\s+to|allerg(?:y|ies))/i;

export const AVOID_RE =
    /(?:完全不吃|完全不喝|不敢吃|不敢喝|不吃|不喝|忌口|吃素|全素|蛋奶素|戒掉|戒酒|戒咖啡|戒糖|退坑|不再(?:吃|喝|玩|用)|早就不(?:吃|喝|玩|用)|沒在(?:吃|喝|玩|用)|don'?t\s+(?:eat|drink|play|use)|stopped\s+(?:eating|drinking|playing|using)|quit\s+|avoid\s+)/i;

export const HEALTH_CONSTRAINT_AVOID_RE =
    /(?:因(?:為)?健康(?:因素|考量|原因|問題)?|為了健康|健康(?:因素|考量|原因)|醫生(?:說|建議|交代|叫我)|醫師(?:說|建議|交代)|遵醫囑|胃(?:不好|痛|食道逆流|潰瘍)|腸胃(?:不好|不適|敏感)|身體(?:狀況|原因|不允許)|血壓|血糖|失眠|睡不著|體質(?:關係|因素|不適合)|懷孕|哺乳|吃藥|\bfor\s+health\s+reasons?\b|\bhealth\s+reasons?\b|\bdoctor(?:'s)?\s+(?:advice|orders?|said|told)\b|\bmedical\s+reasons?\b)/i;

const EXPLICIT_PREF_REVERSAL_RE =
    /(?:現在(?:已經)?(?:不喜歡|討厭|不再愛|不愛)|改為討厭|已經不喜歡|再也不喜歡|no\s+longer\s+like|stopped\s+liking)/i;

export const DISLIKE_RE =
    /(?:最討厭|超討厭|很討厭|討厭|不喜歡|不愛吃|不愛喝|不愛玩|受不了|反感|\bhate\b|\bdislike\b|can'?t\s+stand|don'?t\s+like)/i;

export const SWITCH_REPLACEMENT_RE =
    /(?:改喝|改吃|改用|改玩|換成|轉玩|改走|改點|戒掉|退坑|不再(?:喝|吃|玩|用)|早就不(?:喝|吃|玩|用)|switched\s+to|no\s+longer|quit|stopped)/i;

const DRINK_KW =
    /(?:咖啡|拿鐵|美式|摩卡|卡布|綠茶|紅茶|奶茶|珍奶|珍珠奶茶|烏龍茶|抹茶|焙茶|可樂|汽水|啤酒|清酒|威士忌|豆漿|果汁|手搖|燕麥奶|濃縮|espresso|latte|americano|matcha|coffee|tea|drink)/i;
const FOOD_KW =
    /(?:拉麵|豚骨|壽司|火鍋|燒肉|牛排|披薩|漢堡|咖哩|甜點|蛋糕|香菜|芋頭|榴槤|海鮮|生魚片|炒飯|鍋貼|水餃|便當|吐司|麵|飯|料理|食物|配料|辣|甜食|food|ramen|sushi|cilantro|curry|pizza)/i;
const GAME_KW =
    /(?:遊戲|原神|崩鐵|薩爾達|艾爾登|法環|英雄聯盟|LOL|Valorant|Minecraft|Steam|Switch|PS5|寶可夢|魔物獵人|打排位|副本|桌遊|手遊|game|gaming|zelda|genshin)/i;
const EDITOR_KW =
    /(?:編輯器|Neovim|VSCode|VS\s*Code|Vim|Atom|Zed|Emacs|JetBrains|IntelliJ|WebStorm|Sublime|Cursor|IDE\b|editor)/i;
const MUSIC_KW = /(?:音樂|歌|樂團|爵士|搖滾|古典|吉他|鋼琴|聽歌|樂器|music|guitar|piano|jazz|rock)/i;
const MEDIA_KW = /(?:電影|動畫|原創番|新番|漫畫|追劇|日劇|美劇|小說|anime|movie|manga|drama)/i;

const SLUG_STRIP_RE =
    /^(?:我(?:現在|最近|目前|平常|以前|其實|也|都|超|最|很|完全|已經|改|不再|不)?|其實|現在|最近|目前|平常|以前|每天(?:下午)?|非常|超級|特別|完全|根本|一直|偶爾|喜歡|愛吃|愛喝|愛玩|必喝|必吃|必點|改喝|改吃|改用|改玩|不吃|不喝|不敢吃|討厭吃|討厭喝|討厭|不喜歡|偏好|戒掉|退坑不玩|退坑|不再玩|不再喝|不再吃|不再用|寫程式(?:都|主要)?用|都在玩|都玩|都用|都喝|都吃|對|的|了|喝|吃|玩|用|做|去|去吃|去喝|去玩|I\s+(?:now\s+)?(?:really\s+)?(?:like|love|prefer|hate|dislike|switched\s+to|don'?t\s+(?:like|eat|drink))\s*)+/i;

const SLUG_TAIL_RE =
    /(?:了|啦|喔|哦|啊|呢|吧|嘛|的|而已|就好|也可以|等等|之類的|寫程式|編輯器|不能碰|不能吃|嚴重過敏|會過敏|過敏|太難吃|超好吃|越濃越好|醒不來|很愛|超愛|也很愛|都愛|為主|當寵物)+$/i;

const QUALIFIER_PREFIX_RE =
    /^(?:全糖|微糖|無糖|少糖|半糖|去糖|正常糖|熱的?|溫的?|冰的?|去冰|少冰|微冰|常溫|淺焙|中焙|深焙|重焙|濃郁|清淡|不辣|微辣|小辣|中辣|大辣|麻辣|辣味|純|原味)/i;

export function inferPreferenceDomain(text: string): PreferenceDomain {
    if (EDITOR_KW.test(text)) return 'editor';
    if (DRINK_KW.test(text)) return 'drink';
    if (GAME_KW.test(text)) return 'game';
    if (FOOD_KW.test(text)) return 'food';
    if (MUSIC_KW.test(text)) return 'music';
    if (MEDIA_KW.test(text)) return 'media';
    return 'general';
}

export function classifyPreferenceStance(text: string): PreferenceStance {
    if (ALLERGY_RE.test(text)) return 'allergy';
    if (TEMP_AVOID_RE.test(text)) return 'temp_avoid';
    if (AVOID_RE.test(text)) return 'avoid';
    if (DISLIKE_RE.test(text)) return 'dislike';
    return 'like';
}

export function classifyLocationSubtype(text: string): LocationSubtype {
    if (LOCATION_TEMP_RE.test(text)) return 'temp';
    if (LOCATION_PAST_RE.test(text)) return 'past';
    return 'current';
}

/**
 * Produces a stable, compact, human-readable subject slug for fine-grained multi-value FactKeys.
 * Keeps CJK / Latin / digits cleanly normalized without collapsing distinct entities together.
 */
export function normalizeSubjectSlug(rawText: string): string {
    let text = rawText.trim();
    // Focus on primary clause before conjunctions or explanatory tails
    const firstClause = text.split(/[，,。！？!?;；\n]/)[0] ?? text;
    text = firstClause.trim();

    // Strip leading speaker prefix ("小林：...") and Discord @mentions ("@小光 ", "<@12345> ")
    text = text
        .replace(/^[^\s:：]{1,20}[:：]\s*/, '')
        .replace(/^(?:<@!?\d+>|@[^\s，,。！!？?；;]{1,24})\s*/g, '')
        .trim();
    // Strip common leading filler/verb phrases iteratively
    for (let i = 0; i < 3; i++) {
        const next = text.replace(SLUG_STRIP_RE, '').trim();
        if (next === text) break;
        text = next;
    }
    text = text.replace(SLUG_TAIL_RE, '').trim();

    // Strip only non-semantic counters & temporal prefixes; PRESERVE meaningful taste/sweetness/temperature/roast
    // qualifiers (e.g. "無糖拿鐵" vs "全糖拿鐵") so distinct qualified variants never collide!
    const compacted = text
        .replace(/^(?:一隻|兩隻|一台|一個|一種|一杯|一碗|早上|晚上|週末|每週[一二三四五六日天]|平日|假日)\s*/g, '')
        .replace(/\s+/g, '_')
        .replace(/[^\p{L}\p{N}_-]/gu, '')
        .toLowerCase();

    const finalSlug = compacted || text.replace(/[^\p{L}\p{N}_-]/gu, '').toLowerCase();
    const chars = Array.from(finalSlug);
    return chars.slice(0, 14).join('') || 'item';
}

export function buildFactKey(input: {
    userId: string;
    family: 'location' | 'occupation' | 'birthday' | 'nickname' | 'pet' | 'allergy' | 'pref';
    domain?: PreferenceDomain;
    stance?: PreferenceStance;
    subtype?: string;
    subject?: string;
}): string {
    const u = `user:${input.userId}`;
    switch (input.family) {
        case 'location': {
            const sub = (input.subtype as LocationSubtype | undefined) ?? 'current';
            if (sub === 'past') {
                return `${u}:location:past:${normalizeSubjectSlug(input.subject ?? 'past')}`;
            }
            return `${u}:location:${sub}`;
        }
        case 'occupation': {
            if (input.subtype === 'role' && input.subject) {
                return `${u}:occupation:role:${normalizeSubjectSlug(input.subject)}`;
            }
            return `${u}:occupation:primary`;
        }
        case 'birthday':
            return `${u}:birthday`;
        case 'nickname':
            return `${u}:nickname`;
        case 'pet':
            return `${u}:pet:${normalizeSubjectSlug(input.subject ?? 'pet')}`;
        case 'allergy':
            return `${u}:allergy:${normalizeSubjectSlug(input.subject ?? 'allergen')}`;
        case 'pref': {
            const domain = input.domain ?? 'general';
            const stance = input.stance ?? 'like';
            const slug = normalizeSubjectSlug(input.subject ?? 'item');
            if (stance === 'allergy') return `${u}:allergy:${slug}`;
            if (stance === 'avoid') return `${u}:avoid:${domain}:${slug}`;
            if (stance === 'temp_avoid') return `${u}:temp_avoid:${domain}:${slug}`;
            return `${u}:pref:${domain}:${stance}:${slug}`;
        }
    }
}

export function parseFactKey(factKey: string | null | undefined): ParsedFactKey | null {
    if (!factKey) return null;
    const raw = factKey.trim();
    const parts = raw.split(':');
    if (parts.length < 3 || parts[0] !== 'user') return null;
    const userId = parts[1]!;
    const kind = parts[2]!.toLowerCase();

    if (kind === 'location') {
        if (parts.length === 3) {
            return { raw, userId, family: 'location', subtype: 'current', isLegacyCoarse: true };
        }
        const sub = parts[3]!.toLowerCase();
        return {
            raw,
            userId,
            family: 'location',
            subtype: sub,
            subjectSlug: parts[4]?.toLowerCase(),
            isLegacyCoarse: false,
        };
    }

    if (kind === 'occupation') {
        if (parts.length === 3) {
            return { raw, userId, family: 'occupation', subtype: 'primary', isLegacyCoarse: true };
        }
        const sub = parts[3]!.toLowerCase();
        return {
            raw,
            userId,
            family: 'occupation',
            subtype: sub,
            subjectSlug: parts[4]?.toLowerCase(),
            isLegacyCoarse: false,
        };
    }

    if (kind === 'birthday') {
        return { raw, userId, family: 'birthday', subtype: 'stable', isLegacyCoarse: false };
    }

    if (kind === 'nickname') {
        return { raw, userId, family: 'nickname', subtype: 'preferred', isLegacyCoarse: false };
    }

    if (kind === 'pet') {
        if (parts.length === 3) {
            return { raw, userId, family: 'pet', isLegacyCoarse: true };
        }
        return { raw, userId, family: 'pet', subjectSlug: parts.slice(3).join(':').toLowerCase(), isLegacyCoarse: false };
    }

    if (kind === 'allergy') {
        return {
            raw,
            userId,
            family: 'allergy',
            stance: 'allergy',
            subjectSlug: parts[3]?.toLowerCase(),
            isLegacyCoarse: parts.length === 3,
        };
    }

    if (kind === 'avoid' || kind === 'temp_avoid') {
        const domain = (parts[3]?.toLowerCase() ?? 'general') as PreferenceDomain;
        const subjectSlug = parts.slice(4).join(':').toLowerCase() || undefined;
        return {
            raw,
            userId,
            family: `pref:${domain}`,
            domain,
            stance: kind,
            subjectSlug,
            isLegacyCoarse: false,
        };
    }

    if (kind === 'pref') {
        const domain = (parts[3]?.toLowerCase() ?? 'general') as PreferenceDomain;
        if (parts.length === 4) {
            return { raw, userId, family: `pref:${domain}`, domain, isLegacyCoarse: true };
        }
        const maybeStance = parts[4]!.toLowerCase();
        if (
            maybeStance === 'like' ||
            maybeStance === 'dislike' ||
            maybeStance === 'avoid' ||
            maybeStance === 'temp_avoid'
        ) {
            return {
                raw,
                userId,
                family: `pref:${domain}`,
                domain,
                stance: maybeStance,
                subjectSlug: parts.slice(5).join(':').toLowerCase() || undefined,
                isLegacyCoarse: false,
            };
        }
        // Legacy format `user:u:pref:food:ramen` (domain + subject, no stance)
        return {
            raw,
            userId,
            family: `pref:${domain}`,
            domain,
            subjectSlug: parts.slice(4).join(':').toLowerCase(),
            isLegacyCoarse: false,
        };
    }

    return null;
}

/**
 * Extracts explicit abandoned / discontinued subjects from update statements
 * (e.g. "戒掉珍奶" -> ["珍奶"], "不再做前端" -> ["前端"], "退坑原神" -> ["原神"], "不用 Atom" -> ["atom"]).
 */
export function extractAbandonedSubjects(text: string): string[] {
    const out = new Set<string>();
    const patterns = [
        /(?:戒掉|戒了|退坑(?:不玩)?|不再(?:做|當|喝|吃|玩|用)|早就不(?:做|當|喝|吃|玩|用)|不用|不玩|不喝|不吃)\s*([^\s，,。！!？?；;]{1,18})/gi,
        /(?:quit|stopped\s+(?:playing|drinking|eating|using)|no\s+longer\s+(?:use|play|drink|eat|work\s+as))\s+([a-z0-9_\-\u4e00-\u9fff]{2,20})/gi,
    ];
    for (const re of patterns) {
        for (const m of text.matchAll(re)) {
            const raw = (m[1] ?? '').trim().replace(/(?:了|啦|喔|哦|啊|吧|呢|遊戲|編輯器|飲料|工作)+$/i, '');
            const clean = raw.replace(/[^\p{L}\p{N}_-]/gu, '').toLowerCase();
            if (Array.from(clean).length >= 2) {
                out.add(clean);
            }
        }
    }
    return [...out];
}

/**
 * Infers structured fact slot metadata from explicit memory text (used by both `/memory add`
 * and online `"幫我記住..."` explicit commands so explicit updates cleanly supersede stale facts).
 */
export function inferExplicitFactSlot(ownerUserId: string, body: string): InferredFactSlot | null {
    const trimmed = body.trim();
    if (!trimmed) return null;

    // 1. Occupation (explicit transition or role)
    const occMatch =
        /(?:轉職(?:做|成|當|為)?|改做|改當|換工作(?:做|當|成)?|目前(?:是|做|擔任)|工作是|現在是|擔任)\s*([^，,。！!？?；;]{2,24})/.exec(
            trimmed,
        );
    if (occMatch?.[1]) {
        const role = occMatch[1].trim().replace(/(?:了|啦|喔|哦|啊)+$/, '');
        const isTransition = OCCUPATION_TRANSITION_RE.test(trimmed);
        const isAdditive = OCCUPATION_ADDITIVE_RE.test(trimmed) && !isTransition;
        const factKey = buildFactKey({
            userId: ownerUserId,
            family: 'occupation',
            subtype: isAdditive ? 'role' : 'primary',
            subject: role,
        });
        const profileSlotKey = isAdditive ? `occupation:role:${normalizeSubjectSlug(role)}` : 'occupation';
        return {
            factKey,
            profileSlotKey,
            profileValue: role,
            topics: ['技術與工作', 'occupation'],
            isExplicitTransition: isTransition,
        };
    }

    // 2. Location (current vs temp vs past)
    const locMatch =
        /(?:搬到|搬去|遷到|遷去|定居(?:在)?|住在|目前住在|現在住在|老家在|出差去|暫住在)\s*([^\s，,。！!？?；;]{2,20})/.exec(
            trimmed,
        );
    if (locMatch?.[1]) {
        const place = locMatch[1].trim().replace(/(?:了|啦|喔|哦|啊|住)+$/, '');
        const subtype = classifyLocationSubtype(trimmed);
        const factKey = buildFactKey({
            userId: ownerUserId,
            family: 'location',
            subtype,
            subject: place,
        });
        return {
            factKey,
            profileSlotKey: subtype === 'current' ? 'location' : `location:${subtype}`,
            profileValue: place,
            topics: ['location'],
            isExplicitTransition: subtype === 'current',
        };
    }

    // 3. Allergy (never collapsed into dislike!)
    const allergyMatch = /對\s*([^\s，,。！!？?；;]{1,14}?)\s*(?:嚴重|非常|超|很|會)?過敏/.exec(trimmed);
    if (allergyMatch?.[1]) {
        const allergen = allergyMatch[1].trim();
        const slug = normalizeSubjectSlug(allergen);
        return {
            factKey: buildFactKey({ userId: ownerUserId, family: 'allergy', subject: allergen }),
            profileSlotKey: `allergy:${slug}`,
            profileValue: `對${allergen}過敏`,
            topics: ['過敏', '美食'],
        };
    }

    // 4. Birthday
    const bdayMatch = /生日(?:是|在)\s*([^，,。！!？?；;]{2,20})/.exec(trimmed);
    if (bdayMatch?.[1]) {
        const bday = bdayMatch[1].trim();
        return {
            factKey: buildFactKey({ userId: ownerUserId, family: 'birthday' }),
            profileSlotKey: 'birthday',
            profileValue: bday,
            topics: ['birthday'],
        };
    }

    // 5. Preferences / Avoidances / Temp Avoidances
    if (/(?:喜歡|愛喝|愛吃|愛玩|改喝|改吃|改用|改玩|不吃|不喝|討厭|偏好|戒掉|退坑|prefer|like|hate|switched\s+to)/i.test(trimmed)) {
        const domain = inferPreferenceDomain(trimmed);
        const stance = classifyPreferenceStance(trimmed);
        const slug = normalizeSubjectSlug(trimmed);
        const factKey = buildFactKey({
            userId: ownerUserId,
            family: 'pref',
            domain,
            stance,
            subject: trimmed,
        });
        const profileSlotKey =
            stance === 'avoid'
                ? `avoid:${domain}:${slug}`
                : stance === 'temp_avoid'
                  ? `temp_avoid:${domain}:${slug}`
                  : `pref:${domain}:${stance}:${slug}`;
        const topicMap: Record<PreferenceDomain, string> = {
            drink: '飲料',
            food: '美食',
            game: '遊戲',
            editor: '技術與工作',
            music: '音樂',
            media: 'ACG與娛樂',
            general: '偏好',
        };
        return {
            factKey,
            profileSlotKey,
            profileValue: trimmed.slice(0, 80),
            topics: [topicMap[domain]],
        };
    }

    return null;
}

const PURE_CJK_RE = /^[\u4e00-\u9fff]+$/;
const PURE_ASCII_WORD_RE = /^[a-z0-9_-]{2,}$/i;

function escapeRegexLiteral(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Strips leading taste/sweetness/temperature/roast/spice qualifiers from a normalized subject slug
 * ONLY for comparing unqualified explicit abandonment (e.g. "戒掉珍奶" -> matches "全糖珍奶")
 * while keeping distinct qualified preferences (e.g. "無糖拿鐵" vs "全糖拿鐵") strictly separate!
 */
export function stripPreferenceQualifiers(rawSlug: string): { base: string; qualifiers: string[] } {
    let cur = rawSlug.trim().toLowerCase();
    const qualifiers: string[] = [];
    for (let i = 0; i < 3; i++) {
        const m = QUALIFIER_PREFIX_RE.exec(cur);
        if (!m) break;
        const remainder = cur.slice(m[0].length).replace(/^[_-]+/, '');
        if (Array.from(remainder).length < 2) break;
        qualifiers.push(m[0]);
        cur = remainder;
    }
    return { base: cur, qualifiers };
}

/**
 * Strict Chinese 4-char A-B-C-D <-> 2-char A-C skipped-character contraction check
 * (e.g. "珍奶" <-> "珍珠奶茶", "手遊" <-> "手機遊戲").
 * Deliberately REJECTS contiguous compound extensions where the 2-char word is a prefix
 * (e.g. "紅茶" vs "紅茶拿鐵", "抹茶" vs "抹茶拿鐵", "芋頭" vs "芋頭火鍋") so compound
 * dishes/drinks NEVER falsely supersede their base ingredient!
 */
function isStrictCjkContraction(a: string, b: string): boolean {
    if (!PURE_CJK_RE.test(a) || !PURE_CJK_RE.test(b)) return false;
    const charsA = Array.from(a);
    const charsB = Array.from(b);
    const [shortC, longC] = charsA.length <= charsB.length ? [charsA, charsB] : [charsB, charsA];
    if (shortC.length !== 2 || longC.length !== 4) return false;
    // Reject contiguous prefix ("紅茶" vs "紅茶拿鐵"): second char must sit at index 2 (A-B-C-D -> A-C)!
    if (shortC[0] === longC[0] && shortC[1] === longC[1]) return false;
    return shortC[0] === longC[0] && shortC[1] === longC[2];
}

/**
 * Conservative entity-identity check for cross-polarity preference updates (`like` <-> `dislike`/`avoid`).
 * Unlike retrieval similarity, invalidation NEVER uses loose substring matching or bigram overlap:
 * - "紅茶" vs "紅茶拿鐵" -> FALSE (distinct entities!)
 * - "無糖拿鐵" vs "全糖拿鐵" -> FALSE (distinct qualifiers!)
 * - "拿鐵" vs "全糖拿鐵" -> FALSE (qualified dislike does not invalidate general like!)
 * - "無糖拿鐵" vs "無糖拿鐵" -> TRUE
 * - "珍奶" vs "珍珠奶茶" -> TRUE (strict A-C contraction)
 */
function subjectsEqualForCrossPolarity(
    newSlug: string | undefined,
    oldSlug: string | undefined,
    oldContent: string,
    isOldLegacyCoarse: boolean,
): boolean {
    if (!newSlug) return false;
    const effectiveOldSlug = isOldLegacyCoarse ? normalizeSubjectSlug(oldContent) : oldSlug;
    if (!effectiveOldSlug) return false;

    const normNew = newSlug.toLowerCase();
    const normOld = effectiveOldSlug.toLowerCase();
    if (normNew === normOld) return true;
    return isStrictCjkContraction(normNew, normOld);
}

/**
 * Conservative entity matcher for explicitly abandoned subjects (`戒掉 X`, `退坑 X`, `早就不用 X`).
 * - Qualified abandonment (`戒掉全糖拿鐵`) requires matching qualifiers + exact base slug.
 * - Unqualified abandonment (`戒掉珍奶`, `不用 Atom`) matches exact base slug across qualifier variants
 *   (`全糖珍奶`), strict A-C CJK contractions (`全糖珍珠奶茶`), or standalone ASCII whole-word tokens
 *   (`Atom` inside `以前寫程式都用 Atom`), while STILL rejecting compound extensions (`紅茶` vs `紅茶拿鐵`).
 */
function abandonedSubjectMatchesMemory(
    abandonedRaw: string,
    oldSlug: string | undefined,
    oldContent: string,
    isOldLegacyCoarse: boolean,
): boolean {
    if (!abandonedRaw) return false;
    const ab = stripPreferenceQualifiers(abandonedRaw);
    if (Array.from(ab.base).length < 2) return false;

    const effectiveOldSlug = isOldLegacyCoarse
        ? normalizeSubjectSlug(oldContent)
        : (oldSlug ?? normalizeSubjectSlug(oldContent));
    const oldNorm = stripPreferenceQualifiers(effectiveOldSlug);

    if (ab.qualifiers.length > 0) {
        if (ab.qualifiers.join('|') !== oldNorm.qualifiers.join('|')) return false;
        return ab.base === oldNorm.base || isStrictCjkContraction(ab.base, oldNorm.base);
    }

    // Unqualified explicit abandonment (e.g. "戒掉珍奶" supersedes "全糖珍奶" / "全糖珍珠奶茶";
    // "不喝咖啡了" supersedes head-final subtype "拿鐵咖啡", while NEVER matching modifier prefixes
    // like "紅茶" vs "紅茶拿鐵" since Chinese compounds are head-final!)
    if (ab.base === oldNorm.base) return true;
    if (isStrictCjkContraction(ab.base, oldNorm.base)) return true;
    if (
        PURE_CJK_RE.test(ab.base) &&
        PURE_CJK_RE.test(oldNorm.base) &&
        Array.from(ab.base).length >= 2 &&
        Array.from(oldNorm.base).length > Array.from(ab.base).length &&
        oldNorm.base.endsWith(ab.base)
    ) {
        return true;
    }

    // Standalone ASCII whole-word match for Latin tools/games/brands (e.g. "atom", "sublime", "vscode")
    if (PURE_ASCII_WORD_RE.test(ab.base)) {
        const wordRe = new RegExp(`(?<![a-z0-9_])${escapeRegexLiteral(ab.base)}(?![a-z0-9_])`, 'i');
        if (wordRe.test(effectiveOldSlug) || wordRe.test(oldContent)) {
            return true;
        }
    }

    return false;
}

export interface FactKeyLookupSpec {
    /** Exact `fact_key` values to seek via `idx_memories_fact_key` with ZERO row cutoff. */
    exactKeys: string[];
    /** Bounded lexicographical prefix ranges (`fact_key >= start AND fact_key < end`) for the same family. */
    prefixRanges: Array<{ start: string; end: string }>;
}

function makeColonPrefixRange(prefixWithColon: string): { start: string; end: string } {
    // ':' is ASCII 58; ';' is ASCII 59 — exact closed-open range for SQLite B-tree index seeks!
    return {
        start: prefixWithColon,
        end: `${prefixWithColon.slice(0, -1)};`,
    };
}

/**
 * Builds bounded SQLite `idx_memories_fact_key` lookup predicates for a candidate's `factKey` so
 * contradiction resolution & out-of-order checks scale cleanly past 1,000+ memories per owner
 * WITHOUT full-table scans, WITHOUT new migrations, and WITHOUT naive global `LIMIT` inflation.
 */
export function buildFactKeyCandidateLookup(
    factKey: string,
    content?: string,
): FactKeyLookupSpec {
    const exact = new Set<string>([factKey]);
    const prefixes = new Map<string, { start: string; end: string }>();
    const addPrefix = (p: string): void => {
        if (!prefixes.has(p)) prefixes.set(p, makeColonPrefixRange(p));
    };

    const parsed = parseFactKey(factKey);
    if (!parsed) {
        return { exactKeys: [...exact], prefixRanges: [] };
    }

    const u = `user:${parsed.userId}`;
    switch (parsed.family) {
        case 'location':
            exact.add(`${u}:location`);
            exact.add(`${u}:location:current`);
            exact.add(`${u}:location:temp`);
            addPrefix(`${u}:location:`);
            break;
        case 'occupation':
            exact.add(`${u}:occupation`);
            exact.add(`${u}:occupation:primary`);
            addPrefix(`${u}:occupation:`);
            break;
        case 'birthday':
            exact.add(`${u}:birthday`);
            addPrefix(`${u}:birthday:`);
            break;
        case 'nickname':
            exact.add(`${u}:nickname`);
            addPrefix(`${u}:nickname:`);
            break;
        case 'pet':
            exact.add(`${u}:pet`);
            break;
        case 'allergy':
            exact.add(`${u}:allergy`);
            break;
        default: {
            if (parsed.family.startsWith('pref:')) {
                const d = parsed.domain ?? 'general';
                // Legacy coarse key in same domain
                exact.add(`${u}:pref:${d}`);
                // Exact cross-polarity keys for same subject slug
                if (parsed.subjectSlug) {
                    exact.add(`${u}:pref:${d}:like:${parsed.subjectSlug}`);
                    exact.add(`${u}:pref:${d}:dislike:${parsed.subjectSlug}`);
                    exact.add(`${u}:avoid:${d}:${parsed.subjectSlug}`);
                    exact.add(`${u}:temp_avoid:${d}:${parsed.subjectSlug}`);
                    exact.add(`${u}:pref:${d}:${parsed.subjectSlug}`);
                }
                // Exact keys for any explicitly abandoned subject(s)
                if (content) {
                    for (const ab of extractAbandonedSubjects(content)) {
                        exact.add(`${u}:pref:${d}:like:${ab}`);
                        exact.add(`${u}:pref:${d}:dislike:${ab}`);
                        exact.add(`${u}:avoid:${d}:${ab}`);
                    }
                }
                // Single-user, single-domain family prefix ranges (catches qualified variants like
                // `全糖珍奶`, A-C contractions like `珍珠奶茶`, and newer abandoned-subject updates)
                addPrefix(`${u}:pref:${d}:`);
                addPrefix(`${u}:avoid:${d}:`);
                addPrefix(`${u}:temp_avoid:${d}:`);
            }
            break;
        }
    }

    return {
        exactKeys: [...exact],
        prefixRanges: [...prefixes.values()],
    };
}

/**
 * Resolves which existing active memories in the same scope should be superseded by `candidate`,
 * handling:
 * - Epistemic guard (jokes/speculation/hearsay NEVER overwrite confirmed/explicit facts)
 * - Location current vs temp vs past (temp/past NEVER overwrite current residence)
 * - Occupation multi-role coexistence vs explicit transition supersede
 * - Stable birthday protection against low-confidence overwrite
 * - Multi-value preferences & distinct allergy/avoid/temp_avoid/dislike stances
 * - Cross-polarity same-subject & abandoned-subject explicit updates
 * - Backward compatibility with legacy coarse v6 FactKeys (ONLY with verifiable update evidence)
 */
export function resolveSupersededMemoriesForCandidate(
    candidate: MemoryCandidate,
    activeMemoriesInScope: readonly MemoryRecord[],
): { supersededIds: string[]; skipProfileUpdate?: boolean; blockOverwriteReason?: string } {
    // Rule 0: Low-epistemic items NEVER supersede confirmed/explicit memories!
    const isConfirmedEpistemic =
        candidate.epistemicStatus === 'confirmed' || candidate.epistemicStatus === 'explicit';
    if (!isConfirmedEpistemic) {
        return { supersededIds: [], skipProfileUpdate: true };
    }

    const parsedNew = parseFactKey(candidate.factKey);
    const sameOwnerActive = activeMemoriesInScope.filter(
        (m) =>
            m.status === 'active' &&
            (candidate.ownerUserId ? m.ownerUserId === candidate.ownerUserId : m.ownerUserId === null),
    );
    if (sameOwnerActive.length === 0) {
        return { supersededIds: [] };
    }

    // Even when candidate has no parsed user factKey, exact non-user factKey matches still apply
    if (!parsedNew) {
        if (!candidate.factKey) return { supersededIds: [] };
        const exact = sameOwnerActive.filter((m) => m.factKey === candidate.factKey).map((m) => m.id);
        return { supersededIds: exact };
    }

    // Rule 0b: Non-superseding temporary / historical subtypes NEVER overwrite durable facts!
    if (parsedNew.family === 'location' && (parsedNew.subtype === 'temp' || parsedNew.subtype === 'past')) {
        const sameTemp =
            parsedNew.subtype === 'temp'
                ? sameOwnerActive.filter((m) => m.factKey === parsedNew.raw).map((m) => m.id)
                : [];
        return { supersededIds: sameTemp };
    }
    if (parsedNew.stance === 'temp_avoid') {
        const sameTemp = sameOwnerActive.filter((m) => m.factKey === parsedNew.raw).map((m) => m.id);
        return { supersededIds: sameTemp };
    }

    const superseded = new Set<string>();
    const abandonedSubjects = extractAbandonedSubjects(candidate.content);
    const hasOccTransition = OCCUPATION_TRANSITION_RE.test(candidate.content);
    const isHealthAvoidanceWithoutReversal =
        parsedNew.stance === 'avoid' &&
        HEALTH_CONSTRAINT_AVOID_RE.test(candidate.content) &&
        !EXPLICIT_PREF_REVERSAL_RE.test(candidate.content) &&
        !/(?:戒掉|戒了|退坑|討厭|不喜歡)/.test(candidate.content);

    // Rule 1: Birthday stability guard — confirmed birthday cannot be overwritten by ambiguous / low-confidence candidate
    if (parsedNew.family === 'birthday') {
        const existingBdays = sameOwnerActive.filter((m) => parseFactKey(m.factKey)?.family === 'birthday');
        if (existingBdays.length === 0) return { supersededIds: [] };
        const hasConfirmedExisting = existingBdays.some(
            (m) => m.epistemicStatus === 'confirmed' || m.epistemicStatus === 'explicit',
        );
        const authorizedToUpdate =
            !hasConfirmedExisting ||
            candidate.epistemicStatus === 'explicit' ||
            (candidate.confidence >= 0.9 && EXPLICIT_CORRECTION_RE.test(candidate.content));
        if (!authorizedToUpdate) {
            return {
                supersededIds: [],
                skipProfileUpdate: true,
                blockOverwriteReason: 'stable_birthday_protected',
            };
        }
        for (const m of existingBdays) superseded.add(m.id);
        return { supersededIds: [...superseded] };
    }

    // Rule 2: Location:current supersedes active location:current AND legacy user:<uid>:location
    if (parsedNew.family === 'location' && parsedNew.subtype === 'current') {
        for (const old of sameOwnerActive) {
            const pOld = parseFactKey(old.factKey);
            if (!pOld || pOld.family !== 'location') continue;
            if (pOld.subtype === 'current' || pOld.isLegacyCoarse) {
                superseded.add(old.id);
            }
        }
        return { supersededIds: [...superseded] };
    }

    // Rule 3: Nickname updates preferred nickname slot (old aliases stay in user_profiles.aliases!)
    if (parsedNew.family === 'nickname') {
        for (const old of sameOwnerActive) {
            if (parseFactKey(old.factKey)?.family === 'nickname') {
                superseded.add(old.id);
            }
        }
        return { supersededIds: [...superseded] };
    }

    // Rule 4: Occupation — allows multi-role coexistence; explicit transition supersedes matching/primary old occupation
    if (parsedNew.family === 'occupation') {
        for (const old of sameOwnerActive) {
            const pOld = parseFactKey(old.factKey);
            if (!pOld || pOld.family !== 'occupation') continue;

            // Exact same role slug always updates itself
            if (parsedNew.subtype === 'role' && pOld.subtype === 'role' && parsedNew.subjectSlug === pOld.subjectSlug) {
                superseded.add(old.id);
                continue;
            }
            // Explicit abandoned role named (e.g. "不再做前端") supersedes any occupation mentioning that role
            if (
                abandonedSubjects.some(
                    (ab) =>
                        abandonedSubjectMatchesMemory(ab, pOld.subjectSlug, old.content, pOld.isLegacyCoarse) ||
                        old.content.toLowerCase().includes(ab.toLowerCase()),
                )
            ) {
                superseded.add(old.id);
                continue;
            }
            // Explicit career transition on primary role supersedes old primary & legacy occupation (keeps distinct side roles!)
            if (hasOccTransition && parsedNew.subtype === 'primary' && (pOld.subtype === 'primary' || pOld.isLegacyCoarse)) {
                superseded.add(old.id);
                continue;
            }
            // Same primary slot ONLY when explicit correction/transition cue OR identical role content
            if (
                parsedNew.raw === old.factKey &&
                (hasOccTransition || EXPLICIT_CORRECTION_RE.test(candidate.content))
            ) {
                superseded.add(old.id);
            }
        }
        return { supersededIds: [...superseded] };
    }

    // Rule 5: Pets & Allergies — strictly multi-value! Only exact same subject slug updates itself
    if (parsedNew.family === 'pet' || parsedNew.family === 'allergy') {
        for (const old of sameOwnerActive) {
            if (old.factKey === parsedNew.raw) {
                superseded.add(old.id);
            }
        }
        return { supersededIds: [...superseded] };
    }

    // Rule 6: Preferences & Avoidances (`pref:<domain>`) — conservative multi-value coexistence:
    //   - NEVER use loose substring or bigram overlap (e.g. "紅茶" vs "紅茶拿鐵" coexist!).
    //   - NEVER collapse distinct qualifiers (e.g. "無糖拿鐵" vs "全糖拿鐵" coexist!).
    //   - NEVER let health/medical avoidance wipe a `like` preference (e.g. "喜歡咖啡" + "因健康因素不喝咖啡" coexist!).
    //   - NEVER perform blanket editor or legacy coarse FactKey overwrites without verifiable subject evidence!
    if (parsedNew.family.startsWith('pref:')) {
        for (const old of sameOwnerActive) {
            const pOld = parseFactKey(old.factKey);
            if (!pOld || pOld.family !== parsedNew.family) continue;
            // Never overwrite allergy or temp_avoid via regular preference!
            if (pOld.stance === 'allergy' || pOld.stance === 'temp_avoid') continue;

            // 6a. Exact same fine-grained key
            if (!parsedNew.isLegacyCoarse && old.factKey === parsedNew.raw) {
                superseded.add(old.id);
                continue;
            }

            const oldIsHealthAvoidance =
                pOld.stance === 'avoid' &&
                HEALTH_CONSTRAINT_AVOID_RE.test(old.content) &&
                !EXPLICIT_PREF_REVERSAL_RE.test(old.content);

            // 6b. Strict cross-polarity same-entity update (e.g. like:無糖拿鐵 <-> dislike:無糖拿鐵,
            //     or legacy `pref:food` "超愛吃牛肉麵" <-> avoid:牛肉麵).
            //     Preserves health-constrained coexistence in both directions!
            if (
                parsedNew.subjectSlug &&
                subjectsEqualForCrossPolarity(
                    parsedNew.subjectSlug,
                    pOld.subjectSlug,
                    old.content,
                    pOld.isLegacyCoarse,
                )
            ) {
                if (isHealthAvoidanceWithoutReversal && (pOld.stance === 'like' || pOld.isLegacyCoarse)) {
                    continue;
                }
                if (oldIsHealthAvoidance && parsedNew.stance === 'like') {
                    continue;
                }
                if (parsedNew.stance && pOld.stance && parsedNew.stance !== pOld.stance) {
                    superseded.add(old.id);
                    continue;
                }
                // Legacy coarse key targeting the exact same normalized entity
                if (pOld.isLegacyCoarse) {
                    const oldLooksNegative = DISLIKE_RE.test(old.content) || AVOID_RE.test(old.content);
                    const newIsPositive = parsedNew.stance === 'like';
                    if (oldLooksNegative !== !newIsPositive) {
                        superseded.add(old.id);
                        continue;
                    }
                }
            }

            // 6c. Explicitly abandoned entity named in update sentence (e.g. "改喝燕麥拿鐵，戒掉珍奶",
            //     "改用 Zed，早就不用 Atom", "退坑不玩原神") — strictly verified entity identity!
            if (
                !isHealthAvoidanceWithoutReversal &&
                abandonedSubjects.length > 0 &&
                abandonedSubjects.some((ab) =>
                    abandonedSubjectMatchesMemory(ab, pOld.subjectSlug, old.content, pOld.isLegacyCoarse),
                )
            ) {
                superseded.add(old.id);
                continue;
            }
        }
        return { supersededIds: [...superseded] };
    }

    // Fallback: exact factKey match for any other custom slot
    for (const old of sameOwnerActive) {
        if (old.factKey === parsedNew.raw) {
            superseded.add(old.id);
        }
    }
    return { supersededIds: [...superseded] };
}
