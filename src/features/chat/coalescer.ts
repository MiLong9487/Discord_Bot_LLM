import type { ConversationScope } from '../../shared/security/scope.js';
import type { ReplyIntent } from './decisionEngine.js';
import type { ImageAttachmentRef } from './imageLoader.js';
import type { MediaAttachmentRef } from './mediaLoader.js';

export interface QueuedMessage {
  messageId: string;
  authorId: string;
  authorName: string;
  content: string;
  mentionedUserIds?: string[];
  botUserId?: string;
  atMs: number;
  anchorSeq: number;
  replyToSummary?: string;
  imageAttachments?: ImageAttachmentRef[];
  mediaAttachments?: MediaAttachmentRef[];
  intent: ReplyIntent;
}

export interface CoalescedBatch {
  scope: ConversationScope;
  messages: QueuedMessage[];
  intent: ReplyIntent | 'backlog';
  primaryMessageId: string;
  primaryAuthorId: string;
  primaryAnchorSeq: number;
  foldedCount: number;
}

interface PendingBucket {
  scope: ConversationScope;
  messages: QueuedMessage[];
  firstAtMs: number;
  heldForBusy: boolean;
  timer?: NodeJS.Timeout;
}

export interface CoalescerConfig {
  coalesceWindowMs: number;
  coalesceMaxWaitMs: number;
  hotChatBatchScale: number;
  maxBacklogEntries?: number;
  maxBacklogChars?: number;
}

export function formatRelativeTime(ageMs: number): string {
  if (ageMs < 15_000) return '剛剛';
  const sec = Math.floor(ageMs / 1000);
  if (sec < 60) return `${sec} 秒前`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分鐘前`;
  const hr = Math.floor(min / 60);
  return `${hr} 小時前`;
}

/**
 * Pure helper that compacts a busy-turn backlog:
 * keeps the first 2 origin messages + newest tail within maxEntries & maxChars.
 */
export function partitionBacklog(
  messages: QueuedMessage[],
  maxEntries = 16,
  maxChars = 2000,
): { kept: QueuedMessage[]; foldedCount: number } {
  if (messages.length <= 1) return { kept: [...messages], foldedCount: 0 };

  let list = messages;
  let foldedCount = 0;

  if (list.length > maxEntries) {
    const head = list.slice(0, 2);
    const tailCount = Math.max(1, maxEntries - 2);
    const tail = list.slice(-tailCount);
    foldedCount += list.length - head.length - tail.length;
    list = [...head, ...tail];
  }

  // Enforce char budget while ALWAYS preserving the newest message
  const kept: QueuedMessage[] = [];
  let totalChars = 0;
  for (let i = list.length - 1; i >= 0; i--) {
    const item = list[i]!;
    if (kept.length > 0 && totalChars + item.content.length > maxChars) {
      foldedCount++;
      continue;
    }
    kept.unshift(item);
    totalChars += item.content.length;
  }

  return { kept, foldedCount };
}

export class MessageCoalescer {
  private readonly buckets = new Map<string, PendingBucket>();

  constructor(
    private readonly config: CoalescerConfig,
    private readonly isScopeBusy: (scopeKey: string) => boolean,
    private readonly isScopeHot: (scopeKey: string, nowMs: number) => boolean,
    private readonly onFlush: (batch: CoalescedBatch) => Promise<void> | void,
  ) {}

  public enqueue(
    scope: ConversationScope,
    msg: QueuedMessage,
    overrideWaitMs?: number,
  ): void {
    let bucket = this.buckets.get(scope.scopeKey);
    if (!bucket) {
      bucket = {
        scope,
        messages: [],
        firstAtMs: msg.atMs,
        heldForBusy: false,
      };
      this.buckets.set(scope.scopeKey, bucket);
    }

    bucket.messages.push(msg);
    if (bucket.timer) {
      clearTimeout(bucket.timer);
      bucket.timer = undefined;
    }

    if (this.isScopeBusy(scope.scopeKey)) {
      bucket.heldForBusy = true;
      return;
    }

    const scale = this.isScopeHot(scope.scopeKey, msg.atMs)
      ? this.config.hotChatBatchScale
      : 1;
    const windowMs = overrideWaitMs ?? Math.round(this.config.coalesceWindowMs * scale);
    const maxWaitMs = Math.round(this.config.coalesceMaxWaitMs * scale);

    if (windowMs <= 0) {
      this.flushScope(scope.scopeKey);
      return;
    }

    const elapsed = msg.atMs - bucket.firstAtMs;
    const remainingCap = Math.max(0, maxWaitMs - elapsed);
    const delay = Math.min(windowMs, remainingCap);

    bucket.timer = setTimeout(() => {
      this.flushScope(scope.scopeKey);
    }, delay);
    bucket.timer.unref();
  }

  /** Called when an in-flight turn ends so held backlog messages flush cleanly. */
  public flushIfHeld(scopeKey: string): void {
    const bucket = this.buckets.get(scopeKey);
    if (!bucket || !bucket.heldForBusy) return;
    this.flushScope(scopeKey);
  }

  public flushScope(scopeKey: string): void {
    const bucket = this.buckets.get(scopeKey);
    if (!bucket) return;
    if (bucket.timer) {
      clearTimeout(bucket.timer);
      bucket.timer = undefined;
    }
    this.buckets.delete(scopeKey);
    if (bucket.messages.length === 0) return;

    const { kept, foldedCount } = bucket.heldForBusy
      ? partitionBacklog(
          bucket.messages,
          this.config.maxBacklogEntries ?? 16,
          this.config.maxBacklogChars ?? 2000,
        )
      : { kept: bucket.messages, foldedCount: 0 };

    const last = kept[kept.length - 1]!;
    const dominantIntent = bucket.heldForBusy
      ? 'backlog'
      : resolveDominantIntent(kept);

    void this.onFlush({
      scope: bucket.scope,
      messages: kept,
      intent: dominantIntent,
      primaryMessageId: last.messageId,
      primaryAuthorId: last.authorId,
      primaryAnchorSeq: last.anchorSeq,
      foldedCount,
    });
  }

  public clearScope(scopeKey: string): void {
    const bucket = this.buckets.get(scopeKey);
    if (bucket?.timer) clearTimeout(bucket.timer);
    this.buckets.delete(scopeKey);
  }

  public clearAll(): void {
    for (const key of [...this.buckets.keys()]) {
      this.clearScope(key);
    }
  }
}

function resolveDominantIntent(messages: QueuedMessage[]): ReplyIntent {
  if (messages.some((m) => m.intent === 'direct')) return 'direct';
  if (messages.some((m) => m.intent === 'addressed')) return 'addressed';
  if (messages.some((m) => m.intent === 'continued')) return 'continued';
  if (messages.some((m) => m.intent === 'implicit')) return 'implicit';
  return 'interject';
}
