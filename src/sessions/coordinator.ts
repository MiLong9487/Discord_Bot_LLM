export class SeenMessageDeduplicator {
  private readonly seen = new Set<string>();
  private readonly order: string[] = [];

  constructor(private readonly maxEntries = 2000) {}

  /** Returns true if this messageId is NEW (not seen before); false if duplicate. */
  public markIfNew(messageId: string): boolean {
    if (this.seen.has(messageId)) return false;
    this.seen.add(messageId);
    this.order.push(messageId);
    while (this.order.length > this.maxEntries) {
      const oldest = this.order.shift();
      if (oldest) this.seen.delete(oldest);
    }
    return true;
  }

  public has(messageId: string): boolean {
    return this.seen.has(messageId);
  }
}

export class SessionCoordinator {
  private readonly scopeQueues = new Map<string, Promise<void>>();
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly dedup = new SeenMessageDeduplicator();
  private activeGlobalCount = 0;
  private readonly globalWaiters: Array<() => void> = [];

  constructor(private readonly maxConcurrentTurns = 4) {}

  public isNewMessage(messageId: string): boolean {
    return this.dedup.markIfNew(messageId);
  }

  public isBusy(scopeKey: string): boolean {
    return this.activeControllers.has(scopeKey);
  }

  public getActiveCount(): number {
    return this.activeGlobalCount;
  }

  /**
   * Cancels the currently running turn for a given scope (`/stop`).
   * Returns true if an active generation was interrupted.
   */
  public cancelScope(scopeKey: string): boolean {
    const ctrl = this.activeControllers.get(scopeKey);
    if (!ctrl) return false;
    ctrl.abort();
    return true;
  }

  public cancelAll(): void {
    for (const ctrl of this.activeControllers.values()) {
      ctrl.abort();
    }
  }

  /**
   * Serializes execution per ConversationScope while capping global concurrency.
   * Guarantees zero session contamination across concurrent multi-user traffic.
   */
  public runExclusive<T>(
    scopeKey: string,
    task: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const previous = this.scopeQueues.get(scopeKey) ?? Promise.resolve();

    let releaseChain!: () => void;
    const currentChain = new Promise<void>((resolve) => {
      releaseChain = resolve;
    });
    const nextQueueTail = previous.then(() => currentChain);
    this.scopeQueues.set(scopeKey, nextQueueTail);

    const run = async (): Promise<T> => {
      await previous;
      await this.acquireGlobalSlot();
      const controller = new AbortController();
      this.activeControllers.set(scopeKey, controller);
      try {
        return await task(controller.signal);
      } finally {
        if (this.activeControllers.get(scopeKey) === controller) {
          this.activeControllers.delete(scopeKey);
        }
        this.releaseGlobalSlot();
        releaseChain();
        if (this.scopeQueues.get(scopeKey) === nextQueueTail) {
          this.scopeQueues.delete(scopeKey);
        }
      }
    };

    return run();
  }

  private async acquireGlobalSlot(): Promise<void> {
    if (this.activeGlobalCount < this.maxConcurrentTurns) {
      this.activeGlobalCount++;
      return;
    }
    await new Promise<void>((resolve) => {
      this.globalWaiters.push(resolve);
    });
    this.activeGlobalCount++;
  }

  private releaseGlobalSlot(): void {
    this.activeGlobalCount = Math.max(0, this.activeGlobalCount - 1);
    const next = this.globalWaiters.shift();
    if (next) next();
  }
}
