import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { VitalsReport, reportSchema } from './VitalsReport.tsx';

const dates = { from: '2026-12-18', through: '2026-12-24' };
const row = {
  template: 'product',
  device: 'mobile',
  version: 'aabbccdd',
  samples: 3,
  noInteraction: 2,
  inpUnavailable: 1,
  lcpMs: { n: 3, p75: 2230 },
  inpMs: { n: 0, p75: null },
  cls: { n: 2, p75: 0 },
};
function render(rows: unknown[]) {
  return renderToStaticMarkup(
    createElement(VitalsReport, { report: reportSchema.parse({ ...dates, rows }) }),
  );
}
test('no samples are not a pass, zero movement is measured, and missing interactions do not count', () => {
  assert.match(render([]), /No measurements/);
  const html = render([
    row,
    { ...row, device: 'desktop', inpMs: { n: 1, p75: 200 }, noInteraction: 2, inpUnavailable: 0 },
  ]);
  for (const label of [
    'desktop',
    'mobile',
    '2.23 s',
    '0.000',
    'No data',
    '200 ms',
    'n = 0',
    'n = 3',
  ])
    assert.ok(html.includes(label), label);
  assert.doesNotMatch(html, /Passed|Failed/);
  assert.throws(() => render([{ ...row, email: 'private@example.org' }]));
});
