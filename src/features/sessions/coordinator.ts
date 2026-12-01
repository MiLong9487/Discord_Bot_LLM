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
  private readonly inFlight = new Set<Promise<unknown>>();
  private readonly dedup = new SeenMessageDeduplicator();
  private activeGlobalCount = 0;
  private readonly globalWaiters: Array<(granted: boolean) => void> = [];
  private readonly maxQueuedTurns: number;
  private stopped = false;

  constructor(
    private readonly maxConcurrentTurns = 4,
    maxQueuedTurns?: number,
  ) {
    this.maxQueuedTurns = maxQueuedTurns ?? Math.max(16, maxConcurrentTurns * 4);
  }

  public isNewMessage(messageId: string): boolean {
    return this.dedup.markIfNew(messageId);
  }

  public isBusy(scopeKey: string): boolean {
    return this.activeControllers.has(scopeKey);
  }

  public isStopped(): boolean {
    return this.stopped;
  }

  public getActiveCount(): number {
    return this.activeGlobalCount;
  }

  public getQueuedCount(): number {
    return this.globalWaiters.length;
  }

  /**
   * Cancels the currently running turn for a given scope (`/stop`, `/reset`, `/provider`, `/memory forget`).
   * Returns true if an active generation was interrupted.
   */
  public cancelScope(scopeKey: string): boolean {
    const ctrl = this.activeControllers.get(scopeKey);
    if (!ctrl) return false;
    ctrl.abort();
    return true;
  }

  /**
   * Cancels all active scopes whose key matches or starts with the given prefix (e.g. guild-wide forget).
   */
  public cancelMatching(prefix: string): number {
    let count = 0;
    for (const [key, ctrl] of this.activeControllers.entries()) {
      if (key === prefix || key.startsWith(prefix)) {
        ctrl.abort();
        count++;
      }
    }
    return count;
  }

  public cancelAll(): void {
    for (const ctrl of this.activeControllers.values()) {
      ctrl.abort();
    }
  }

  /**
   * Marks coordinator stopped so queued tasks NEVER start after shutdown begins,
   * aborts all running tasks, rejects queued waiters, and awaits all in-flight tasks settling.
   */
  public async shutdown(): Promise<void> {
    this.stopped = true;
    this.cancelAll();
    while (this.globalWaiters.length > 0) {
      const wake = this.globalWaiters.shift();
      wake?.(false);
    }
    const pending = [...this.inFlight];
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }
  }

  /**
   * Serializes execution per ConversationScope while capping BOTH global concurrency
   * and total pending queue depth (no unbounded wait queue).
   */
  public runExclusive<T>(
    scopeKey: string,
    task: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (this.stopped) {
      return Promise.reject(new Error('SessionCoordinator is stopped'));
    }
    if (this.inFlight.size >= this.maxConcurrentTurns + this.maxQueuedTurns) {
      return Promise.reject(new Error('SessionCoordinator queue capacity exceeded'));
    }

    const previous = this.scopeQueues.get(scopeKey) ?? Promise.resolve();

    let releaseChain!: () => void;
    const currentChain = new Promise<void>((resolve) => {
      releaseChain = resolve;
    });
    const nextQueueTail = previous.then(() => currentChain);
    this.scopeQueues.set(scopeKey, nextQueueTail);

    const run = async (): Promise<T> => {
      let acquiredGlobal = false;
      try {
        await previous;
        if (this.stopped) {
          throw new Error('SessionCoordinator stopped before task started');
        }
        acquiredGlobal = await this.acquireGlobalSlot();
        if (!acquiredGlobal || this.stopped) {
          throw new Error('SessionCoordinator stopped while waiting for slot');
        }

        const controller = new AbortController();
        this.activeControllers.set(scopeKey, controller);
        try {
          return await task(controller.signal);
        } finally {
          if (this.activeControllers.get(scopeKey) === controller) {
            this.activeControllers.delete(scopeKey);
          }
        }
      } finally {
        if (acquiredGlobal) {
          this.releaseGlobalSlot();
        }
        releaseChain();
        if (this.scopeQueues.get(scopeKey) === nextQueueTail) {
          this.scopeQueues.delete(scopeKey);
        }
      }
    };

    const promise = run();
    this.inFlight.add(promise);
    void promise.then(
      () => this.inFlight.delete(promise),
      () => this.inFlight.delete(promise),
    );
    return promise;
  }

  private async acquireGlobalSlot(): Promise<boolean> {
    if (this.stopped) return false;
    if (this.activeGlobalCount < this.maxConcurrentTurns) {
      this.activeGlobalCount++;
      return true;
    }
    if (this.globalWaiters.length >= this.maxQueuedTurns) {
      throw new Error('SessionCoordinator queue capacity exceeded');
    }
    // Slot is transferred directly by releaseGlobalSlot() (never double-counted across microtasks)
    const granted = await new Promise<boolean>((resolve) => {
      this.globalWaiters.push(resolve);
    });
    if (!granted) return false;
    if (this.stopped) {
      // Returned slot must be released so activeGlobalCount stays accurate
      this.releaseGlobalSlot();
      return false;
    }
    return true;
  }

  private releaseGlobalSlot(): void {
    if (!this.stopped && this.globalWaiters.length > 0) {
      const next = this.globalWaiters.shift();
      if (next) {
        // Transfer slot directly without decrementing activeGlobalCount so no contender can overshoot maxConcurrentTurns
        next(true);
        return;
      }
    }
    this.activeGlobalCount = Math.max(0, this.activeGlobalCount - 1);
  }
}
