import assert from 'node:assert/strict';
import test from 'node:test';
import { parseDates, shiftDate } from '@vibelingan-channel/shared/acquisition';
import { acquisitionStore, countInquiries, mergeDays, report } from './acquisition.ts';
import { articleSdkFixture } from './article-sdk-fixture.test-helper.ts';

const today = '2026-12-25';
const date = '2026-12-21';
const row = { date, clicks: 1, impressions: 10, position: 3 };
const pair = { query: 'oem', page: '/oem', clicks: 0, impressions: 5, position: 12 };
const days = Array.from({ length: 14 }, (_, i) => ({ ...row, date: shiftDate(date, i - 13) }));

test('Dates.csv accepts the Chinese chart, quoted numbers and zero, rejects gaps and invalid metrics', () => {
  const header = '日期,点击次数,展示次数,排名\n';
  assert.equal(
    parseDates(`\ufeff${header}2026-12-20,0,0,—\r\n2026-12-21,1,"1,200",3`)[1]?.impressions,
    1200,
  );
  for (const bad of [
    '2026-02-30,1,2,3',
    '2026-12-21,3,2,1',
    '2026-12-21,1,2,0',
    '2026-12-21,0,0,0\n2026-12-19,0,0,0',
    '2026-12-21,1,2,3\n2026-12-21,1,2,3',
  ])
    assert.throws(() => parseDates(header + bad));
});
test('fixed periods use property totals, compare weighted positions, missing days stay missing', () => {
  const snapshot = mergeDays([], days, 'manual', today).days;
  const api = mergeDays(
    snapshot,
    [{ ...row, clicks: 2, impressions: 20, position: 7, pairs: [pair] }],
    'api',
    today,
  );
  const result = report(api.days, date, 7);
  assert.equal(result.current.impressions, 80);
  assert.equal(result.current.position, 4);
  assert.equal(result.current.ctr, 10);
  assert.equal(result.previous.impressions, 70);
  assert.equal(result.pairs[0]?.group, 'improve_rank');
  assert.equal(result.pairDays, 1);
  assert.equal(report(api.days.slice(1), date, 7).previous.impressions, null);
  assert.equal(mergeDays(api.days, days, 'manual', today).changed, 0);
  assert.throws(() => mergeDays([], [{ ...row, date: today }], 'manual', today));
});
test('real SDK contract with offline transport: replay, priority, revoked import and write acknowledgement', async (t) => {
  const fixture = articleSdkFixture(t);
  const store = acquisitionStore(fixture.db);
  assert.equal(await store.save(days, 'admin', today), 14);
  assert.equal(await store.save(days, 'admin', today), 0);
  assert.equal((await store.read()).length, 14);
  fixture.put('users', 'admin', { role: 'contributor' });
  await assert.rejects(store.save(days, 'admin', today));
  fixture.control.zeroNextWrite = true;
  await assert.rejects(store.save([{ ...row, pairs: [pair] }], null, today));
  assert.equal((await store.read()).at(-1)?.source, 'manual');
});
test('one count per saved record, Pacific dates, no contacts returned, foreign and malformed records excluded', () => {
  const oem = {
    _id: 'one',
    createdAt: '2026-12-22T07:59:00.000Z',
    company: 'AA',
    contact: 'A',
    email: 'a@example.org',
    status: 'new',
  };
  const assistant = {
    ...oem,
    _id: 'two',
    assistantSubmission: { consentVersion: 'inquiry-contact-v1' },
  };
  const product = {
    _id: 'p',
    createdAt: oem.createdAt,
    status: 'in_progress',
    fields: { intent: 'variant_quote', contactName: 'A', email: oem.email, company: 'AA' },
    target: { intent: 'variant_quote', productId: 'aa' },
  };
  const counts = countInquiries(
    {
      oem: [
        oem,
        oem,
        assistant,
        { ...oem, _id: 'bad', email: '' },
        { ...oem, _id: 'foreign', client_id: 'elsewhere' },
        { ...oem, _id: 'next', createdAt: '2026-12-22T08:00:00.000Z' },
      ],
      products: [product, product],
    },
    date,
    date,
  );
  assert.equal(counts.total, 3);
  assert.equal(counts.assistant, 1);
  assert.equal(counts.quote, 1);
  assert.doesNotMatch(JSON.stringify(counts), /example|email|contact|foreign/);
});

test('SDK reads projected fields using unique cursors and checks installation ownership before reporting', async (t) => {
  const fixture = articleSdkFixture(t);
  const store = acquisitionStore(fixture.db);
  const scope = {
    client_id: 'channel',
    business_line: 'web',
    source_installation_id: 'website',
    cloud_env_id: 'dev',
    environment: 'test' as const,
    cutover_at: 0,
  };
  const data = {
    ...scope,
    status: 'new',
    contact: 'Buyer',
    company: 'Company',
    email: 'a@example.org',
    createdAt: '2026-12-21T12:00:00.000Z',
    drawing: 'private-file',
  };
  for (let i = 0; i < 102; i++) fixture.put('oemProjects', String(i).padStart(3, '0'), data);
  fixture.put('oemProjects', '102', { ...data, client_id: 'another' });
  fixture.put('oemProjects', '103', {
    ...data,
    assistantSubmission: {
      consentVersion: 'inquiry-contact-v1',
      conversationId: 'private-conversation',
    },
  });
  fixture.put('catalogQuoteRequests', 'quote', {
    ...data,
    fields: {
      contactName: 'Buyer',
      company: data.company,
      email: data.email,
      intent: 'customization',
    },
    target: { productId: 'aa', intent: 'customization' },
    snapshot: { detail: 'private-snapshot' },
  });
  const records = await store.records(date, true);
  assert.equal(fixture.calls.filter((c) => c.api === 'database.getDocument').length, 3);
  assert.doesNotMatch(JSON.stringify(records), /private-/);
  const counts = countInquiries(records, date, date, scope);
  assert.deepEqual(counts, {
    total: 104,
    assistant: 1,
    oem: 102,
    customization: 1,
    quote: 0,
    unknown: 0,
  });
  assert.equal(countInquiries(records, date, date).total, 0);
  assert.equal((await store.records(date, false)).products, null);
});

test('simultaneous API refresh wins over manual import, retries do not write again', async (t) => {
  const fixture = articleSdkFixture(t);
  const store = acquisitionStore(fixture.db);
  const api = mergeDays([], [{ ...row, clicks: 2, pairs: [pair] }], 'api', today);
  fixture.control.beforeCommit = () => {
    fixture.control.beforeCommit = undefined;
    fixture.put('searchInsights', 'supplychainsai-web-v1', { days: api.days });
  };
  assert.equal(await store.save(days, 'admin', today), 13);
  const writes = fixture.calls.filter((c) => c.api === 'database.modifyDocument').length;
  assert.equal(await store.save([{ ...row, clicks: 2, pairs: [pair] }], null, today), 0);
  assert.equal(fixture.calls.filter((c) => c.api === 'database.modifyDocument').length, writes);
  const saved = await store.read();
  assert.equal(saved.length, 14);
  assert.equal(saved.at(-1)?.clicks, 2);
});
