import assert from 'node:assert/strict';
import test from 'node:test';
import type { WebVitalsSample } from '@vibelingan-channel/shared/web-vitals';
import type { NodeSdkDatabase } from './cloudbase-adapter.ts';
import { pruneWebVitals, readWebVitalsReport, recordWebVitals } from './web-vitals.ts';

const start = Date.UTC(2026, 11, 23);
const day = 86_400_000;
const sample: WebVitalsSample = {
  consent: true,
  template: 'product',
  device: 'mobile',
  version: '5fb2287d',
  lcpMs: 2000,
  inpMs: null,
  interaction: 'none',
  cls: 0,
};
function fixture() {
  const data = new Map<string, Record<string, unknown>>();
  const collection = (name: string) => {
    assert.equal(name, 'webVitalsDaily');
    return {
      doc: (id: string) => ({
        async get() {
          return { data: structuredClone(data.get(id) ?? null) };
        },
        async set(value: Record<string, unknown>) {
          assert.ok(!('_id' in value));
          data.set(id, { _id: id, ...structuredClone(value) });
          return { updated: 1 };
        },
        async remove() {
          return { deleted: Number(data.delete(id)) };
        },
        async update() {
          throw new Error('unexpected patch');
        },
      }),
    };
  };
  let queue = Promise.resolve();
  const db: Pick<NodeSdkDatabase, 'runTransaction'> & { collection: typeof collection } = {
    collection,
    runTransaction(operation) {
      const result = queue.then(() => operation({ collection }));
      queue = result.then(
        () => {},
        () => {},
      );
      return result;
    },
  };
  return { db, data };
}

test('p75 merges weighted counts across UTC days; consent, identity and raw records are absent', async () => {
  const { db, data } = fixture();
  for (const lcpMs of [10, 10, 20, 30]) await recordWebVitals(db, { ...sample, lcpMs }, start);
  await recordWebVitals(
    db,
    { ...sample, lcpMs: 9000, interaction: 'measured', inpMs: 80, cls: null },
    start + day,
  );
  await recordWebVitals(
    db,
    { ...sample, interaction: 'unavailable', lcpMs: null, cls: 0.1567 },
    start + day,
  );
  for (const other of [
    { device: 'desktop' },
    { template: 'article' },
    { version: 'af012345' },
  ] as const)
    await recordWebVitals(db, { ...sample, ...other }, start);
  const report = await readWebVitalsReport(db, 2, start + day);
  assert.equal(report.from, '2026-12-23');
  assert.equal(report.through, '2026-12-24');
  assert.equal(report.rows.length, 4);
  const row = report.rows.find((r) => r.samples === 6);
  assert.deepEqual(row, {
    template: 'product',
    device: 'mobile',
    version: '5fb2287d',
    samples: 6,
    noInteraction: 4,
    inpUnavailable: 1,
    lcpMs: { n: 5, p75: 30 },
    inpMs: { n: 1, p75: 80 },
    cls: { n: 5, p75: 0 },
  });
  assert.deepEqual(report.rows.find((r) => r.device === 'desktop')?.inpMs, { n: 0, p75: null });
  assert.equal((await readWebVitalsReport(db, 1, start + day)).rows[0]?.cls.p75, 0.157);
  assert.doesNotMatch(
    JSON.stringify([...data.values()]),
    /"(consent|cookie|url|visitor|interaction|userAgent)":/i,
  );
  await assert.rejects(readWebVitalsReport(db, 29, start));
});
test('shared transaction budget, malformed counters and expiry including a quiet site', async () => {
  const { db, data } = fixture();
  const outcomes = await Promise.all(
    Array.from({ length: 35 }, () => recordWebVitals(db, sample, start)),
  );
  assert.equal(outcomes.filter((x) => x === 0).length, 30);
  assert.equal(outcomes.filter((x) => x === 60).length, 5);
  assert.equal(await recordWebVitals(db, sample, start + 60_000), 0);
  assert.equal((await readWebVitalsReport(db, 28, start + 27 * day)).rows[0]?.samples, 31);
  assert.deepEqual((await readWebVitalsReport(db, 28, start + 28 * day)).rows, []);
  assert.equal(await pruneWebVitals(db, start + 27 * day), 0);
  assert.equal(await pruneWebVitals(db, start + 28 * day), 1);
  assert.equal(data.size, 0);
  await recordWebVitals(db, sample, start);
  await recordWebVitals(db, sample, start + 28 * day);
  assert.equal(data.size, 1);
  assert.equal((await readWebVitalsReport(db, 1, start + 28 * day)).rows[0]?.samples, 1);
  const [row] = data.values();
  assert.ok(row);
  row.minuteCount = -1;
  await assert.rejects(recordWebVitals(db, sample, start + 28 * day));
  await assert.rejects(readWebVitalsReport(db, 1, start + 28 * day));
});

test('a saturated day cannot admit more samples, the next UTC day can', async () => {
  const { db, data } = fixture();
  await recordWebVitals(db, sample, start);
  const [row] = data.values();
  assert.ok(row);
  row.groups = [
    {
      template: sample.template,
      device: sample.device,
      version: sample.version,
      samples: 1500,
      noInteraction: 1500,
      inpUnavailable: 0,
      lcpMs: { v2000: 1500 },
      cls: { v0: 1500 },
      inpMs: {},
    },
  ];
  assert.equal(await recordWebVitals(db, sample, start + 60_000), 86340);
  assert.equal(await recordWebVitals(db, sample, start + day), 0);
  assert.equal((await readWebVitalsReport(db, 2, start + day)).rows[0]?.samples, 1501);
});
