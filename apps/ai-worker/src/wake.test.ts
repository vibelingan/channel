import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { FakeEngine } from '@vibelingan-channel/ai-engine/fake';
import { AiStore, createWakeProtocol } from '@vibelingan-channel/ai-store';
import { WorkerWake } from './wake.ts';
import { createWorkerHealthServer } from './worker.ts';

const env = {
  AI_STORE_BACKEND: 'docstore',
  AI_CHAT_START_MODE: 'serve',
  AI_DOCSTORE_ENV: 'fixture-env',
  AI_DOCSTORE_NAMESPACE: 'chat_fixture',
  CLOUDBASE_APIKEY: crypto.randomUUID(),
};

test('only fresh, signed private hints for this collection wake the pool once', async () => {
  const store = new AiStore('postgres://nobody:nothing@127.0.0.1:1/none', 1);
  const wake = new WorkerWake();
  const protocol = createWakeProtocol(env);
  assert.ok(protocol);
  let starts = 0;
  wake.notify = () => {
    starts++;
  };
  let ready = false;
  const server = createWorkerHealthServer(store, new FakeEngine(), {
    isStarted: () => ready,
    wake,
    protocol,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/internal/jobs/wake`;
    const send = (value: string) =>
      fetch(url, { method: 'POST', headers: { 'x-chat-wake': value } });
    const hint = protocol.sign('job');
    assert.equal((await send(hint)).status, 503);
    ready = true;
    for (const value of [
      '',
      'bad',
      hint.replace('job', 'probe'),
      protocol.sign('job', Date.now() - 60000),
      protocol.sign('job', Date.now() + 60000),
      ...[
        { AI_DOCSTORE_ENV: 'other' },
        { AI_DOCSTORE_NAMESPACE: 'other' },
        { CLOUDBASE_APIKEY: crypto.randomUUID() },
      ].map((x) => createWakeProtocol({ ...env, ...x })?.sign('job') ?? ''),
    ])
      assert.equal((await send(value)).status, 403);
    assert.equal(wake.connected(), false);
    assert.equal((await send(protocol.sign('probe'))).status, 204);
    assert.equal(wake.connected(), true);
    assert.equal(starts, 0);
    for (let i = 0; i < 2; i++) {
      const r = await send(hint);
      assert.equal(r.status, 204);
      assert.equal(r.headers.get('x-chat-received'), protocol.receipt(hint));
    }
    assert.equal(starts, 1);
    wake.recordClaim(false);
    wake.recordClaim(true);
    assert.deepEqual(wake.takeCounts(), { hints: 1, empty: 1, claimed: 1 });
    assert.deepEqual(wake.takeCounts(), { hints: 0, empty: 0, claimed: 0 });
    assert.equal(createWakeProtocol({ ...env, AI_CHAT_START_MODE: 'candidate' }), undefined);
    assert.equal(createWakeProtocol({ ...env, CLOUDBASE_APIKEY: '' }), undefined);
  } finally {
    server.close();
    await store.close();
  }
});
