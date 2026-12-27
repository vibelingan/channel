import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import test from 'node:test';
import { property } from '@vibelingan-channel/shared/acquisition';
import { acquisitionStore, report } from './acquisition.ts';
import { articleSdkFixture } from './article-sdk-fixture.test-helper.ts';
import { readGoogle, sync } from './gsc.ts';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const credentials = {
  type: 'service_account',
  client_email: 'test@example.org',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
};
const date = '2026-12-18';
const today = '2026-12-22';
const row = { keys: [date], position: 2, clicks: 2, impressions: 7 };

test('signed readonly assertion, exact property, finalized Web days and separate paired sample', async () => {
  const calls: string[] = [];
  const result = await readGoogle(credentials, today, 7, async (url, init) => {
    calls.push(String(url));
    assert.equal(init?.redirect, 'error');
    if (calls.length === 1) {
      const assertion = new URLSearchParams(String(init?.body)).get('assertion') ?? '';
      const [header = '', payload = '', signature = ''] = assertion.split('.');
      assert.ok(
        verify(
          'RSA-SHA256',
          Buffer.from(`${header}.${payload}`),
          publicKey,
          Buffer.from(signature, 'base64url'),
        ),
      );
      assert.equal(
        JSON.parse(Buffer.from(payload, 'base64url').toString()).scope,
        'https://www.googleapis.com/auth/webmasters.readonly',
      );
      return Response.json({ access_token: 'stub', token_type: 'Bearer' });
    }
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer stub');
    if (calls.length === 2)
      return Response.json({ siteUrl: property, permissionLevel: 'siteRestrictedUser' });
    const body = JSON.parse(String(init?.body));
    assert.equal(body.dataState, 'final');
    assert.equal(body.type, 'web');
    if (calls.length === 3) {
      assert.deepEqual(body.dimensions, ['date']);
      assert.equal(body.startDate, '2026-12-15');
      assert.equal(body.endDate, '2026-12-21');
      return Response.json({ responseAggregationType: 'byProperty', rows: [row] });
    }
    assert.deepEqual(body.dimensions, ['query', 'page']);
    assert.equal(body.startDate, date);
    assert.equal(body.endDate, date);
    return Response.json({
      responseAggregationType: 'byPage',
      rows: [{ ...row, keys: ['headset', `${property}shop/?email=ignore`] }],
    });
  });
  assert.equal(calls.length, 4);
  assert.equal(
    calls[1],
    'https://www.googleapis.com/webmasters/v3/sites/https%3A%2F%2Fsupplychainsai.com%2F',
  );
  assert.equal(result.days[0]?.pairs?.[0]?.page, '/shop/');
  assert.equal(result.days.length, 1);
});

test('access failure, wrong site, missing final dates, invalid or incomplete responses cannot publish', async () => {
  for (const bad of [403, 'other', 'empty', 'duplicate', 'pair']) {
    let calls = 0;
    let writes = 0;
    const fetcher: typeof fetch = async () => {
      calls++;
      if (calls === 1) return Response.json({ access_token: 'stub', token_type: 'Bearer' });
      if (bad === 403) return new Response('private', { status: 403 });
      if (calls === 2)
        return Response.json({
          siteUrl: bad === 'other' ? 'https://other.example/' : property,
          permissionLevel: 'siteFullUser',
        });
      if (calls === 3)
        return Response.json({
          responseAggregationType: 'byProperty',
          rows: bad === 'empty' ? [] : bad === 'duplicate' ? [row, row] : [row],
        });
      return Response.json({
        responseAggregationType: 'byPage',
        rows: [{ ...row, keys: ['query', 'https://other.example/'] }],
      });
    };
    await assert.rejects(sync(credentials, today, 7, async () => ++writes, fetcher));
    assert.equal(writes, 0);
    if (bad === 403) assert.equal(calls, 2);
  }
});

test('daily job through installed SDK replaces manual totals, omits undisclosed dates, and retains the last good snapshot on failure', async (t) => {
  const { db } = articleSdkFixture(t);
  const store = acquisitionStore(db);
  await store.save([{ date, clicks: 1, position: 1, impressions: 5 }], 'admin', today);
  let deny = false;
  const send: typeof fetch = async (url, init) => {
    if (String(url).endsWith('/token'))
      return Response.json({ access_token: 'sample', token_type: 'Bearer' });
    if (init?.method === 'GET')
      return Response.json({ siteUrl: property, permissionLevel: 'siteRestrictedUser' });
    const { aggregationType } = JSON.parse(String(init?.body));
    if (aggregationType === 'byProperty')
      return Response.json({ responseAggregationType: 'byProperty', rows: [row] });
    if (deny) return new Response('', { status: 429 });
    return Response.json({
      responseAggregationType: 'byPage',
      rows: [{ ...row, impressions: 50, keys: ['headsets', property] }],
    });
  };
  assert.equal((await sync(credentials, today, 7, store.save, send)).changed, 1);
  assert.equal((await sync(credentials, today, 7, store.save, send)).changed, 0);
  const data = await store.read();
  assert.equal(data[0]?.source, 'api');
  assert.equal(data[0]?.impressions, 7);
  assert.equal(data.length, 1);
  const view = report(data, date, 7);
  assert.equal(view.pairs[0]?.impressions, 50);
  assert.equal(view.current.impressions, null);
  deny = true;
  await assert.rejects(sync(credentials, today, 7, store.save, send), /HTTP 429/);
  assert.deepEqual(await store.read(), data);
});
