import assert from 'node:assert/strict';
import test from 'node:test';
import { createPageDescriptor } from '../seo/page.ts';
import { startWebVitals } from './client.ts';
import { webVitalsPage } from './page.ts';

const origin = 'https://example.org';
const page = createPageDescriptor({ path: '/', title: 'Home', description: 'Hello' });
const config = webVitalsPage(page, origin, '5fb2287d', '100');
test('indexable templates only, exact version and explicit sampling required', () => {
  assert.deepEqual(config, { origin, template: 'home', version: '5fb2287d', percent: 100 });
  for (const path of [
    '/admin/',
    '/account/',
    '/privacy/',
    '/__blog-dummy/',
    '/products/item/',
    '/oem_submit_result/',
  ]) {
    assert.equal(
      webVitalsPage(
        createPageDescriptor({ path, title: 'p', description: 'd' }),
        origin,
        '5fb2287d',
        '100',
      ),
      undefined,
    );
  }
  for (const [path, kind, expected] of [
    ['/blog/', 'collection', 'blog'],
    ['/blog/post/', 'article', 'article'],
    ['/products/item-1/', 'product', 'product'],
    ['/headphones/', 'collection', 'collection'],
    ['/videos/factory-overview/', 'marketing', 'video'],
  ] as const) {
    assert.equal(
      webVitalsPage({ ...page, kind, canonicalPath: path }, origin, '5fb2287d', '100')?.template,
      expected,
    );
  }
  for (const percent of [undefined, '0', '101', 'foo'])
    assert.equal(webVitalsPage(page, origin, '5fb2287d', percent), undefined);
  assert.equal(webVitalsPage(page, origin, 'local', '100'), undefined);
});

const grant = { granted: true, audience: 'external' };
function browser(width = 390) {
  const doc = Object.assign(new EventTarget(), {
    visibilityState: 'visible',
    readyState: 'loading',
    body: { dataset: { webVitals: JSON.stringify(config) } },
  });
  const sent: Request[] = [];
  let consent: unknown = grant;
  let imports = 0;
  const win = Object.assign(new EventTarget(), {
    location: { origin, search: '', pathname: '/' },
    navigator: { webdriver: false, doNotTrack: '0', globalPrivacyControl: false },
    performance: { interactionCount: 0 },
    innerWidth: width,
    document: doc,
    localStorage: { getItem: (k: string) => (k === 'channel.performance.v1' ? 'yes' : null) },
    channelPerformanceConsent: () => consent,
    fetch: async (url: string, init: RequestInit) => {
      sent.push(new Request(new URL(url, origin), init));
      throw new Error('offline');
    },
  });
  let inp: (m: { value: number }) => void = () => {};
  const load = async () => {
    imports++;
    return {
      onLCP(cb: (m: { value: number }) => void) {
        cb({ value: 2200.55 });
      },
      onCLS(cb: (m: { value: number }) => void) {
        cb({ value: 0 });
      },
      onINP(cb: typeof inp) {
        inp = cb;
      },
    };
  };
  const start = (loader = load) => startWebVitals(win as unknown as Window, loader);
  const loaded = async () => {
    win.dispatchEvent(new Event('load'));
    await new Promise((resolve) => setImmediate(resolve));
  };
  const hide = () => {
    doc.visibilityState = 'hidden';
    doc.dispatchEvent(new Event('visibilitychange'));
  };
  return {
    win,
    sent,
    start,
    loaded,
    hide,
    imports: () => imports,
    report: (value: number) => inp({ value }),
    consent: (v: unknown) => {
      consent = v;
    },
  };
}

test('no observer import until load and external opt-in, fail closed on unknown decisions and tests', async () => {
  for (const consent of [
    null,
    undefined,
    true,
    { granted: false, audience: 'external' },
    { granted: true, audience: 'internal' },
    { granted: true },
  ]) {
    const b = browser();
    b.consent(consent);
    b.start();
    await b.loaded();
    assert.equal(b.imports(), 0);
  }
  for (const change of [
    (w: ReturnType<typeof browser>['win']) => {
      Object.assign(w.localStorage, { 'channel.user': 'staff' });
    },
    (w: ReturnType<typeof browser>['win']) => {
      w.localStorage.getItem = () => null;
    },
    (w: ReturnType<typeof browser>['win']) => {
      w.navigator.webdriver = true;
    },
    (w: ReturnType<typeof browser>['win']) => {
      w.navigator.doNotTrack = '1';
    },
    (w: ReturnType<typeof browser>['win']) => {
      w.navigator.globalPrivacyControl = true;
    },
    (w: ReturnType<typeof browser>['win']) => {
      w.location.origin = 'https://preview.invalid';
    },
    (w: ReturnType<typeof browser>['win']) => {
      w.location.search = '?preview=1';
    },
  ]) {
    const b = browser();
    change(b.win);
    b.start();
    await b.loaded();
    assert.equal(b.imports(), 0);
  }
});
test('phone and desktop, offline rejection, one anonymous POST and distinct INP states', async () => {
  for (const [width, interaction] of [
    [390, 'none'],
    [1440, 'measured'],
    [1440, 'unavailable'],
  ] as const) {
    const b = browser(width);
    b.start();
    assert.equal(b.imports(), 0);
    await b.loaded();
    assert.equal(b.imports(), 1);
    if (interaction === 'measured') b.report(128);
    if (interaction === 'unavailable') b.win.performance.interactionCount = 2;
    assert.equal(b.sent.length, 0);
    b.hide();
    b.hide();
    assert.equal(b.sent.length, 1);
    const req = b.sent[0];
    assert.ok(req);
    assert.equal(req.url, `${origin}/api/web-vitals`);
    assert.equal(req.credentials, 'omit');
    assert.equal(req.redirect, 'error');
    assert.equal(req.referrerPolicy, 'no-referrer');
    assert.equal(req.keepalive, true);
    assert.deepEqual(await req.json(), {
      template: 'home',
      device: width === 390 ? 'mobile' : 'desktop',
      version: '5fb2287d',
      lcpMs: 2201,
      cls: 0,
      inpMs: interaction === 'measured' ? 128 : null,
      interaction,
      consent: true,
    });
  }
});
test('a failed download, withdrawal or changed consent before send discards the visit', async () => {
  const failed = browser();
  failed.start(async () => {
    throw new Error('disconnected');
  });
  await failed.loaded();
  failed.hide();
  assert.equal(failed.sent.length, 0);
  for (const signal of [true, false]) {
    const b = browser();
    b.start();
    await b.loaded();
    b.consent(null);
    if (signal) {
      b.win.dispatchEvent(new Event('channel:performance-consent-change'));
      b.consent(grant);
    }
    b.hide();
    assert.equal(b.sent.length, 0);
  }
});

test('clearing the preference in a different tab or signing in ends the current page sample', async () => {
  for (const event of [
    Object.assign(new Event('storage'), { key: 'channel.performance.v1' }),
    Object.assign(new Event('storage'), { key: null }),
    new Event('channel:auth'),
  ]) {
    const b = browser();
    b.start();
    await b.loaded();
    b.win.dispatchEvent(event);
    b.hide();
    assert.equal(b.sent.length, 0);
  }
});
