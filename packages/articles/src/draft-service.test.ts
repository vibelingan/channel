import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ArticleRepository } from './draft-repository.ts';
import { executeArticleDraftRequest } from './draft-service.ts';
import { createArticleDraft } from './drafts.ts';

const body = { schemaVersion: 1, document: { type: 'doc', content: [] } };
function repository() {
  const calls: { operation: string; input: unknown }[] = [];
  const draft = createArticleDraft({
    id: 'article-1',
    editorId: 'admin',
    now: '2026-12-15T00:00:00.000Z',
    content: { title: 'Old draft', slug: 'old-draft', body },
  });
  const repo: ArticleRepository = {
    create: async (input) => {
      calls.push({ operation: 'create', input });
      return { ...draft, content: input.content };
    },
    get: async () => draft,
    save: async (input) => {
      calls.push({ operation: 'save', input });
      return { ...draft, revision: 2, content: input.content };
    },
    list: async (input) => {
      calls.push({ operation: 'list', input });
      return {
        items: [
          {
            id: 'article-1',
            revision: 1,
            title: 'Old draft',
            excerpt: '',
            authorName: '',
            createdAt: draft.createdAt,
            updatedAt: draft.updatedAt,
            published: null,
          },
        ],
        nextCursor: null,
      };
    },
    getPublication: async () => null,
  };
  return { repo, calls };
}

test('admin create and save are refused without one of the seven categories', async () => {
  const { repo, calls } = repository();
  const run = (input: unknown) => executeArticleDraftRequest(repo, 'admin', input);
  for (const content of [
    { title: 'A', slug: 'a', body },
    { title: 'A', slug: 'verify-hk-supplier-before-deposit', body },
  ]) {
    await assert.rejects(run({ operation: 'create', requestId: 'r', content }), {
      code: 'VALIDATION_ERROR',
      message: 'Choose one of the seven categories before saving this article.',
    });
    await assert.rejects(
      run({ operation: 'save', articleId: 'article-1', expectedRevision: 1, content }),
      { code: 'VALIDATION_ERROR', message: /seven categories/ },
    );
  }
  for (const intent of ['unclassified', 'none', '']) {
    await assert.rejects(
      run({
        operation: 'create',
        requestId: 'r',
        content: { title: 'A', slug: 'a', intent, body },
      }),
      { code: 'VALIDATION_ERROR' },
    );
  }
  assert.equal(calls.length, 0);
  const created = (await run({
    operation: 'create',
    requestId: 'r',
    content: { title: 'A', slug: 'a', intent: 'quality', body },
  })) as { content: { intent: string } };
  assert.equal(created.content.intent, 'quality');
  const saved = (await run({
    operation: 'save',
    articleId: 'article-1',
    expectedRevision: 1,
    content: { title: 'A', slug: 'a', intent: 'wholesale', body },
  })) as { content: { intent: string } };
  assert.equal(saved.content.intent, 'wholesale');
});

test('the list filter takes one of the seven or "No category yet", never a category value for it', async () => {
  const { repo, calls } = repository();
  const run = (input: object) =>
    executeArticleDraftRequest(repo, 'admin', { operation: 'list', ...input });
  await run({ uncategorized: true });
  await run({ intent: 'quality' });
  assert.deepEqual(
    calls.map(({ input }) => {
      const { intent, uncategorized } = input as { intent?: string; uncategorized?: boolean };
      return { intent, uncategorized };
    }),
    [
      { intent: undefined, uncategorized: true },
      { intent: 'quality', uncategorized: undefined },
    ],
  );
  for (const input of [
    { intent: 'unclassified' },
    { intent: 'none' },
    { uncategorized: false },
    { intent: 'quality', uncategorized: true },
  ])
    await assert.rejects(run(input), { code: 'VALIDATION_ERROR' });
  assert.equal(calls.length, 2);
});

test('an old admin bundle still receives the summary shape it validates', async () => {
  const { repo } = repository();
  const page = (await executeArticleDraftRequest(repo, 'admin', { operation: 'list' })) as {
    items: object[];
  };
  assert.deepEqual(Object.keys(page.items[0] ?? {}).sort(), [
    'authorName',
    'createdAt',
    'excerpt',
    'id',
    'published',
    'revision',
    'title',
    'updatedAt',
  ]);
});
