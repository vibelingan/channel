import { type Documents, digest } from './docstore-dao.ts';
import type { AiStorePort } from './runtime.ts';

type Input = Parameters<AiStorePort['reserveRateLimit']>[0];
type Result = Awaited<ReturnType<AiStorePort['reserveRateLimit']>>;
type Entry = { resolve: (result: Result) => void; reject: (reason: unknown) => void };
type Batch = { pending: Entry[]; running: boolean };

function bucket(key: string, seconds: number) {
  if (!Number.isSafeInteger(seconds) || seconds < 1) throw new Error('invalid_window');
  return digest(key, String(seconds), String(Math.floor(Date.now() / 1000 / seconds)));
}

// Every HTTP request touches the same global minute counter. A read/modify/
// write transaction per request exhausts retries under even a modest burst.
// Combine only callers waiting in THIS process for the same fixed window and
// limit. Nothing is granted until the database commits the exact increment.
// Concurrent BFF replicas still contend on that one shared document.
export class DocumentBudget {
  readonly #batches = new Map<string, Batch>();
  #queueSize = 0;
  constructor(readonly docs: Documents) {}
  hits(key: string, seconds: number) {
    return this.docs.read<number>('budget', bucket(key, seconds)).then((n) => n ?? 0);
  }
  async reserve(input: Input): Promise<Result> {
    const { bucketKey, windowSeconds, limit } = input;
    if (!Number.isSafeInteger(limit) || limit <= 0 || this.#queueSize >= 1024) {
      return { allowed: false, remaining: 0 };
    }
    const id = bucket(bucketKey, windowSeconds);
    const key = `${id}/${limit}`;
    const batch = this.#batches.get(key) ?? { pending: [], running: false };
    this.#batches.set(key, batch);
    return new Promise<Result>((resolve, reject) => {
      this.#queueSize++;
      batch.pending.push({ resolve, reject });
      if (batch.running) return;
      batch.running = true;
      setImmediate(() => void this.drain(key, id, input, batch));
    });
  }
  private async drain(key: string, id: string, input: Input, batch: Batch) {
    const { limit, windowSeconds } = input;
    while (batch.pending.length) {
      const group = batch.pending.splice(0, 256);
      try {
        const prior = await this.docs.atomic(async (tx) => {
          const hits = (await tx.get<number>('budget', id)) ?? 0;
          if (!Number.isSafeInteger(hits) || hits < 0) throw new Error('corrupt_rate_counter');
          const grant = Math.max(0, Math.min(limit - hits, group.length));
          if (grant)
            tx.put('budget', id, hits + grant, 'budget', Date.now() + windowSeconds * 1000);
          return hits;
        });
        group.forEach(({ resolve }, i) =>
          resolve({ allowed: prior + i < limit, remaining: Math.max(0, limit - prior - i - 1) }),
        );
      } catch (error) {
        for (const { reject } of group) reject(error);
      } finally {
        this.#queueSize -= group.length;
      }
    }
    this.#batches.delete(key);
  }
}
