import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { memoryDatabase } from './fixture.mjs';
const root = process.env.DOC_TEST_STAGE;
const { exportSnapshot, restoreSnapshot } = await import(
  `${root}/packages/ai-store/tools/chat-document-snapshot.mjs`
);
const { createStoreWithDatabase } = await import(
  `${root}/packages/ai-store/src/docstore-driver.ts`
);
const key = randomBytes(32);
const src = { environment: 'fixture-a', namespace: 'chat_stage' };
const dest = { environment: 'fixture-b', namespace: 'chat_restored' };
const policy = 'invalidate-visitor-credentials-and-reset-rate-limits';
const make = (b) => {
  const { db, engine, close } = memoryDatabase();
  db.config.envName = b.environment;
  const store = createStoreWithDatabase(b, db);
  return { db, store, engine, close };
};
const a = make(src);
const b = make(src);
const c = make(dest);
const d = make(src);
const e = make(src);
const archive = (target, binding = src) =>
  exportSnapshot({ db: target.db, binding, key, offline: true });
const t = () => createHash('sha256').update(randomUUID()).digest('hex');
const tokens = [];
const ids = [];
const msg = (x) => ({
  conversationId: ids[x],
  engineId: 'test',
  engineVersion: '1',
  content: `验收内容-Synthetic-🦊\n${x}`,
  idempotencyKey: `k${x}`,
  strictReplay: true,
});
const read = async (s, n) => ({
  state: await s.getConversation(ids[n]),
  events: await s.listEvents(ids[n], 0, 80),
  summary: await s.getConversationSnapshot(ids[n]),
  turn: await s.getChatTurn(ids[n], `k${n}`),
});
await a.store.verifyBinding(AbortSignal.timeout(5000));
const runs = [];
for (let i = 0; i < 17; i++) {
  tokens.push(t());
  ids.push(
    (
      await a.store.createConversationWithCredential(
        'en',
        tokens[i],
        new Date(Date.now() + 3600000),
      )
    ).id,
  );
  if (i === 16) {
    await a.store.transitionControl({
      conversationId: ids[i],
      from: 'ai',
      to: 'human',
      expectedVersion: 1,
    });
    continue;
  }
  const v = await a.store.appendVisitorMessage(msg(i));
  runs.push(v.run);
  if (i === 15) continue;
  const j = await a.store.claimNextOutbox(90);
  const claim = await a.store.claimRun(j.runId, j);
  const f = {
    conversationId: ids[i],
    runId: j.runId,
    expectedControlVersion: claim.controlVersion,
    claimEpoch: claim.claimEpoch,
  };
  if (i === 0) {
    await assert.rejects(archive(a), /in_flight_job/);
    await a.store.recordEngineHandle({
      conversationId: ids[0],
      runId: j.runId,
      operationId: v.run.operationId,
      engineRunId: 'synthetic-handle',
    });
    await a.store.addRunUsage(j.runId, { inputTokens: 100, outputTokens: 22, estimated: true });
  }
  assert.ok(
    await a.store.finishRunFenced({
      ...f,
      status: 'completed',
      needState: { audience: 'school' },
      events: [
        { type: 'token', payload: { text: 'A' } },
        { type: 'final', payload: { text: `Answer ${i}`, catalogCursor: { offset: i } } },
      ],
    }),
  );
  assert.ok(await a.store.completeOutbox(j.id, j.claimEpoch));
}
await a.store.reserveRateLimit({ bucketKey: 'synth', windowSeconds: 86400, limit: 3 });
const saved = await archive(a);
assert.ok(saved.count > 100);
assert.ok(!saved.snapshot.includes(Buffer.from('验收内容')));
const restore = (x, options = {}) =>
  restoreSnapshot({
    db: x.db,
    binding: src,
    source: src,
    key,
    snapshot: saved.snapshot,
    offline: true,
    ...options,
  });
