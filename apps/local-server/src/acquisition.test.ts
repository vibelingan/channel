import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { signSession } from '@vibelingan-channel/auth/jwt';
import { setAdapter } from '@vibelingan-channel/db';
import { handleAdminRequest } from '@vibelingan-channel/fn-admin/handler';
import { handleAdminFunctionEvent } from '@vibelingan-channel/fn-admin/http-adapter';
import {
  overview,
  pacificDate,
  parseDates,
  property,
  shiftDate,
} from '@vibelingan-channel/shared/acquisition';
import { JsonFileAdapter } from './json-adapter.ts';

test('admin HTTP envelope to file, retry and readback without inquiry identities or fabricated API access', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'channel-acquisition-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'db.json');
  const yesterday = shiftDate(pacificDate(), -1);
  const user = {
    _id: 'admin',
    email: 'admin@example.org',
    role: 'admin' as const,
    username: 'admin',
  };
  const oem = {
    _id: 'private',
    contact: 'Buyer',
    email: 'buyer@example.org',
    company: 'Acme',
    status: 'new',
    createdAt: `${yesterday}T16:00:00.000Z`,
  };
  writeFileSync(path, JSON.stringify({ users: [user], oemProjects: [oem] }));
  const db = new JsonFileAdapter(path);
  setAdapter(db);
  const config = { jwtSecret: 'local-acquisition-test', acquisition: db.acquisition };
  const token = await signSession(config.jwtSecret, {
    sub: user._id,
    email: user.email,
    name: user.username,
    role: user.role,
  });
  async function post(data: unknown) {
    const result = await handleAdminFunctionEvent(
      { httpMethod: 'POST', body: JSON.stringify({ action: 'acquisition', data, token }) },
      config,
      handleAdminRequest,
    );
    assert.ok('body' in result);
    assert.equal(result.headers['Cache-Control'], 'no-store');
    assert.equal(result.statusCode, 200, result.body);
    assert.doesNotMatch(result.body, /buyer@example|private|Acme/);
    return JSON.parse(result.body).data;
  }
  const read = { operation: 'read', length: 7 };
  const empty = overview.parse(await post(read));
  assert.equal(empty.current.impressions, null);
  assert.equal(empty.inquiries?.current.oem, 1);
  assert.equal(empty.inquiries?.current.quote, null);
  const csv = `Date,Clicks,Impressions,CTR,Position\n${Array.from({ length: 7 }, (_, i) => `${shiftDate(yesterday, -i)},1,10,10%,2`).join('\n')}`;
  const batch = { operation: 'import', property, type: 'web', days: parseDates(csv) };
  assert.deepEqual(await post(batch), { changed: 7 });
  assert.deepEqual(await post(batch), { changed: 0 });
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  assert.deepEqual(saved.oemProjects, [oem]);
  assert.equal(saved.searchInsights[0].days.length, 7);
  const loaded = overview.parse(await post(read));
  assert.equal(loaded.current.impressions, 70);
  assert.equal(loaded.current.clicks, 7);
  assert.equal(loaded.latestApi, null);
  assert.equal(loaded.latest, yesterday);
});
