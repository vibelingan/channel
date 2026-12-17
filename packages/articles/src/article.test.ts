import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ARTICLE_CONTENT_VERSION, ArticleContentSchema } from './article.ts';

// The fields each content version may carry. A new field needs a new version, because readers
// on the previous version reject it (see ARTICLE_CONTENT_VERSION).
const fieldsByVersion: Record<number, readonly string[]> = {
  1: ['title', 'slug', 'excerpt', 'authorName', 'seoTitle', 'seoDescription', 'body'],
  2: ['title', 'slug', 'excerpt', 'authorName', 'seoTitle', 'seoDescription', 'intent', 'body'],
};

test('the article content version changes whenever the content schema gains a field', () => {
  assert.deepEqual(
    Object.keys(ArticleContentSchema.shape).sort(),
    [...(fieldsByVersion[ARTICLE_CONTENT_VERSION] ?? [])].sort(),
    'Raise ARTICLE_CONTENT_VERSION and list the new field set under the new number.',
  );
});
