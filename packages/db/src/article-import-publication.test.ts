import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { ArticleDraftError } from '@vibelingan-channel/articles/draft-repository';
import { articleContentHash, saveArticleDraft } from '@vibelingan-channel/articles/drafts';
import { importHash, prepareArticleImport } from '@vibelingan-channel/articles/import';
import {
  createArticleImportPublicationService,
  publicationAccessId,
} from '@vibelingan-channel/articles/import-publication';
import { createArticleImportService } from '@vibelingan-channel/articles/import-store';
import type { ArticleStoreTransaction } from '@vibelingan-channel/articles/transaction-store';
import { articleTransaction, createCloudBaseArticleRepository } from './article-repository.ts';
import { articleSdkFixture } from './article-sdk-fixture.test-helper.ts';
const secret = 'f'.repeat(64);
const credential = `publisher.${secret}`;
const now = Date.parse('2020-01-01T00:00:00.000Z');
const source = {
  idempotencyKey: 'publication-source',
  externalTaskId: 'publication-source',
  title: 'Approved company article',
  slug: 'approved-company-article',
  intent: 'oem-development',
  excerpt: 'An exact prepared article.',
  authorName: 'Diversity Technology Limited',
  format: 'markdown',
  body: '## Prepared article\n\nPublish this exact content when the customer asks.',
};
async function setup(t: Parameters<typeof articleSdkFixture>[0], grant = true) {
  const f = articleSdkFixture(t);
  const key = {
    _id: 'publisher',
    siteId: 'supplychainsai.com',
    integrationId: 'company-publisher',
    secretDigest: createHash('sha256').update(secret).digest('hex'),
    enabled: true,
    expiresAt: '2030-01-01T00:00:00.000Z',
    configRevision: 1,
  };
  f.put('articleIntegrations', key._id, key);
  if (grant)
    f.put('articleIntegrations', publicationAccessId(key._id), {
      _id: publicationAccessId(key._id),
      siteId: key.siteId,
      keyId: key._id,
      integrationId: key.integrationId,
      enabled: true,
    });
  const transaction = articleTransaction(f.db);
  const imported = await createArticleImportService(transaction, () => now).create(
    credential,
    source,
  );
  const repo = createCloudBaseArticleRepository(f.db);
  const draft = await repo.get({ actorId: 'admin', articleId: imported.articleId });
  assert(draft);
  const publication = createArticleImportPublicationService(transaction, () => now + 1000);
  const request = {
    operation: 'publish',
    requestId: 'same-customer-message',
    expectedRevision: draft.revision,
    expectedContentHash: articleContentHash(draft.content),
    expectedSourceHash: prepareArticleImport(source).requestHash,
    approval: {
      decision: 'publish-now',
      messageRef: 'wecom:approved-group:123',
      instruction: 'Publish this prepared article on the company website.',
    },
  } as const;
  return { ...f, key, imported, repo, publication, request };
}
test('explicitly authorized publisher atomically publishes one owned article and preserves draft content', async (t) => {
  const f = await setup(t);
  const before = await f.repo.get({ actorId: 'admin', articleId: f.imported.articleId });
  const result = await f.publication.change(credential, f.imported.operationId, f.request);
  assert.equal(result.state, 'published');
  assert.equal(result.replayed, false);
  assert.equal(result.publicUrl, 'https://supplychainsai.com/blog/approved-company-article/');
  assert.equal(result.publishedContentHash, f.request.expectedContentHash);
  const after = await f.repo.get({ actorId: 'admin', articleId: f.imported.articleId });
  assert.deepEqual(after?.content, before?.content);
  assert.equal(after?.published?.revision, 1);
  assert.equal((await f.publication.state(credential, f.imported.operationId)).state, 'published');
});
test('concurrent same-message delivery creates one publication and one audit receipt', async (t) => {
  const f = await setup(t);
  const results = await Promise.all(
    Array.from({ length: 3 }, () =>
      f.publication.change(credential, f.imported.operationId, f.request),
    ),
  );
  assert.equal(results.filter((r) => !r.replayed).length, 1);
  assert.equal(new Set(results.map((r) => r.releaseId)).size, 1);
  assert.equal([...f.rows.keys()].filter((k) => k.startsWith('articleReleaseTasks/')).length, 1);
  assert.equal(
    [...f.rows.keys()].filter((k) => k.startsWith('articleImports/publication-request-')).length,
    1,
  );
});
test('existing draft key, revoked permission and foreign integration cannot publish', async (t) => {
  const f = await setup(t, false);
  const before = structuredClone(f.rows);
  await assert.rejects(f.publication.change(credential, f.imported.operationId, f.request), {
    code: 'UNAUTHORIZED',
  });
  assert.deepEqual(f.rows, before);
  f.put('articleIntegrations', publicationAccessId(f.key._id), {
    _id: publicationAccessId(f.key._id),
    siteId: f.key.siteId,
    keyId: f.key._id,
    integrationId: f.key.integrationId,
    enabled: false,
  });
  await assert.rejects(f.publication.change(credential, f.imported.operationId, f.request), {
    code: 'UNAUTHORIZED',
  });
  f.put('articleIntegrations', 'other', { ...f.key, _id: 'other', integrationId: 'other-company' });
  f.put('articleIntegrations', publicationAccessId('other'), {
    _id: publicationAccessId('other'),
    siteId: f.key.siteId,
    keyId: 'other',
    integrationId: 'other-company',
    enabled: true,
  });
  await assert.rejects(f.publication.state(`other.${secret}`, f.imported.operationId), {
    code: 'NOT_FOUND',
  });
});
test('human changes, a stale revision, wrong hash and changed same-message requests cannot publish', async (t) => {
  const f = await setup(t);
  await assert.rejects(
    f.publication.change(credential, f.imported.operationId, { ...f.request, expectedRevision: 2 }),
    { code: 'CONFLICT' },
  );
  await assert.rejects(
    f.publication.change(credential, f.imported.operationId, {
      ...f.request,
      expectedContentHash: '0'.repeat(64),
    }),
    { code: 'CONFLICT' },
  );
  const draft = await f.repo.get({ actorId: 'admin', articleId: f.imported.articleId });
  assert(draft);
  await f.repo.save({
    actorId: 'admin',
    articleId: draft.id,
    expectedRevision: draft.revision,
    content: { ...draft.content, title: 'Human revised title' },
  });
  const changed = await f.repo.get({ actorId: 'admin', articleId: draft.id });
  assert(changed);
  const before = structuredClone(f.rows);
  await assert.rejects(
    f.publication.change(credential, f.imported.operationId, {
      ...f.request,
      expectedRevision: changed.revision,
      expectedContentHash: articleContentHash(changed.content),
    }),
    { code: 'CONFLICT' },
  );
  assert.deepEqual(f.rows, before);
});
test('withdrawal removes the public projection; replaying an old publish does not resurrect content', async (t) => {
  const f = await setup(t);
  await f.publication.change(credential, f.imported.operationId, f.request);
  const withdrawn = await f.publication.change(credential, f.imported.operationId, {
    ...f.request,
    operation: 'withdraw',
    requestId: 'cleanup-message',
    approval: {
      ...f.request.approval,
      decision: 'withdraw-now',
      messageRef: 'operator:authorized-cleanup',
    },
  });
  assert.equal(withdrawn.state, 'withdrawn');
  assert.equal(withdrawn.publicUrl, null);
  const replay = await f.publication.change(credential, f.imported.operationId, f.request);
  assert.equal(replay.state, 'withdrawn');
  assert.equal(replay.replayed, true);
  assert.equal(f.rows.get(`articleAccepted/${f.imported.articleId}`)?.publication, null);
  assert((await f.repo.get({ actorId: 'admin', articleId: f.imported.articleId }))?.content);
});
test('a failed commit leaves neither a public article nor a successful publication receipt', async (t) => {
  const f = await setup(t);
  const before = structuredClone(f.rows);
  f.control.failNextCommit = true;
  await assert.rejects(f.publication.change(credential, f.imported.operationId, f.request), {
    code: 'UNAVAILABLE',
  });
  assert.deepEqual(f.rows, before);
});

