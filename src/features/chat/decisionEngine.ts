import type { AppConfig } from '../../shared/config/schema.js';
import type { ConversationScope } from '../../shared/security/scope.js';
import type { ChannelLedger, GroupChatterState } from './chatterState.js';

export interface IncomingChatEvent {
  messageId: string;
  scope: ConversationScope;
  authorId: string;
  authorName: string;
  authorIsBot: boolean;
  content: string;
  mentionsBot: boolean;
  mentionsOtherHumans: boolean;
  repliesToBot: boolean;
  repliesToOtherHuman?: boolean;
  suppressImplicitTrigger?: boolean;
  mentionedUserIds: string[];
  nowMs: number;
}

export type DecisionAction = 'reply' | 'wait' | 'silent';
export type ReplyIntent = 'direct' | 'addressed' | 'continued' | 'implicit' | 'interject';

export type ImplicitAddressReason =
  | 'generic_bot_address'
  | 'implicit_bot_request'
  | 'implicit_bot_followup';

export interface ImplicitAddressResult {
  matched: boolean;
  reason?: ImplicitAddressReason;
}

export interface ResponseDecision {
  action: DecisionAction;
  intent?: ReplyIntent;
  reason: string;
  waitMs?: number;
  needsModelGate?: boolean;
}

export type FastModelGateFn = (input: {
  scope: ConversationScope;
  authorName: string;
  content: string;
  activeTopic?: string;
  mode?: 'addressed_check' | 'interject';
}) => Promise<boolean>;

const NOISE_ONLY_RE =
  /^(?:哈+|呵+|笑死|草+|www+|ok|okay|好|嗯+|喔+|哦+|對|是|推|\+1|666|早安|晚安|讚|笑|哭|？+|\?+|！+|!+|…+|\.+|\s|<a?:\w+:\d+>)+$/i;

export class ResponseDecisionEngine {
  constructor(
    private readonly config: AppConfig,
    private readonly chatter: GroupChatterState,
    private readonly rng: () => number = () => Math.random(),
    private readonly fastModelGate?: FastModelGateFn,
  ) {}

