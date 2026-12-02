import type { ConversationScope } from '../../shared/security/scope.js';
import {
  buildFactKey,
  classifyLocationSubtype,
  classifyPreferenceStance,
  inferExplicitFactSlot,
  inferPreferenceDomain,
  normalizeSubjectSlug,
  OCCUPATION_ADDITIVE_RE,
  OCCUPATION_TRANSITION_RE,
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

const NOISE_ONLY_RE =
  /^(?:哈+|呵+|笑死|草+|www+|ok|okay|好|嗯+|喔+|哦+|對|是|推|\+1|666|早安|晚安|午安|掰+|拜+|謝謝|感謝|讚|笑|哭|？+|\?+|！+|!+|…+|\.+|\s|<a?:\w+:\d+>)+$/i;

const JOKE_OR_SARCASM_RE =
  /(?:開玩笑的|騙你的|反串|胡說的|亂講的|只是梗|講幹話|\/s\b|\bjk\b|just kidding)/i;

const SPECULATION_RE =
  /(?:我猜|應該吧|可能吧|聽說|不確定是不是|好像是|大概吧|maybe\b|probably\b|i guess)/i;

const EXPLICIT_REMEMBER_RE =
  /(?:請幫我記住|幫我記住|幫我記一下|記一下|別忘了|記得喔|記得哦|請記住|remember that|please remember)\s*[:：，,]?\s*(.+)/i;

const CHANNEL_BOUND_RE =
  /(?:這個頻道|本頻道|此頻道|這個討論串|本討論串|此討論串|這串(?:裡面|專用|限定)?|僅限(?:本|這個)(?:頻道|討論串)|\bthis\s+(?:channel|thread)\b)/i;

const CORRECTION_PREFIX_RE =
  /(?:其實我現在|我現在改|我改(?:吃|喝|用|玩|叫|住)|我已經不|以前說錯了|更正一下|修正一下|換成|不再喜歡|不愛喝|不愛吃)/i;

const DRINK_KEYWORDS = /(?:咖啡|拿鐵|美式|綠茶|紅茶|奶茶|珍奶|烏龍茶|抹茶|可樂|汽水|啤酒|清酒|威士忌|水|豆漿|茶|果汁|手搖|drink|coffee|tea)/i;
const FOOD_KEYWORDS = /(?:拉麵|壽司|火鍋|燒肉|牛排|披薩|漢堡|咖哩|甜點|蛋糕|辣|香菜|芋頭|榴槤|麵|飯|吃|食物|料理|food|ramen|sushi)/i;
const GAME_KEYWORDS = /(?:遊戲|原神|崩鐵|薩爾達|艾爾登|英雄聯盟|LOL|Valorant|Minecraft|Steam|Switch|PS5|寶可夢|魔物獵人|打排位|game)/i;

export function extractTopics(text: string): string[] {
  const topics = new Set<string>();
  if (DRINK_KEYWORDS.test(text)) topics.add('飲料');
  if (FOOD_KEYWORDS.test(text)) topics.add('美食');
  if (GAME_KEYWORDS.test(text)) topics.add('遊戲');
  if (/(?:工作|上班|專案|開會|加班|程式|寫碼|TypeScript|Python|Rust|Linux|伺服器|部署|code|dev)/i.test(text)) {
    topics.add('技術與工作');
  }
  if (/(?:旅遊|出國|日本|東京|大阪|韓國|機票|飯店|旅行|travel)/i.test(text)) {
    topics.add('旅遊');
  }
  if (/(?:貓|狗|寵物|主子|毛孩|pet|cat|dog)/i.test(text)) {
    topics.add('寵物');
  }
  if (/(?:電影|動畫|番|漫畫|追劇|音樂|演唱會|anime|movie|music)/i.test(text)) {
    topics.add('ACG與娛樂');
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
 * Rule-based zero-token Candidate Extractor for real-time online turns.
 * Deliberately conservative: never writes noisy chatter; separates facts, preferences,
 * explicit requests, one-off events, jokes, and speculation.
 */
export function extractMemoryCandidates(input: ExtractionInput): MemoryCandidate[] {
  const raw = input.content.trim();
  if (raw.length < 4 || NOISE_ONLY_RE.test(raw)) {
    return [];
  }

  const isJoke = JOKE_OR_SARCASM_RE.test(raw);
  const isSpeculation = SPECULATION_RE.test(raw);
  const baseEpistemic: EpistemicStatus = isJoke
    ? 'joke'
    : isSpeculation
      ? 'speculation'
      : 'confirmed';

  const topics = extractTopics(raw);
  const relatedUsers = Array.from(
    new Set([input.authorId, ...(input.mentionedUserIds ?? [])]),
  );
  const isChannelBound = CHANNEL_BOUND_RE.test(raw);
  const userScope = resolvePersonalScope(input.scope, 'fact', input.authorId, isChannelBound);
  const explicitScope = resolvePersonalScope(input.scope, 'explicit', input.authorId, isChannelBound);
  const candidates: MemoryCandidate[] = [];

  // 1. Explicit user instruction to remember something
  const explicitMatch = EXPLICIT_REMEMBER_RE.exec(raw);
  if (explicitMatch && explicitMatch[1]) {
    const body = explicitMatch[1].trim().replace(/[。！!]+$/, '');
    if (body.length >= 2) {
      const inferred = inferExplicitFactSlot(input.authorId, body);
      const bodyTopics = extractTopics(body);
      const mergedTopics = Array.from(
        new Set([...(inferred?.topics ?? []), ...(bodyTopics.length > 0 ? bodyTopics : topics)]),
      );
      candidates.push({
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

  // 2. Nickname / Self-introduction
  const nameMatch = /(?:我叫|叫我|大家可以叫我|我的綽號是|暱稱是)\s*([^\s，,。！!？?]{1,16})/.exec(raw);
  if (nameMatch && nameMatch[1]) {
    const nick = nameMatch[1].trim();
    candidates.push({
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
      epistemicStatus: baseEpistemic,
      factKey: `user:${input.authorId}:nickname`,
      profileSlot: {
        userId: input.authorId,
        displayName: input.authorName,
        slotKey: 'nickname',
        value: nick,
      },
      importance: 0.85,
      confidence: isJoke ? 0.25 : 0.9,
    });
  }

  // 3. Preference & preference corrections ("我喜歡...", "我現在改喝...", "我不吃...")
  const prefMatch =
    /(?:(?:其實|現在|最近)?(?:我(?:最|超|很|都|現在|改|不再|不)?(?:喜歡|愛吃|愛喝|愛玩|改喝|改吃|不吃|不喝|討厭|不敢吃|偏好))|I (?:now )?(?:like|love|prefer|switched to|hate|don't like))\s*([^。！？!\n]{2,60})/i.exec(
      raw,
    );
  if (prefMatch) {
    const statement = prefMatch[0].trim();
    const domain = inferPreferenceDomain(statement);
    const stance = classifyPreferenceStance(statement);
    const slug = normalizeSubjectSlug(statement);
    const factKey = buildFactKey({
      userId: input.authorId,
      family: 'pref',
      domain,
      stance,
      subject: statement,
    });
    const profileSlotKey =
      stance === 'allergy'
        ? `allergy:${slug}`
        : stance === 'avoid'
          ? `avoid:${domain}:${slug}`
          : stance === 'temp_avoid'
            ? `temp_avoid:${domain}:${slug}`
            : `pref:${domain}:${stance}:${slug}`;
    const isCorrection = CORRECTION_PREFIX_RE.test(raw);
    candidates.push({
      tier: 'semantic',
      category: stance === 'allergy' ? 'fact' : 'preference',
      content: `${input.authorName}：${statement}`,
      targetScopeKey: userScope.targetScopeKey,
      targetScopeType: userScope.targetScopeType,
      guildId: input.scope.guildId,
      ownerUserId: input.authorId,
      relatedUserIds: [input.authorId],
      topics: topics.length > 0 ? topics : ['偏好'],
      sourceMessageIds: [input.messageId],
      epistemicStatus: baseEpistemic,
      factKey,
      profileSlot: {
        userId: input.authorId,
        displayName: input.authorName,
        slotKey: profileSlotKey,
        value: statement,
      },
      importance: isCorrection ? 0.85 : 0.72,
      confidence: isJoke ? 0.2 : isSpeculation ? 0.45 : isCorrection ? 0.92 : 0.82,
    });
  }

  // 4. Stable personal facts (location, job, pet, birthday)
  const factPatterns: Array<{ re: RegExp; slot: 'location' | 'occupation' | 'pet' | 'birthday'; importance: number }> = [
    { re: /我(?:住在|搬到|目前在)\s*([^\s，,。！!？?]{2,20})/, slot: 'location', importance: 0.72 },
    { re: /我(?:是做|在做|目前是|的工作是)\s*([^，,。！!？?]{2,28})/, slot: 'occupation', importance: 0.74 },
    { re: /我(?:養了|有養)(?:一隻|兩隻|幾隻)?\s*([^，,。！!？?]{2,28})/, slot: 'pet', importance: 0.78 },
    { re: /我(?:的)?生日是\s*([^，,。！!？?]{2,20})/, slot: 'birthday', importance: 0.86 },
  ];

  for (const fp of factPatterns) {
    const m = fp.re.exec(raw);
    if (m && m[1]) {
      const value = m[1].trim();
      if (/^(?:哪|什麼|誰|幾|怎|啥|多少)/.test(value) || /[？?嗎]$/.test(value)) {
        continue;
      }
      let factKey: string;
      let profileSlotKey: string;
      if (fp.slot === 'location') {
        const sub = classifyLocationSubtype(raw);
        factKey = buildFactKey({ userId: input.authorId, family: 'location', subtype: sub, subject: value });
        profileSlotKey = sub === 'current' ? 'location' : sub === 'past' ? `location:past:${normalizeSubjectSlug(value)}` : 'location:temp';
      } else if (fp.slot === 'occupation') {
        const isTransition = OCCUPATION_TRANSITION_RE.test(raw);
        const isAdditive = OCCUPATION_ADDITIVE_RE.test(raw) && !isTransition;
        factKey = buildFactKey({
          userId: input.authorId,
          family: 'occupation',
          subtype: isAdditive ? 'role' : 'primary',
          subject: value,
        });
        profileSlotKey = isAdditive ? `occupation:role:${normalizeSubjectSlug(value)}` : 'occupation';
      } else if (fp.slot === 'pet') {
        factKey = buildFactKey({ userId: input.authorId, family: 'pet', subject: value });
        profileSlotKey = `pet:${normalizeSubjectSlug(value)}`;
      } else {
        factKey = buildFactKey({ userId: input.authorId, family: 'birthday' });
        profileSlotKey = 'birthday';
      }

      candidates.push({
        tier: 'semantic',
        category: 'fact',
        content: `${input.authorName}：${m[0].trim()}`,
        targetScopeKey: userScope.targetScopeKey,
        targetScopeType: userScope.targetScopeType,
        guildId: input.scope.guildId,
        ownerUserId: input.authorId,
        relatedUserIds: [input.authorId],
        topics: topics.length > 0 ? topics : [fp.slot],
        sourceMessageIds: [input.messageId],
        epistemicStatus: baseEpistemic,
        factKey,
        profileSlot: {
          userId: input.authorId,
          displayName: input.authorName,
          slotKey: profileSlotKey,
          value,
        },
        importance: fp.importance,
        confidence: isJoke ? 0.2 : isSpeculation ? 0.4 : 0.84,
      });
    }
  }

  // 5. Shared / Bot Self Experience
  const botAliases = input.botAliases ?? ['小光'];
  const mentionsBotName = botAliases.some((a) => raw.includes(a));
  if (
    candidates.length === 0 &&
    (raw.includes('我們上次') || raw.includes('我們一起') || (mentionsBotName && /上次|一起|幫我|陪我/.test(raw)))
  ) {
    candidates.push({
      tier: 'self',
      category: 'self_experience',
      content: `${input.authorName} 提到共同經歷：${raw.slice(0, 180)}`,
      targetScopeKey: input.scope.scopeKey,
      targetScopeType: input.scope.scopeType,
      guildId: input.scope.guildId,
      channelId: input.scope.channelId,
      ownerUserId: input.scope.scopeType === 'dm' ? input.authorId : undefined,
      relatedUserIds: relatedUsers,
      topics: topics.length > 0 ? topics : ['共同回憶'],
      sourceMessageIds: [input.messageId],
      epistemicStatus: baseEpistemic,
      importance: 0.72,
      confidence: isJoke ? 0.3 : 0.76,
    });
  }

  // 6. Notable Episodic Event / Plan (avoiding trivial one-liners)
  if (
    candidates.length === 0 &&
    raw.length >= 14 &&
    /(?:今天|昨天|上週|下週|明天|週末|剛剛去|終於|完成了|考完|去吃|去了|決定要|計畫要|出發去)/.test(raw)
  ) {
    candidates.push({
      tier: 'episodic',
      category: /(?:下週|明天|週末|決定要|計畫要|約好)/.test(raw) ? 'commitment' : 'event',
      content: `${input.authorName}：${raw.slice(0, 200)}`,
      targetScopeKey: input.scope.scopeKey,
      targetScopeType: input.scope.scopeType,
      guildId: input.scope.guildId,
      channelId: input.scope.channelId,
      ownerUserId: input.scope.scopeType === 'dm' ? input.authorId : input.authorId,
      relatedUserIds: relatedUsers,
      topics: topics.length > 0 ? topics : ['事件'],
      sourceMessageIds: [input.messageId],
      epistemicStatus: baseEpistemic,
      importance: 0.62,
      confidence: isJoke ? 0.25 : isSpeculation ? 0.45 : 0.75,
    });
  }

  return candidates;
}