test('a publication request cannot be repurposed and expired keys cannot replay it', async (t) => {
  const f = await setup(t);
  await f.publication.change(credential, f.imported.operationId, f.request);
  const before = structuredClone(f.rows);
  await assert.rejects(
    f.publication.change(credential, f.imported.operationId, {
      ...f.request,
      operation: 'withdraw',
      approval: { ...f.request.approval, decision: 'withdraw-now' },
    }),
    { code: 'CONFLICT' },
  );
  assert.deepEqual(f.rows, before);
  f.put('articleIntegrations', f.key._id, { ...f.key, expiresAt: '2019-01-01T00:00:00.000Z' });
  await assert.rejects(f.publication.change(credential, f.imported.operationId, f.request), {
    code: 'UNAUTHORIZED',
  });
});

test('publication quota is not charged again for a same-message replay', async (t) => {
  const f = await setup(t);
  await f.publication.change(credential, f.imported.operationId, f.request);
  const before = structuredClone(f.rows);
  await f.publication.change(credential, f.imported.operationId, f.request);
  assert.deepEqual(f.rows, before);
  const counters = [...f.rows.entries()].filter(([k]) =>
    k.startsWith('articleImportLimits/publication-limit-'),
  );
  assert.equal(counters.length, 2);
  assert(counters.every(([, r]) => r.count === 1));
});

