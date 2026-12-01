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
  private readonly scopeControllers = new Map<string, Set<AbortController>>();
  private readonly inFlight = new Set<Promise<unknown>>();
  private readonly dedup = new SeenMessageDeduplicator();
  private activeGlobalCount = 0;
  private readonly globalWaiters: Array<{
    resolve: (granted: boolean) => void;
    signal: AbortSignal;
    onAbort: () => void;
  }> = [];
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
   * Cancels BOTH the currently running turn AND any queued (not-yet-started) turns
   * for a given scope (`/stop`, `/reset`, `/provider`, `/memory forget`).
   * Returns true if any active or queued turn was cancelled.
   */
  public cancelScope(scopeKey: string): boolean {
    const controllers = this.scopeControllers.get(scopeKey);
    if (!controllers || controllers.size === 0) return false;
    for (const ctrl of controllers) {
      ctrl.abort();
    }
    return true;
  }

  /**
   * Cancels all active AND queued turns whose scope key matches or starts with the given prefix
   * (e.g. guild-wide `/memory forget` or `/memory disable`).
   */
  public cancelMatching(prefix: string): number {
    let count = 0;
    for (const [key, controllers] of this.scopeControllers.entries()) {
      if (key === prefix || key.startsWith(prefix)) {
        for (const ctrl of controllers) {
          ctrl.abort();
          count++;
        }
      }
    }
    return count;
  }

  public cancelAll(): void {
    for (const controllers of this.scopeControllers.values()) {
      for (const ctrl of controllers) {
        ctrl.abort();
      }
    }
  }

  /**
   * Marks coordinator stopped so queued tasks NEVER start after shutdown begins,
   * aborts all running & queued tasks, rejects queued waiters, and awaits all in-flight tasks settling.
   */
  public async shutdown(): Promise<void> {
    this.stopped = true;
    this.cancelAll();
    while (this.globalWaiters.length > 0) {
      const waiter = this.globalWaiters.shift()!;
      waiter.signal.removeEventListener('abort', waiter.onAbort);
      waiter.resolve(false);
    }
    const pending = [...this.inFlight];
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }
  }

  /**
   * Serializes execution per ConversationScope while capping BOTH global concurrency
   * and total pending queue depth (no unbounded wait queue).
   * Registers an AbortController immediately upon enqueue so cancelling a scope aborts
   * both active turns and queued not-yet-started turns.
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

    const entryController = new AbortController();
    let scopeSet = this.scopeControllers.get(scopeKey);
    if (!scopeSet) {
      scopeSet = new Set();
      this.scopeControllers.set(scopeKey, scopeSet);
    }
    scopeSet.add(entryController);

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
        if (entryController.signal.aborted) {
          throw new Error('SessionCoordinator task cancelled while queued');
        }
        acquiredGlobal = await this.acquireGlobalSlot(entryController.signal);
        if (!acquiredGlobal || this.stopped || entryController.signal.aborted) {
          throw new Error(
            this.stopped
              ? 'SessionCoordinator stopped while waiting for slot'
              : 'SessionCoordinator task cancelled while queued',
          );
        }

        this.activeControllers.set(scopeKey, entryController);
        try {
          return await task(entryController.signal);
        } finally {
          if (this.activeControllers.get(scopeKey) === entryController) {
            this.activeControllers.delete(scopeKey);
          }
        }
      } finally {
        if (acquiredGlobal) {
          this.releaseGlobalSlot();
        }
        const registered = this.scopeControllers.get(scopeKey);
        registered?.delete(entryController);
        if (registered && registered.size === 0) {
          this.scopeControllers.delete(scopeKey);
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

  private async acquireGlobalSlot(signal: AbortSignal): Promise<boolean> {
    if (this.stopped || signal.aborted) return false;
    if (this.activeGlobalCount < this.maxConcurrentTurns) {
      this.activeGlobalCount++;
      return true;
    }
    if (this.globalWaiters.length >= this.maxQueuedTurns) {
      throw new Error('SessionCoordinator queue capacity exceeded');
    }
    // Slot is transferred directly by releaseGlobalSlot() (never double-counted across microtasks)
    const granted = await new Promise<boolean>((resolve) => {
      const waiter = {
        resolve,
        signal,
        onAbort: () => {
          const idx = this.globalWaiters.indexOf(waiter);
          if (idx >= 0) {
            this.globalWaiters.splice(idx, 1);
          }
          resolve(false);
        },
      };
      signal.addEventListener('abort', waiter.onAbort, { once: true });
      this.globalWaiters.push(waiter);
    });
    if (!granted) return false;
    if (this.stopped || signal.aborted) {
      // Returned slot must be released so activeGlobalCount stays accurate
      this.releaseGlobalSlot();
      return false;
    }
    return true;
  }

  private releaseGlobalSlot(): void {
    while (!this.stopped && this.globalWaiters.length > 0) {
      const next = this.globalWaiters.shift()!;
      next.signal.removeEventListener('abort', next.onAbort);
      if (next.signal.aborted) {
        next.resolve(false);
        continue;
      }
      // Transfer slot directly without decrementing activeGlobalCount so no contender can overshoot maxConcurrentTurns
      next.resolve(true);
      return;
    }
    this.activeGlobalCount = Math.max(0, this.activeGlobalCount - 1);
  }
}