  /**
   * Pure-first low-cost decision funnel.
   * Escalates to `fastModelGate` ONLY on ambiguous hot-group interjections when configured.
   */
  public async decide(event: IncomingChatEvent): Promise<ResponseDecision> {
    // Stage 0: Never reply to bots (hard anti-loop protection)
    if (event.authorIsBot) {
      return { action: 'silent', reason: 'author_is_bot' };
    }

    const trimmed = event.content.trim();
    const ledger = this.chatter.getOrCreate(event.scope.scopeKey);

    // Per-channel rate limit check (applies to non-DM channels)
    if (event.scope.scopeType !== 'dm') {
      const recentReplies = ledger.botReplyTimestampsMs.filter(
        (ts) => event.nowMs - ts < 60_000,
      );
      if (recentReplies.length >= this.config.groupChat.perChannelRateLimitPerMin) {
        return { action: 'silent', reason: 'channel_rate_limited' };
      }
    }

    // Stage 1: Direct Message
    if (event.scope.scopeType === 'dm') {
      if (!this.config.security.allowDm) {
        return { action: 'silent', reason: 'dm_disabled' };
      }
      if (trimmed.length === 0) {
        return { action: 'silent', reason: 'empty_dm' };
      }
      return { action: 'reply', intent: 'direct', reason: 'dm_direct' };
    }

    // Stage 2: Explicit @mention or Reply to bot
    const aliases = this.config.bot.aliases;
    const calledByName = aliases.some((a) => containsStandaloneAlias(trimmed, a));

    if (event.mentionsBot || event.repliesToBot) {
      // Bare ping debounce ("@小光" or "小光？" with no real content yet)
      if (isBareBotPing(trimmed, aliases) && this.config.groupChat.bareMentionDebounceMs > 0) {
        return {
          action: 'wait',
          intent: 'addressed',
          reason: 'bare_mention_debounce',
          waitMs: this.config.groupChat.bareMentionDebounceMs,
        };
      }
      return { action: 'reply', intent: 'addressed', reason: event.mentionsBot ? 'mention' : 'reply_to_bot' };
    }

    // If this message is replying to another backend sharing the same Bot ID (without explicit @mention),
    // never let implicit triggers (alias, follow-up window, hot interject) falsely activate AI.
    if (event.suppressImplicitTrigger) {
      return { action: 'silent', reason: 'reply_to_foreign_backend' };
    }

    // Per-user cooldown for non-explicit triggers
    const lastUserReply = ledger.perUserLastReplyMs.get(event.authorId) ?? 0;
    if (
      lastUserReply > 0 &&
      event.nowMs >= lastUserReply &&
      event.nowMs - lastUserReply < this.config.groupChat.perUserCooldownMs
    ) {
      return { action: 'silent', reason: 'per_user_cooldown' };
    }

    // Explicit alias mention without Discord @ (e.g., "小光你覺得呢")
    if (calledByName && !event.mentionsOtherHumans && !event.repliesToOtherHuman) {
      if (isBareBotPing(trimmed, aliases) && this.config.groupChat.bareMentionDebounceMs > 0) {
        return {
          action: 'wait',
          intent: 'addressed',
          reason: 'bare_alias_debounce',
          waitMs: this.config.groupChat.bareMentionDebounceMs,
        };
      }
      return { action: 'reply', intent: 'addressed', reason: 'alias_call' };
    }

    // Ignore empty, command-like, or trivial noise messages for implicit triggers
    if (trimmed.length === 0 || trimmed.startsWith('/') || NOISE_ONLY_RE.test(trimmed)) {
      return { action: 'silent', reason: 'ambient_noise' };
    }

    // Never hijack a message explicitly addressing or replying to other humans
    if (event.mentionsOtherHumans) {
      return { action: 'silent', reason: 'mentions_other_humans' };
    }
    if (event.repliesToOtherHuman) {
      return { action: 'silent', reason: 'replies_to_other_human' };
    }

    const addressedOtherHuman = addressesOtherHumanParticipant(
      trimmed,
      ledger,
      event.authorId,
      event.nowMs,
      [this.config.bot.name, ...aliases],
    );

    // Stage 3: Short-window 1:1 free follow-up (no @ required)
    if (!addressedOtherHuman && this.canContinueFollowUp(ledger, event.authorId, event.nowMs)) {
      return { action: 'reply', intent: 'continued', reason: 'active_followup_window' };
    }

    // Stage 3.5: Unmentioned yet clearly addressed to the bot (zero-cost rules, then optional model gate)
    const followUpWindowMs = this.config.groupChat.followUpWindowMs;
    const botAgeMs =
      ledger.lastBotReplyAtMs > 0 && event.nowMs >= ledger.lastBotReplyAtMs
        ? event.nowMs - ledger.lastBotReplyAtMs
        : Number.POSITIVE_INFINITY;
    const botSpokeRecently =
      followUpWindowMs > 0 &&
      botAgeMs <= followUpWindowMs &&
      ledger.userMessagesSinceLastBotReply <= 6;
    const botWasImmediatePrevMessage =
      followUpWindowMs > 0 &&
      botAgeMs <= Math.min(followUpWindowMs, 90_000) &&
      ledger.userMessagesSinceLastBotReply === 1;

    if (!addressedOtherHuman) {
      const implicit = detectImplicitBotAddress({
        text: trimmed,
        botSpokeRecently,
        botWasImmediatePrevMessage,
      });
      if (implicit.matched && implicit.reason) {
        return { action: 'reply', intent: 'implicit', reason: implicit.reason };
      }

      if (
        this.config.groupChat.enableModelDecisionGate &&
        this.fastModelGate &&
        botSpokeRecently &&
        !isPluralGroupAddress(trimmed) &&
        trimmed.length >= 2
      ) {
        const approved = await this.fastModelGate({
          scope: event.scope,
          authorName: event.authorName,
          content: trimmed,
          activeTopic: ledger.activeTopic,
          mode: 'addressed_check',
        });
        if (approved) {
          return {
            action: 'reply',
            intent: 'implicit',
            reason: 'model_gate_addressed',
            needsModelGate: true,
          };
        }
      }
    }

    // Stage 4: Hot multi-party chat interjection (low-cost pity roll -> optional fast model gate)
    const isHot = this.chatter.isHot(event.scope.scopeKey, event.nowMs);
    if (!isHot) {
      ledger.interjectMisses = 0;
      return { action: 'silent', reason: 'not_addressed_quiet_channel' };
    }

    // Require substantive content before even considering interjection
    if (trimmed.length < 10) {
      return { action: 'silent', reason: 'too_short_for_interject' };
    }

    const prob = Math.min(
      this.config.groupChat.interjectMaxChance,
      this.config.groupChat.interjectBaseChance +
        this.config.groupChat.interjectStepChance * ledger.interjectMisses,
    );
    const roll = this.rng();
    if (roll > prob) {
      ledger.interjectMisses++;
      return { action: 'silent', reason: 'interject_roll_miss' };
    }

    // Optional lightweight model decision gate
    if (this.config.groupChat.enableModelDecisionGate && this.fastModelGate) {
      const approved = await this.fastModelGate({
        scope: event.scope,
        authorName: event.authorName,
        content: trimmed,
        activeTopic: ledger.activeTopic,
        mode: 'interject',
      });
      if (!approved) {
        ledger.interjectMisses = 0;
        return { action: 'silent', reason: 'model_gate_declined', needsModelGate: true };
      }
    }

    ledger.interjectMisses = 0;
    return { action: 'reply', intent: 'interject', reason: 'hot_group_interject' };
  }

