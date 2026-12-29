/** Run from the repo root with the BFF's tsx loader. Only loopback HTTP and synthetic inputs. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from '@playwright/test';
import { createAiBffServer } from '../../apps/ai-bff/src/server.ts';
import { workerLink } from '../../apps/ai-bff/src/worker-wake.ts';
import { WorkerWake } from '../../apps/ai-worker/src/wake.ts';
import {
  createWorkerHealthServer,
  handleOutboxItem,
  runWorkerPool,
} from '../../apps/ai-worker/src/worker.ts';
import { createServer } from '../../apps/site/node_modules/vite/dist/node/index.js';
import { FakeEngine } from '../../packages/ai-engine/src/fake-engine.ts';
import { createStoreWithDatabase } from '../../packages/ai-store/src/docstore-driver.ts';
import { createWakeProtocol } from '../../packages/ai-store/src/job-wake.ts';
import { selectAiStore } from '../../packages/ai-store/src/runtime.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
process.env.CHANNEL_ROOT = root;
const { memoryDatabase } = await import('./fixture.mjs');
const concurrency = Number(process.argv[2] ?? 1);
const delayMs = Number(process.argv[3] ?? 1500);
assert.ok(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 8);
assert.ok(Number.isInteger(delayMs) && delayMs >= 0 && delayMs <= 10000);
const releaseProbe = process.argv[4] === '--release-probe';
assert.ok(!process.argv[4] || releaseProbe);
const host = '127.0.0.1';
const fixture = memoryDatabase();
const env = {
  AI_STORE_BACKEND: 'docstore',
  AI_DOCSTORE_ENV: 'fixture-env',
  AI_DOCSTORE_NAMESPACE: 'fixture_chat',
};
const runtime = () => selectAiStore(env, (binding) => createStoreWithDatabase(binding, fixture.db));
const api = runtime();
const jobs = runtime();
const origins = new Set();
const wake = new WorkerWake();
const protocol = createWakeProtocol({
  ...env,
  AI_CHAT_START_MODE: 'serve',
  CLOUDBASE_APIKEY: crypto.randomUUID(),
});
const linkStop = new AbortController();
let server;
const bffConfig = {
  allowedOrigins: origins,
  credentialTtlSeconds: 600,
  engineId: 'fake',
  engineVersion: '0.1.0',
  ipHashSecret: randomUUID(),
  globalRequestsPerMinute: 600,
  ipRequestsPerMinute: 60,
  trustProxy: false,
  ssePollMs: 250,
  sseHeartbeatMs: 15000,
  sseMaxDurationMs: 55000,
};
const config = {
  pollMs: 250,
  leaseSeconds: 90,
  maxAttempts: 5,
  profileId: 'channel-public-v1',
  maxDeliveredOutputUnits: 4096,
  maxStreamDurationMs: 55000,
  maxToolCalls: 0,
  approvedSourcePrefix: 'channelkb',
  citationSiteOrigin: 'https://site.example',
};
const engine = new FakeEngine({
  script: ['We provide USB-C headsets.'],
  citations: [{ sourceId: 'channelkb-g1-public-faq', title: 'Public FAQ' }],
});
const generate = engine.createRun.bind(engine);
let active = 0;
let peak = 0;
let runs = 0;
engine.createRun = async (request, signal) => {
  runs++;
  peak = Math.max(peak, ++active);
  try {
    await wait(delayMs);
    return await generate(request, signal);
  } finally {
    active--;
  }
};

const errors = [];
const sessions = new Set();
async function prepare(browser, origin) {
  const page = await browser.newPage({ serviceWorkers: 'block' });
  await page.route('**/*', (r) =>
    r.request().url().startsWith(`${origin}/`) ? r.continue() : r.abort(),
  );
  page.on('pageerror', (e) => errors.push(e.message));
  const requests = [];
  page.on('response', (response) => {
    const path = new URL(response.url()).pathname;
    if (!path.startsWith('/api/ai/v2/')) return;
    requests.push(response.status());
    if (path.endsWith('/messages')) sessions.add(path.split('/').at(-2));
  });
  await page.goto(`${origin}/assistant-chat.html`);
  await page.getByRole('textbox', { name: 'Your question' }).fill('Do you offer USB headsets?');
  await page.evaluate(() => {
    const metrics = {};
    window.metrics = metrics;
    document.addEventListener(
      'submit',
      () => {
        metrics.start = Date.now();
      },
      true,
    );
    new MutationObserver(() => {
      if (!metrics.start) return;
      const elapsed = Date.now() - metrics.start;
      const status = document.querySelector('[aria-label="Answer status"]');
      if (!status?.checkVisibility()) return;
      const text = status.innerText;
      if (text.includes('Thinking')) metrics.thinking ??= elapsed;
      if (text.includes('taking a little longer')) metrics.longWait ??= elapsed;
      const answer = document.querySelector('[data-message-role="assistant"]');
      if (answer?.checkVisibility() && answer.innerText.trim()) metrics.firstText ??= elapsed;
      if (text.includes('Answer ready.') && answer?.innerText.includes('USB-C headsets'))
        metrics.done ??= elapsed;
      if (text.includes('interrupted')) metrics.interrupted ??= elapsed;
    }).observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });
  });
  return { page, requests };
}
const health = createWorkerHealthServer(jobs.store, engine, {
  isStarted: () => true,
  protocol,
  wake,
});
let web;
let browser;
let pool;
let stop = false;
const cacheDir = await mkdtemp(join(tmpdir(), 'chat-load-'));
try {
  await api.ready();
  await jobs.ready();
  health.listen(0, host);
  await once(health, 'listening');
  const link = workerLink(`http://127.0.0.1:${health.address().port}`, protocol, linkStop.signal);
  server = createAiBffServer(api.store, bffConfig, { wake: link });
  link.start();
  server.listen(0, host);
  await once(server, 'listening');
  const proxy = `http://${host}:${server.address().port}`;
  web = await createServer({
    plugins: releaseProbe
      ? [
          {
            name: 'local-v1-chat-probe',
            enforce: 'pre',
            transform(code, id) {
              if (!id.endsWith('/src/islands/ai/preview/legacy-feedback.tsx')) return;
              // Exercise V1 across two loopback origins so even the preflights run.
              assert.ok(code.includes('apiBase="/api/ai-test"'));
              return code.replace('apiBase="/api/ai-test"', `apiBase={${JSON.stringify(proxy)}}`);
            },
          },
        ]
      : [],
    configFile: join(root, 'apps/site/assistant-preview.vite.ts'),
    root: join(root, 'apps/site'),
    cacheDir,
    envFile: false,
    logLevel: 'error',
    server: {
      host,
      port: 0,
      strictPort: false,
      hmr: false,
      proxy: { '/api/ai': proxy, '/api/images': proxy },
    },
    optimizeDeps: {
      noDiscovery: true,
      include: ['react', 'react-dom/client', 'react/jsx-runtime', 'react/jsx-dev-runtime'],
    },
  });
  await web.listen();
  const origin = `http://${host}:${web.httpServer.address().port}`;
  origins.add(origin);
  pool = runWorkerPool(
    {
      wake,
      pollMs: config.pollMs,
      claim: () => jobs.store.claimNextOutbox(config.leaseSeconds),
      handle: (item) => handleOutboxItem(jobs.store, engine, config, item),
      shouldStop: () => stop,
      onError: (e) => errors.push(String(e)),
    },
    concurrency,
  );
  for (let i = 0; i < 100 && !link.connected(); i++) await wait(20);
  assert.ok(
    link.connected() && wake.connected(),
    'signed wake link must be established before the browser run',
  );
  if (releaseProbe) {
    for (const args of [['--legacy'], []]) {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [join(root, 'scripts/chat-store-tests/official-e2e.mjs'), '--self-test', ...args],
        {
          env: {
            ...process.env,
            LOCAL_PREVIEW_SITE: origin,
            EXPECTED_CHAT_ORIGIN: args.length ? proxy : origin,
          },
        },
      );
      console.log(args.length ? 'v1' : 'v2', stdout.trim());
    }
    assert.equal(runs, 20);
    assert.equal(wake.takeCounts().hints, 20);
    assert.deepEqual(errors, []);
  } else {
    await loadTen(origin);
  }
} finally {
  stop = true;
  linkStop.abort();
  wake.notify();
  health.close();
  await browser?.close();
  await web?.close();
  await pool;
  if (server?.listening) await new Promise((resolve) => server.close(resolve));
  await Promise.all([api.store.close(), jobs.store.close()]);
  fixture.close();
  await rm(cacheDir, { recursive: true, force: true });
}