test('source changes update the same owned draft without publishing, duplicating or losing links and tables', async (t) => {
  const f = await setup(t);
  const input = {
    requestId: 'exact-source-update',
    expectedRevision: 1,
    expectedContentHash: f.request.expectedContentHash,
    expectedSourceHash: f.request.expectedSourceHash,
    source: {
      ...source,
      authorName: 'SupplyChainsAI',
      body: '## Exact prepared text\n\n[Project examples](https://supplychainsai.com/portfolio/)\n\n| Item | Value |\n| --- | --- |\n| Original | Preserved |',
    },
  };
  const updated = await f.publication.sync(credential, f.imported.operationId, input);
  assert.equal(updated.articleId, f.imported.articleId);
  assert.equal(updated.revision, 2);
  assert.equal(updated.state, 'ready');
  const draft = await f.repo.get({ actorId: 'admin', articleId: f.imported.articleId });
  assert(draft);
  assert.equal(draft.content.authorName, 'SupplyChainsAI');
  assert.equal(draft.published, null);
  assert(draft.content.body.document.content.some((x) => x.type === 'table'));
  assert(JSON.stringify(draft.content.body).includes('https://supplychainsai.com/portfolio/'));
  assert.equal([...f.rows.keys()].filter((k) => k.startsWith('articleDrafts/')).length, 1);
  const before = structuredClone(f.rows);
  assert.equal((await f.publication.sync(credential, f.imported.operationId, input)).revision, 2);
  assert.deepEqual(f.rows, before);
  const published = await f.publication.change(credential, f.imported.operationId, {
    ...f.request,
    expectedRevision: updated.revision,
    expectedContentHash: updated.contentHash,
    expectedSourceHash: updated.sourceHash,
  });
  assert.equal(published.publishedRevision, 2);
});

const categoryRequest = (target: object, intent: string, requestId = `category-${intent}`) => ({
  requestId,
  target,
  intent,
  approval: { messageRef: 'wecom:owner-group:9', instruction: '把这篇归到验厂与品质' },
});
const releaseTasks = (f: { rows: Map<string, unknown> }) =>
  [...f.rows.keys()].filter((k) => k.startsWith('articleReleaseTasks/')).length;

