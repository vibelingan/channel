import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { Database } from './docstore-dao.ts';
import { createStoreWithDatabase } from './docstore-driver.ts';
import { type QuestionAdmission, selectAiStore } from './runtime.ts';

const limits: QuestionAdmission['limits'] = {
  perConversationPerMinute: 6,
  perConversationPerDay: 60,
  perIpPerDay: 200,
  refusalsBeforeCooldown: 2,
  cooldownSeconds: 600,
};
const policy = { sourceKey: 'synthetic', limits };
const text = (conversationId: string) => ({
  conversationId,
  idempotencyKey: randomUUID(),
  content: 'Which headset?',
  engineId: 'test',
  engineVersion: '1',
  strictReplay: true,
});

// Two independent driver instances share only committed documents. Conflicting
// write sets repeat from a new snapshot, as in the CloudBase transaction SDK.
function fixture() {
  type Row = { kind: string; value: string };
  const data = new Map<string, Row>();
  let failOn = '';
  const txdb = {
    config: { envName: 'fixture-env' },
    collection: () => ({
      doc: (id: string) => ({ get: async () => ({ data: data.has(id) ? [data.get(id)] : [] }) }),
    }),
    async runTransaction<T>(callback: (tx: unknown) => Promise<T>, retries: number) {
      for (let attempt = 0; ; attempt++) {
        const seen = new Map(data);
        const staged = new Map<string, Row>();
        const value = await callback({
          collection: () => ({
            doc: (id: string) => ({
              get: async () => ({ data: seen.get(id) ?? null }),
              set: async (row: Row) => {
                if (failOn === row.kind) throw Error('injected_failure');
                staged.set(id, row);
                return seen.has(id) ? { updated: 1 } : { upserted: [{ _id: id }] };
              },
            }),
          }),
        });
        if ([...staged.keys()].some((k) => seen.get(k) !== data.get(k))) {
          if (attempt >= retries)
            throw Object.assign(Error('write_conflict'), { code: 'DATABASE_TRANSACTION_CONFLICT' });
          continue;
        }
        for (const [k, v] of staged) data.set(k, v);
        return value;
      }
    },
  };
  const connect = () =>
    selectAiStore(
      {
        AI_STORE_BACKEND: 'docstore',
        AI_CHAT_START_MODE: 'serve',
        NODE_ENV: 'production',
        AI_DOCSTORE_ENV: 'fixture-env',
        AI_DOCSTORE_NAMESPACE: 'test_chat',
      },
      (b) => createStoreWithDatabase(b, txdb as unknown as Database),
    ).store;
  const first = connect();
  const second = connect();
  assert.ok(first.appendVisitorMessageLimited && second.appendVisitorMessageLimited);
  const a = first.appendVisitorMessageLimited;
  const b = second.appendVisitorMessageLimited;
  let seq = 0;
  const create = async () =>
    (
      await first.createConversationWithCredential(
        'en',
        String(++seq).padStart(64, '0'),
        new Date(Date.now() + 60000),
      )
    ).id;
  return {
    a,
    b,
    create,
    first,
    count: (kind: string) => [...data.values()].filter((r) => r.kind === kind).length,
    fail: (kind: string) => {
      failOn = kind;
    },
  };
}

test('100 simultaneous replays through two runtimes charge one question and persist one job', async (t) => {
  t.mock.method(Date, 'now', () => 1700000010000);
  const { a, b, create, first, count } = fixture();
  const id = await create();
  const message = text(id);
  const results = await Promise.all(
    Array.from({ length: 100 }, (_, n) => (n % 2 ? a : b)(message, policy)),
  );
  assert.equal(results.filter((x) => 'wait' in x).length, 0);
  assert.equal(results.filter((x) => 'run' in x && x.run).length, 1);
  assert.equal(results.filter((x) => 'replayed' in x && x.replayed).length, 99);
  assert.equal(count('job'), 1);
  assert.equal(count('turn'), 1);
  await assert.rejects(a({ ...message, content: 'Changed' }, policy), /replay_content_conflict/);
  await assert.rejects(b(text(id), policy), /conversation_busy/);
  assert.equal(await first.rateLimitHits(`questions:${id}:minute`, 60), 1);
  assert.equal(await first.rateLimitHits(`questions:${id}:day`, 86400), 1);
  assert.equal(await first.rateLimitHits('questions:ip:synthetic:day', 86400), 1);
  assert.equal(await first.rateLimitHits(`question-refusals:${id}`, 600), 0);
});
test('one rejected key counts once, two distinct refusals start cooldown, no partial quota writes', async (t) => {
  let stamp = 1700000010000;
  t.mock.method(Date, 'now', () => stamp);
  const { a, b, create, first, count } = fixture();
  const id = await create();
  const message = text(id);
  await first.reserveRateLimit({
    bucketKey: 'questions:ip:synthetic:day',
    windowSeconds: 86400,
    limit: 1,
  });
  const capped = { ...policy, limits: { ...limits, perIpPerDay: 1 } };
  const rejected = await Promise.all(
    Array.from({ length: 12 }, (_, n) => (n % 2 ? a : b)(message, capped)),
  );
  assert.ok(rejected.every((x) => 'wait' in x && x.wait.rule === 'ip_day' && x.wait.seconds > 0));
  const refusals = `question-refusals:${id}`;
  assert.equal(await first.rateLimitHits(refusals, 600), 1);
  const next = await b(text(id), capped);
  assert.ok('wait' in next && next.wait.rule === 'ip_day');
  assert.equal(await first.rateLimitHits(refusals, 600), 2);
  const cooling = await a(text(id), policy);
  assert.ok('wait' in cooling && cooling.wait.rule === 'cooldown');
  assert.equal(await first.rateLimitHits(`questions:${id}:minute`, 60), 0);
  assert.equal(await first.rateLimitHits(`questions:${id}:day`, 86400), 0);
  assert.equal(count('turn'), 0);
  stamp += 600000;
  const accepted = await b(message, policy);
  assert.ok('run' in accepted && accepted.run);
});
test('failed turn commit rolls back question reservations, successful retry and replay stay single', async (t) => {
  t.mock.method(Date, 'now', () => 1700000010000);
  const { a, b, create, first, count, fail } = fixture();
  const id = await create();
  const message = text(id);
  fail('job');
  await assert.rejects(a(message, policy), /injected_failure/);
  assert.equal(count('budget'), 0);
  assert.equal(count('turn'), 0);
  fail('');
  assert.ok('messageId' in (await b(message, policy)));
  const blocked = { ...policy, limits: { ...limits, perIpPerDay: 1 } };
  const again = await a(message, blocked);
  assert.ok('replayed' in again && again.replayed);
  assert.equal(await first.rateLimitHits('questions:ip:synthetic:day', 86400), 1);
});
test('a simultaneous burst from one source respects the shared daily IP limit', async (t) => {
  t.mock.method(Date, 'now', () => 1700000010000);
  const { a, create, first, count } = fixture();
  const sessions = await Promise.all(Array.from({ length: 100 }, create));
  const cap = { ...policy, limits: { ...limits, perIpPerDay: 37 } };
  const responses = await Promise.all(sessions.map((id) => a(text(id), cap)));
  assert.equal(responses.filter((x) => 'run' in x && x.run).length, 37);
  assert.equal(responses.filter((x) => 'wait' in x && x.wait.rule === 'ip_day').length, 63);
  assert.equal(count('job'), 37);
  assert.equal(await first.rateLimitHits('questions:ip:synthetic:day', 86400), 37);
});