async function loadTen(origin) {
  browser = await chromium.launch({ headless: true });
  const visitors = await Promise.all(Array.from({ length: 10 }, () => prepare(browser, origin)));
  await Promise.all(
    visitors.map(({ page }) => page.getByRole('button', { name: 'Send', exact: true }).click()),
  );
  const results = await Promise.all(
    visitors.map(async ({ page, requests }) => {
      await page
        .waitForFunction(
          () => window.metrics.done != null || window.metrics.interrupted != null,
          undefined,
          { timeout: 110000 },
        )
        .catch(() => errors.push('no terminal status'));
      return { ...(await page.evaluate(() => window.metrics)), requests };
    }),
  );
  const starts = results.map((r) => r.start);
  const submitSpreadMs = Math.max(...starts) - Math.min(...starts);
  console.log(
    JSON.stringify({
      backend: 'local SDK fixture + FakeEngine',
      concurrency,
      delayMs,
      peak,
      runs,
      submitSpreadMs,
      sessions: sessions.size,
      results,
      errors,
    }),
  );
  assert.deepEqual(errors, []);
  assert.ok(submitSpreadMs <= 1000, 'the ten submissions were not simultaneous enough');
  assert.equal(sessions.size, 10);
  assert.equal(runs, 10);
  assert.equal(wake.takeCounts().hints, 10);
  assert.ok(peak <= concurrency && (delayMs < 1500 || peak === concurrency));
  for (const r of results) {
    // The server can end a healthy stream after 55s while the task is still queued.
    assert.deepEqual(r.requests, r.requests.length === 4 ? [201, 202, 200, 200] : [201, 202, 200]);
    assert.ok(r.thinking != null && r.thinking <= r.firstText && r.firstText <= r.done);
  }
}
