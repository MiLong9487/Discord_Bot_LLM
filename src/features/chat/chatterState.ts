import { extractTopics } from '../memory/api.js';

export interface GroupChatterConfig {
  hotChatWindowMs: number;
  hotChatMinMessages: number;
  hotChatMinSpeakers: number;
  followUpWindowMs: number;
  followUpMaxTurns: number;
}

export interface ChannelLedger {
  /** Monotonic count of non-bot messages (detects third-party interposition in 1:1 follow-up). */
  interposeSeq: number;
  /** Monotonic count of all messages including bot replies (detects drift for quote-replying). */
  anchorSeq: number;
  /** Recent non-bot message timestamps + authors for hot-chat detection. */
  heatEvents: Array<{ atMs: number; userId: string }>;
  /** Rolling MRU participants in this channel. */
  participants: Map<string, { userId: string; displayName: string; lastSeenMs: number }>;
  /** Active topic inferred from recent messages. */
  activeTopic?: string;
  /** 1:1 free follow-up window state. */
  followUp?: {
    userId: string;
    untilMs: number;
    turnsUsed: number;
    interposeSnapshot: number;
    interposedByOther: boolean;
  };
  /** Escalating pity counter for hot-group interjection. */
  interjectMisses: number;
  /** Number of non-bot user messages received since the bot's most recent reply in this channel. */
  userMessagesSinceLastBotReply: number;
  /** Timestamps for proactive & rate-limit accounting. */
  lastUserMessageAtMs: number;
  lastBotReplyAtMs: number;
  botReplyTimestampsMs: number[];
  perUserLastReplyMs: Map<string, number>;
  lastBotReplyText?: { text: string; atMs: number; targetUserId?: string };
}

export class GroupChatterState {
  private readonly channels = new Map<string, ChannelLedger>();

  constructor(private readonly config: GroupChatterConfig) {}

  public getOrCreate(scopeKey: string): ChannelLedger {
    let ledger = this.channels.get(scopeKey);
    if (!ledger) {
      ledger = {
        interposeSeq: 0,
        anchorSeq: 0,
        heatEvents: [],
        participants: new Map(),
        interjectMisses: 0,
        userMessagesSinceLastBotReply: 0,
        lastUserMessageAtMs: 0,
        lastBotReplyAtMs: 0,
        botReplyTimestampsMs: [],
        perUserLastReplyMs: new Map(),
      };
      this.channels.set(scopeKey, ledger);
    }
    return ledger;
  }

  public recordUserMessage(
    scopeKey: string,
    input: { userId: string; displayName: string; content: string; nowMs: number },
  ): { anchorSeq: number; interposeSeq: number; isHot: boolean } {
    const ledger = this.getOrCreate(scopeKey);
    ledger.interposeSeq++;
    ledger.anchorSeq++;
    ledger.userMessagesSinceLastBotReply++;
    ledger.lastUserMessageAtMs = input.nowMs;

    if (ledger.followUp && ledger.followUp.userId !== input.userId) {
      ledger.followUp.interposedByOther = true;
    }

    ledger.heatEvents.push({ atMs: input.nowMs, userId: input.userId });
    this.pruneHeat(ledger, input.nowMs);

    ledger.participants.set(input.userId, {
      userId: input.userId,
      displayName: input.displayName,
      lastSeenMs: input.nowMs,
    });
    if (ledger.participants.size > 64) {
      const oldestKey = ledger.participants.keys().next().value;
      if (oldestKey) ledger.participants.delete(oldestKey);
    }

    const topics = extractTopics(input.content);
    if (topics.length > 0) {
      ledger.activeTopic = topics[0];
    }

    return {
      anchorSeq: ledger.anchorSeq,
      interposeSeq: ledger.interposeSeq,
      isHot: this.isHot(scopeKey, input.nowMs),
    };
  }

  public recordBotReply(
    scopeKey: string,
    input: {
      replyText: string;
      targetUserId?: string;
      intent: 'direct' | 'addressed' | 'continued' | 'implicit' | 'interject' | 'backlog' | 'proactive';
      nowMs: number;
    },
  ): void {
    const ledger = this.getOrCreate(scopeKey);
    ledger.anchorSeq++;
    ledger.userMessagesSinceLastBotReply = 0;
    ledger.lastBotReplyAtMs = input.nowMs;
    ledger.lastBotReplyText = {
      text: input.replyText,
      atMs: input.nowMs,
      targetUserId: input.targetUserId,
    };
    ledger.botReplyTimestampsMs.push(input.nowMs);
    ledger.botReplyTimestampsMs = ledger.botReplyTimestampsMs.filter(
      (ts) => input.nowMs - ts < 60_000,
    );

    if (input.targetUserId) {
      ledger.perUserLastReplyMs.set(input.targetUserId, input.nowMs);
    }

    // Grant 1:1 follow-up on addressed/continued/implicit turns; NEVER on interject/proactive!
    if (
      input.targetUserId &&
      (input.intent === 'addressed' || input.intent === 'continued' || input.intent === 'implicit') &&
      this.config.followUpWindowMs > 0
    ) {
      const prevTurns =
        ledger.followUp && ledger.followUp.userId === input.targetUserId
          ? ledger.followUp.turnsUsed
          : 0;
      ledger.followUp = {
        userId: input.targetUserId,
        untilMs: input.nowMs + this.config.followUpWindowMs,
        turnsUsed: prevTurns + 1,
        interposeSnapshot: ledger.interposeSeq,
        interposedByOther: false,
      };
      ledger.interjectMisses = 0;
    } else if (input.intent === 'interject' || input.intent === 'proactive') {
      ledger.followUp = undefined;
      ledger.interjectMisses = 0;
    }
  }

  public isHot(scopeKey: string, nowMs: number): boolean {
    const ledger = this.channels.get(scopeKey);
    if (!ledger) return false;
    this.pruneHeat(ledger, nowMs);
    if (ledger.heatEvents.length < this.config.hotChatMinMessages) return false;
    const distinctSpeakers = new Set(ledger.heatEvents.map((e) => e.userId));
    return distinctSpeakers.size >= this.config.hotChatMinSpeakers;
  }

  public shouldQuoteTarget(scopeKey: string, targetAnchorSeq: number): boolean {
    const ledger = this.channels.get(scopeKey);
    if (!ledger) return false;
    // Quote-reply only if other messages arrived after the target message
    return ledger.anchorSeq > targetAnchorSeq;
  }

  public clearScope(scopeKey: string): void {
    this.channels.delete(scopeKey);
  }

  private pruneHeat(ledger: ChannelLedger, nowMs: number): void {
    const cutoff = nowMs - this.config.hotChatWindowMs;
    while (ledger.heatEvents.length > 0 && ledger.heatEvents[0]!.atMs < cutoff) {
      ledger.heatEvents.shift();
    }
    if (ledger.heatEvents.length > 64) {
      ledger.heatEvents.splice(0, ledger.heatEvents.length - 64);
    }
  }
}
