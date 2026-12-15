import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { FallbackCatalogPreview } from './CatalogFamilyPage.tsx';

test('FallbackCatalogPreview degrades cleanly to plain card navigation when preview chunk fails', () => {
  let receivedOpen: unknown = 'sentinel';
  const html = renderToStaticMarkup(
    FallbackCatalogPreview({
      renderList: (open) => {
        receivedOpen = open;
        return 'plain-list-fallback';
      },
    }),
  );
  assert.equal(receivedOpen, undefined);
  assert.equal(html, 'plain-list-fallback');
});
