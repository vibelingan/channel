import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
// Run explicitly on a local static build only. All requests are intercepted in an isolated context.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium } from '@playwright/test';
import { signSession } from '@vibelingan-channel/auth/jwt';
import { setAdapter } from '@vibelingan-channel/db';
import { type AdminConfig, handleAdminRequest } from '@vibelingan-channel/fn-admin/handler';
import { handleAdminFunctionEvent } from '@vibelingan-channel/fn-admin/http-adapter';
import { pacificDate, shiftDate } from '@vibelingan-channel/shared/acquisition';
import { JsonFileAdapter } from '../src/json-adapter.ts';
const dist = resolve(process.argv[2] || 'apps/site/dist');
assert.ok(existsSync(resolve(dist, 'admin/index.html')), 'Build the local test site first.');
mkdirSync('output', { recursive: true });
const root = mkdtempSync(resolve('output/seo-admin-'));
const file = `${root}/fixture-local.json`;
console.log('Local screenshots with simulated data:', root);
const user = {
  _id: 'test01',
  id: 'test01',
  username: 'LOCAL REVIEW',
  role: 'admin' as const,
  email: 'admin@example.org',
};
writeFileSync(file, JSON.stringify({ users: [user] }));
const db = new JsonFileAdapter(file);
setAdapter(db);
const config: AdminConfig = {
  jwtSecret: randomUUID(),
  acquisition: db.acquisition,
  readVitals: async (days: number) => ({
    from: shiftDate(pacificDate(), 1 - days),
    through: pacificDate(),
    rows: [
      {
        template: 'product',
        version: 'ab12cd34',
        device: 'mobile',
        samples: 8,
        noInteraction: 5,
        inpUnavailable: 1,
        lcpMs: { n: 8, p75: 2190 },
        cls: { n: 7, p75: 0.01 },
        inpMs: { n: 2, p75: 180 },
      },
    ],
  }),
};
const token = await signSession(config.jwtSecret, {
  sub: user.id,
  name: user.username,
  email: user.email,
  role: user.role,
});
const csv = `Date,Clicks,Impressions,CTR,Position\n${Array.from({ length: 7 }, (_, i) => `${shiftDate(pacificDate(), -i - 1)},1,10,10%,2`).join('\n')}`;
const browser = await chromium.launch({ headless: true });
try {
  for (const width of [1280, 390]) {
    const actions: string[] = [];
    const page = await browser.newPage({
      serviceWorkers: 'block',
      viewport: { width, height: 900 },
    });
    const origin = 'http://localhost:4321';
    const errors: string[] = [];
    await page.addInitScript(
      ({ token, user }) => {
        localStorage.setItem('channel.token', token);
        localStorage.setItem('channel.user', JSON.stringify(user));
      },
      { token, user },
    );
    page.setDefaultTimeout(5200);
    page.on('pageerror', (e) => errors.push(e.message));
    await page.route('**/*', async (r) => {
      const url = new URL(r.request().url());
      if (url.origin !== origin) return r.abort();
      if (url.pathname === '/api/admin') {
        const body = r.request().postData();
        if (!body) return r.abort();
        const resp = await handleAdminFunctionEvent(
          { httpMethod: 'POST', body },
          config,
          handleAdminRequest,
        );
        const req = JSON.parse(body);
        actions.push(`${req.action}@${req.data?.operation ?? ''}`);
        if (!('body' in resp)) return r.abort();
        return r.fulfill({
          status: resp.statusCode,
          contentType: 'application/json',
          body: resp.body,
        });
      }
      const f = resolve(dist, `.${url.pathname}${url.pathname.endsWith('/') ? 'index.html' : ''}`);
      return f.startsWith(`${dist}/`) && existsSync(f) ? r.fulfill({ path: f }) : r.abort();
    });
    const snap = async (label: string) => {
      await page.evaluate(() => {
        const box = document.createElement('div');
        box.style.cssText =
          'position:fixed;top:0;right:0;font-size:12px;background:#191d4a;color:white;z-index:999999;padding:4px 14px';
        box.innerText = 'LOCAL TEST · SIMULATED DATA';
        document.body.append(box);
      });
      assert.equal(
        await page.evaluate(() =>
          [document.documentElement, ...document.querySelectorAll('table[aria-label]')].every(
            (el) => el.scrollWidth <= innerWidth,
          ),
        ),
        true,
        'The report must fit this viewport',
      );
      await page.screenshot({
        path: `${root}/built-${label}-${width}.png`,
        fullPage: true,
      });
    };
    try {
      await page.goto(`${origin}/admin/?section=acquisition`);
      await page
        .getByText('Saved inquiries', { exact: true })
        .first()
        .waitFor({ state: 'attached' });
      if (width === 1280) {
        await page.locator('summary').filter({ hasText: 'Import Search Console' }).click();
        await page
          .getByLabel('Daily report file')
          .setInputFiles({ name: 'Dates.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
        await page.locator('details input[type=checkbox]').first().check();
        await page.locator('details button').first().click();
      }
      await page.getByText('70 / 200 impressions', { exact: true }).first().waitFor();
      await snap('acquisition');
      assert.equal(actions.filter((a) => a === 'acquisition@read').length, width === 1280 ? 2 : 1);
      assert.ok(!actions.includes('list@'), 'Opening a report must not start a user list request');
      await page.goto(`${origin}/admin/?section=vitals`);
      await page.getByText('2.19 s', { exact: true }).filter({ visible: true }).first().waitFor();
      await page.getByRole('combobox', { name: 'Reporting period' }).selectOption('28');
      await page.getByText('2.19 s', { exact: true }).filter({ visible: true }).first().waitFor();
      await snap('vitals');
      assert.equal(actions.filter((a) => a === 'webVitalsReport@').length, 2);
      assert.deepEqual(errors, []);
      console.log(width, actions);
    } finally {
      if (!page.isClosed()) await page.close();
    }
  }
} finally {
  await browser.close();
  rmSync(file, { force: true });
}
