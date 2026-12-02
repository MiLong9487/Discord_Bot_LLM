import type { ConversationScope } from '../../shared/security/scope.js';
import {
  buildFactKey,
  classifyLocationSubtype,
  classifyPreferenceStance,
  extractAbandonedSubjects,
  inferExplicitFactSlot,
  inferPreferenceDomain,
  normalizeSubjectSlug,
  OCCUPATION_ADDITIVE_RE,
  OCCUPATION_TRANSITION_RE,
  SWITCH_REPLACEMENT_RE,
} from './factSlots.js';
import { resolveMemoryTargetScope } from './scopeTarget.js';
import type { EpistemicStatus, MemoryCandidate } from './types.js';

export interface ExtractionInput {
  scope: ConversationScope;
  messageId: string;
  authorId: string;
  authorName: string;
  content: string;
  mentionedUserIds?: string[];
  botAliases?: string[];
}

interface SemanticClause {
  text: string;
  sentenceIdx: number;
  activeSubject: 'self' | 'other';
  inConditional: boolean;
  isQuotedOrReported: boolean;
  isQuestion: boolean;
}

const NOISE_ONLY_RE =
  /^(?:哈+|呵+|笑死|草+|www+|ok|okay|好|嗯+|喔+|哦+|對|是|推|\+1|666|早安|晚安|午安|掰+|拜+|謝謝|感謝|讚|笑|哭|？+|\?+|！+|!+|…+|\.+|\s|<a?:\w+:\d+>)+$/i;

const EXPLICIT_JOKE_RE =
  /(?:開玩笑的|騙你的|反串|胡說的|亂講的|只是梗|講幹話|\/s\b|\bjk\b|just kidding)/i;

/** Auxiliary laughter/playful markers — NEVER sufficient alone to classify a real fact as a joke! */
const AUX_LAUGHTER_RE =
  /(?:哈哈{2,}|呵呵{2,}|笑死|草{1,}|www{2,}|XD{1,}|\blmao\b|\brofl\b|\blol\b)/i;

/** Fantasy/impossible or satirical hyperbole signals used alongside/with playful tone to detect colloquial jokes. */
const FANTASY_IMPOSSIBLE_RE =
  /(?:噴火龍|恐龍|獨角獸|哥吉拉|外星人|超人|機器貓|外太空|火星|銀河系|太空船|騎[^\s，,。]{1,6}去買|\b(?:dragon|unicorn|godzilla|alien|spaceship|mars)\b)/i;

const EXAGGERATED_HYPERBOLE_RE =
  /(?:躺平數鈔票|數鈔票|世界首富|億萬富翁|總統府|白宮|皇宮|塔頂樓|買下整個|\b(?:billionaire|trillionaire|own\s+the\s+moon)\b)/i;

const HEARSAY_RE =
  /(?:聽說|據說|聽別人說|聽人說|小道消息|好像聽說|\brumor\s+has\s+it\b|\bheard\s+that\b)/i;

const SPECULATION_RE =
  /(?:我猜|應該吧|可能吧|不確定是不是|好像是|大概吧|\bmaybe\b|\bprobably\b|\bi\s+guess\b)/i;

const LEADING_INTERJECTION_RE =
  /^(?:(?:笑死|草+|哈+|呵+|靠北|靠腰|天啊|哇塞|欸|誒|對了|順便講一下|順便說一下|提醒一下)\s*[，,！!]*\s*)+/i;

function isColloquialJokeOrHyperbole(text: string): boolean {
  if (EXPLICIT_JOKE_RE.test(text)) return true;
  // Impossible fantasy claims (e.g. pet dragon / living on Mars) are jokes even without explicit /s
  if (FANTASY_IMPOSSIBLE_RE.test(text)) return true;
  // Satirical bragging hyperbole + auxiliary laughter (laughter alone is NEVER sufficient!)
  if (EXAGGERATED_HYPERBOLE_RE.test(text) && (AUX_LAUGHTER_RE.test(text) || /每天躺平/.test(text))) {
    return true;
  }
  return false;
}

const EXPLICIT_REMEMBER_RE =
  /(?:請幫我記住|幫我記住|幫我記一下|記一下|別忘了|記得喔|記得哦|請記住|remember that|please remember)\s*[:：，,]?\s*(.+)/i;

const CHANNEL_BOUND_RE =
  /(?:這個頻道|本頻道|此頻道|這個討論串|本討論串|此討論串|這串(?:裡面|專用|限定)?|僅限(?:本|這個)(?:頻道|討論串)|\bthis\s+(?:channel|thread)\b)/i;

const CORRECTION_PREFIX_RE =
  /(?:其實我現在|我現在改|我改(?:吃|喝|用|玩|叫|住|做|當)|我已經不|以前說錯了|更正一下|修正一下|換成|不再喜歡|不再玩|不愛喝|不愛吃|退坑|戒掉|switched\s+to)/i;

const CONDITIONAL_CLAUSE_RE =
  /(?:^(?:如果|要是|假設|萬一|假如|若(?:是|果)?|希望以後|夢想是|要是未來|改天如果|假如以後)|\b(?:if\s+i|imagine\s+if|suppose\s+i|wish\s+i|if\s+we)\b)/i;

