// This queue only smooths local contention. Each operation still MUST check the
// current database-owned version/lease in the same transaction as its write.
// Never enqueue approvals, model calls or human takeover behind progress writes.
export class SessionWrites {
  readonly #tails = new Map<string, { last: Promise<void>; depth: number }>();
  #total = 0;

  constructor(
    private readonly perSession = 16,
    private readonly total = 256,
  ) {
    if (![perSession, total].every((n) => Number.isSafeInteger(n) && n > 0)) {
      throw new Error('invalid_queue_limit');
    }
  }

  async submit<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const lane = this.#tails.get(id) ?? { last: Promise.resolve(), depth: 0 };
    if (lane.depth >= this.perSession || this.#total >= this.total) {
      // Explicit overload. No task was accepted and callers must not assume a commit.
      throw Object.assign(new Error('session_write_queue_full'), { code: 'SESSION_QUEUE_FULL' });
    }
    this.#tails.set(id, lane);
    this.#total++;
    lane.depth++;
    const result = lane.last.then(operation);
    lane.last = result.then(
      () => undefined,
      () => undefined,
    );
    try {
      return await result;
    } finally {
      lane.depth--;
      this.#total--;
      if (!lane.depth) this.#tails.delete(id);
    }
  }
}
