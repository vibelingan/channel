import type { WebVitalsSample } from '@vibelingan-channel/shared/web-vitals';
import { choiceChanged, invalidatesSample, performanceAllowed } from './consent.ts';
import type { WebVitalsPage } from './page.ts';

declare global {
  interface Window {
    // Optional veto for an integrated consent manager or an internal test session.
    channelPerformanceConsent?: () => {
      granted: boolean;
      audience: 'external' | 'internal' | 'test';
    };
  }
}
type Subscribe = (callback: (metric: { value: number }) => void) => void;
type Loader = () => Promise<{ onLCP: Subscribe; onINP: Subscribe; onCLS: Subscribe }>;

export function startWebVitals(win: Window, load: Loader) {
  const doc = win.document;
  const raw = doc.body?.dataset.webVitals;
  if (!raw) return;
  let page: WebVitalsPage;
  try {
    page = JSON.parse(raw);
  } catch {
    return;
  }
  const allowed = () => {
    try {
      return (
        performanceAllowed(win) &&
        !win.navigator.webdriver &&
        page.origin === win.location.origin &&
        !/[?&](?:preview|test|debug)(?:[=&]|$)/i.test(win.location.search)
      );
    } catch {
      return false;
    }
  };
  if (doc.visibilityState !== 'visible' || !allowed() || !(Math.random() * 100 < page.percent))
    return;
  const device = win.innerWidth < 768 ? 'mobile' : 'desktop';
  let ended = false;
  function changed(event: StorageEvent) {
    if (invalidatesSample(event)) stop();
  }
  function stop() {
    ended = true;
    win.removeEventListener(choiceChanged, stop);
    win.removeEventListener('storage', changed);
    win.removeEventListener('channel:auth', stop);
    doc.removeEventListener('visibilitychange', flush);
    win.removeEventListener('load', begin);
  }
  let lcpMs: number | null = null;
  let inpMs: number | null = null;
  let cls: number | null = null;
  // web-vitals flushes pending observers in capture phase. Read the final values
  // in the document listener, once per document, even if a tab is restored.
  function flush() {
    if (doc.visibilityState !== 'hidden' || ended) return;
    stop();
    if (!allowed() || (lcpMs === null && inpMs === null && cls === null)) return;
    try {
      const sample: WebVitalsSample = {
        consent: true,
        template: page.template,
        device,
        version: page.version,
        lcpMs,
        cls,
        inpMs,
        interaction:
          inpMs !== null
            ? 'measured'
            : 'interactionCount' in win.performance && win.performance.interactionCount === 0
              ? 'none'
              : 'unavailable',
      };
      void win
        .fetch(`${win.location.origin}/api/web-vitals`, {
          method: 'POST',
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
          redirect: 'error',
          keepalive: true,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(sample),
        })
        .catch(() => {});
    } catch {
      /* A failed keepalive must never affect navigation. */
    }
  }
  async function begin() {
    if (ended || !allowed() || doc.visibilityState !== 'visible') return stop();
    try {
      const vitals = await load();
      if (ended || !allowed() || doc.visibilityState !== 'visible') return stop();
      vitals.onLCP(({ value }) => {
        if (!ended) lcpMs = Math.round(value);
      });
      vitals.onCLS(({ value }) => {
        if (!ended) cls = Math.round(value * 1000) / 1000;
      });
      vitals.onINP(({ value }) => {
        if (!ended) inpMs = Math.round(value);
      });
    } catch {
      stop();
    }
  }
  win.addEventListener(choiceChanged, stop);
  win.addEventListener('storage', changed);
  win.addEventListener('channel:auth', stop);
  doc.addEventListener('visibilitychange', flush);
  if (doc.readyState === 'complete') void begin();
  else win.addEventListener('load', begin, { once: true });
}