const damaged = Buffer.from(saved.snapshot);
damaged[damaged.length - 1] ^= 1;
await assert.rejects(restore(b, { snapshot: damaged }), /authentication/);
await assert.rejects(restore(b, { key: randomBytes(32) }), /authentication/);
await assert.rejects(restore(b, { source: dest }), /archive_metadata/);
await assert.rejects(restore(b, { offline: false }), /offline_and/);
await assert.rejects(restore(c, { binding: dest }), /explicit_policy/);
await assert.rejects(restore(c, { binding: src }), /unverified_environment/);
assert.equal(b.engine.stats.docWrites + c.engine.stats.docWrites, 0);
const exact = await restore(b);
assert.equal(exact.sha256, saved.sha256);
assert.equal(exact.written, saved.count);
const repeat = await restore(b);
assert.equal(repeat.written, 0);
assert.equal((await archive(b)).sha256, saved.sha256);
const changed = await restore(c, { binding: dest, rebind: policy });
assert.equal(changed.invalidatedCredentials, 17);
assert.equal(changed.resetBudgets, 1);
for (const tgt of [b, c]) {
  assert.equal((await tgt.store.health()).database, 'live');
  for (let n = 0; n < 17; n++) {
    assert.deepEqual(await read(tgt.store, n), await read(a.store, n));
    assert.equal(await tgt.store.verifyCredential(ids[n], tokens[n]), tgt === b);
  }
  assert.equal((await tgt.store.getConversation(ids[16])).status, 'human');
  assert.equal((await tgt.store.getEngineHandle(runs[0].id)).engineRunId, 'synthetic-handle');
  assert.deepEqual(await tgt.store.getCatalogCursor(ids[14], 'k14'), { offset: 14 });
  assert.ok((await tgt.store.appendVisitorMessage(msg(0))).replayed);
  assert.equal(await tgt.store.rateLimitHits('synth', 86400), tgt === b ? 1 : 0);
  const job = await tgt.store.claimNextOutbox(90);
  assert.equal(job.runId, runs[15].id);
  assert.ok(await tgt.store.claimRun(job.runId, job));
  assert.equal(await tgt.store.claimNextOutbox(90), null);
  const ctx = await tgt.store.getRunExecutionContext(job.runId);
  assert.equal(ctx.turns.at(-1).text, msg(15).content);
}
await assert.rejects(restore(b), /destination_not_empty/);
let op = 0;
const interrupted = new Proxy(d.db, {
  get(o, k) {
    if (k !== 'runTransaction') return o[k];
    return (...args) => {
      if (++op === 4) throw Error('interrupted');
      return o[k](...args);
    };
  },
});
await assert.rejects(restore(d, { db: interrupted }), /interrupted/);
await assert.rejects(d.store.verifyBinding(AbortSignal.timeout(3000)), /binding_mismatch/);
await assert.rejects(restore(d), /destination_not_empty/);
// A valid archive for different data must never resume a partial import.
const other = await archive(e).catch(() => null);
assert.equal(other, null);
await e.store.verifyBinding(AbortSignal.timeout(3000));
const different = await archive(e);
await assert.rejects(
  restore(d, { resume: true, snapshot: different.snapshot }),
  /destination_not_empty/,
);
const resumed = await restore(d, { resume: true });
assert.equal(resumed.sha256, saved.sha256);
assert.ok(resumed.written < saved.count);
assert.equal((await d.store.health()).database, 'live');
await assert.rejects(restore(e, { resume: true }), /destination_not_empty/);
assert.equal(e.engine.rows(src.namespace).length, 1);
const base = a.engine.execute.bind(a.engine);
let scans = 0;
a.engine.execute = (name, p) => {
  const r = base(name, p);
  if (
    name === 'database.getDocument' &&
    !p.transactionId &&
    p.order &&
    JSON.parse(p.query ?? '{}')._id === undefined &&
    ++scans === 2
  ) {
    const first = JSON.parse(r.data.list[0]);
    first.updated++;
    r.data.list[0] = JSON.stringify(first);
  }
  return r;
};
await assert.rejects(archive(a), /source_changed/);
const summary = {
  mode: 'offline synthetic only',
  sdk: '@cloudbase/database 1.4.3, SQLite transport',
  conversations: 17,
  statuses: { completed: 15, pending: 1, human: 1 },
  documents: saved.count,
  ciphertextBytes: saved.snapshot.length,
  exact,
  repeat,
  changed,
  resumed,
  matchedConversations: 34,
  tests: [
    'pending job claim',
    'credential continuity or explicit invalidation',
    'SSE replay',
    'prior engine handle',
    'catalog cursor',
    'human control',
    'dedup',
    'rate counter',
    'interrupted restore locked',
    'resume',
    'bad key',
    'changed ciphertext',
    'unverified target',
    'wrong source',
    'active worker rejected',
    'changed source rejected',
    'foreign data rejected',
    'wrong archive resume rejected',
    'cross binding needs explicit reset',
  ],
};
for (const t of [a, b, c, d, e]) t.close();
console.log(JSON.stringify(summary));
writeFileSync(process.env.DOC_TEST_RECEIPT, `${JSON.stringify(summary, null, 2)}\n`);
