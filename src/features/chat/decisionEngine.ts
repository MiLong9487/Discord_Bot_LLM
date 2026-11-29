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
  suppressImplicitTrigger?: boolean;
  mentionedUserIds: string[];
  nowMs: number;
}

export type DecisionAction = 'reply' | 'wait' | 'silent';
export type ReplyIntent = 'direct' | 'addressed' | 'continued' | 'interject';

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
    if (calledByName && !event.mentionsOtherHumans) {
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

    // Never hijack a message explicitly addressing other humans
    if (event.mentionsOtherHumans) {
      return { action: 'silent', reason: 'mentions_other_humans' };
    }

    // Stage 3: Short-window 1:1 free follow-up (no @ required)
    if (this.canContinueFollowUp(ledger, event.authorId, event.nowMs)) {
      return { action: 'reply', intent: 'continued', reason: 'active_followup_window' };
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
    // If another human spoke between the bot's reply and this message, interposeSeq advanced by >1!
    if (ledger.interposeSeq > fu.interposeSnapshot + 1) return false;
    return true;
  }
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
