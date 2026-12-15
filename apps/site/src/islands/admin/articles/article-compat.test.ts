import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyArticle } from './ArticleForm.tsx';
import {
  ARTICLE_INTENT_UI_ENABLED,
  buildV1ArticleListPayload,
  buildV1ArticleWriteContent,
  buildV2ArticleListPayload,
  buildV2ArticleWriteContent,
} from './article-compat.ts';

test('default admin articles UI mode keeps PR #94 v2 category support enabled', () => {
  assert.equal(ARTICLE_INTENT_UI_ENABLED, true);
  assert.deepEqual(buildV2ArticleListPayload('oem', 'cursor-1', 'oem-development'), {
    operation: 'list',
    includeIntent: true,
    query: 'oem',
    limit: 20,
    intent: 'oem-development',
    cursor: 'cursor-1',
  });
  assert.deepEqual(buildV2ArticleListPayload('', null, 'none'), {
    operation: 'list',
    includeIntent: true,
    query: '',
    limit: 20,
    uncategorized: true,
  });
  const written = buildV2ArticleWriteContent(emptyArticle(), 'quality');
  assert.equal(written.intent, 'quality');
});

test('isolated v1 admin articles mode omits v2 intent fields from list and save payloads', () => {
  assert.deepEqual(buildV1ArticleListPayload('oem', 'cursor-1'), {
    operation: 'list',
    query: 'oem',
    limit: 20,
    cursor: 'cursor-1',
  });
  assert.deepEqual(buildV1ArticleListPayload('', null), {
    operation: 'list',
    query: '',
    limit: 20,
  });
  const base = { ...emptyArticle(), title: 'V1 article', intent: 'quality' as const };
  const written = buildV1ArticleWriteContent(base);
  assert.equal(Object.hasOwn(written, 'intent'), false);
  assert.equal(written.title, 'V1 article');
});