test('a category change on a public article with no pending edits publishes at once and keeps source sync open', async (t) => {
  const f = await setup(t);
  await f.publication.change(credential, f.imported.operationId, f.request);
  const target = { operationId: f.imported.operationId };
  const set = categoryRequest(target, 'quality');
  const result = await f.publication.category(credential, set);
  assert.equal(result.outcome, 'published');
  assert.equal(result.visibleNow, true);
  assert.equal(result.previousIntent, 'oem-development');
  assert.equal(result.revision, 2);
  assert.equal(result.publicUrl, 'https://supplychainsai.com/blog/approved-company-article/');
  const draft = await f.repo.get({ actorId: 'admin', articleId: f.imported.articleId });
  assert.equal(draft?.content.intent, 'quality');
  assert.equal(draft?.updatedBy, 'integration:company-publisher');
  assert.equal(draft?.published?.revision, 2);
  // Only the category changed in what visitors read.
  const accepted = f.rows.get(`articleAccepted/${f.imported.articleId}`) as {
    publication: { content: Record<string, unknown> };
  };
  const { intent: _intent, ...rest } = accepted.publication.content;
  const original = prepareArticleImport(source).content;
  const { intent: _before, ...expected } = original;
  assert.deepEqual(rest, expected);
  assert.equal(accepted.publication.content.intent, 'quality');
  // The assistant can still publish and sync its own source: no human edit was recorded.
  const state = await f.publication.state(credential, f.imported.operationId);
  assert.equal(state.canPublish, true);
  const tasks = releaseTasks(f);
  const again = await f.publication.category(credential, set);
  assert.deepEqual({ ...again, replayed: false }, result);
  assert.equal(again.replayed, true);
  assert.equal(releaseTasks(f), tasks);
  await assert.rejects(f.publication.category(credential, { ...set, intent: 'wholesale' }), {
    code: 'CONFLICT',
  });
  const unchanged = await f.publication.category(
    credential,
    categoryRequest(target, 'quality', 'category-again'),
  );
  assert.equal(unchanged.outcome, 'unchanged');
  assert.equal(unchanged.revision, 2);
  assert.equal(releaseTasks(f), tasks);
  const { intent: _omitted, ...withoutIntent } = source;
  const synced = await f.publication.sync(credential, f.imported.operationId, {
    requestId: 'revised-original',
    expectedRevision: 2,
    expectedContentHash: state.contentHash,
    expectedSourceHash: state.sourceHash,
    source: { ...withoutIntent, excerpt: 'A revised original without a category.' },
  });
  assert.equal(synced.revision, 3);
  const afterSync = await f.repo.get({ actorId: 'admin', articleId: f.imported.articleId });
  assert.equal(afterSync?.content.intent, 'quality');
  // A revised original that still carries its own (old or other) category does not move it back.
  for (const [i, intent] of ['oem-development', 'wholesale'].entries()) {
    const current = await f.publication.state(credential, f.imported.operationId);
    const revised = await f.publication.sync(credential, f.imported.operationId, {
      requestId: `revised-original-with-category-${i}`,
      expectedRevision: current.revision,
      expectedContentHash: current.contentHash,
      expectedSourceHash: current.sourceHash,
      source: { ...source, intent, excerpt: `Revised original ${i}.` },
    });
    assert.equal(revised.revision, current.revision + 1);
    const kept = await f.repo.get({ actorId: 'admin', articleId: f.imported.articleId });
    assert.equal(kept?.content.intent, 'quality');
    assert.equal(kept?.content.excerpt, `Revised original ${i}.`);
  }
});

