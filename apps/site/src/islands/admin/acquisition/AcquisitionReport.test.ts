import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DASHBOARD_SECTIONS } from '../sections.ts';
import { AcquisitionReport } from './AcquisitionReport.tsx';

test('private report separates unavailable data from zeros and escapes Google text', () => {
  const period = {
    start: '2026-12-01',
    end: '2026-12-07',
    clicks: 0,
    impressions: 120,
    position: 2,
    ctr: 0,
    missing: [],
  };
  const html = renderToStaticMarkup(
    createElement(AcquisitionReport, {
      data: {
        current: period,
        previous: {
          ...period,
          missing: ['2026-12-01'],
          impressions: null,
          ctr: null,
          position: null,
          clicks: null,
        },
        weekly: period,
        latest: '2026-12-07',
        latestApi: null,
        today: '2026-12-10',
        dates: [],
        pairDays: 1,
        pairs: [
          {
            query: '<script>bad()</script>',
            page: '/oem',
            impressions: 5,
            clicks: 0,
            position: 2,
            group: 'review_result',
          },
        ],
        inquiries: null,
      },
    }),
  );
  assert.match(html, /120 \/ 200/);
  assert.match(html, /Incomplete/);
  assert.match(html, /Inquiries unavailable/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>/);
  assert.equal(DASHBOARD_SECTIONS.find((s) => s.custom === 'acquisition')?.adminOnly, true);
});
