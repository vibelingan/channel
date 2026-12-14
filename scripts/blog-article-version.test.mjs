import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ARTICLE_VERSION_HEADER,
  blogArticleVersionDecision,
  checkBlogArticleVersion,
} from './blog/article-version.mjs';

const siteOrigin = 'https://site.example';
const url = 'https://site.example/blog/';
const reply = (status, version) => ({
  status,
  headers: new Headers(version === undefined ? {} : { [ARTICLE_VERSION_HEADER]: version }),
});
function server(...replies) {
  const calls = [];
  return {
    calls,
    request: async (method, target, options) => {
      calls.push({ method, target, options });
      const next = replies[Math.min(calls.length - 1, replies.length - 1)];
      if (next instanceof Error) throw next;
      return next;
    },
  };
}
const check = (fake, required = 2) =>
  checkBlogArticleVersion({ siteOrigin, required, request: fake.request, pause: async () => {} });

test('a live Blog service without the header reads version 1 and stops a version 2 deploy', async () => {
  const fake = server(reply(200));
  const result = await check(fake);
  assert.equal(result.ok, false);
  assert.equal(result.live, 1);
  assert.match(result.message, /reads article content version 1; this commit writes version 2/);
  assert.match(
    result.message,
    /seo-blog-server-apis, seo-blog-server-stage, seo-blog-server-switch/,
  );
  assert.deepEqual(
    fake.calls.map(({ method, target, options }) => [method, target, options.redirect]),
    [['GET', url, 'manual']],
  );
});

test('a lower reported version stops the deploy without retrying', async () => {
  const fake = server(reply(200, '2'));
  const result = await check(fake, 3);
  assert.equal(result.ok, false);
  assert.match(result.message, /reads article content version 2; this commit writes version 3/);
  assert.equal(fake.calls.length, 1);
});

test('an equal or higher reported version lets the deploy continue', async () => {
  assert.deepEqual(await check(server(reply(200, '2'))), {
    ok: true,
    live: 2,
    message: 'The live Blog page service reads article content version 2; this commit needs 2.',
  });
  assert.equal((await check(server(reply(200, '3')))).ok, true);
});

test('a non-200 answer is retried a bounded number of times and never passes', async () => {
  const fake = server(reply(503, '9'));
  const result = await check(fake);
  assert.equal(result.ok, false);
  assert.equal(fake.calls.length, 3);
  assert.match(result.message, /answered 503, not 200/);
  assert.match(result.message, /Gave up after 3 attempts; nothing was deployed/);
  const redirect = server(reply(308, '2'));
  assert.equal((await check(redirect)).ok, false);
});

test('an unreachable site is retried, then fails the step', async () => {
  const fake = server(new Error('connect ECONNREFUSED'));
  const result = await check(fake);
  assert.equal(result.ok, false);
  assert.equal(fake.calls.length, 3);
  assert.match(result.message, /could not be read \(connect ECONNREFUSED\)/);
});

test('a request that completes on a later attempt is decided by that answer', async () => {
  const fake = server(new Error('reset'), reply(502), reply(200, '2'));
  assert.equal((await check(fake)).ok, true);
  assert.equal(fake.calls.length, 3);
});

test('a malformed header or target is refused instead of guessed', async () => {
  for (const header of ['', '0', '2.0', ' 2', 'two'])
    assert.equal(
      blogArticleVersionDecision({ url, status: 200, header, required: 2 }).ok,
      false,
      header,
    );
  for (const origin of ['http://site.example', 'https://site.example/blog/', ''])
    await assert.rejects(
      checkBlogArticleVersion({ siteOrigin: origin, required: 2, request: server().request }),
    );
  assert.throws(() => blogArticleVersionDecision({ url, status: 200, header: '2', required: 0 }));
});
