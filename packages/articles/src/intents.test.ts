import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ArticleContentSchema, parseArticleContent } from './article.ts';
import { articleContentHash } from './drafts.ts';
import { ArticleIntentSchema, effectiveArticleIntent, legacyArticleIntents } from './intents.ts';

const body = { schemaVersion: 1, document: { type: 'doc', content: [] } };

test('exactly seven categories exist and nothing else can be stored', () => {
  assert.deepEqual(ArticleIntentSchema.options, [
    'oem-development',
    'private-label',
    'costs-quotes',
    'quality',
    'supply-chain',
    'wholesale',
    'specs-certifications',
  ]);
  for (const intent of ['unclassified', 'none', '', null, 'Quality', ['quality']])
    assert.equal(
      ArticleContentSchema.safeParse({ title: 'A', slug: 'a', intent, body }).success,
      false,
    );
  assert.equal(
    parseArticleContent({ title: 'A', slug: 'a', intent: 'wholesale', body }).intent,
    'wholesale',
  );
});

test('content stored before categories were required parses without a key and hashes identically', () => {
  const stored = {
    title: 'A',
    slug: 'a',
    excerpt: '',
    authorName: '',
    seoTitle: '',
    seoDescription: '',
    body,
  };
  const parsed = parseArticleContent(stored);
  assert.equal(Object.hasOwn(parsed, 'intent'), false);
  assert.deepEqual(parsed, stored);
  assert.equal(articleContentHash(parsed), articleContentHash(parseArticleContent(parsed)));
});

// Every article live on supplychainsai.com on 2026-12-15. Each must have a category on day one
// without rewriting stored content.
const liveSlugs = [
  'cost-to-prototype-tool-and-land-a-product-from-china',
  'oem-project-brief-acceptance-40249243887',
  'component-shortage-one-stop-vs-multiple-suppliers',
  'private-label-odm-customization',
  'spec-sheet-and-certifications',
  'verify-chinese-supplier-quality-before-deposit',
  'oem-headphone-sample-inspection-wecom-20261027',
  'one-month-from-invisible-to-google-one',
  'private-label-to-real-brand-guide',
  'verify-hk-supplier-before-deposit',
  'prototype-to-mass-production-oem-odm',
  'wholesale-electronics-product-selection',
];

test('the twelve live articles resolve to one of the seven categories through their slug', () => {
  assert.equal(new Set(liveSlugs).size, 12);
  assert.deepEqual([...legacyArticleIntents.keys()].sort(), [...liveSlugs].sort());
  assert.equal(legacyArticleIntents.get('one-month-from-invisible-to-google-one'), 'supply-chain');
  for (const slug of liveSlugs) {
    const intent = effectiveArticleIntent({ slug });
    assert.ok(intent && ArticleIntentSchema.options.includes(intent), slug);
  }
});

test('a stored category wins over the slug default; neither leaves the category unknown', () => {
  assert.equal(
    effectiveArticleIntent({ slug: 'verify-hk-supplier-before-deposit', intent: 'wholesale' }),
    'wholesale',
  );
  assert.equal(effectiveArticleIntent({ slug: 'verify-hk-supplier-before-deposit' }), 'quality');
  assert.equal(effectiveArticleIntent({ slug: 'a-new-draft' }), undefined);
});
