import assert from 'node:assert/strict';
import test from 'node:test';
import { checkCors, createChatGuard, matchesFinal } from './release-guard.mjs';

const origin = 'https://example.test';
for (const legacy of [true, false]) {
  const root = '/api/ai/conversations';
  const v2 = '/api/ai/v2/conversations';
  const base = legacy ? root : v2;
  const target = `${base}/ec42a43c-6887-4ef4-88c6-c66bb9033d11`;
  const other = target.replace('d11', 'd12');
  test(`probes stay within one ${base} turn`, () => {
    const guard = createChatGuard(origin, legacy, 'probe');
    const post = (path, message = 'probe') =>
      guard('POST', new URL(path, origin), target.split('/').at(-1), { message });
    assert.ok(guard('POST', new URL(base, origin)));
    const read = (path) => guard('GET', new URL(path, origin));
    assert.ok(post(`https://elsewhere.test${base}`));
    assert.ok(post(legacy ? v2 : root));
    assert.ok(post(`${target}/messages`));
    assert.ok(post(`${base}?redirect=true`));
    assert.equal(post(base), undefined);
    assert.ok(post(base));
    assert.ok(post(`${target}/inquiries`));
    assert.ok(post(`${other}/messages`));
    assert.ok(post(`${target}/messages/extra`));
    assert.ok(read(`${target}/events`));
    assert.ok(post(`${target}/messages`, 'different'));
    assert.equal(post(`${target}/messages`), undefined);
    assert.ok(post(`${target}/messages`));
    assert.ok(post(`${other}/messages`));
    assert.ok(read(`${other}/events`));
    assert.equal(read(`${target}/events`), undefined);
    assert.equal(read(`${target}/events`), undefined);
    assert.ok(guard('DELETE', new URL(target, origin)));
  });
}
test('a partial, stale or missing final answer cannot pass', () => {
  assert.equal(matchesFinal('partial', undefined), false);
  assert.equal(matchesFinal('partial', 'partial and complete'), false);
  assert.equal(matchesFinal('old', 'new'), false);
  assert.equal(matchesFinal('', ' '), false);
  assert.equal(matchesFinal('answer\n here', 'answer here'), true);
});

test('preflight must cover the actual site and both authorized headers', async () => {
  const headers = {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'Authorization, Content-Type, Last-Event-ID',
  };
  const client = {
    async fetch(url, opts) {
      assert.equal(opts.method, 'OPTIONS');
      assert.equal(opts.maxRedirects, 0);
      return { ok: () => true, headers: () => headers };
    },
  };
  const run = () => checkCors(client, origin, 'https://api.example.test', true);
  await run();
  headers['access-control-allow-headers'] = 'Authorization, Content-Type';
  await assert.rejects(run, /GET.*events/);
  headers['access-control-allow-origin'] = 'https://wrong.example.test';
  await assert.rejects(run, /POST/);
});
