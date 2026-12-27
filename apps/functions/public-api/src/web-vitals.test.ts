import assert from 'node:assert/strict';
import test from 'node:test';
import { handlePublicApiEvent } from './http-adapter.ts';

import type { WebVitalsSample } from '@vibelingan-channel/shared/web-vitals';
import { configureWebVitals } from './web-vitals.ts';
const origin = 'https://example.org';
const sample = {
  template: 'product',
  device: 'mobile',
  version: '5fb2287d',
  lcpMs: 1200,
  cls: 0,
  inpMs: null,
  interaction: 'none',
  consent: true,
};
const event = {
  path: '/api/web-vitals',
  httpMethod: 'POST',
  headers: { Origin: origin, 'Content-Type': 'application/json' },
  body: JSON.stringify(sample),
};

test('disabled even when the catalog allows CORS, never exposes a public report', async () => {
  assert.equal(
    (await handlePublicApiEvent(event, { corsAllowedOrigins: [origin] })).statusCode,
    404,
  );
  assert.equal(
    (
      await handlePublicApiEvent(
        { ...event, httpMethod: 'GET', path: '/api/web-vitals/report' },
        {},
      )
    ).statusCode,
    404,
  );
});

const env = {
  WEB_VITALS_ENABLED: '1',
  WEB_VITALS_ORIGIN: origin,
  WEB_VITALS_VERSIONS: sample.version,
  WEB_VITALS_RETENTION_READY: '1',
};
function config(save: (s: WebVitalsSample) => Promise<number>) {
  const webVitals = configureWebVitals(env, save);
  assert.ok(webVitals);
  return { webVitals };
}
test('explicit ready gates and a bounded, strictly anonymous versioned POST', async () => {
  const accepted: WebVitalsSample[] = [];
  const save = async (s: WebVitalsSample) => {
    accepted.push(s);
    return 0;
  };
  for (const key of Object.keys(env))
    assert.equal(configureWebVitals({ ...env, [key]: '' }, save), undefined);
  for (const bad of ['*', 'null', 'https://example.org/stage', 'http://example.org'])
    assert.equal(configureWebVitals({ ...env, WEB_VITALS_ORIGIN: bad }, save), undefined);
  const enabled = config(save);
  for (const override of [
    { consent: false },
    { consent: undefined },
    { userId: 'buyer' },
    { url: 'https://test/?secret=1' },
    { template: '/admin' },
    { device: 'iphone' },
    { version: 'abcddcba' },
    { lcpMs: -5 },
    { cls: 102 },
    { inpMs: 0 },
    { interaction: 'measured' },
    { lcpMs: null, cls: null },
  ])
    assert.equal(
      (
        await handlePublicApiEvent(
          { ...event, body: JSON.stringify({ ...sample, ...override }) },
          enabled,
        )
      ).statusCode,
      400,
    );
  for (const headers of [
    { Origin: 'https://bad.org' },
    { Origin: '' },
    { Authorization: 'token' },
    { Cookie: 'a=b' },
    { DNT: '1' },
    { 'Sec-GPC': '1' },
    { 'Sec-Fetch-Site': 'cross-site' },
  ]) {
    assert.equal(
      (await handlePublicApiEvent({ ...event, headers: { ...event.headers, ...headers } }, enabled))
        .statusCode,
      403,
    );
  }
  for (const [override, status] of [
    [{ httpMethod: 'GET' }, 405],
    [{ body: 'x'.repeat(513) }, 413],
    [{ body: '{' }, 400],
    [{ headers: { Origin: origin } }, 415],
    [{ path: `${event.path}?ref=1` }, 400],
  ] as const) {
    assert.equal(
      (await handlePublicApiEvent({ ...event, ...override }, enabled)).statusCode,
      status,
    );
  }
  assert.equal(accepted.length, 0);
  const ack = await handlePublicApiEvent(
    {
      ...event,
      path: '/web-vitals',
      isBase64Encoded: true,
      body: Buffer.from(event.body).toString('base64'),
    },
    enabled,
  );
  assert.equal(ack.statusCode, 204);
  assert.equal(ack.body, '');
  assert.deepEqual(accepted, [sample]);
});
test('no cache or error detail, durable and warm throttles bound writes', async () => {
  const unavailable = await handlePublicApiEvent(
    event,
    config(async () => {
      throw new Error('secret');
    }),
  );
  assert.equal(unavailable.statusCode, 503);
  assert.doesNotMatch(unavailable.body, /secret/);
  assert.equal(unavailable.headers['Cache-Control'], 'no-store');
  const limited = await handlePublicApiEvent(
    event,
    config(async () => 60),
  );
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.headers['Retry-After'], '60');
  assert.equal(limited.headers['Access-Control-Expose-Headers'], 'Retry-After');
  let calls = 0;
  const enabled = config(async () => {
    calls++;
    return 0;
  });
  const burst = await Promise.all(
    Array.from({ length: 70 }, () => handlePublicApiEvent(event, enabled)),
  );
  assert.equal(calls, 60);
  assert.equal(burst.filter((r) => r.statusCode === 429).length, 10);
});
