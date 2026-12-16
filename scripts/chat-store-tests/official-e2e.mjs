import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
// Manual release check. Use only after verifying the active SHA; readiness
// proves storage connectivity, not the release identity or answer quality.
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, request } from '@playwright/test';
import { checkCors, createChatGuard, matchesFinal } from './release-guard.mjs';
const legacy = process.argv[3] === '--legacy';
assert.equal(process.argv.length, legacy ? 4 : 3, 'Optional last argument must be --legacy.');
const offline = process.argv[2] === '--self-test';
const mode = process.argv[2];
assert.ok(
  offline || ['--one', '--ten'].includes(mode),
  'Specify --one or --ten after the website release is verified.',
);
const total = mode === '--one' ? 1 : 10;
const sha = process.env.CONFIRMED_CHAT_RELEASE || '';
const service = process.env.EXPECTED_CHAT_ORIGIN || '';
const site = offline ? process.env.LOCAL_PREVIEW_SITE || service : 'https://supplychainsai.com';
if (offline) {
  assert.match(site, /^http:\/\/127\.0\.0\.1:\d{4,5}$/);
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
  await checkCors(preflight, site, service, legacy);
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
      const guard = createChatGuard(service, legacy, question);
      let armed = false;
      let createdId;
      await page.route('**/*', async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        const verb = req.method();
        const path = url.pathname;
        const api = path.startsWith('/api/ai/');
        if (api) {
          let body;
          if (armed && verb === 'POST') {
            try {
              body = req.postDataJSON();
            } catch {
              stats.errors.push('invalidWrite');
              return route.abort();
            }
          }
          const error = guard(verb, url, createdId, body);
          if (error) {
            stats.errors.push(error);
            return route.abort();
          }
          // A 307/308 must never carry a write outside the checked URL.
          if (verb === 'POST') {
            try {
              const result = await route.fetch({ maxRedirects: 0, maxRetries: 0, timeout: 20000 });
              if (result.status() >= 300 && result.status() < 400) {
                stats.errors.push('blockedWriteRedirect');
                return route.abort();
              }
              if (site !== service && result.headers()['access-control-allow-origin'] !== site) {
                stats.errors.push('wrongWriteOrigin');
                return route.abort();
              }
              if (result.status() === 201 && path.endsWith('/conversations')) {
                createdId = (await result.json()).conversationId;
              }
              return route.fulfill({ response: result });
            } catch {
              stats.errors.push('writeFailed');
              return route.abort();
            }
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
        if (
          site !== service &&
          response.request().method() === 'GET' &&
          response.headers()['access-control-allow-origin'] !== site
        )
          stats.errors.push('wrongReadOrigin');
        const tail = u.pathname.split('/').at(-1);
        stats.events.push([tail, response.status(), Date.now()]);
        if (tail === 'messages')
          stats.sessionDigest = createHash('sha256').update(u.pathname).digest('hex').slice(0, 18);
      });
      const preview = legacy ? '/assistant-legacy-preview.html' : '/assistant-chat.html';
      await page.goto(site + (offline ? preview : '/'), {
        waitUntil: 'domcontentloaded',
        timeout: 40000,
      });
      assert.equal(new URL(page.url()).origin, site);
      if (!offline || legacy)
        await page
          .getByRole('button', { name: 'Ask our AI', exact: true })
          .click({ timeout: 20000 });
      await page.getByRole('textbox', { name: 'Your question' }).fill(question);
      await page.evaluate(
        ({ legacy, service }) => {
          // V1 clears its busy state on cancellation too. Observe the final SSE
          // frame without replacing the stream read by the actual widget.
          if (legacy) {
            const original = window.fetch.bind(window);
            window.fetch = async (...args) => {
              const response = await original(...args);
              const url = new URL(response.url);
              if (response.ok && url.origin === service && url.pathname.endsWith('/events')) {
                const reader = response
                  .clone()
                  .body.pipeThrough(new TextDecoderStream())
                  .getReader();
                async function observe() {
                  let buffer = '';
                  for (;;) {
                    const { value, done } = await reader.read();
                    if (done) return;
                    buffer += value;
                    const frames = buffer.split(/\r?\n\r?\n/);
                    buffer = frames.pop();
                    for (const frame of frames) {
                      const data = frame.split(/\r?\n/).find((line) => line.startsWith('data:'));
                      if (!data) continue;
                      const event = JSON.parse(data.slice(5));
                      if (event.type === 'final') {
                        window.legacyFinal = event.text;
                        return;
                      }
                    }
                  }
                }
                // Aborted or incomplete reads cannot supply a successful final.
                void observe().catch(() => {});
              }
              return response;
            };
          }
          window.times = { phases: [], visibleLengths: [] };
          const t = window.times;
          document.addEventListener(
            'submit',
            () => {
              t.start = Date.now();
            },
            true,
          );
          window.observeAnswer = () => {
            if (!t.start) return;
            const elapsed = Date.now() - t.start;
            const state = document.querySelector('[aria-label="Answer status"]');
            const status = state?.checkVisibility()
              ? state.innerText.trim().replaceAll(/\s+/g, ' ')
              : '';
            if (status && t.phases.at(-1)?.[1] !== status) t.phases.push([elapsed, status]);
            const block = document.querySelector('[data-message-role="assistant"]');
            const paragraph = block?.querySelector('p');
            const text = paragraph?.checkVisibility({
              opacityProperty: true,
              visibilityProperty: true,
            })
              ? paragraph.innerText.trim()
              : '';
            if (text && t.visibleLengths.at(-1)?.[1] !== text.length) {
              t.visibleLengths.push([elapsed, text.length]);
            }
            if (legacy) {
              if (document.querySelector('[data-message-role="status"]')) t.failed ??= elapsed;
              if (text && !state && document.querySelector('#ai-assistant-message:enabled'))
                t.completed ??= elapsed;
            } else if (status.includes('Answer ready.') && text) t.completed ??= elapsed;
            if (
              /interrupted|could not|cannot|before retrying|Try again|Resume this answer/i.test(
                status,
              )
            )
              t.failed ??= elapsed;
          };
          new MutationObserver(window.observeAnswer).observe(document.body, {
            subtree: true,
            childList: true,
            attributes: true,
            characterData: true,
          });
        },
        { legacy, service },
      );
      return {
        page,
        stats,
        submit() {
          armed = true;
          return page.getByRole('button', { name: 'Send', exact: true }).click();
        },
      };
    }),
  );
  await Promise.all(visitors.map(({ submit }) => submit()));
  const rows = await Promise.all(
    visitors.map(async ({ page, stats }) => {
      try {
        await page.waitForFunction(
          () => {
            window.observeAnswer();
            return window.times.completed != null || window.times.failed != null;
          },
          undefined,
          { timeout: 115000 },
        );
      } catch {
        stats.errors.push('timeout');
      }
      const times = await page.evaluate(() => window.times);
      const block = page.locator('[data-message-role="assistant"]').last();
      const answer = await block.innerText({ timeout: 900 }).catch(() => '');
      const isVisible = () =>
        block
          .locator('p')
          .first()
          .evaluate(
            (p) => p.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
            undefined,
            { timeout: 900 },
          )
          .catch(() => false);
      if (!(await isVisible())) stats.errors.push('answerNotVisible');
      if (offline && stats.id === 1 && answer) {
        // After sampling the real result, exercise the false-positive case:
        // hidden text remains accessible via innerText.
        await block.evaluate((node) => {
          node.style.setProperty('opacity', '0', 'important');
          if (getComputedStyle(node).opacity !== '0') throw new Error('Expected hidden fixture');
        });
        assert.equal(await isVisible(), false);
      }
      if (legacy) {
        await page
          .waitForFunction(() => window.legacyFinal !== undefined, undefined, { timeout: 1500 })
          .catch(() => {});
        const final = await page.evaluate(() => window.legacyFinal);
        if (!matchesFinal(answer, final)) stats.errors.push('legacyFinalMissingOrDifferent');
      }
      await writeFile(`${temp}/answer-${stats.id}.txt`, `${stats.question}\n\n${answer}`, {
        mode: 0o600,
      });
      Object.assign(stats, times);
      stats.ok =
        !!answer.trim() &&
        times.visibleLengths.length > 0 &&
        times.completed != null &&
        times.failed == null &&
        stats.errors.length === 0 &&
        stats.events[0]?.[0] === 'conversations' &&
        stats.events[0][1] === 201 &&
        stats.events[1]?.[0] === 'messages' &&
        stats.events[1][1] === 202 &&
        stats.events.length >= 3 &&
        stats.events.length <= (legacy ? 5 : 4) &&
        stats.events.slice(2).every(([name, code]) => name === 'events' && code === 200);
      return stats;
    }),
  );
  const starts = rows.map((r) => r.start);
  report = {
    protocol: legacy ? 'v1' : 'v2',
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