  private canContinueFollowUp(ledger: ChannelLedger, authorId: string, nowMs: number): boolean {
    const fu = ledger.followUp;
    if (!fu) return false;
    if (fu.userId !== authorId) return false;
    if (nowMs > fu.untilMs) return false;
    if (fu.turnsUsed >= this.config.groupChat.followUpMaxTurns) return false;
    // Cut off 1:1 follow-up ONLY if a different human spoke in between (never on same-user bursts!)
    if (fu.interposedByOther) return false;
    return true;
  }
}

const PLURAL_GROUP_ADDRESS_CJK_RE =
  /^(?:(?:欸|诶|喂|嘿|嗨|哈囉|哈摟|請問|请问|話說|话说|對了|对了|順便問一下|问一下|問一下|那|啊|阿)\s*[,，、\s]*)?(?:你們|你们|大家|各位|有人|誰|谁|群友|朋友們|朋友们|兄弟們|兄弟们|大佬們|大佬们|各位大佬)(?:$|[\s,，、:：~～!！?？]|幫|帮|請|请|可|能|要|會|会|覺|觉|知|看|說|说|講|讲|有|在|去|來|来|誰|谁|都|呢|嗎|吗|啊|呀)/;
const PLURAL_GROUP_ADDRESS_EN_RE =
  /^(?:(?:hey|hi|hello|yo)\s*[,，\s]*)?(?:everyone|everybody|guys|y'all|yall|anyone|anybody|folks)\b/i;

const GENERIC_BOT_CJK_RE =
  /^(?:(?:欸|诶|喂|嘿|嗨|哈囉|哈摟|早安|晚安|拜託|拜托|請問|请问|對了|对了|話說|话说|那|啊|呀)\s*[,，、\s]*)?(?:機器人|机器人|人工智慧|人工智能)(?:$|[\s,，、:：~～!！?？]|你|幫|帮|請|请|可|能|要|會|会|說|说|講|讲|查|找|看|問|问|回|理|在嗎|在吗|在不在|醒醒|出來|出来|怎麼|怎么|幹嘛|干嘛)/;
const GENERIC_BOT_EN_RE =
  /^(?:(?:欸|诶|喂|嘿|嗨|哈囉|拜託|請問|對了|話說|那|啊|hey|hi|yo|hello|excuse me|please)\s*[,，、\s]*)?bot(?:(?:[\s,，、:：!！?？~～]+(?:you|can|could|would|please|help|tell|explain|check|search|translate|summarize|remember|what|why|how|who|where|when|are|do|did|你|幫|帮|請|请|可|能|要|會|会|說|说|講|讲|查|找|看|問|问|回|理|在嗎|在吗|出來|出来|怎麼|怎么))|(?:[,，、:：]\s*\S)|(?:[你幫帮請请]|查一下|找一下|看一下|說一下|講一下|解釋|翻譯|整理|總結|出來|在嗎|在吗|怎麼|怎么))/i;
const GENERIC_AI_ADDR_RE =
  /^(?:(?:欸|诶|喂|嘿|嗨|哈囉|拜託|請問|對了|話說|那|啊|hey|hi|yo|hello|please)\s*[,，、\s]*)?ai(?:(?:[\s,，、:：]+(?:you|can\s+you|could\s+you|would\s+you|please|help|tell\s+me|explain|check|search|translate|summarize|remember|你|幫|帮|請|请|可以|能不能|查一下|找一下|看一下|翻譯|解釋|整理|總結|記住|在嗎|出來))|(?:[,，、:：]\s*(?:你|幫|帮|請|请|can|could|what|why|how))|(?:(?:你|幫我|幫|帮我|帮|請|请|可以幫|能不能幫|查一下|翻譯|解釋|整理|總結|記住)))/i;
const TRAILING_GENERIC_BOT_RE = /(?:[,，、?？!！]\s*)(?:機器人|机器人|bot)\s*[!！?？~～]*$/i;

const IMPLICIT_BOT_REQUEST_CJK_RE =
  /^(?:(?:可以|能不能|能|請|请|麻煩|麻烦|順便|顺便|再)?\s*(?:你\s*)?(?:幫我|帮我|替我)\s*(?:查一下|查詢|查询|查查|查[^\s,，。！？?!]{2,}|找一下|搜尋|搜一下|翻譯|翻译|翻一下|翻成|解釋|解释|說明|说明|整理一下|整理|總結|总结|摘要|統整|统整|算一下|計算|计算|分析一下|分析|推薦一下|推薦|推荐|建議|建议|寫一[段個封篇份首]|写一[段个封篇份首]|寫個|写个|改寫|改写|潤飾|润饰|記住|记住|記一下|记一下|記錄一下|记录一下|確認一下|确认一下))/;
const IMPLICIT_BOT_REQUEST_EN_RE =
  /^(?:(?:can|could|would)\s+you\s+(?:please\s+)?|please\s+)?(?:search|look\s+up|translate|explain|summarize|calculate|recommend|write\s+(?:me\s+)?a|remember\s+that)\b/i;

const WARM_BOT_DIRECT_CJK_RE =
  /(?:你(?:剛剛|刚刚|剛才|刚才|剛|刚|前面|上面|之前|不是)?(?:說|说|講|讲|寫|写|推|推薦|推荐|給|给|提|回|算|查|答|列|舉|举))|(?:你(?:確定|确定|認真|认真|騙人|骗人|亂講|乱讲|亂說|乱说|瞎說|瞎说|講錯|讲错|說錯|说错|搞錯|搞错|忘|還?記得|还?记得|知道|懂|了解|會不會|会不会|能不能|可以|覺得|觉得|怎麼看|怎么看|怎麼想|怎么想|怎麼會|怎么会|怎麼知道|怎么知道|怎麼覺得|怎么觉得|怎麼說|怎么说|幹嘛|干嘛|為什麼|为什么|為何|为何|有什麼|有什么|還有|还有|推薦|推荐|建議|建议|認為|认为|猜|看呢|呢[？?]?$))|(?:(?:^|[\s,，])(?:那|所以|阿|啊|欸|诶|換|换|話說|话说|可是|但是|不過|不过)你(?![們们]))/;
const WARM_BOT_CLARIFY_CJK_RE =
  /(?:(?:再|可以再|能再|請再|请再)(?:詳細|详细|具體|具体|簡單|简单|白話|白话|重新|多)(?:說|说|講|讲|解釋|解释|說明|说明|介紹|介绍|舉|举))|(?:^(?:舉個例子|举个例子|舉例看看|举例看看|展開說說|展开说说|展開講講|展开讲讲|繼續說|继续说|繼續講|继续讲|再說一次|再说一次|再講一次|再讲一次|換個說法|换个说法|詳細一點|详细一点|具體一點|具体一点|說具體點|说具体点|講清楚一點|讲清楚一点|聽不懂|听不懂|沒看懂|没看懂|什麼意思[？?]?$|什么意思[？?]?$))/;
const WARM_BOT_DIRECT_EN_RE =
  /\b(?:you\s+(?:just\s+said|said|mentioned|recommended|mean|sure|think|know|remember|forgot|talking\s+about)|what\s+do\s+you\s+think|how\s+do\s+you\s+know|why\s+do\s+you|are\s+you\s+sure|do\s+you\s+(?:know|remember|think|recommend)|can\s+you\s+(?:explain|elaborate|check|search|translate|summarize|give|tell|help)|could\s+you\s+(?:explain|elaborate|check|search|translate|summarize|give|tell|help)|give\s+(?:me\s+)?an?\s+example|elaborate\s+on|say\s+that\s+again)\b/i;

const IMMEDIATE_SECOND_PERSON_Q_CJK_RE = /(?:^|[^們们])你(?![們们]).*(?:[？?]|(?:嗎|吗|呢|吧)[!！?？~～]*$)/;
const IMMEDIATE_SECOND_PERSON_Q_EN_RE = /\byou\b.*\?$/i;

const ASCII_PARTICIPANT_STOPWORDS = new Set([
  'ai',
  'an',
  'as',
  'at',
  'be',
  'bot',
  'by',
  'do',
  'go',
  'he',
  'hi',
  'if',
  'in',
  'is',
  'it',
  'me',
  'my',
  'no',
  'of',
  'ok',
  'on',
  'or',
  'so',
  'to',
  'up',
  'us',
  'we',
  'yo',
  'you',
]);

export function isPluralGroupAddress(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return PLURAL_GROUP_ADDRESS_CJK_RE.test(trimmed) || PLURAL_GROUP_ADDRESS_EN_RE.test(trimmed);
}

/**
 * Pure heuristic detecting messages that have no explicit @mention/alias/reply,
 * yet are clearly addressed to the bot (either generically, as an explicit AI task request,
 * or as a direct conversational follow-up right after the bot spoke).
 */
export function detectImplicitBotAddress(input: {
  text: string;
  botSpokeRecently: boolean;
  botWasImmediatePrevMessage?: boolean;
}): ImplicitAddressResult {
  const trimmed = input.text.trim();
  if (!trimmed || isPluralGroupAddress(trimmed)) {
    return { matched: false };
  }

  if (
    GENERIC_BOT_CJK_RE.test(trimmed) ||
    GENERIC_BOT_EN_RE.test(trimmed) ||
    GENERIC_AI_ADDR_RE.test(trimmed) ||
    TRAILING_GENERIC_BOT_RE.test(trimmed)
  ) {
    return { matched: true, reason: 'generic_bot_address' };
  }

  if (IMPLICIT_BOT_REQUEST_CJK_RE.test(trimmed) || IMPLICIT_BOT_REQUEST_EN_RE.test(trimmed)) {
    return { matched: true, reason: 'implicit_bot_request' };
  }

  if (input.botSpokeRecently) {
    if (
      WARM_BOT_DIRECT_CJK_RE.test(trimmed) ||
      WARM_BOT_CLARIFY_CJK_RE.test(trimmed) ||
      WARM_BOT_DIRECT_EN_RE.test(trimmed)
    ) {
      return { matched: true, reason: 'implicit_bot_followup' };
    }
  }

  if (
    input.botWasImmediatePrevMessage &&
    (IMMEDIATE_SECOND_PERSON_Q_CJK_RE.test(trimmed) || IMMEDIATE_SECOND_PERSON_Q_EN_RE.test(trimmed))
  ) {
    return { matched: true, reason: 'implicit_bot_followup' };
  }

  return { matched: false };
}

/**
 * Returns true when the text vocatively addresses another recently active human participant
 * by display name (leading or trailing vocative), while allowing mid-sentence mentions as a topic.
 */
export function addressesOtherHumanParticipant(
  text: string,
  ledger: ChannelLedger,
  speakerId: string,
  nowMs: number,
  botNames: readonly string[],
): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;

  const botNameSet = new Set(botNames.map((n) => n.trim().toLowerCase()).filter(Boolean));
  const recentThresholdMs = 30 * 60_000;

  for (const participant of ledger.participants.values()) {
    if (participant.userId === speakerId) continue;
    if (nowMs - participant.lastSeenMs > recentThresholdMs) continue;

    const name = participant.displayName.trim();
    if (name.length < 2) continue;
    const lowered = name.toLowerCase();
    if (botNameSet.has(lowered)) continue;
    if (/^[a-z0-9_]+$/i.test(name) && ASCII_PARTICIPANT_STOPWORDS.has(lowered)) continue;

    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const isAscii = /^[a-zA-Z0-9_]+$/.test(name);

    const leadingRe = isAscii
      ? new RegExp(
          `^(?:(?:欸|诶|喂|嘿|嗨|哈囉|哈摟|對了|話說|請問|拜託|那|啊|hey|hi|yo)\\s*[,，、\\s]*)?\\b${escaped}\\b(?:$|[\\s,，、:：~～!！?？]|你|我們|咱們|幫|請|可|能|要|會)`,
          'i',
        )
      : new RegExp(
          `^(?:(?:欸|诶|喂|嘿|嗨|哈囉|哈摟|對了|話說|請問|拜託|那|啊)\\s*[,，、\\s]*)?${escaped}(?:$|[\\s,，、:：~～!！?？]|你|我們|咱们|咱們|幫|帮|請|请|可|能|要|會|会|去|來|来|有|是|剛|刚|這|这|那)`,
          'i',
        );
    if (leadingRe.test(trimmed)) return true;

    const trailingRe = isAscii
      ? new RegExp(`(?:[,，、?？!！]\\s*)\\b${escaped}\\b\\s*[!！?？~～]*$`, 'i')
      : new RegExp(`(?:[,，、?？!！]\\s*)${escaped}\\s*[!！?？~～]*$`, 'i');
    if (trailingRe.test(trimmed)) return true;
  }

  return false;
}

function containsStandaloneAlias(text: string, alias: string): boolean {
  if (!alias) return false;
  const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // For ASCII aliases require word boundaries; for CJK allow direct substring
  if (/^[a-zA-Z0-9_]+$/.test(alias)) {
    return new RegExp(`\\b${escaped}\\b`, 'i').test(text);
  }
  return text.includes(alias);
}

function isBareBotPing(text: string, aliases: string[]): boolean {
  let stripped = text.replace(/<@!?\d+>/g, '').trim();
  for (const a of aliases) {
    stripped = stripped.replaceAll(a, '').trim();
  }
  stripped = stripped.replace(/^[，,。！？!?\s~～]+|[，,。！？!?\s~～]+$/g, '');
  return stripped.length === 0;
}
