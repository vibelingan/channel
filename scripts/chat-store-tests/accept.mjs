import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { request as http } from 'node:http';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { memoryDatabase } from './fixture.mjs';
const dir = process.env.SCRATCH;
const { createStoreWithDatabase } = await import(`${dir}/packages/ai-store/src/docstore-driver.ts`);
const { selectAiStore } = await import(`${dir}/packages/ai-store/src/runtime.ts`);
const { createAiBffServer } = await import(`${dir}/apps/ai-bff/src/server.ts`);
const { processOne } = await import(`${dir}/apps/ai-worker/src/worker.ts`);
const { FakeEngine } = await import(`${dir}/packages/ai-engine/src/fake-engine.ts`);
const env = {
  AI_STORE_BACKEND: 'docstore',
  AI_DOCSTORE_ENV: 'fixture-env',
  AI_DOCSTORE_NAMESPACE: 'fixture_chat',
};
const secret = () => createHash('sha256').update(randomUUID()).digest('hex');
const fixture = async (t) => {
  const { db, engine, close } = memoryDatabase();
  t.after(close);
  const runtime = () => selectAiStore(env, (b) => createStoreWithDatabase(b, db));
  const one = runtime();
  const two = runtime();
  await one.ready();
  await two.ready();
  return { a: one.store, b: two.store, engine, db, runtime };
};
const make = (a, token = secret()) =>
  a.createConversationWithCredential('en', token, new Date(Date.now() + 60000));