const CONDITIONAL_CONSEQUENT_RE =
  /^(?:我就|就(?:會|要|去|搬|買|吃|喝|改|變)|應該就會|一定會|那我就|then\s+i|i(?:'d|\s+would)\b)/i;

const FIRST_PERSON_POSSESSIVE_OTHER_RE =
  /我(?:的)?(?:朋友|同事|同學|室友|學長|學姊|學弟|學妹|老闆|主管|老師|家人|爸|媽|爸爸|媽媽|老爸|老媽|哥|哥哥|弟|弟弟|姐|姐姐|姊|姊姊|妹|妹妹|男友|女友|老公|老婆|伴侶|鄰居|親戚)/;

const THIRD_PERSON_SUBJECT_RE =
  /^(?:他|她|它|他們|她們|別人|有人|聽說|據說|聽[^，,。]{1,8}說|剛才聽|剛剛聽|順便一提[，,]?\s*[^\s我]{1,6}(?:家|的|最近|已經)|\b(?:he|she|they|someone|my\s+(?:friend|brother|sister|mom|dad|coworker|roommate|boss|partner))\b)/i;

const REPORTED_SPEECH_RE =
  /(?:(?:他|她|朋友|同事|主管|老闆|老師|媽|爸|別人|新聞|文章|網路上|群裡有人)說[：:「"“]?|引用[：:「"“]|said\s+["“])/i;

const QUESTION_CLAUSE_RE =
  /(?:[？?]$|^(?:請問|想問|有人知道|大家知道|誰(?:知道|住|愛|喜歡|最|對|可以|要))|(?:是不是|有沒有|哪裡|哪邊|哪兒|哪個|哪種|幾月幾號|幾歲|多少錢|什麼(?:名字|職業|工作|飲料|食物|配料|時候)|嗎[？?]?$))/i;

const FIRST_PERSON_SELF_RE =
  /(?<![自忘])我(?![的]?(?:朋友|同事|同學|室友|學長|學姊|學弟|學妹|老闆|主管|老師|家人|爸|媽|爸爸|媽媽|老爸|老媽|哥|哥哥|弟|弟弟|姐|姐姐|姊|姊姊|妹|妹妹|男友|女友|老公|老婆|伴侶|鄰居|親戚))|\bI(?:'m|'ve|'ll|'d|\s)/i;

const QUOTED_SPAN_RE = /「[^」]*」|『[^』]*』|"[^"]*"|“[^”]*”/g;

const NON_OCCUPATION_VALUE_RE = /^(?:哪|什麼|誰|幾|怎|啥|多少|星期|週|禮拜|今天|明天|昨天|下雨|晴天|陰天|冷|熱|累|餓|忙|開心|難過|還好|沒事|ok|good)/i;

const DRINK_KEYWORDS = /(?:咖啡|拿鐵|美式|綠茶|紅茶|奶茶|珍奶|珍珠奶茶|烏龍茶|抹茶|焙茶|可樂|汽水|啤酒|清酒|威士忌|水|豆漿|茶|果汁|手搖|濃縮|espresso|drink|coffee|tea)/i;
const FOOD_KEYWORDS = /(?:拉麵|壽司|火鍋|燒肉|牛排|披薩|漢堡|咖哩|甜點|蛋糕|辣|香菜|芋頭|榴槤|海鮮|麵|飯|吃|食物|料理|food|ramen|sushi)/i;
const GAME_KEYWORDS = /(?:遊戲|原神|崩鐵|薩爾達|艾爾登|英雄聯盟|LOL|Valorant|Minecraft|Steam|Switch|PS5|寶可夢|魔物獵人|打排位|副本|game)/i;

export function extractTopics(text: string): string[] {
  const topics = new Set<string>();
  if (DRINK_KEYWORDS.test(text)) topics.add('飲料');
  if (FOOD_KEYWORDS.test(text)) topics.add('美食');
  if (/(?:過敏|不能碰|allerg)/i.test(text)) topics.add('過敏');
  if (GAME_KEYWORDS.test(text)) topics.add('遊戲');
  if (/(?:工作|上班|專案|開會|加班|程式|寫碼|編輯器|設計|TypeScript|Python|Rust|Linux|伺服器|部署|code|dev|editor|ide\b)/i.test(text)) {
    topics.add('技術與工作');
  }
  if (/(?:旅遊|出國|日本|東京|大阪|韓國|機票|飯店|旅行|travel)/i.test(text)) {
    topics.add('旅遊');
  }
  if (/(?:貓|狗|寵物|主子|毛孩|pet|cat|dog)/i.test(text)) {
    topics.add('寵物');
  }
  if (/(?:電影|動畫|番|漫畫|追劇|音樂|演唱會|樂器|anime|movie|music)/i.test(text)) {
    topics.add('ACG與娛樂');
  }
  if (/(?:運動|健身|重訓|跑步|游泳|爬山|球|sport)/i.test(text)) {
    topics.add('運動');
  }
  if (/(?:考試|期末|學校|論文|畢業|研究所|課)/i.test(text)) {
    topics.add('學業');
  }
  return [...topics];
}

function resolvePersonalScope(
  scope: ConversationScope,
  category: MemoryCandidate['category'],
  ownerUserId: string,
  channelBound = false,
): {
  targetScopeKey: string;
  targetScopeType: ConversationScope['scopeType'];
} {
  return resolveMemoryTargetScope(scope, {
    tier: 'semantic',
    category,
    ownerUserId,
    channelBound,
  });
}

/**
 * Splits a multi-clause Discord utterance outside quotation marks while preserving subject,
 * conditional, reported-speech, and question context across sibling clauses.
 */
function splitSemanticClauses(raw: string): SemanticClause[] {
  // Mask quoted spans so commas/conjunctions inside quotes never split mid-quote
  const quotes: string[] = [];
  const masked = raw.replace(QUOTED_SPAN_RE, (m) => {
    const idx = quotes.push(m) - 1;
    return `__Q${idx}__`;
  });
  const unmask = (s: string): string => s.replace(/__Q(\d+)__/g, (_, idx) => quotes[Number(idx)] ?? '');

  // Split first on sentence boundaries, then on commas & clause conjunctions
  const sentenceParts = masked
    .split(/[。！!；;\n]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  const rawClauses: Array<{ text: string; sentenceIdx: number }> = [];
  for (let sIdx = 0; sIdx < sentenceParts.length; sIdx++) {
    const sent = sentenceParts[sIdx]!;
    const subParts = sent
      .split(/[，,]+|\s*(?:而且|另外|順便一提|還有就是|並且|此外|然後我|不過我|但是我|只是我)\s*/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    // Re-attach implicit leading "我" when conjunction consumed "然後我"/"不過我"/"但是我"/"只是我"
    for (const part of subParts) {
      rawClauses.push({ text: unmask(part), sentenceIdx: sIdx });
    }
  }

  // Re-check raw sentence if conjunction split stripped "我" right after 然後/不過/但是/只是
  const restoredClauses: Array<{ text: string; sentenceIdx: number }> = [];
  for (let sIdx = 0; sIdx < sentenceParts.length; sIdx++) {
    const sent = sentenceParts[sIdx]!;
    const pieces = sent
      .replace(/\s*(?:而且|另外|順便一提|並且|此外)\s*/g, '，')
      .replace(/\s*(?:然後|不過|但是|只是)(?=(?:我|現在|最近|以後|早就不|不再|改|戒|退))/g, '，')
      .split(/[，,]+/)
      .map((p) => unmask(p).trim())
      .filter((p) => p.length > 0);
    for (const p of pieces) {
      restoredClauses.push({ text: p, sentenceIdx: sIdx });
    }
  }
  const working = restoredClauses.length > 0 ? restoredClauses : rawClauses;

  const result: SemanticClause[] = [];
  let activeSubject: 'self' | 'other' = FIRST_PERSON_SELF_RE.test(raw) ? 'self' : 'other';
  let inConditional = false;
  let lastSentenceIdx = -1;

  for (const item of working) {
    const text = item.text;
    const isNewSentence = item.sentenceIdx !== lastSentenceIdx;
    if (isNewSentence) {
      inConditional = false;
      lastSentenceIdx = item.sentenceIdx;
    }

    const strippedOfQuotes = text.replace(QUOTED_SPAN_RE, '').trim();
    const isQuotedOrReported =
      REPORTED_SPEECH_RE.test(text) ||
      (QUOTED_SPAN_RE.test(text) && strippedOfQuotes.length < 4 && !/叫我|稱呼/.test(text));
    QUOTED_SPAN_RE.lastIndex = 0;

    if (CONDITIONAL_CLAUSE_RE.test(text)) {
      inConditional = true;
    } else if (inConditional && !CONDITIONAL_CONSEQUENT_RE.test(text) && isNewSentence) {
      inConditional = false;
    }

    // Determine clause subject conservatively: never misattribute third-party facts to author!
    const hasPossessiveOther = FIRST_PERSON_POSSESSIVE_OTHER_RE.test(text);
    const hasThirdPersonStart = THIRD_PERSON_SUBJECT_RE.test(text);
    const hasSelfPronoun = FIRST_PERSON_SELF_RE.test(text);

    if (hasPossessiveOther || hasThirdPersonStart) {
      activeSubject = 'other';
    } else if (hasSelfPronoun) {
      activeSubject = 'self';
    } else if (isNewSentence) {
      // A brand-new sentence without `我`/`I` stays `'self'` if it opens with an explicit
      // continuation conjunction continuing a prior `'self'` sentence OR an unmistakable
      // first-person-implied predicate (e.g. "超愛吃...", "平常彈...", "改用...")
      const continuesSelf =
        activeSubject === 'self' && /^(?:而且|另外|還有|順便|此外|然後|不過|但是|但)/.test(text);
      const impliedSelf =
        /^(?:平常|週末|假日|早上|晚上|工作(?:主要)?|最近|現在|其實|已經|早就|完全|真的|上個月|這個月|上週|這週|對[^\s]{1,10}過敏|改(?:喝|吃|用|玩|做|當)|搬到|搬去|定居|轉職|戒掉|退坑|超愛|最愛|很愛|喜歡|討厭|不吃|不喝|叫我|老朋友都叫我|大家可以叫我|每天|每個禮拜|每週|冬天計畫|下週|明天)/i.test(
          text,
        );
      activeSubject = continuesSelf || impliedSelf ? 'self' : 'other';
    }

    const isQuestion = QUESTION_CLAUSE_RE.test(text);

    result.push({
      text,
      sentenceIdx: item.sentenceIdx,
      activeSubject,
      inConditional,
      isQuotedOrReported,
      isQuestion,
    });
  }

  return result;
}

/**
 * Merges adjacent replacement + abandoned-item clauses in the SAME preference domain
 * (e.g. "早就退坑不玩原神了" + "最近都在玩薩爾達" or "改喝燕麥拿鐵" + "戒掉珍奶了")
 * into one atomic update clause so cross-polarity/abandoned-subject supersede triggers cleanly.
 */
function coalesceSameDomainSwitchClauses(clauses: SemanticClause[]): SemanticClause[] {
  if (clauses.length <= 1) return clauses;
  const merged: SemanticClause[] = [];

  for (let i = 0; i < clauses.length; i++) {
    const cur = clauses[i]!;
    const next = clauses[i + 1];

    if (
      next &&
      cur.sentenceIdx === next.sentenceIdx &&
      cur.activeSubject === 'self' &&
      next.activeSubject === 'self' &&
      !cur.inConditional &&
      !next.inConditional &&
      !cur.isQuotedOrReported &&
      !next.isQuotedOrReported &&
      !cur.isQuestion &&
      !next.isQuestion
    ) {
      const curAbandoned = extractAbandonedSubjects(cur.text);
      const nextAbandoned = extractAbandonedSubjects(next.text);
      const curHasSwitch = SWITCH_REPLACEMENT_RE.test(cur.text) || OCCUPATION_TRANSITION_RE.test(cur.text);
      const nextHasSwitch = SWITCH_REPLACEMENT_RE.test(next.text) || OCCUPATION_TRANSITION_RE.test(next.text);
      const curDomain = inferPreferenceDomain(cur.text);
      const nextDomain = inferPreferenceDomain(next.text);
      const isNextAbandonedRole = /不再(?:做|當)|不做|不當/.test(next.text);

      // Case A: abandoned clause followed by positive replacement in same domain (e.g. "早就退坑不玩原神了" + "最近都在玩薩爾達")
      const isAbandonedThenNew =
        curAbandoned.length > 0 &&
        nextAbandoned.length === 0 &&
        curDomain === nextDomain &&
        curDomain !== 'general';
      // Case B: switch/transition clause followed by explicit abandoned clause in same sentence & compatible family
      const isNewThenAbandoned =
        curHasSwitch &&
        nextAbandoned.length > 0 &&
        (isNextAbandonedRole
          ? OCCUPATION_TRANSITION_RE.test(cur.text)
          : !OCCUPATION_TRANSITION_RE.test(cur.text) && (curDomain === nextDomain || nextDomain === 'general'));
      // Case C: two switch clauses in the same non-general domain
      const isSwitchPair =
        isAbandonedThenNew ||
        isNewThenAbandoned ||
        (curHasSwitch && nextHasSwitch && curDomain === nextDomain && curDomain !== 'general');

      if (isSwitchPair) {
        merged.push({
          ...cur,
          text: `${cur.text}，${next.text}`,
        });
        i++;
        continue;
      }
    }

    // Also attach a trailing standalone abandoned clause to a preceding same-sentence, same-domain switch clause
    // (handles "其實我現在改喝無糖燕麥拿鐵了，手沖淺焙也很愛，戒掉珍奶了" where a middle clause sits in between!)
    const curAbandoned = extractAbandonedSubjects(cur.text);
    if (
      cur.activeSubject === 'self' &&
      !cur.inConditional &&
      !cur.isQuestion &&
      curAbandoned.length > 0 &&
      !/喜歡|愛喝|愛吃|愛玩|改喝|改吃|改用|改玩|偏好/.test(cur.text)
    ) {
      const curDomain = inferPreferenceDomain(cur.text);
      const isAbandonedRole = /不再(?:做|當)|不做|不當/.test(cur.text);
      const prevSwitchIdx = merged.findIndex(
        (prev) =>
          prev.sentenceIdx === cur.sentenceIdx &&
          prev.activeSubject === 'self' &&
          (isAbandonedRole
            ? OCCUPATION_TRANSITION_RE.test(prev.text)
            : SWITCH_REPLACEMENT_RE.test(prev.text) &&
              !OCCUPATION_TRANSITION_RE.test(prev.text) &&
              (inferPreferenceDomain(prev.text) === curDomain || curDomain === 'general')),
      );
      if (prevSwitchIdx !== -1) {
        merged[prevSwitchIdx] = {
          ...merged[prevSwitchIdx]!,
          text: `${merged[prevSwitchIdx]!.text}，${cur.text}`,
        };
        continue;
      }
    }

    merged.push(cur);
  }

  return merged;
}

/**
 * Extracts a clean preference subject for building the FactKey, favoring the NEW positive
 * target when a combined switch clause mentions both an abandoned item and a new item
 * (e.g. "早就退坑不玩原神了，最近都在玩薩爾達王國之淚" -> subject "薩爾達王國之淚").
 */
function pickPreferenceSubjectText(clauseText: string): { subjectText: string; stanceOverride?: 'like' } {
  const parts = clauseText.split(/[，,]+/).map((p) => p.trim()).filter(Boolean);
  if (parts.length >= 2) {
    const positivePart = parts.find(
      (p) =>
        /(?:改喝|改吃|改用|改玩|換成|都在玩|都玩|都用|愛喝|愛吃|愛玩|喜歡|偏好|迷上|switched\s+to|prefer|like|love)/i.test(
          p,
        ) && extractAbandonedSubjects(p).length === 0,
    );
    if (positivePart) {
      return { subjectText: positivePart, stanceOverride: 'like' };
    }
  }
  return { subjectText: clauseText };
}

/**
 * Rule-based zero-token Candidate Extractor for real-time online turns.
 * Deliberately conservative: never writes noisy chatter; preserves clause subject, negation,
 * quotes, and conditionals; separates single/multi-value facts, preferences, explicit requests,
 * one-off commitments/events, jokes, and speculation.
 */
export function extractMemoryCandidates(input: ExtractionInput): MemoryCandidate[] {
  const raw = input.content.trim();
  if (raw.length < 4 || NOISE_ONLY_RE.test(raw)) {
    return [];
  }

  const isJoke = isColloquialJokeOrHyperbole(raw);
  const isHearsay = !isJoke && HEARSAY_RE.test(raw);
  const isSpeculation = !isJoke && !isHearsay && SPECULATION_RE.test(raw);
  const baseEpistemic: EpistemicStatus = isJoke
    ? 'joke'
    : isHearsay
      ? 'hearsay'
      : isSpeculation
        ? 'speculation'
        : 'confirmed';

  const fullTopics = extractTopics(raw);
  const relatedUsers = Array.from(
    new Set([input.authorId, ...(input.mentionedUserIds ?? [])]),
  );
  const isChannelBound = CHANNEL_BOUND_RE.test(raw);
  const userScope = resolvePersonalScope(input.scope, 'fact', input.authorId, isChannelBound);
  const explicitScope = resolvePersonalScope(input.scope, 'explicit', input.authorId, isChannelBound);
  const candidates: MemoryCandidate[] = [];
  const emittedFactKeys = new Set<string>();

  const pushCandidate = (c: MemoryCandidate): void => {
    if (c.factKey) {
      if (emittedFactKeys.has(c.factKey)) return;
      emittedFactKeys.add(c.factKey);
    }
    candidates.push(c);
  };

  // 0. Third-person hearsay ("聽說 X 要...") — preserve reporter + subject + epistemicStatus='hearsay',
  //    NEVER attribute to reporter as a confirmed personal fact, NEVER write to confirmed Profile!
  if (isHearsay && !QUESTION_CLAUSE_RE.test(raw) && !CONDITIONAL_CLAUSE_RE.test(raw) && raw.length >= 10) {
    const cleanedHearsay = raw.replace(LEADING_INTERJECTION_RE, '').trim();
    pushCandidate({
      tier: 'episodic',
      category: 'event',
      content: `${input.authorName}轉述傳聞：${cleanedHearsay.slice(0, 200)}`,
      targetScopeKey: input.scope.scopeKey,
      targetScopeType: input.scope.scopeType,
      guildId: input.scope.guildId,
      channelId: input.scope.channelId,
      ownerUserId: input.authorId,
      relatedUserIds: relatedUsers,
      topics: fullTopics.length > 0 ? fullTopics : ['傳聞'],
      sourceMessageIds: [input.messageId],
      epistemicStatus: 'hearsay',
      importance: 0.55,
      confidence: 0.52,
    });
    return candidates;
  }

  // 1. Explicit user instruction to remember something (atomic across whole message)
  const explicitMatch = EXPLICIT_REMEMBER_RE.exec(raw);
  if (explicitMatch && explicitMatch[1] && !CONDITIONAL_CLAUSE_RE.test(raw)) {
    const body = explicitMatch[1].trim().replace(/[。！!]+$/, '');
    if (body.length >= 2) {
      const inferred = inferExplicitFactSlot(input.authorId, body);
      const bodyTopics = extractTopics(body);
      const mergedTopics = Array.from(
        new Set([...(inferred?.topics ?? []), ...(bodyTopics.length > 0 ? bodyTopics : fullTopics)]),
      );
      pushCandidate({
        tier: 'semantic',
        category: 'explicit',
        content: `${input.authorName} 明確要求記住：${body}`,
        targetScopeKey: explicitScope.targetScopeKey,
        targetScopeType: explicitScope.targetScopeType,
        guildId: input.scope.guildId,
        channelId: input.scope.channelId,
        ownerUserId: input.authorId,
        relatedUserIds: relatedUsers,
        topics: mergedTopics,
        sourceMessageIds: [input.messageId],
        epistemicStatus: 'explicit',
        factKey: inferred?.factKey,
        profileSlot: inferred
          ? {
              userId: input.authorId,
              displayName: input.authorName,
              slotKey: inferred.profileSlotKey,
              value: inferred.profileValue,
            }
          : undefined,
        importance: 0.92,
        confidence: 0.96,
      });
      return candidates;
    }
  }

  // Segment into semantic clauses while preserving subject, negation, quotes, and conditionals
  const clauses = coalesceSameDomainSwitchClauses(splitSemanticClauses(raw));

  for (const clause of clauses) {
    if (clause.activeSubject !== 'self') continue;
    if (clause.inConditional || clause.isQuotedOrReported || clause.isQuestion) continue;

    const text = clause.text.replace(LEADING_INTERJECTION_RE, '').trim();
    if (text.length < 3) continue;
    const clauseIsJoke = isJoke || isColloquialJokeOrHyperbole(text);
    const clauseIsSpec = !clauseIsJoke && (isSpeculation || SPECULATION_RE.test(text));
    const clauseEpistemic: EpistemicStatus = clauseIsJoke
      ? 'joke'
      : clauseIsSpec
        ? 'speculation'
        : baseEpistemic;
    const clauseTopics = extractTopics(text);
    const effectiveTopics = clauseTopics.length > 0 ? clauseTopics : fullTopics;
    let clauseEmittedSemantic = false;

    // 2. Nickname / Self-introduction (trim trailing conversational particles & quotes cleanly)
    const nameMatch =
      /(?:我(?:也)?叫|叫我|大家可以叫我|老朋友都叫我|我的綽號是|暱稱是)\s*([^\s，,。！!？?；;]{1,18})/.exec(text);
    if (nameMatch?.[1]) {
      let nick = nameMatch[1].trim();
      for (let i = 0; i < 2; i++) {
        nick = nick
          .replace(/^[「『"'(（【]+|[」』"')）】]+$/g, '')
          .replace(/(?:也可以|就可以|也行|就行|就好|即可|吧|喔|哦|啊|啦|呢)+$/g, '')
          .replace(/^[「『"'(（【]+|[」』"')）】]+$/g, '')
          .trim();
      }
      if (nick.length >= 1 && nick.length <= 12 && !/^(?:什麼|誰|哪|怎|嗎|去|幫|買|吃|喝|看|玩)/.test(nick)) {
        pushCandidate({
          tier: 'semantic',
          category: 'fact',
          content: `${input.authorName} 希望被稱呼為「${nick}」`,
          targetScopeKey: userScope.targetScopeKey,
          targetScopeType: userScope.targetScopeType,
          guildId: input.scope.guildId,
          ownerUserId: input.authorId,
          relatedUserIds: [input.authorId],
          topics: ['稱呼'],
          sourceMessageIds: [input.messageId],
          epistemicStatus: clauseEpistemic,
          factKey: buildFactKey({ userId: input.authorId, family: 'nickname' }),
          profileSlot:
            clauseEpistemic === 'confirmed'
              ? {
                  userId: input.authorId,
                  displayName: input.authorName,
                  slotKey: 'nickname',
                  value: nick,
                }
              : undefined,
          importance: 0.85,
          confidence: clauseIsJoke ? 0.25 : clauseIsSpec ? 0.4 : 0.9,
        });
        clauseEmittedSemantic = true;
      }
    }

    // 3. Health / Allergy declarations (never folded into dislike!)
    const allergyMatch =
      /(?:對|會對)\s*([^\s，,。！!？?；;]{1,14}?)\s*(?:嚴重|非常|超|很|會)?過敏/.exec(text) ??
      /I(?:'m|\s+am)\s+allergic\s+to\s+([a-z0-9\s-]{2,24})/i.exec(text);
    if (allergyMatch?.[1]) {
      const allergen = allergyMatch[1].trim();
      if (allergen.length >= 1 && !/^(?:什麼|哪|誰)/.test(allergen)) {
        const slug = normalizeSubjectSlug(allergen);
        pushCandidate({
          tier: 'semantic',
          category: 'fact',
          content: `${input.authorName}：${text}`,
          targetScopeKey: userScope.targetScopeKey,
          targetScopeType: userScope.targetScopeType,
          guildId: input.scope.guildId,
          ownerUserId: input.authorId,
          relatedUserIds: [input.authorId],
          topics: Array.from(new Set(['過敏', '美食', ...effectiveTopics])),
          sourceMessageIds: [input.messageId],
          epistemicStatus: clauseEpistemic,
          factKey: buildFactKey({ userId: input.authorId, family: 'allergy', subject: allergen }),
          profileSlot:
            clauseEpistemic === 'confirmed'
              ? {
                  userId: input.authorId,
                  displayName: input.authorName,
                  slotKey: `allergy:${slug}`,
                  value: `對${allergen}過敏`,
                }
              : undefined,
          importance: 0.9,
          confidence: clauseIsJoke ? 0.2 : clauseIsSpec ? 0.45 : 0.9,
        });
        clauseEmittedSemantic = true;
      }
    }

    // 4. Stable / structured personal facts (location, occupation, pet, birthday)
    const locMatch =
      /(?:(?:^|我|而且|另外|還有|此外|不過|但)(?:我)?(?:最近|這個月|上個月|上週|這週|這陣子|現在|目前|今天|昨天|已經|剛剛|剛|正式|終於|真的|其實|後來|以前|曾經|老家|下週|目前暫時|也){0,4})(?:住在|搬到|搬去|遷到|遷去|定居(?:在)?|目前在|現在在|出差去|暫住在|以前住過|曾經住在|老家在)\s*([^\s，,。！!？?；;]{2,20})/.exec(
        text,
      );
    if (locMatch?.[1]) {
      const value = locMatch[1].trim().replace(/(?:了|啦|喔|哦|啊|定了|住)+$/, '');
      if (value.length >= 2 && !/^(?:哪|什麼|誰|幾|怎|啥|多少|家|公司|上班|開會|睡覺|吃飯)/.test(value)) {
        const sub = classifyLocationSubtype(text);
        const factKey = buildFactKey({ userId: input.authorId, family: 'location', subtype: sub, subject: value });
        const profileSlotKey =
          sub === 'current'
            ? 'location'
            : sub === 'past'
              ? `location:past:${normalizeSubjectSlug(value)}`
              : 'location:temp';
        pushCandidate({
          tier: 'semantic',
          category: 'fact',
          content: `${input.authorName}：${text}`,
          targetScopeKey: userScope.targetScopeKey,
          targetScopeType: userScope.targetScopeType,
          guildId: input.scope.guildId,
          ownerUserId: input.authorId,
          relatedUserIds: [input.authorId],
          topics: Array.from(new Set(['location', ...effectiveTopics])),
          sourceMessageIds: [input.messageId],
          epistemicStatus: clauseEpistemic,
          factKey,
          profileSlot:
            clauseEpistemic === 'confirmed'
              ? {
                  userId: input.authorId,
                  displayName: input.authorName,
                  slotKey: profileSlotKey,
                  value,
                }
              : undefined,
          importance: sub === 'current' ? 0.82 : 0.68,
          confidence: clauseIsJoke ? 0.2 : clauseIsSpec ? 0.4 : 0.86,
        });
        clauseEmittedSemantic = true;
      }
    }

    const occMatch =
      /(?:(?:^|我|而且|另外|還有|此外|不過|但)(?:我)?(?:現在|目前|最近|上個月|這個月|上週|這週|週末|假日|其實|已經|剛剛|剛|正式|終於|也|還|同時|順便){0,4})(?:是做|在做|目前是|現在是|的工作是|擔任|兼職(?:做|當|擔任)?|副業(?:做|當|接)?|轉職(?:做|成|當|為)?|改做|改當|換工作(?:做|當|成)?)\s*([^，,。！!？?；;]{2,28})/.exec(
        text,
      );
    if (occMatch?.[1]) {
      const value = occMatch[1].trim().replace(/(?:了|啦|喔|哦|啊)+$/, '');
      if (value.length >= 2 && !NON_OCCUPATION_VALUE_RE.test(value)) {
        const isTransition = OCCUPATION_TRANSITION_RE.test(text);
        const isAdditive = OCCUPATION_ADDITIVE_RE.test(text) && !isTransition;
        const factKey = buildFactKey({
          userId: input.authorId,
          family: 'occupation',
          subtype: isAdditive ? 'role' : 'primary',
          subject: value,
        });
        const profileSlotKey = isAdditive ? `occupation:role:${normalizeSubjectSlug(value)}` : 'occupation';
        pushCandidate({
          tier: 'semantic',
          category: 'fact',
          content: `${input.authorName}：${text}`,
          targetScopeKey: userScope.targetScopeKey,
          targetScopeType: userScope.targetScopeType,
          guildId: input.scope.guildId,
          ownerUserId: input.authorId,
          relatedUserIds: [input.authorId],
          topics: Array.from(new Set(['技術與工作', 'occupation', ...effectiveTopics])),
          sourceMessageIds: [input.messageId],
          epistemicStatus: clauseEpistemic,
          factKey,
          profileSlot:
            clauseEpistemic === 'confirmed'
              ? {
                  userId: input.authorId,
                  displayName: input.authorName,
                  slotKey: profileSlotKey,
                  value,
                }
              : undefined,
          importance: isTransition ? 0.85 : 0.76,
          confidence: clauseIsJoke ? 0.2 : clauseIsSpec ? 0.4 : isTransition ? 0.9 : 0.84,
        });
        clauseEmittedSemantic = true;
      }
    }

    const petMatch =
      /(?:(?:^|我)(?:最近|目前|家裡|也|還){0,2})(?:養了|有養|領養了)(?:一隻|兩隻|幾隻)?\s*([^，,。！!？?；;]{2,28})/.exec(
        text,
      );
    if (petMatch?.[1]) {
      const value = petMatch[1].trim();
      if (!/^(?:哪|什麼|誰|幾|怎)/.test(value)) {
        const slug = normalizeSubjectSlug(value);
        pushCandidate({
          tier: 'semantic',
          category: 'fact',
          content: `${input.authorName}：${text}`,
          targetScopeKey: userScope.targetScopeKey,
          targetScopeType: userScope.targetScopeType,
          guildId: input.scope.guildId,
          ownerUserId: input.authorId,
          relatedUserIds: [input.authorId],
          topics: Array.from(new Set(['寵物', ...effectiveTopics])),
          sourceMessageIds: [input.messageId],
          epistemicStatus: clauseEpistemic,
          factKey: buildFactKey({ userId: input.authorId, family: 'pet', subject: value }),
          profileSlot:
            clauseEpistemic === 'confirmed'
              ? {
                  userId: input.authorId,
                  displayName: input.authorName,
                  slotKey: `pet:${slug}`,
                  value,
                }
              : undefined,
          importance: 0.78,
          confidence: clauseIsJoke ? 0.2 : clauseIsSpec ? 0.4 : 0.85,
        });
        clauseEmittedSemantic = true;
      }
    }

    const bdayMatch = /(?:(?:^|我)(?:的)?生日(?:是|在))\s*([^，,。！!？?；;]{2,20})/.exec(text);
    if (bdayMatch?.[1]) {
      const value = bdayMatch[1].trim();
      if (!/^(?:哪|什麼|誰|幾|怎)/.test(value)) {
        pushCandidate({
          tier: 'semantic',
          category: 'fact',
          content: `${input.authorName}：${text}`,
          targetScopeKey: userScope.targetScopeKey,
          targetScopeType: userScope.targetScopeType,
          guildId: input.scope.guildId,
          ownerUserId: input.authorId,
          relatedUserIds: [input.authorId],
          topics: ['birthday'],
          sourceMessageIds: [input.messageId],
          epistemicStatus: clauseEpistemic,
          factKey: buildFactKey({ userId: input.authorId, family: 'birthday' }),
          profileSlot:
            clauseEpistemic === 'confirmed'
              ? {
                  userId: input.authorId,
                  displayName: input.authorName,
                  slotKey: 'birthday',
                  value,
                }
              : undefined,
          importance: 0.86,
          confidence: clauseIsJoke ? 0.2 : clauseIsSpec ? 0.4 : 0.88,
        });
        clauseEmittedSemantic = true;
      }
    }

    // 5. Preferences, avoidances, temp avoidances, tools, recurring habits & explicit switches
    const prefMatch =
      /(?:(?:其實|現在|最近|平常|週末|假日|早上|晚上|工作|寫程式|設計)?(?:我)?(?:也|都|最|超|很|非常|特別|完全|根本|已經|現在|最近|暫時|先|主要|固定|偶爾|改|不再|早就不|沒在|不){0,3}(?:喜歡|愛吃|愛喝|愛玩|愛看|愛聽|愛去|改喝|改吃|改用|改玩|換成|轉玩|不吃|不喝|不敢吃|不敢喝|討厭|偏好|常用|主要用|都在玩|都玩|都用|迷上|戒掉|退坑(?:不玩)?)|(?:平常(?:假日|週末)?|每個禮拜[一二三四五六日天]|每週[一二三四五六日天])(?:都|固定)?(?:會去|都在|會)?(?:玩|打|彈|練|學|跑|騎|畫|煮)|I\s+(?:now\s+|usually\s+|really\s+|also\s+)?(?:like|love|prefer|use|play|switched\s+to|hate|dislike|don'?t\s+(?:like|eat|drink|play|use)|quit|stopped\s+(?:playing|drinking|eating|using)))\s*([^。！？!；;\n]{0,60})/i.exec(
        text,
      );
    if (prefMatch && !allergyMatch && !locMatch && !occMatch) {
      const statement = text.trim();
      if (statement.length >= 4) {
        const picked = pickPreferenceSubjectText(statement);
        const domain = inferPreferenceDomain(statement);
        const stance = picked.stanceOverride ?? classifyPreferenceStance(statement);
        const slug = normalizeSubjectSlug(picked.subjectText);
        const factKey = buildFactKey({
          userId: input.authorId,
          family: 'pref',
          domain,
          stance,
          subject: picked.subjectText,
        });
        const profileSlotKey =
          stance === 'allergy'
            ? `allergy:${slug}`
            : stance === 'avoid'
              ? `avoid:${domain}:${slug}`
              : stance === 'temp_avoid'
                ? `temp_avoid:${domain}:${slug}`
                : `pref:${domain}:${stance}:${slug}`;
        const isCorrection = CORRECTION_PREFIX_RE.test(statement) || SWITCH_REPLACEMENT_RE.test(statement);
        pushCandidate({
          tier: 'semantic',
          category: stance === 'allergy' ? 'fact' : 'preference',
          content: `${input.authorName}：${statement}`,
          targetScopeKey: userScope.targetScopeKey,
          targetScopeType: userScope.targetScopeType,
          guildId: input.scope.guildId,
          ownerUserId: input.authorId,
          relatedUserIds: [input.authorId],
          topics: effectiveTopics.length > 0 ? effectiveTopics : ['偏好'],
          sourceMessageIds: [input.messageId],
          epistemicStatus: clauseEpistemic,
          factKey,
          profileSlot:
            clauseEpistemic === 'confirmed'
              ? {
                  userId: input.authorId,
                  displayName: input.authorName,
                  slotKey: profileSlotKey,
                  value: statement.slice(0, 90),
                }
              : undefined,
          importance: isCorrection ? 0.85 : 0.74,
          confidence: clauseIsJoke ? 0.2 : clauseIsSpec ? 0.45 : isCorrection ? 0.92 : 0.84,
        });
        clauseEmittedSemantic = true;
      }
    }

    // 6. Distinct commitment / plan clause inside a multi-clause message (e.g. pref + vet/travel plan)
    if (
      !clauseEmittedSemantic &&
      text.length >= 8 &&
      /(?:計畫要?|打算(?:去|要)|決定要|約好|出發去|要帶[^，,。]{1,12}去|排定要|預定要)/.test(text)
    ) {
      pushCandidate({
        tier: 'episodic',
        category: 'commitment',
        content: `${input.authorName}：${text.slice(0, 200)}`,
        targetScopeKey: input.scope.scopeKey,
        targetScopeType: input.scope.scopeType,
        guildId: input.scope.guildId,
        channelId: input.scope.channelId,
        ownerUserId: input.authorId,
        relatedUserIds: relatedUsers,
        topics: effectiveTopics.length > 0 ? effectiveTopics : ['事件'],
        sourceMessageIds: [input.messageId],
        epistemicStatus: clauseEpistemic,
        importance: 0.68,
        confidence: clauseIsJoke ? 0.25 : clauseIsSpec ? 0.45 : 0.8,
      });
    }
  }

  // 7. Shared / Bot Self Experience
  const botAliases = input.botAliases ?? ['小光'];
  const mentionsBotName = botAliases.some((a) => raw.includes(a));
  if (
    candidates.length === 0 &&
    !CONDITIONAL_CLAUSE_RE.test(raw) &&
    !QUESTION_CLAUSE_RE.test(raw) &&
    (raw.includes('我們上次') || raw.includes('我們一起') || (mentionsBotName && /上次|一起|幫我|陪我/.test(raw)))
  ) {
    pushCandidate({
      tier: 'self',
      category: 'self_experience',
      content: `${input.authorName} 提到共同經歷：${raw.slice(0, 180)}`,
      targetScopeKey: input.scope.scopeKey,
      targetScopeType: input.scope.scopeType,
      guildId: input.scope.guildId,
      channelId: input.scope.channelId,
      ownerUserId: input.scope.scopeType === 'dm' ? input.authorId : undefined,
      relatedUserIds: relatedUsers,
      topics: fullTopics.length > 0 ? fullTopics : ['共同回憶'],
      sourceMessageIds: [input.messageId],
      epistemicStatus: baseEpistemic,
      importance: 0.72,
      confidence: isJoke ? 0.3 : 0.76,
    });
  }

  // 8. Notable standalone Episodic Event / Plan (avoiding trivial one-liners, questions, conditionals)
  if (
    candidates.length === 0 &&
    raw.length >= 14 &&
    !CONDITIONAL_CLAUSE_RE.test(raw) &&
    !QUESTION_CLAUSE_RE.test(raw) &&
    !REPORTED_SPEECH_RE.test(raw) &&
    !FIRST_PERSON_POSSESSIVE_OTHER_RE.test(raw) &&
    /(?:今天|昨天|上週|下週|明天|週末|剛剛去|終於|完成了|考完|去吃|去了|決定要|計畫要|出發去)/.test(raw)
  ) {
    pushCandidate({
      tier: 'episodic',
      category: /(?:下週|明天|週末|決定要|計畫要|約好)/.test(raw) ? 'commitment' : 'event',
      content: `${input.authorName}：${raw.slice(0, 200)}`,
      targetScopeKey: input.scope.scopeKey,
      targetScopeType: input.scope.scopeType,
      guildId: input.scope.guildId,
      channelId: input.scope.channelId,
      ownerUserId: input.authorId,
      relatedUserIds: relatedUsers,
      topics: fullTopics.length > 0 ? fullTopics : ['事件'],
      sourceMessageIds: [input.messageId],
      epistemicStatus: baseEpistemic,
      importance: 0.62,
      confidence: isJoke ? 0.25 : isSpeculation ? 0.45 : 0.75,
    });
  }

  return candidates;
}
