import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { pruneWebVitals, readWebVitalsReport, recordWebVitals } from './web-vitals.ts';

test('installed SDK wire contract, readback, budget, failed acknowledgement and quiet-site purge', async () => {
  const require = createRequire(import.meta.url);
  const sdkRequire = createRequire(require.resolve('@cloudbase/node-sdk/package.json'));
  const { Db } = sdkRequire('@cloudbase/database');
  const previous = Db.reqClass;
  const calls: string[] = [];
  let stored: string | undefined;
  let fail = false;
  class Transport {
    async send(api: string, input: Record<string, string>) {
      calls.push(api);
      if (api === 'database.startTransaction') return { transactionId: 'local' };
      if (api === 'database.commitTransaction' || api === 'database.abortTransaction')
        return { requestId: 'local' };
      assert.equal(input.collectionName, 'webVitalsDaily');
      const { _id } = JSON.parse(input.query ?? '');
      if (api === 'database.getDocument')
        return { data: { list: stored && JSON.parse(stored)._id === _id ? [stored] : [] } };
      assert.equal(input.transactionId, 'local');
      if (api === 'database.modifyDocument') {
        assert.equal(input.merge, false);
        assert.equal(input.upsert, true);
        if (fail) return { data: { updated: 0 } };
        stored = JSON.stringify({ _id, ...JSON.parse(input.data ?? '') });
        return { data: { updated: 0, upsert_id: _id } };
      }
      assert.equal(api, 'database.removeDocument');
      stored = undefined;
      return { data: { deleted: 1 } };
    }
  }
  try {
    Db.reqClass = Transport;
    const db = new Db({});
    const now = Date.UTC(2026, 11, 23);
    const sample = {
      template: 'collection',
      version: '5fb2287d',
      device: 'desktop',
      consent: true,
      interaction: 'measured',
      inpMs: 16,
      lcpMs: 1500,
      cls: 0.042,
    } as const;
    await recordWebVitals(db, sample, now);
    assert.deepEqual(calls, [
      'database.startTransaction',
      'database.getDocument',
      'database.modifyDocument',
      'database.commitTransaction',
    ]);
    const { rows } = await readWebVitalsReport(db, 1, now);
    assert.equal(calls.length, 5);
    assert.deepEqual(rows[0]?.inpMs, { n: 1, p75: 16 });
    assert.deepEqual(rows[0]?.cls, { n: 1, p75: 0.042 });
    fail = true;
    await assert.rejects(recordWebVitals(db, sample, now), /not acknowledged/);
    assert.equal(calls.at(-1), 'database.abortTransaction');
    assert.equal(await pruneWebVitals(db, now + 28 * 86_400_000), 1);
    assert.equal(stored, undefined);
  } finally {
    Db.reqClass = previous;
  }
});