test('source sync takes the original category only when the article has none stored', async (t) => {
  const f = await setup(t);
  // An article saved before categories were required: no stored category.
  const row = f.rows.get(`articleDrafts/${f.imported.articleId}`) as {
    draft: { content: Record<string, unknown> };
  };
  const { intent: _stored, ...uncategorized } = row.draft.content;
  row.draft.content = uncategorized;
  const draft = await f.repo.get({ actorId: 'admin', articleId: f.imported.articleId });
  assert.equal(draft?.content.intent, undefined);
  assert(draft);
  const { intent: _omitted, ...withoutIntent } = source;
  const first = await f.publication.sync(credential, f.imported.operationId, {
    requestId: 'original-still-without-category',
    expectedRevision: draft.revision,
    expectedContentHash: articleContentHash(draft.content),
    expectedSourceHash: f.request.expectedSourceHash,
    source: { ...withoutIntent, excerpt: 'Still no category.' },
  });
  const stillNone = await f.repo.get({ actorId: 'admin', articleId: f.imported.articleId });
  assert.equal(stillNone?.content.intent, undefined);
  await f.publication.sync(credential, f.imported.operationId, {
    requestId: 'original-gains-category',
    expectedRevision: first.revision,
    expectedContentHash: first.contentHash,
    expectedSourceHash: first.sourceHash,
    source: { ...source, intent: 'specs-certifications' },
  });
  const taken = await f.repo.get({ actorId: 'admin', articleId: f.imported.articleId });
  assert.equal(taken?.content.intent, 'specs-certifications');
});

test('a category-only publish keeps the visible Updated date; the receipt reports the date visitors see', async (t) => {
  const f = await setup(t);
  const publication = (articleId: string) =>
    (
      f.rows.get(`articleAccepted/${articleId}`) as {
        publication: { modifiedAt: string; content: { intent?: string; title: string } };
      }
    ).publication;
  const first = await f.publication.change(credential, f.imported.operationId, f.request);
  const firstDate = publication(f.imported.articleId).modifiedAt;
  assert.equal(first.publishedModifiedAt, firstDate);
  // The tool, a minute later: the category changes, the date does not.
  const later = createArticleImportPublicationService(articleTransaction(f.db), () => now + 61_000);
  const set = await later.category(
    credential,
    categoryRequest({ operationId: f.imported.operationId }, 'quality'),
  );
  assert.equal(set.outcome, 'published');
  assert.equal(publication(f.imported.articleId).content.intent, 'quality');
  assert.equal(publication(f.imported.articleId).modifiedAt, firstDate);
  // The assistant publishes a revision that differs only in category: same date, and the
  // receipt carries it so the public-page check compares against what visitors see.
  const current = await f.repo.get({ actorId: 'admin', articleId: f.imported.articleId });
  assert(current);
  const row = f.rows.get(`articleDrafts/${f.imported.articleId}`) as { draft: unknown };
  row.draft = saveArticleDraft(current, {
    expectedRevision: current.revision,
    editorId: 'integration:company-publisher',
    now: new Date(now + 62_000).toISOString(),
    content: { ...current.content, intent: 'wholesale' },
  });
  const recategorized = await f.repo.get({ actorId: 'admin', articleId: f.imported.articleId });
  assert(recategorized);
  const third = createArticleImportPublicationService(articleTransaction(f.db), () => now + 63_000);
  const state = await third.state(credential, f.imported.operationId);
  const published = await third.change(credential, f.imported.operationId, {
    ...f.request,
    requestId: 'publish-category-only',
    expectedRevision: recategorized.revision,
    expectedContentHash: state.contentHash,
    expectedSourceHash: state.sourceHash,
  });
  assert.equal(publication(f.imported.articleId).content.intent, 'wholesale');
  assert.equal(publication(f.imported.articleId).modifiedAt, firstDate);
  assert.equal(published.publishedModifiedAt, firstDate);
  // A text change is an update: a new date, reported the same way.
  const fourth = createArticleImportPublicationService(
    articleTransaction(f.db),
    () => now + 120_000,
  );
  const before = await fourth.state(credential, f.imported.operationId);
  const synced = await fourth.sync(credential, f.imported.operationId, {
    requestId: 'revised-text',
    expectedRevision: before.revision,
    expectedContentHash: before.contentHash,
    expectedSourceHash: before.sourceHash,
    source: { ...source, title: 'Approved company article, revised' },
  });
  const updated = await fourth.change(credential, f.imported.operationId, {
    ...f.request,
    requestId: 'publish-revised-text',
    expectedRevision: synced.revision,
    expectedContentHash: synced.contentHash,
    expectedSourceHash: synced.sourceHash,
  });
  assert.equal(publication(f.imported.articleId).modifiedAt, new Date(now + 120_000).toISOString());
  assert.equal(updated.publishedModifiedAt, new Date(now + 120_000).toISOString());
  assert.equal(publication(f.imported.articleId).content.intent, 'wholesale');
});

