import type { WebVitalsSample } from '@vibelingan-channel/shared/web-vitals';
import type { PageDescriptor } from '../seo/page.ts';

export interface WebVitalsPage {
  origin: string;
  template: WebVitalsSample['template'];
  version: string;
  percent: number;
}

export function webVitalsConfigured(version: string | undefined, rate: string | undefined) {
  return Boolean(
    version && /^[a-f0-9]{8,40}$/.test(version) && rate && /^(?:[1-9]\d?|100)$/.test(rate),
  );
}

export function webVitalsPage(
  page: PageDescriptor,
  origin: string,
  version: string | undefined,
  rate: string | undefined,
): WebVitalsPage | undefined {
  if (
    page.robots !== 'index,follow' ||
    page.kind === 'utility' ||
    page.canonicalPath === '/privacy/' ||
    !version ||
    !webVitalsConfigured(version, rate)
  )
    return;
  const path = page.canonicalPath;
  const template =
    path === '/'
      ? 'home'
      : path.startsWith('/videos/')
        ? 'video'
        : path.startsWith('/blog/') && page.kind === 'collection'
          ? 'blog'
          : page.kind;
  return { origin, template, version, percent: Number(rate) };
}