const input = (c, key = randomUUID()) => ({
  conversationId: c.id,
  content: 'Classroom headsets?',
  idempotencyKey: key,
  strictReplay: true,
  engineId: 'fake',
  engineVersion: '1',
});
async function start(a) {
  const c = await make(a);
  const msg = input(c);
  const v = await a.appendVisitorMessage(msg);
  const job = await a.claimNextOutbox(90);
  assert.equal(job.runId, v.run.id);
  const claim = await a.claimRun(job.runId, job);
  assert.equal(claim.reclaimed, false);
  const fence = {
    conversationId: c.id,
    runId: job.runId,
    expectedControlVersion: claim.controlVersion,
    claimEpoch: claim.claimEpoch,
  };
  return { c, msg, v, job, claim, fence };
}
const finish = (f) => ({
  ...f,
  status: 'completed',
  events: [
    { type: 'token', payload: { text: 'Choice' } },
    { type: 'final', payload: { text: 'Choice', catalogCursor: { offset: 1 }, screened: true } },
  ],
  needState: { audience: 'school' },
});
test('100 simultaneous global reservations across two independent BFFs admit exactly 67, without races', async (t) => {
  const { a, b, engine } = await fixture(t);
  const res = await Promise.all(
    Array.from({ length: 100 }, (_, i) =>
      (i % 2 ? a : b).reserveRateLimit({ bucketKey: 'global', windowSeconds: 3600, limit: 67 }),
    ),
  );
  assert.equal(res.filter((x) => x.allowed).length, 67);
  assert.equal(await a.rateLimitHits('global', 3600), 67);
  assert.equal(await b.rateLimitHits('global', 60), 0);
  assert.equal(new Set(res.filter((x) => x.allowed).map((x) => x.remaining)).size, 67);
  t.diagnostic(`budget transactions including two readiness writes ${engine.stats.calls}`);
});
test('100 different conversations persist credentials and turns; 100 identical retries create exactly one new turn', async (t) => {
  const { a, b, engine } = await fixture(t);
  const issued = await Promise.all(
    Array.from({ length: 100 }, async (_, i) => {
      const store = i % 2 ? a : b;
      const hash = secret();
      const c = await make(store, hash);
      const v = await store.appendVisitorMessage(input(c, 'shared-key'));
      assert.equal(await a.verifyCredential(c.id, hash), true);
      assert.equal(await b.verifyCredential(randomUUID(), hash), false);
      return v.run.id;
    }),
  );
  assert.equal(new Set(issued).size, 100);
  const c = await make(a);
  const m = input(c);
  const replay = await Promise.all(
    Array.from({ length: 100 }, (_, i) => (i % 2 ? a : b).appendVisitorMessage(m)),
  );
  assert.equal(replay.filter((x) => x.run).length, 1);
  assert.equal(new Set(replay.map((x) => x.messageId)).size, 1);
  await assert.rejects(
    b.appendVisitorMessage({ ...m, content: 'changed' }),
    /replay_content_conflict/,
  );
  await assert.rejects(
    b.appendVisitorMessage({ ...m, catalogAction: { kind: 'lookup', ids: ['p1'] } }),
    /replay_content_conflict/,
  );
  await assert.rejects(b.appendVisitorMessage(input(c)), /conversation_busy/);
  const docs = engine.rows(env.AI_DOCSTORE_NAMESPACE);
  for (const kind of ['turn', 'audit', 'job', 'control', 'run'])
    assert.equal(docs.filter((x) => x.kind === kind).length, 101);
  t.diagnostic(JSON.stringify(engine.stats));
});
test('credential expiry, duplicate hash and account isolation', async (t) => {
  const { a, b } = await fixture(t);
  const token = secret();
  const c = await a.createConversationWithCredential('en', token, new Date(0));
  assert.equal(await b.verifyCredential(c.id, token), false);
  await assert.rejects(make(b, token), /credential_already_used/);
  assert.equal(await a.getChatTurn(c.id, randomUUID()), null);
});
test('2 replicas, takeover and final race, stale finish fenced, restart recovers the winning outcome', async (t) => {
  const { a, b, runtime } = await fixture(t);
  for (let i = 0; i < 8; i++) {
    const c = await make(a);
    const msg = input(c);
    await a.appendVisitorMessage(msg);
    let job;
    for (let z = 0; z < 10; z++) {
      job = await b.claimNextOutbox(60);
      if (job?.type === 'start_run') break;
      if (job) await b.completeOutbox(job.id, job.claimEpoch);
    }
    const claim = await b.claimRun(job.runId, job);
    const f = {
      conversationId: c.id,
      runId: job.runId,
      expectedControlVersion: claim.controlVersion,
      claimEpoch: claim.claimEpoch,
    };
    const hand = () =>
      a.transitionControl({ conversationId: c.id, from: 'ai', to: 'human', expectedVersion: 1 });
    const publish = () => b.finishRunFenced(finish(f));
    let handoff;
    let success;
    if (i === 0) {
      handoff = await hand();
      success = await publish();
    } else if (i === 1) {
      success = await publish();
      handoff = await hand();
    } else [handoff, success] = await Promise.all([hand(), publish()]);
    assert.ok(handoff);
    assert.equal(await a.finishRunFenced(finish(f)), false);
    assert.equal(
      await b.appendEventFenced({ ...f, type: 'token', payload: { text: 'stale' } }),
      null,
    );
    const restarted = runtime();
    await restarted.ready();
    if (!success)
      assert.equal(
        await restarted.store.terminalizeRun({ runId: f.runId, reason: 'cancel_requested' }),
        true,
      );
    const events = await restarted.store.listEvents(c.id);
    assert.deepEqual(
      events.map((x) => x.type),
      success ? ['token', 'final'] : ['assistant.cancelled'],
    );
    assert.equal((await restarted.store.getConversation(c.id)).status, 'human');
    assert.equal((await restarted.store.getConversation(c.id)).activeRunId, null);
    await a.completeOutbox(job.id, job.claimEpoch);
  }
});
test('dead letter and terminal event roll back together on a write failure, recovery completes exactly once', async (t) => {
  const { a, b, engine } = await fixture(t);
  const { c, job, msg } = await start(a);
  const args = {
    id: job.id,
    claimEpoch: job.claimEpoch,
    runId: job.runId,
    type: job.type,
    maxAttempts: 1,
    delaySeconds: 0,
    category: 'transient',
  };
  const execute = engine.execute.bind(engine);
  let writes = 0;
  engine.execute = (name, p) =>
    name === 'database.modifyDocument' && ++writes === 2
      ? { code: 'FAIL_SYNTHETIC' }
      : execute(name, p);
  await assert.rejects(a.failOutboxAttempt(args), /document_request_failed/);
  engine.execute = execute;
  assert.equal((await b.getChatTurn(c.id, msg.idempotencyKey)).status, 'running');
  assert.deepEqual(await b.listEvents(c.id), []);
  assert.equal(await a.failOutboxAttempt(args), 'dead_letter');
  assert.equal(await b.failOutboxAttempt(args), 'stale');
  assert.deepEqual(
    (await a.listEvents(c.id)).map((x) => x.type),
    ['run.failed'],
  );
  assert.equal((await a.getConversation(c.id)).activeRunId, null);
});
test('duplicate workers, lease expiration, stale worker cannot start, stale result cannot publish', async (t) => {
  const { a, b } = await fixture(t);
  const c = await make(a);
  const ack = await a.appendVisitorMessage(input(c));
  const id = ack.run.id;
  const first = await a.claimNextOutbox(0.05);
  await delay(65);
  const rivals = await Promise.all(
    Array.from({ length: 8 }, (_, i) => (i % 2 ? a : b).claimNextOutbox(60)),
  );
  assert.equal(rivals.filter(Boolean).length, 1);
  const live = rivals.find(Boolean);
  assert.equal(await a.claimRun(id, first), null);
  assert.equal(await a.completeOutbox(first.id, first.claimEpoch), false);
  const active = await b.claimRun(id, live);
  assert.equal(active.reclaimed, false);
  assert.equal(await a.terminalizeRun({ runId: id, reason: 'cancel_requested' }), false);
  assert.equal(
    await a.finishRunFenced(
      finish({ conversationId: c.id, runId: id, expectedControlVersion: 1, claimEpoch: 100 }),
    ),
    false,
  );
});
test('finish, queued v1, cursor, carry-over, engine handle, budget and terminal event validation', async (t) => {
  const { a, b } = await fixture(t);
  const { c, msg, job, v, fence } = await start(a);
  await a.recordEngineHandle({
    conversationId: c.id,
    runId: job.runId,
    operationId: v.run.operationId,
    engineRunId: 'engine-safe',
  });
  assert.equal((await b.getEngineHandle(job.runId)).engineRunId, 'engine-safe');
  await a.addRunUsage(job.runId, { inputTokens: 10, outputTokens: 2, estimated: true });
  assert.deepEqual((await b.getRunExecutionContext(job.runId)).usage, {
    inputTokens: 10,
    outputTokens: 2,
    estimatedCalls: 1,
    calls: 1,
  });
  const second = { ...input(c), strictReplay: false };
  assert.equal((await a.appendVisitorMessage(second)).run, null);
  await assert.rejects(
    a.finishRunFenced({ ...finish(fence), events: [] }),
    /terminal_event_set_empty/,
  );
  await assert.rejects(
    a.appendEventFenced({
      ...fence,
      type: 'tool.progress',
      payload: { action: 'knowledge_search', private: 'hidden' },
    }),
    /invalid_chat_event/,
  );
  assert.ok(await a.finishRunFenced(finish(fence)));
  assert.equal(await a.completeOutbox(job.id, job.claimEpoch), true);
  assert.equal(await a.idleAnswerStreak(c.id, 4), 1);
  assert.deepEqual(await a.getCatalogCursor(c.id, msg.idempotencyKey), { offset: 1 });
  assert.deepEqual(
    (await b.listEvents(c.id, 1, 1)).map((x) => x.type),
    ['final'],
  );
  const next = await b.claimNextOutbox(60);
  assert.ok(await b.claimRun(next.runId, next));
  const ctx = await a.getRunExecutionContext(next.runId);
  assert.equal(ctx.visitorTurn, 2);
  assert.equal(ctx.turns.length, 3);
  assert.equal(ctx.turns[1].screened, true);
  assert.deepEqual(ctx.needState, { audience: 'school' });
});
test('invalid data, scope, missing collection and absent driver fail closed', async (t) => {
  const { a, b, db, engine, runtime } = await fixture(t);
  const { fence, c } = await start(a);
  await assert.rejects(
    a.finishRunFenced({
      ...finish(fence),
      events: [{ type: 'final', payload: { text: 'hello', tooLarge: 'x'.repeat(270000) } }],
    }),
    /document_bounds/,
  );
  assert.deepEqual(await b.listEvents(c.id), []);
  assert.throws(() => selectAiStore(env), /docstore_driver_not_installed/);
  assert.throws(
    () =>
      createStoreWithDatabase(
        { environment: 'wrong', namespace: 'fixture_chat' },
        { ...db, config: { envName: 'other' } },
      ),
    /environment_mismatch/,
  );
  const execute = engine.execute.bind(engine);
  engine.execute = (name, p) =>
    name === 'database.getDocument' ? { code: 'AUTH_DENIED' } : execute(name, p);
  await assert.rejects(runtime().ready(), /docstore_not_ready/);
});
test('real BFF v2 + worker through separate stores, idle, 100 simultaneous admissions, duplicate replay, scoped SSE and cancellation', async (t) => {
  const { a, b } = await fixture(t);
  const server = createAiBffServer(a, {
    allowedOrigins: new Set(),
    credentialTtlSeconds: 600,
    engineId: 'fake',
    engineVersion: '1',
    questionLimits: {
      perConversationPerMinute: 6,
      perConversationPerDay: 60,
      perIpPerDay: 200,
      refusalsBeforeCooldown: 2,
      cooldownSeconds: 600,
    },
    globalRequestsPerMinute: 10000,
    ipRequestsPerMinute: 10000,
    ipHashSecret: randomUUID(),
    trustProxy: false,
    ssePollMs: 5,
    sseHeartbeatMs: 12,
    sseMaxDurationMs: 200,
  });
  const socketPath = `${process.cwd()}/bff${process.pid}.sock`;
  await new Promise((accept, reject) => server.listen(socketPath, accept).once('error', reject));
  const call = (path, cred, payload) =>
    new Promise((resolve, reject) => {
      const req = http(
        {
          socketPath,
          path: `/api/ai/v2/${path}`,
          method: payload ? 'POST' : 'GET',
          headers: {
            'Content-Type': 'application/json',
            ...(cred ? { Authorization: `Bearer ${cred}` } : {}),
          },
        },
        (r) => {
          let text = '';
          r.setEncoding('utf8');
          r.on('data', (d) => {
            text += d;
          });
          r.on('error', reject);
          r.on('end', () => resolve({ status: r.statusCode, text, json: () => JSON.parse(text) }));
        },
      );
      req.on('error', reject);
      req.end(payload ? JSON.stringify(payload) : undefined);
    });
  try {
    assert.equal((await call('readyz')).status, 200);
    const users = await Promise.all(
      Array.from({ length: 100 }, () => call('conversations', null, {})),
    );
    assert.ok(users.every((x) => x.status === 201));
    const { conversationId: id, credential } = users[0].json();
    const route = `conversations/${id}/`;
    const send = (key, msg = 'Headsets for classrooms?') =>
      call(`${route}messages`, credential, { idempotencyKey: key, message: msg });
    const key = randomUUID();
    // Concurrent re-delivery must not lock the visitor out of their next question.
    const burst = await Promise.all(Array.from({ length: 12 }, () => send(key)));
    assert.equal(burst.filter((reply) => reply.status === 202).length, 1);
    assert.equal(burst.filter((reply) => reply.status === 200).length, 11);
    assert.equal(new Set(burst.map((reply) => reply.json().messageId)).size, 1);
    assert.equal(await b.rateLimitHits(`questions:${id}:day`, 86400), 1);
    assert.equal(await b.rateLimitHits(`question-refusals:${id}`, 600), 0);
    assert.equal((await send(key)).status, 200);
    assert.equal((await send(key, 'Other')).status, 409);
    assert.equal((await send(randomUUID())).status, 409);
    assert.equal((await call(`${route}turns/${key}`, users[1].json().credential)).status, 401);
    const waiting = await call(`${route}events?turn=${key}`, credential);
    assert.ok(waiting.text.endsWith(': channel-v2-window-end\n\n'));
    const text = 'We provide USB-C headsets.';
    const engine = new FakeEngine({
      script: [text],
      citations: [{ sourceId: 'channelkb-g1-public-faq', title: 'Public FAQ' }],
    });
    const cfg = {
      pollMs: 5,
      leaseSeconds: 30,
      maxAttempts: 2,
      profileId: 'channel-public-v1',
      maxDeliveredOutputUnits: 100,
      maxStreamDurationMs: 7000,
      maxToolCalls: 0,
      approvedSourcePrefix: 'channelkb',
      citationSiteOrigin: 'https://site.example',
    };
    assert.equal(await processOne(b, engine, cfg), 'processed');
    assert.equal((await call(`${route}turns/${key}`, credential)).json().status, 'completed');
    const stream = await call(`${route}events?turn=${key}`, credential);
    assert.equal(stream.status, 200);
    assert.ok(stream.text.includes(text));
    assert.ok(!stream.text.includes(': channel-v2-window-end'));
    assert.ok(!stream.text.includes('catalogCursor'));
    const turn = (await send(randomUUID())).json();
    const cancel = () =>
      call(`${route}turns/${turn.operationKey}/cancel`, credential, {
        runId: turn.runId,
        controlVersion: turn.controlVersion,
      });
    assert.equal((await cancel()).status, 202);
    assert.equal((await cancel()).status, 202);
    assert.equal(await processOne(b, engine, cfg), 'processed');
    assert.equal(await processOne(b, engine, cfg), 'processed');
    assert.equal(
      (await call(`${route}turns/${turn.operationKey}`, credential)).json().status,
      'cancelled',
    );
    assert.equal(await processOne(b, engine, cfg), 'idle');
  } finally {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
});
test('retry one failed standalone read only; unknown commit outcome is never automatically repeated', async (t) => {
  const { a, engine } = await fixture(t);
  const c = await make(a);
  const m = input(c);
  const execute = engine.execute.bind(engine);
  const timeout = () => Object.assign(new Error('test timeout'), { code: 'ETIMEDOUT' });
  let reads = 0;
  let commits = 0;
  engine.execute = (name, p) => {
    if (name === 'database.getDocument' && !p.transactionId && ++reads === 1) throw timeout();
    if (name === 'database.commitTransaction' && ++commits === 1) {
      execute(name, p);
      throw timeout();
    }
    return execute(name, p);
  };
  assert.equal((await a.getConversation(c.id)).id, c.id);
  assert.equal(reads, 2);
  await assert.rejects(a.appendVisitorMessage(m), /test timeout/);
  assert.equal(commits, 1);
  engine.execute = execute;
  assert.equal((await a.appendVisitorMessage(m)).replayed, true);
  assert.equal(
    engine.rows(env.AI_DOCSTORE_NAMESPACE).filter((row) => row.kind === 'job').length,
    1,
  );
});
test('an expired local transaction budget restarts once before any commit', async (t) => {
  const { a, engine } = await fixture(t);
  const c = await make(a);
  const now = performance.now.bind(performance);
  let offset = 0;
  let attempts = 0;
  let commits = 0;
  let aborts = 0;
  const execute = engine.execute.bind(engine);
  Object.defineProperty(performance, 'now', { configurable: true, value: () => now() + offset });
  engine.execute = (name, p) => {
    if (name === 'database.startTransaction') attempts++;
    if (name === 'database.commitTransaction') commits++;
    if (name === 'database.abortTransaction') aborts++;
    if (name === 'database.getDocument' && attempts === 1) offset = 9300;
    return execute(name, p);
  };
  try {
    const result = await a.appendVisitorMessage(input(c));
    assert.ok(result.run);
    assert.equal(attempts, 2);
    assert.equal(commits, 1);
    assert.equal(aborts, 1);
  } finally {
    Reflect.deleteProperty(performance, 'now');
    engine.execute = execute;
  }
});
