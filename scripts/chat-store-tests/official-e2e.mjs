import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
// Manual release check. Use only after verifying the active SHA; readiness
// proves storage connectivity, not the release identity or answer quality.
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, request } from '@playwright/test';
const offline = process.argv[2] === '--self-test';
const mode = process.argv[2];
assert.ok(
  offline || ['--one', '--ten'].includes(mode),
  'Specify --one or --ten after the website release is verified.',
);
const total = mode === '--one' ? 1 : 10;
const sha = process.env.CONFIRMED_CHAT_RELEASE || '';
const service = process.env.EXPECTED_CHAT_ORIGIN || '';
const site = offline ? service : 'https://supplychainsai.com';
if (offline) {
  assert.match(service, /^http:\/\/127\.0\.0\.1:\d{4,5}$/);
} else {
  assert.match(sha, /^[a-f0-9]{40}$/, 'CONFIRMED_CHAT_RELEASE needs the deployed full commit SHA.');
  assert.match(
    service,
    /^https:\/\/(?:[a-z0-9.-]+\.tcloudbase\.com|(?:[a-z0-9.-]+\.)?supplychainsai\.com)$/,
    'EXPECTED_CHAT_ORIGIN must match the verified official chat service and must omit any path.',
  );
}
const preflight = await request.newContext();
try {
  const r = await preflight.get(`${service}/api/ai/readyz`, { maxRedirects: 0, timeout: 20000 });
  assert.equal(r.status(), 200);
  const ready = await r.json();
  assert.equal(ready.service, 'channel-ai-bff');
  assert.equal(ready.database?.database, 'live');
  assert.equal(ready.database?.isolation, 'snapshot');
  assert.equal(ready.status, 'ready');
} finally {
  await preflight.dispose();
}
const temp = await mkdtemp(join(tmpdir(), `assistant-${offline ? 'dry' : 'live'}-`));
const questions = [
  'Which wired headset works well for a school computer lab with USB-A ports?',
  'What should I check before choosing a headset for a school language class?',
  'Do you have over-ear headsets with a boom microphone?',
  'Which headsets are suitable for an office using USB-C laptops?',
  'What headphone options do you have for school use with a 3.5 mm audio jack?',
  'Which features should we compare when selecting a headset for call centres?',
  'What OEM services do you offer for wired headphones?',
  'How should we choose between a USB headset and a 3.5 mm headset?',
  'How do I compare your classroom headsets for comfort and durability?',
  'What information do you need before preparing a quote for a custom headset?',
];
const browser = await chromium.launch({ headless: true });
let report;
try {
  const visitors = await Promise.all(
    questions.slice(0, total).map(async (question, i) => {
      const page = await browser.newPage({
        serviceWorkers: 'block',
        viewport: { width: 1440, height: 900 },
      });
      const stats = { id: i + 1, question, events: [], errors: [] };
      const seen = new Set();
      await page.route('**/*', (route) => {
        const req = route.request();
        const url = new URL(req.url());
        const verb = req.method();
        const path = url.pathname;
        const api = path.startsWith('/api/ai/');
        if (api) {
          if (url.origin !== service) {
            stats.errors.push('wrongApiOrigin');
            return route.abort();
          }
          if (
            verb === 'POST' &&
            !/^\/api\/ai\/v2\/conversations(?:\/[a-f0-9-]{36}\/messages)?$/.test(path)
          ) {
            stats.errors.push('blockedUnexpectedPost');
            return route.abort();
          }
          if (verb === 'POST') {
            if (seen.has(path) || seen.size >= 2) {
              stats.errors.push('blockedDuplicatePost');
              return route.abort();
            }
            seen.add(path);
          }
          if (!['GET', 'OPTIONS', 'POST'].includes(verb)) {
            stats.errors.push('blockedUnexpectedAction');
            return route.abort();
          }
          return route.continue();
        }
        if (!['GET', 'HEAD'].includes(verb)) return route.abort();
        if (offline && url.origin !== site) return route.abort();
        if (!offline && !/^(?:[a-z0-9.-]+\.)?supplychainsai\.com$/.test(url.hostname))
          return route.abort();
        return route.continue();
      });
      page.on('pageerror', () => stats.errors.push('pageerror'));
      page.on('response', (response) => {
        const u = new URL(response.url());
        if (!u.pathname.startsWith('/api/ai/') || response.request().method() === 'OPTIONS') return;
        const tail = u.pathname.split('/').at(-1);
        stats.events.push([tail, response.status(), Date.now()]);
        if (tail === 'messages')
          stats.sessionDigest = createHash('sha256').update(u.pathname).digest('hex').slice(0, 18);
      });
      await page.goto(offline ? `${site}/assistant-chat.html` : `${site}/`, {
        waitUntil: 'domcontentloaded',
        timeout: 40000,
      });
      if (!offline)
        await page
          .getByRole('button', { name: 'Ask our AI', exact: true })
          .click({ timeout: 20000 });
      await page.getByRole('textbox', { name: 'Your question' }).fill(question);
      await page.evaluate(() => {
        window.times = { phases: [], visibleLengths: [] };
        const t = window.times;
        document.addEventListener(
          'submit',
          () => {
            t.start = Date.now();
          },
          true,
        );
        new MutationObserver(() => {
          if (!t.start) return;
          const elapsed = Date.now() - t.start;
          const state = document.querySelector('[aria-label="Answer status"]');
          if (!state?.checkVisibility()) return;
          const status = state.innerText.trim().replaceAll(/\s+/g, ' ');
          if (status && t.phases.at(-1)?.[1] !== status) t.phases.push([elapsed, status]);
          const block = document.querySelector('[data-message-role="assistant"]');
          const text = block?.querySelector('p')?.innerText?.trim() || '';
          if (block?.checkVisibility() && text && t.visibleLengths.at(-1)?.[1] !== text.length) {
            t.visibleLengths.push([elapsed, text.length]);
          }
          if (status.includes('Answer ready.') && text) t.completed ??= elapsed;
          if (
            /interrupted|could not|cannot|before retrying|Try again|Resume this answer/i.test(
              status,
            )
          )
            t.failed ??= elapsed;
        }).observe(document.body, {
          subtree: true,
          childList: true,
          attributes: true,
          characterData: true,
        });
      });
      return { page, stats };
    }),
  );
  await Promise.all(
    visitors.map(({ page }) => page.getByRole('button', { name: 'Send', exact: true }).click()),
  );
  const rows = await Promise.all(
    visitors.map(async ({ page, stats }) => {
      try {
        await page.waitForFunction(
          () => window.times.completed != null || window.times.failed != null,
          undefined,
          { timeout: 115000 },
        );
      } catch {
        stats.errors.push('timeout');
      }
      const times = await page.evaluate(() => window.times);
      const answer = await page
        .locator('[data-message-role="assistant"]')
        .last()
        .innerText({ timeout: 900 })
        .catch(() => '');
      await writeFile(`${temp}/answer-${stats.id}.txt`, `${stats.question}\n\n${answer}`, {
        mode: 0o600,
      });
      Object.assign(stats, times);
      stats.ok =
        !!answer &&
        times.completed != null &&
        times.failed == null &&
        stats.errors.length === 0 &&
        ['[201,202,200]', '[201,202,200,200]'].includes(
          JSON.stringify(stats.events.map((e) => e[1])),
        );
      return stats;
    }),
  );
  const starts = rows.map((r) => r.start);
  report = {
    release: offline ? 'local only' : sha,
    total,
    distinctSessions: new Set(rows.map((r) => r.sessionDigest).filter(Boolean)).size,
    spanMs: Math.max(...starts) - Math.min(...starts),
    completed: rows.filter((r) => r.ok).length,
    rows,
  };
  await writeFile(`${temp}/metrics.json`, JSON.stringify(report, null, 2), { mode: 0o600 });
  console.log(
    temp,
    JSON.stringify({
      total,
      completed: report.completed,
      distinct: report.distinctSessions,
      spanMs: report.spanMs,
      visible: rows.map((r) => [r.phases[0]?.[0], r.visibleLengths[0]?.[0], r.completed, r.failed]),
    }),
  );
  assert.equal(report.completed, total);
  assert.equal(report.distinctSessions, total);
  assert.ok(report.spanMs <= 1000);
} finally {
  await browser.close();
}