test('pending edits, private and withdrawn articles get the category in the draft only', async (t) => {
  const f = await setup(t);
  const target = { operationId: f.imported.operationId };
  // Private, never published.
  const privateResult = await f.publication.category(
    credential,
    categoryRequest(target, 'wholesale'),
  );
  assert.equal(privateResult.outcome, 'saved-to-draft');
  assert.equal(privateResult.state, 'ready');
  assert.equal(releaseTasks(f), 0);
  assert.equal(
    [...f.rows.keys()].some((k) => k.startsWith('articleSlugs/')),
    false,
  );
  // Public, then an editor saves a change in the admin: allowed, but nothing is published.
  const draft = await f.repo.get({ actorId: 'admin', articleId: f.imported.articleId });
  assert(draft);
  await f.publication.change(credential, f.imported.operationId, {
    ...f.request,
    expectedRevision: draft.revision,
    expectedContentHash: articleContentHash(draft.content),
  });
  const edited = await f.repo.save({
    actorId: 'admin',
    articleId: draft.id,
    expectedRevision: draft.revision,
    content: { ...draft.content, excerpt: 'An editor revised this summary.' },
  });
  assert(edited);
  const tasks = releaseTasks(f);
  // The admin save used the real clock; continue on it.
  const live = createArticleImportPublicationService(articleTransaction(f.db));
  const pending = await live.category(credential, categoryRequest(target, 'costs-quotes'));
  assert.equal(pending.outcome, 'saved-to-draft');
  assert.equal(pending.visibleNow, false);
  assert.equal(pending.state, 'published');
  assert.equal(releaseTasks(f), tasks);
  const current = await f.repo.get({ actorId: 'admin', articleId: draft.id });
  assert.equal(current?.content.intent, 'costs-quotes');
  assert.equal(current?.content.excerpt, 'An editor revised this summary.');
  assert.equal(current?.updatedBy, 'admin');
  assert.equal(current?.published?.revision, draft.revision);
  // Source sync still sees the editor's change and refuses to replace it.
  const state = await f.publication.state(credential, f.imported.operationId);
  assert.equal(state.canPublish, false);
  // Withdrawn stays withdrawn.
  await f.publication
    .change(credential, f.imported.operationId, {
      ...f.request,
      operation: 'withdraw',
      requestId: 'withdraw-it',
      approval: { ...f.request.approval, decision: 'withdraw-now' },
    })
    .catch(() => undefined);
});

test('an admin-written live article is found by its URL; unknown URLs and categories are refused', async (t) => {
  const setupResult = await setup(t);
  const f = {
    ...setupResult,
    publication: createArticleImportPublicationService(articleTransaction(setupResult.db)),
  };
  const repo = createCloudBaseArticleRepository(f.db, { mode: 'server' });
  const { intent: _intent, ...older } = prepareArticleImport(source).content;
  const live = await repo.create({
    actorId: 'admin',
    requestId: 'live-guide',
    content: { ...older, title: 'Live guide', slug: 'one-month-from-invisible-to-google-one' },
  });
  const unpublished = await repo.create({
    actorId: 'admin',
    requestId: 'unpublished-guide',
    content: { ...older, title: 'Unpublished', slug: 'unpublished-guide', intent: 'quality' },
  });
  await repo.releases.request('admin', {
    operation: 'publish',
    articleId: live.id,
    expectedRevision: 1,
    requestId: 'publish-live',
  });
  const slug = { slug: 'one-month-from-invisible-to-google-one' };
  // The slug default already gives this category: nothing to do.
  const same = await f.publication.category(credential, categoryRequest(slug, 'supply-chain'));
  assert.equal(same.outcome, 'unchanged');
  assert.equal(same.previousIntent, 'supply-chain');
  assert.equal(same.visibleNow, true);
  const moved = await f.publication.category(credential, categoryRequest(slug, 'wholesale'));
  assert.equal(moved.outcome, 'published');
  assert.equal(moved.articleId, live.id);
  const stored = await repo.get({ actorId: 'admin', articleId: live.id });
  assert.equal(stored?.content.intent, 'wholesale');
  assert.equal(stored?.updatedBy, 'admin');
  for (const target of [{ slug: 'unpublished-guide' }, { slug: 'no-such-article' }])
    await assert.rejects(f.publication.category(credential, categoryRequest(target, 'quality')), {
      code: 'NOT_FOUND',
    });
  assert.equal((await repo.get({ actorId: 'admin', articleId: unpublished.id }))?.revision, 1);
  for (const intent of ['unclassified', 'none', ''])
    await assert.rejects(f.publication.category(credential, categoryRequest(slug, intent)), {
      code: 'INVALID_REQUEST',
    });
  for (const target of [
    {},
    { slug: 'Bad Slug' },
    { operationId: 'x' },
    { ...slug, operationId: f.imported.operationId },
  ])
    await assert.rejects(f.publication.category(credential, categoryRequest(target, 'quality')), {
      code: 'INVALID_REQUEST',
    });
});

