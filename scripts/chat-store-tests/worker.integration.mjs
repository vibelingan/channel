import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { handleOutboxItem, processOne, runWorkerPool } from '../../apps/ai-worker/src/worker.ts';
import { FakeEngine } from '../../packages/ai-engine/src/fake-engine.ts';
import { createStoreWithDatabase } from '../../packages/ai-store/src/docstore-driver.ts';
import { selectAiStore } from '../../packages/ai-store/src/index.ts';
import { memoryDatabase } from './fixture.mjs';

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
const env = {
  AI_STORE_BACKEND: 'docstore',
  AI_DOCSTORE_ENV: 'fixture-env',
  AI_DOCSTORE_NAMESPACE: 'fixture_chat',
};
const text = 'We provide USB-C headsets.';
const createEngine = () =>
  new FakeEngine({
    script: [text],
    citations: [{ sourceId: 'channelkb-g1-public-faq', title: 'Public FAQ' }],
  });
const visitor = (id, n, strictReplay = true) => ({
  conversationId: id,
  content: `Headsets for classroom number ${n}?`,
  idempotencyKey: `key-${n}`,
  engineId: 'fake',
  engineVersion: '0.1.0',
  strictReplay,
});
const conversation = (store) =>
  store.createConversationWithCredential(
    'en',
    createHash('sha256').update(randomUUID()).digest('hex'),
    new Date(Date.now() + 60000),
  );
const check = (title, run) =>
  test(title, { timeout: 15000 }, async () => {
    const fixture = await memoryDatabase();
    const stores = [];
    try {
      for (let i = 0; i < 2; i++) {
        const runtime = selectAiStore(env, (binding) =>
          createStoreWithDatabase(binding, fixture.db),
        );
        await runtime.ready();
        stores.push(runtime.store);
      }
      await run(...stores);
    } finally {
      await Promise.all(stores.map((s) => s.close()));
      await fixture.close();
    }
  });
