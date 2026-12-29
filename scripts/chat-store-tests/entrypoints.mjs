import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { Server, request } from 'node:http';
import { createRequire } from 'node:module';
import { Socket } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
const mode = process.argv[2];
assert.ok(['candidate', 'serve'].includes(mode));
const namespace = 'chat_verify_aabbccddee';
Object.assign(process.env, {
  NODE_ENV: 'production',
  AI_ENGINE_ID: 'fake',
  AI_STORE_BACKEND: 'docstore',
  AI_DOCSTORE_ENV: 'offline-env',
  AI_DOCSTORE_NAMESPACE: namespace,
  AI_CHAT_START_MODE: mode,
  CLOUDBASE_APIKEY: crypto.randomUUID(),
  AI_WORKER_INTERNAL_ORIGIN: 'http://fixture.ai-worker.local.mkch2f03.com:8080',
  AI_WORKER_POLL_MS: '40',
  AI_SSE_POLL_MS: '40',
  // Far shorter than the 15 s safety sweep: a missing wake must fail the test.
  AI_SSE_MAX_DURATION_MS: '2500',
});
const cold = `${process.env.SCRATCH}/apps`;
const require = createRequire(`${cold}/ai-bff/dist/server.js`);
const servers = [];
const savedListen = Server.prototype.listen;
Server.prototype.listen = function (port, host, cb) {
  assert.equal(host, '0.0.0.0');
  servers.push(this);
  return savedListen.call(this, 0, '127.0.0.1', cb);
};
const savedConnect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  const conf = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (
    conf.host === 'fixture.ai-worker.local.mkch2f03.com' &&
    Number(conf.port) === 8080 &&
    servers[1]?.listening
  ) {
    conf.host = '127.0.0.1';
    conf.port = servers[1].address().port;
  }
  if (conf.host !== '127.0.0.1' || !servers.some((s) => s.address()?.port === Number(conf.port)))
    throw new Error('external_network_blocked');
  return savedConnect.apply(this, args);
};
globalThis.fetch = () => {
  throw new Error('external_fetch_blocked');
};
const sdkName = '@cloudbase/node-sdk';
const sdk = require(sdkName);
const { memoryDatabase } = await import('./fixture.mjs');
const { db, engine, close } = memoryDatabase();
db.config.envName = 'offline-env';
let sdkInits = 0;
require.cache[require.resolve(sdkName)].exports = {
  ...sdk,
  init(opts) {
    assert.equal(opts.env, 'offline-env');
    sdkInits++;
    return {
      database() {
        return db;
      },
    };
  },
};
const gate = Promise.withResolvers();
let blocked = 0;
let jobReads = 0;
const writes = [];
const execute = engine.execute.bind(engine);
engine.execute = (name, p) => {
  if (name === 'database.getDocument' && JSON.parse(p.query || '{}').stream === 'jobs') jobReads++;
  if (name === 'database.modifyDocument') writes.push(JSON.parse(p.data).kind);
  if (name === 'database.startTransaction' && blocked < 2) {
    blocked++;
    return gate.promise.then(() => execute(name, p));
  }
  return execute(name, p);
};
const log = console.log;
const events = [];
console.log = (s) => {
  try {
    events.push(JSON.parse(s).event);
  } catch {}
};
const until = async (predicate) => {
  for (let i = 0; i < 260; i++) {
    if (predicate()) return;
    await wait(10);
  }
  throw new Error(`timed out awaiting ${predicate.toString()}`);
};
const http = (n, path, body, credential) =>
  new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: servers[n].address().port,
        path,
        method: body ? 'POST' : 'GET',
        headers: {
          ...(body ? { 'content-type': 'application/json' } : {}),
          ...(credential ? { authorization: `Bearer ${credential}` } : {}),
        },
        agent: false,
        timeout: 4000,
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (s) => {
          text += s;
        });
        res.on('end', () => resolve({ code: res.statusCode, text }));
      },
    );
    req.on('timeout', () => req.destroy(new Error('local request timed out')));
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
const stage = async (active) => {
  const checks = [
    [0, '/api/ai/healthz', 200],
    [1, '/healthz', 200],
    [0, '/api/ai/readyz', active ? 200 : 503],
    [1, '/readyz', active ? 200 : 503],
  ];
  if (!active)
    checks.push(
      [0, '/api/ai/conversations', 503, { locale: 'en' }],
      [0, '/api/ai/v2/conversations', 503, { locale: 'en' }],
      [0, '/api/ai/v2/conversations/no-such-id/messages', 503, { message: 'hello' }],
    );
  const status = [];
  for (const [n, path, expected, body] of checks) {
    const { code, text } = await http(n, path, body);
    assert.equal(code, expected, path);
    if (active && n === 0 && path.endsWith('readyz'))
      assert.equal(JSON.parse(text).database.isolation, 'snapshot');
    status.push(code);
  }
  return status;
};
function start(file) {
  const name = realpathSync(`${cold}/${file}`);
  process.argv[1] = name;
  return import(pathToFileURL(name).href);
}
const bff = start('ai-bff/dist/server.js');
await until(() => servers[0]?.listening && blocked === 1);
const worker = start('ai-worker/dist/worker.js');
await until(() => servers[1]?.listening && blocked === 2);
const initial = await stage(false);
assert.equal(jobReads, 0);
assert.equal(writes.length, 0);
gate.resolve();
await until(
  () =>
    events.includes(mode === 'candidate' ? 'worker_candidate_checked' : 'worker_started') &&
    events.includes(mode === 'candidate' ? 'bff_candidate_checked' : 'ready'),
);
assert.equal(sdkInits, 2);
await wait(185);
const after = await stage(mode === 'serve');
let roundtrip = null;
if (mode === 'candidate') {
  assert.ok(writes.length >= 2);
  assert.deepEqual([...new Set(writes)], ['binding']);
  assert.equal(jobReads, 0);
  assert.equal(events.includes('worker_started'), false);
  assert.equal(engine.rows(namespace).length, 1);
} else {
  let linked = false;
  for (let i = 0; i < 20 && !linked; i++) {
    linked = JSON.parse((await http(0, '/api/ai/readyz')).text).workerWake === true;
    if (!linked) await wait(50);
  }
  assert.ok(linked, 'the real bundles exchanged a signed, database-free probe');
  assert.ok(jobReads >= 1 && jobReads <= 2);
  await wait(1100);
  const idleReads = jobReads;
  await wait(1100);
  assert.equal(jobReads, idleReads, 'no per-second poll');

  const created = await http(0, '/api/ai/conversations', { locale: 'en' });
  assert.equal(created.code, 201);
  const { conversationId, credential } = JSON.parse(created.text);
  const path = `/api/ai/conversations/${conversationId}`;
  const question = { message: 'What is your MOQ?', idempotencyKey: crypto.randomUUID() };
  assert.equal((await http(0, `${path}/messages`, question, 'not-this-visitor')).code, 401);
  assert.equal(jobReads, idleReads);
  const start = Date.now();
  const msg = await http(0, `${path}/messages`, question, credential);
  assert.equal(msg.code, 202);
  await until(() => jobReads > idleReads);
  assert.ok(Date.now() - start < 800, 'the first job interrupted the idle wait');
  const pickupMs = Date.now() - start;
  const stream = await http(0, `${path}/events`, undefined, credential);
  assert.equal(stream.code, 200);
  const kinds = stream.text
    .split(/\r?\n/)
    .filter((l) => l.startsWith('data: '))
    .map((l) => JSON.parse(l.slice(6)).type);
  assert.ok(kinds.includes('final'), JSON.stringify(kinds));
  const beforeReplay = jobReads;
  assert.equal((await http(0, `${path}/messages`, question, credential)).code, 200);
  await wait(200);
  assert.equal(jobReads, beforeReplay, 'a replay does not wake the pool');
  roundtrip = {
    pickupMs,
    create: created.code,
    message: msg.code,
    stream: stream.code,
    final: true,
  };
}
process.emit('SIGTERM');
await Promise.all([bff, worker]);
await until(() => servers.every((s) => !s.listening));
close();
log(
  JSON.stringify({
    mode,
    initial,
    after,
    checkedEvents: events.filter(
      (e) => e === 'ready' || e?.includes('candidate') || e === 'worker_started',
    ),
    jobReads,
    writeKinds: [...new Set(writes)],
    roundtrip,
    shutdown: 'ok',
  }),
);
