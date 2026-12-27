import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { signSession } from '@vibelingan-channel/auth/jwt';
import { setAdapter } from '@vibelingan-channel/db';
import { handleAdminRequest } from '@vibelingan-channel/fn-admin/handler';
import { handleAdminFunctionEvent } from '@vibelingan-channel/fn-admin/http-adapter';
import { JsonFileAdapter } from './json-adapter.ts';

test('web performance report checks current role on each request and cannot be used for arbitrary scans', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'channel-vitals-report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'db.json');
  const user = {
    _id: 'admin',
    email: 'admin@example.org',
    role: 'admin' as const,
    username: 'admin',
  };
  function prepare(role: string) {
    writeFileSync(path, JSON.stringify({ users: [{ ...user, role }] }));
    setAdapter(new JsonFileAdapter(path));
  }
  const calls: number[] = [];
  const config = {
    jwtSecret: 'local-vitals-test',
    readVitals: async (days: number) => {
      calls.push(days);
      if (days === 28) throw new Error('private storage details');
      return { from: '2026-12-18', through: '2026-12-24', rows: [] };
    },
  };
  const token = await signSession(config.jwtSecret, {
    sub: user._id,
    email: user.email,
    name: user.username,
    role: user.role,
  });
  async function post(data: unknown, expected: number) {
    const res = await handleAdminFunctionEvent(
      { httpMethod: 'POST', body: JSON.stringify({ action: 'webVitalsReport', data, token }) },
      config,
      handleAdminRequest,
    );
    assert.ok('body' in res);
    assert.equal(res.statusCode, expected, res.body);
    assert.equal(res.headers['Cache-Control'], 'no-store');
    assert.doesNotMatch(res.body, /admin@example|private storage/);
    return JSON.parse(res.body);
  }
  prepare('admin');
  assert.deepEqual((await post({ days: 7 }, 200)).data.rows, []);
  await post({ days: 7, collection: 'users' }, 400);
  await post({ days: 500 }, 400);
  await post({ days: 28 }, 500);
  prepare('contributor');
  await post({ days: 7 }, 403);
  prepare('viewer');
  await post({ days: 7 }, 403);
  assert.deepEqual(calls, [7, 28]);
});