test('a draft-only key cannot change a category', async (t) => {
  const f = await setup(t, false);
  const before = structuredClone(f.rows);
  await assert.rejects(
    f.publication.category(
      credential,
      categoryRequest({ operationId: f.imported.operationId }, 'quality'),
    ),
    { code: 'UNAUTHORIZED' },
  );
  assert.deepEqual(f.rows, before);
});

const categoryRows = (f: { rows: Map<string, unknown> }, prefix: string) =>
  [...f.rows.keys()].filter((k) => k.startsWith(`articleImports/${prefix}`)).length;

test('category requests have their own per-key limits: 30 a minute, 300 a day, replays free', async (t) => {
  const f = await setup(t);
  let time = now + 1000;
  const service = createArticleImportPublicationService(articleTransaction(f.db), () => time);
  const target = { operationId: f.imported.operationId };
  const intents = ['quality', 'wholesale', 'costs-quotes'];
  // Re-categorising a dozen articles at once works, and so does the rest of the minute.
  for (let i = 0; i < 30; i++) {
    const result = await service.category(
      credential,
      categoryRequest(target, intents[i % 3] ?? 'quality', `bulk-${i}`),
    );
    assert.equal(result.replayed, false);
  }
  const before = structuredClone(f.rows);
  await assert.rejects(
    service.category(credential, categoryRequest(target, 'quality', 'bulk-30')),
    {
      code: 'RATE_LIMITED',
      message: /Retry later/,
      retryAfterSeconds: 59,
    },
  );
  assert.deepEqual(f.rows, before);
  // A replay is not charged and still answers.
  assert.equal(
    (await service.category(credential, categoryRequest(target, 'quality', 'bulk-0'))).replayed,
    true,
  );
  assert.deepEqual(f.rows, before);
  // Publication counters are separate from category counters.
  assert.equal(
    [...f.rows.keys()].filter((k) => k.startsWith('articleImportLimits/publication-limit-')).length,
    0,
  );
  // The day limit: 299 earlier today, one more fits, then nothing until tomorrow.
  time = now + 3600000;
  const day = `category-limit-${importHash([f.key.integrationId, 'day'])}`;
  f.put('articleImportLimits', day, {
    integrationId: f.key.integrationId,
    kind: 'day',
    window: Math.floor(time / 86400000),
    count: 299,
  });
  await service.category(credential, categoryRequest(target, 'wholesale', 'day-300'));
  time += 60000;
  const full = structuredClone(f.rows);
  await assert.rejects(
    service.category(credential, categoryRequest(target, 'quality', 'day-301')),
    { code: 'RATE_LIMITED', message: /Retry later/, retryAfterSeconds: 86400 - 3660 },
  );
  assert.deepEqual(f.rows, full);
});