const evidence = (x) => console.log('verified', JSON.stringify(x));
const race = async (p) => {
  let timer;
  try {
    return await Promise.race([
      p,
      new Promise((_, r) => {
        timer = setTimeout(() => r(Error('barrier timeout')), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};
check(
  'two clients retry an identical web message, same key with different content rejected, one answer',
  async (a, b) => {
    const { id } = await conversation(a);
    const request = visitor(id, 1);
    const results = await Promise.all([a, b, a, b].map((s) => s.appendVisitorMessage(request)));
    assert.equal(new Set(results.map((r) => r.messageId)).size, 1);
    assert.equal(results.filter((r) => r.run).length, 1);
    assert.equal(results.filter((r) => r.replayed).length, 3);
    await assert.rejects(
      () => b.appendVisitorMessage({ ...request, content: 'conflict' }),
      /replay_content_conflict/,
    );
    await assert.rejects(() => b.appendVisitorMessage(visitor(id, 2)), /conversation_busy/);
    const engine = createEngine();
    const statuses = await Promise.all([a, b, a, b].map((s) => processOne(s, engine, cfg)));
    assert.deepEqual(statuses.sort(), ['idle', 'idle', 'idle', 'processed']);
    const messages = await b.getConversationSnapshot(id);
    assert.deepEqual(
      messages.map((r) => r.role),
      ['visitor', 'assistant'],
    );
    assert.equal(messages.at(-1).content, text);
    const events = await b.listEvents(id);
    assert.deepEqual(
      events.map((e) => e.type),
      ['token', 'citation', 'final'],
    );
    assert.deepEqual(
      events.map((e) => e.sequence),
      [1, 2, 3],
    );
    const tail = await a.listEvents(id, 2);
    assert.deepEqual(
      tail.map((e) => e.type),
      ['final'],
    );
    assert.equal((await b.appendVisitorMessage(request)).replayed, true);
    assert.equal(await processOne(b, engine, cfg), 'idle');
    evidence({
      case: 'idempotency',
      attempts: 4,
      replay: 3,
      finals: 1,
      strictConflict: 'rejected',
      resumeFrom: 2,
    });
  },
);
check(
  'non-strict batch queues behind a single active question, runs serially without leaking future context',
  async (a, b) => {
    const { id } = await conversation(a);
    const first = await a.appendVisitorMessage(visitor(id, 1, false));
    const engine = createEngine();
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const create = engine.createRun.bind(engine);
    const seen = [];
    engine.createRun = async (request, signal) => {
      seen.push(request.turns.map((t) => t.text));
      if (seen.length === 1) {
        entered.resolve();
        await race(release.promise);
      }
      return create(request, signal);
    };
    const task = processOne(a, engine, cfg);
    try {
      await race(entered.promise);
      assert.equal((await b.appendVisitorMessage(visitor(id, 2, false))).run, null);
      assert.equal((await b.getConversation(id)).activeRunId, first.run.id);
      assert.equal(await processOne(b, engine, cfg), 'idle');
    } finally {
      release.resolve();
    }
    assert.equal(await task, 'processed');
    assert.ok((await b.getConversation(id)).activeRunId);
    assert.equal(await processOne(b, engine, cfg), 'processed');
    assert.equal(await processOne(a, engine, cfg), 'idle');
    assert.equal((await a.getConversation(id)).activeRunId, null);
    assert.equal(seen.length, 2);
    assert.equal(
      seen[0].some((x) => x.includes('number 2')),
      false,
    );
    assert.ok(seen[1].at(-1).includes('number 2'));
    const finals = (await a.listEvents(id)).filter((e) => e.type === 'final');
    assert.equal(new Set(finals.map((f) => f.runId)).size, 2);
    assert.equal(finals.length, 2);
    evidence({ case: 'same_conversation', overlap: 0, sequentialAnswers: 2 });
  },
);
check('a human takes over during the last write, after the worker’s last read', async (a, b) => {
  const { id, controlVersion } = await conversation(a);
  await a.appendVisitorMessage(visitor(id, 1));
  const engine = createEngine();
  const finish = a.finishRunFenced.bind(a);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let wrote;
  a.finishRunFenced = async (input) => {
    entered.resolve();
    await race(release.promise);
    wrote = await finish(input);
    return wrote;
  };
  const task = processOne(a, engine, cfg);
  try {
    await race(entered.promise);
    const row = await b.transitionControl({
      conversationId: id,
      expectedVersion: controlVersion,
      from: 'ai',
      to: 'human',
      assignedUserId: 'synthetic-agent',
    });
    assert.equal(row.status, 'human');
  } finally {
    release.resolve();
  }
  assert.equal(await task, 'processed');
  assert.equal(wrote, false);
  const events = await b.listEvents(id);
  assert.equal(events.filter((e) => ['token', 'citation', 'final'].includes(e.type)).length, 0);
  assert.equal(
    (await a.getConversationSnapshot(id)).filter((r) => r.role === 'assistant').length,
    0,
  );
  const stale = wrote;
  assert.equal(await processOne(b, engine, cfg), 'processed');
  const human = await a.getConversation(id);
  assert.equal(human.status, 'human');
  assert.equal(human.activeRunId, null);
  assert.deepEqual(
    (await a.listEvents(id)).map((x) => x.type),
    ['assistant.cancelled'],
  );
  await assert.rejects(() => a.appendVisitorMessage(visitor(id, 2)), /conversation_busy/);
  const restored = await b.transitionControl({
    conversationId: id,
    expectedVersion: human.controlVersion,
    from: 'human',
    to: 'ai',
  });
  assert.equal(restored.status, 'ai');
  const next = await a.appendVisitorMessage(visitor(id, 3));
  assert.ok(next.run);
  assert.equal(await processOne(b, engine, cfg), 'processed');
  const after = (await a.listEvents(id)).filter((e) => e.type === 'final');
  assert.deepEqual(
    after.map((e) => e.runId),
    [next.run.id],
  );
  evidence({ case: 'takeover', staleCommit: stale, visibleWhileHuman: 0, visibleAfterHandback: 1 });
});
check(
  'two worker pools claim 100 independent requests without duplicate generation',
  async (a, b) => {
    const engine = createEngine();
    const ids = [];
    for (let i = 0; i < 100; i++) {
      const { id } = await conversation(a);
      ids.push(id);
      await b.appendVisitorMessage(visitor(id, i));
    }
    const original = engine.createRun.bind(engine);
    const opened = Promise.withResolvers();
    const rows = [];
    const active = new Set();
    let peak = 0;
    let done = 0;
    const failures = [];
    engine.createRun = async (request, signal) => {
      const id = request.conversationRef;
      assert.ok(!active.has(id));
      active.add(id);
      rows.push(id);
      peak = Math.max(peak, active.size);
      if (peak === 4) opened.resolve();
      try {
        await race(opened.promise);
        await wait(4);
        return original(request, signal);
      } finally {
        active.delete(id);
      }
    };
    const deadline = Date.now() + 9500;
    const run = (store) =>
      runWorkerPool(
        {
          pollMs: 2,
          shouldStop: () => done >= ids.length || failures.length > 0 || Date.now() >= deadline,
          onError: (e) => failures.push(e),
          claim: () => store.claimNextOutbox(cfg.leaseSeconds),
          handle: async (item) => {
            assert.equal(await handleOutboxItem(store, engine, cfg, item), 'processed');
            done++;
          },
        },
        2,
      );
    await Promise.all([run(a), run(b)]);
    assert.deepEqual(failures, []);
    assert.equal(peak, 4);
    assert.equal(done, ids.length);
    assert.deepEqual([...rows].sort(), [...ids].sort());
    for (const id of ids) {
      const events = await b.listEvents(id);
      assert.deepEqual(
        events.map((e) => e.type),
        ['token', 'citation', 'final'],
      );
      assert.equal(events.at(-1).payload.text, text);
      assert.equal((await a.getConversation(id)).activeRunId, null);
    }
    assert.equal(await processOne(a, engine, cfg), 'idle');
    evidence({
      case: 'pools',
      instances: 2,
      slotsEach: 2,
      peak,
      generated: rows.length,
      finals: done,
    });
  },
);
check(
  'a paused owner cannot reclaim an active answer after its outbox lease expires',
  async (a, b) => {
    const { id } = await conversation(a);
    const initial = await a.appendVisitorMessage(visitor(id, 1));
    const engine = createEngine();
    const claimA = a.claimRun.bind(a);
    const ackA = a.completeOutbox.bind(a);
    const create = engine.createRun.bind(engine);
    const oldPaused = Promise.withResolvers();
    const wakeOld = Promise.withResolvers();
    const newPaused = Promise.withResolvers();
    const wakeNew = Promise.withResolvers();
    let oldResult;
    let staleAck;
    let calls = 0;
    let oldReceipt;
    a.claimRun = async (run, receipt) => {
      oldReceipt = receipt;
      oldPaused.resolve();
      await race(wakeOld.promise);
      oldResult = await claimA(run, receipt);
      return oldResult;
    };
    a.completeOutbox = async (...args) => {
      staleAck = await ackA(...args);
      return staleAck;
    };
    engine.createRun = async (...args) => {
      calls++;
      newPaused.resolve();
      await race(wakeNew.promise);
      return create(...args);
    };
    const previous = processOne(a, engine, { ...cfg, leaseSeconds: 1 });
    let current;
    try {
      await race(oldPaused.promise);
      await wait(1080);
      current = processOne(b, engine, cfg);
      await race(newPaused.promise);
      wakeOld.resolve();
      assert.equal(await previous, 'processed');
      assert.equal(oldResult, null);
      assert.equal(staleAck, false);
      assert.equal(oldReceipt.claimEpoch, 1);
      assert.ok(oldReceipt.id && oldReceipt.id !== initial.run.id);
      assert.equal((await a.getConversation(id)).activeRunId, initial.run.id);
    } finally {
      wakeOld.resolve();
      wakeNew.resolve();
      await Promise.allSettled([previous, current]);
    }
    assert.equal(await current, 'processed');
    assert.equal(calls, 1);
    assert.deepEqual(
      (await b.listEvents(id)).map((x) => x.type),
      ['token', 'citation', 'final'],
    );
    evidence({ case: 'lease', staleClaim: oldResult, staleAck, generations: calls, finals: 1 });
  },
);
check(
  'expired owner cannot steal work between a new owner claiming the job and starting the answer',
  async (a, b) => {
    const { id } = await conversation(a);
    const initial = await a.appendVisitorMessage(visitor(id, 9));
    const old = createEngine();
    const fresh = createEngine();
    const claimA = a.claimRun.bind(a);
    const claimB = b.claimRun.bind(b);
    const pausedA = Promise.withResolvers();
    const pausedB = Promise.withResolvers();
    const releaseA = Promise.withResolvers();
    const releaseB = Promise.withResolvers();
    let oldCalls = 0;
    let newCalls = 0;
    const createA = old.createRun.bind(old);
    const createB = fresh.createRun.bind(fresh);
    old.createRun = async (...args) => {
      oldCalls++;
      return createA(...args);
    };
    fresh.createRun = async (...args) => {
      newCalls++;
      return createB(...args);
    };
    a.claimRun = async (...args) => {
      pausedA.resolve();
      await race(releaseA.promise);
      return claimA(...args);
    };
    b.claimRun = async (...args) => {
      pausedB.resolve();
      await race(releaseB.promise);
      return claimB(...args);
    };
    // Use an intentionally tiny lease to reproduce a paused process without a long test.
    const x = processOne(a, old, { ...cfg, leaseSeconds: 0.04 });
    let y;
    try {
      await race(pausedA.promise);
      await wait(65);
      y = processOne(b, fresh, cfg);
      await race(pausedB.promise);
      releaseA.resolve();
      await x;
      assert.equal(oldCalls, 0, 'stale owner reached the model after the next lease was issued');
      assert.equal((await b.getConversation(id)).activeRunId, initial.run.id);
    } finally {
      releaseA.resolve();
      releaseB.resolve();
      await Promise.allSettled([x, y]);
    }
    assert.equal(await y, 'processed');
    assert.equal(newCalls, 1);
    assert.equal((await b.listEvents(id)).filter((e) => e.type === 'final').length, 1);
    evidence({ case: 'lease-before-start', oldCalls, newCalls });
  },
);
