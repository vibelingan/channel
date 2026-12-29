import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createWakeProtocol } from '@vibelingan-channel/ai-store';
import { workerLink } from './worker-wake.ts';

test('a missing receipt retries the same hint once, never follows redirects or sends visitor data', async () => {
  const stop = new AbortController();
  const protocol = createWakeProtocol({
    AI_STORE_BACKEND: 'docstore',
    AI_CHAT_START_MODE: 'serve',
    AI_DOCSTORE_ENV: 'local-test',
    AI_DOCSTORE_NAMESPACE: 'chat_fixture',
    CLOUDBASE_APIKEY: crypto.randomUUID(),
  });
  assert.ok(protocol);
  const seen: string[] = [];
  const paths: string[] = [];
  const server = createServer((request, response) => {
    const hint = String(request.headers['x-chat-wake']);
    seen.push(hint);
    paths.push(String(request.url));
    if (seen.length === 1) request.socket.destroy();
    else if (seen.length === 2)
      response.writeHead(204, { 'x-chat-received': protocol.receipt(hint) }).end();
    else response.writeHead(307, { location: '/other' }).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const link = workerLink(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      protocol,
      stop.signal,
    );
    assert.equal(await link.notify(), true);
    assert.equal(seen[0], seen[1]);
    assert.equal(await link.notify(), false);
    assert.equal(seen.length, 4);
    assert.equal(seen[2], seen[3]);
    assert.notEqual(seen[1], seen[2]);
    assert.ok(seen.every((h) => /^job\.\d{13}\.[a-f0-9-]{36}\.[a-f0-9]{64}$/.test(h)));
    assert.deepEqual([...new Set(paths)], ['/internal/jobs/wake']);
  } finally {
    stop.abort();
    server.close();
  }
});