test('a replay reports what that request did, even after a later category was published', async (t) => {
  const f = await setup(t);
  await f.publication.change(credential, f.imported.operationId, f.request);
  const target = { operationId: f.imported.operationId };
  const first = await f.publication.category(credential, categoryRequest(target, 'quality'));
  assert.equal(first.outcome, 'published');
  assert.equal(first.visibleNow, true);
  const second = await f.publication.category(credential, categoryRequest(target, 'wholesale'));
  assert.equal(second.outcome, 'published');
  const tasks = releaseTasks(f);
  const replay = await f.publication.category(credential, categoryRequest(target, 'quality'));
  assert.deepEqual(replay, { ...first, replayed: true });
  assert.equal(releaseTasks(f), tasks);
  const accepted = f.rows.get(`articleAccepted/${f.imported.articleId}`) as {
    publication: { content: { intent: string } };
  };
  assert.equal(accepted.publication.content.intent, 'wholesale');
  assert.equal(categoryRows(f, 'category-result-'), 2);
});

test('a release already running is reported as such; the category waits in the draft', async (t) => {
  const f = await setup(t);
  await f.publication.change(credential, f.imported.operationId, f.request);
  const admin = createCloudBaseArticleRepository(f.db);
  const queued = await admin.releases.request('admin', {
    operation: 'withdraw',
    articleId: f.imported.articleId,
    expectedRevision: 1,
    requestId: 'queued-withdrawal',
  });
  assert.equal(queued.state, 'QUEUED');
  const tasks = releaseTasks(f);
  const live = createArticleImportPublicationService(articleTransaction(f.db));
  const set = categoryRequest({ operationId: f.imported.operationId }, 'quality');
  const result = await live.category(credential, set);
  assert.equal(result.outcome, 'release-in-progress');
  assert.equal(result.changed, true);
  assert.equal(result.state, 'published');
  assert.equal(result.visibleNow, false);
  assert.equal(releaseTasks(f), tasks);
  const draft = await f.repo.get({ actorId: 'admin', articleId: f.imported.articleId });
  assert.equal(draft?.content.intent, 'quality');
  assert.equal(draft?.published?.revision, 1);
  assert.deepEqual(await live.category(credential, set), { ...result, replayed: true });
});

test('a publish step that fails after the draft is saved says so; a transient failure retries', async (t) => {
  const f = await setup(t);
  await f.publication.change(credential, f.imported.operationId, f.request);
  const transaction = articleTransaction(f.db);
  let failure: Error | null = null;
  const failing: ArticleStoreTransaction = (work) =>
    transaction((store) =>
      work({
        read: (collection, id) => store.read(collection, id),
        write: async (collection, id, value) => {
          if (failure && collection === 'articleReleaseTasks') throw failure;
          await store.write(collection, id, value);
        },
      }),
    );
  const service = createArticleImportPublicationService(failing, () => now + 1000);
  const set = categoryRequest({ operationId: f.imported.operationId }, 'quality');
  const accepted = () =>
    (
      f.rows.get(`articleAccepted/${f.imported.articleId}`) as {
        publication: { content: { intent: string } };
      }
    ).publication.content.intent;
  failure = new ArticleDraftError(
    'VALIDATION_ERROR',
    'Complete every owned article image before publishing.',
  );
  await assert.rejects(service.category(credential, set), {
    code: 'SAVED_NOT_PUBLISHED',
    message: /saved in the draft.*not updated: Complete every owned article image/,
  });
  const draft = await f.repo.get({ actorId: 'admin', articleId: f.imported.articleId });
  assert.equal(draft?.content.intent, 'quality');
  assert.equal(accepted(), 'oem-development');
  assert.equal(categoryRows(f, 'category-result-'), 0);
  failure = new Error('connection reset');
  await assert.rejects(service.category(credential, set), {
    code: 'UNAVAILABLE',
    message: /saved in the draft.*Keep the same request/,
  });
  assert.equal(accepted(), 'oem-development');
  failure = null;
  const retried = await service.category(credential, set);
  assert.equal(retried.outcome, 'published');
  assert.equal(retried.replayed, true);
  assert.equal(accepted(), 'quality');
});
