import { type Documents, type WriteSet, digest } from './docstore-dao.ts';
import type { AiStorePort, QuestionAdmission } from './runtime.ts';

type Input = Parameters<AiStorePort['reserveRateLimit']>[0];
type Result = Awaited<ReturnType<AiStorePort['reserveRateLimit']>>;
type Entry = { resolve: (result: Result) => void; reject: (reason: unknown) => void };
type Batch = { pending: Entry[]; running: boolean };

function bucket(key: string, seconds: number, stamp = Date.now()) {
  if (!Number.isSafeInteger(seconds) || seconds < 1) throw new Error('invalid_window');
  return digest(key, String(seconds), String(Math.floor(stamp / 1000 / seconds)));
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

// Called only AFTER both duplicate and busy checks, in the same transaction
// as the turn + job. Keep the existing fixed-window keys for rolling deploys.
export async function reserveQuestion(
  tx: WriteSet,
  conversation: { id: string; idle: number },
  operationKey: string,
  { sourceKey, limits }: QuestionAdmission,
) {
  const stamp = Date.now();
  const { id, idle } = conversation;
  const {
    cooldownSeconds,
    refusalsBeforeCooldown,
    idleRepliesBeforeSlowdown: after,
    idleQuestionsPerWindow: idleLimit,
    idleWindowSeconds: idleWindow,
  } = limits;
  const wait = (rule: string, seconds: number) => ({
    rule,
    seconds: seconds - (Math.floor(stamp / 1000) % seconds),
  });
  const read = async (key: string, seconds: number, limit: number) => {
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error('invalid_question_limit');
    const id = bucket(key, seconds, stamp);
    const hits = (await tx.get<number>('budget', id)) ?? 0;
    if (!Number.isSafeInteger(hits) || hits < 0) throw new Error('corrupt_rate_counter');
    return { id, hits, limit, expires: stamp + seconds * 1000 };
  };
  const denied = await read(`question-refusals:${id}`, cooldownSeconds, refusalsBeforeCooldown);
  if (denied.hits >= denied.limit) return wait('cooldown', cooldownSeconds);
  const windows: [string, string, number, number][] = [
    ['conversation_minute', `questions:${id}:minute`, 60, limits.perConversationPerMinute],
    ['conversation_day', `questions:${id}:day`, 86400, limits.perConversationPerDay],
    ['ip_day', `questions:ip:${sourceKey}:day`, 86400, limits.perIpPerDay],
  ];
  if (after !== undefined && idleLimit !== undefined && idleWindow !== undefined && idle >= after)
    windows.push(['idle', `questions:${id}:idle`, idleWindow, idleLimit]);
  const counters = [];
  for (const [rule, key, seconds, limit] of windows) {
    const entry = await read(key, seconds, limit);
    if (entry.hits >= entry.limit) {
      // Retrying one rejected operation must not itself trigger a cooldown.
      const marker = digest('question-denied', denied.id, operationKey);
      if ((await tx.get<number>('budget', marker)) === null) {
        tx.put('budget', marker, 1, 'budget', denied.expires);
        tx.put('budget', denied.id, denied.hits + 1, 'budget', denied.expires);
      }
      return wait(rule, seconds);
    }
    counters.push(entry);
  }
  for (const counter of counters)
    tx.put('budget', counter.id, counter.hits + 1, 'budget', counter.expires);
  return null;
}
