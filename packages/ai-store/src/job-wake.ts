import { createHmac, hkdfSync, randomUUID, timingSafeEqual } from 'node:crypto';

export type WakeProtocol = NonNullable<ReturnType<typeof createWakeProtocol>>;

// The same two processes already hold the runtime credential. Domain-separate
// this one-purpose key and bind it to the queue, never transmit either key.
export function createWakeProtocol(env: Readonly<Record<string, string | undefined>>) {
  if (
    env.AI_STORE_BACKEND !== 'docstore' ||
    env.AI_CHAT_START_MODE !== 'serve' ||
    !env.CLOUDBASE_APIKEY ||
    !env.AI_DOCSTORE_ENV ||
    !env.AI_DOCSTORE_NAMESPACE
  )
    return;
  const key = Buffer.from(
    hkdfSync(
      'sha256',
      env.CLOUDBASE_APIKEY,
      'channel/job-wake/v1',
      JSON.stringify([env.AI_DOCSTORE_ENV, env.AI_DOCSTORE_NAMESPACE]),
      32,
    ),
  );
  const mac = (text: string) => createHmac('sha256', key).update(text).digest('hex');
  const seen = new Map<string, number>();
  return {
    sign(action: 'job' | 'probe', now = Date.now()) {
      const text = [action, now, randomUUID()].join('.');
      return `${text}.${mac(text)}`;
    },
    receipt(hint: string) {
      return mac(`received.${hint}`);
    },
    accept(hint: string, now = Date.now()) {
      const match = /^(job|probe)\.(\d{13})\.([a-f0-9-]{36})\.([a-f0-9]{64})$/.exec(hint);
      if (!match || Math.abs(now - Number(match[2])) > 15000) return;
      const expected = mac(hint.slice(0, -65));
      if (!timingSafeEqual(Buffer.from(expected), Buffer.from(hint.slice(-64)))) return;
      // A retry after a missing receipt must be acknowledged again but need
      // not read the queue twice. Across replicas the store still owns claims.
      if (seen.has(hint)) return 'duplicate';
      for (const [id, expires] of seen) if (expires < now) seen.delete(id);
      if (seen.size >= 2048) return;
      seen.set(hint, Number(match[2]) + 15000);
      return match[1];
    },
  };
}
