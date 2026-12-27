import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { handleArticleImportEvent } from '../../apps/functions/article-import/src/http-adapter.ts';
import {
  createArticleImportPublicationService,
  publicationAccessId,
} from '../../packages/articles/src/import-publication.ts';
import { createArticleImportService } from '../../packages/articles/src/import-store.ts';
import { prepareArticleImport } from '../../packages/articles/src/import.ts';
import { ArticleIntentSchema } from '../../packages/articles/src/intents.ts';
import {
  articleTransaction,
  createCloudBaseArticleRepository,
} from '../../packages/db/src/article-repository.ts';
import { articleSdkFixture } from '../../packages/db/src/article-sdk-fixture.test-helper.ts';
import { BlogToolError, createBlogToolClient } from './client.mjs';
import { saveKbDocument } from './draft.mjs';
import { draftInput } from './input.mjs';
import { kbDraftRequest, kbSourceHash } from './kb-draft.mjs';
import { publishKbDocument, setArticleCategory } from './publication.mjs';
const binding = {
  siteId: 'supplychainsai.com',
  integrationId: 'publisher-integration',
  workspaceId: '2',
};
const secret = 'f'.repeat(64);
const credential = `publisher.${secret}`;
const now = Date.parse('2020-01-01T00:00:00Z');
const config = {
  apiOrigin: 'https://diversity-123-d9grnqfux221323bb-1443560658.ap-shanghai.app.tcloudbase.com',
  siteOrigin: 'https://supplychainsai.com',
  integrationId: binding.integrationId,
  credential,
};
const selected = {
  documentId: 42,
  workspaceId: '2',
  article: {
    title: 'Prepared article',
    slug: 'prepared-article',
    intent: 'oem-development',
    authorName: 'SupplyChainsAI',
    format: 'markdown',
    body: '## Introduction\n\nKeep the [business link](https://supplychainsai.com/oem/).\n\n| Topic | Value |\n| --- | --- |\n| Tooling | Existing facts |',
  },
};
const approval = {
  decision: 'publish-now',
  messageRef: 'wecom:customer:message-1',
  instruction: 'Publish this article on our company Blog.',
};
function fixture(t, publicationClock = () => now + 1000) {
  const f = articleSdkFixture(t);
  let visible = true;
  const calls = [];
  f.put('articleIntegrations', 'publisher', {
    _id: 'publisher',
    siteId: binding.siteId,
    integrationId: binding.integrationId,
    enabled: true,
    secretDigest: createHash('sha256').update(secret).digest('hex'),
    expiresAt: '2030-01-01T00:00:00Z',
    configRevision: 1,
  });
  f.put('articleIntegrations', publicationAccessId('publisher'), {
    _id: publicationAccessId('publisher'),
    siteId: binding.siteId,
    keyId: 'publisher',
    integrationId: binding.integrationId,
    enabled: true,
  });
  const transaction = articleTransaction(f.db);
  const service = {
    ...createArticleImportService(transaction, () => now),
    publication: createArticleImportPublicationService(transaction, publicationClock),
  };
  const request = async (method, url, options) => {
    calls.push([method, new URL(url).pathname]);
    if (new URL(url).hostname === 'supplychainsai.com') {
      const row = [...f.rows.entries()].find(
        ([key, value]) => key.startsWith('articleAccepted/') && value.publication,
      )?.[1];
      const p = row?.publication;
      return {
        status: visible && p ? 200 : 503,
        headers: new Headers(),
        body: Buffer.from(
          p
            ? `<link rel="canonical" href="https://supplychainsai.com/blog/${p.content.slug}/"><script type="application/ld+json">${JSON.stringify({ '@type': 'Article', headline: p.content.title, dateModified: p.modifiedAt })}</script>`
            : '',
        ),
      };
    }
    const r = await handleArticleImportEvent(
      {
        httpMethod: method,
        path: new URL(url).pathname,
        headers: options.headers,
        body: options.body?.toString() ?? '',
      },
      service,
    );
    return { status: r.statusCode, headers: new Headers(r.headers), body: Buffer.from(r.body) };
  };
  const client = createBlogToolClient(config, { request, pause: async () => {} });
  return {
    ...f,
    client,
    calls,
    request,
    repo: createCloudBaseArticleRepository(f.db),
    hide: () => {
      visible = false;
    },
  };
}
test('source hash matches the actual server converter for Unicode, metadata defaults and newlines', () => {
  assert.deepEqual(draftInput.shape.intent.unwrap().options, ArticleIntentSchema.options);
  for (const article of [
    ...ArticleIntentSchema.options.map((intent) => ({ ...selected.article, intent })),
    {
      ...selected.article,
      title: '  Café\r\nTitle ',
      excerpt: ' e\u0301 ',
      body: '## Topic\r\n\r\nOriginal e\u0301 text.\n',
    },
  ]) {
    const source = kbDraftRequest(binding, { ...selected, article });
    assert.equal(kbSourceHash(source), prepareArticleImport(source).requestHash);
  }
});
test('publisher creates one missing draft then publishes exact tables/links/author; retry reuses it and withdraws without old request resurrection', async (t) => {
  const f = fixture(t);
  const run = (a = approval) =>
    publishKbDocument(f.client, binding, selected, a, { request: f.request });
  const first = await run();
  assert(first.publicVerified);
  assert.equal(first.state, 'published');
  assert.equal(f.calls.length, 5); // state 404, create, state, publish, public HTML
  const draft = await f.repo.get({ actorId: 'admin', articleId: first.articleId });
  assert.equal(draft.content.authorName, 'SupplyChainsAI');
  assert.equal(draft.content.intent, 'oem-development');
  assert(JSON.stringify(draft.content.body).includes('table'));
  assert(JSON.stringify(draft.content.body).includes('https://supplychainsai.com/oem/'));
  const again = await run();
  assert.equal(again.articleId, first.articleId);
  assert(again.alreadyPublished);
  assert.equal([...f.rows.keys()].filter((k) => k.startsWith('articleDrafts/')).length, 1);
  const off = await run({
    ...approval,
    decision: 'withdraw-now',
    messageRef: 'wecom:customer:withdraw',
    instruction: 'Withdraw the authorized test article.',
  });
  assert.equal(off.state, 'withdrawn');
  await assert.rejects(run(), BlogToolError);
  assert.equal((await f.client.getPublication(first.operationId)).state, 'withdrawn');
});
test('a public-page failure keeps the committed publication receipt; retry checks the same article', async (t) => {
  const f = fixture(t);
  f.hide();
  await assert.rejects(
    publishKbDocument(f.client, binding, selected, approval, { request: f.request }),
    (e) =>
      e instanceof BlogToolError &&
      e.receipt?.state === 'published' &&
      e.receipt?.publicVerified === false,
  );
  assert.equal([...f.rows.keys()].filter((k) => k.startsWith('articleDrafts/')).length, 1);
});
test('source update stays on the same article; a human-edited draft is never replaced', async (t) => {
  const f = fixture(t);
  const first = await publishKbDocument(f.client, binding, selected, approval, {
    request: f.request,
  });
  const edited = { ...selected, article: { ...selected.article, title: 'Exact revised title' } };
  const next = await publishKbDocument(
    f.client,
    binding,
    edited,
    { ...approval, messageRef: 'wecom:customer:message-2' },
    { request: f.request },
  );
  assert.equal(next.articleId, first.articleId);
  assert.equal(next.revision, 2);
  const d = await f.repo.get({ actorId: 'admin', articleId: first.articleId });
  await f.repo.save({
    actorId: 'admin',
    articleId: d.id,
    expectedRevision: d.revision,
    content: { ...d.content, title: 'Human changes' },
  });
  await assert.rejects(
    publishKbDocument(
      f.client,
      binding,
      edited,
      { ...approval, messageRef: 'wecom:customer:message-3' },
      { request: f.request },
    ),
    /后台已经有人修改/,
  );
  assert.equal(
    (await f.repo.get({ actorId: 'admin', articleId: d.id })).content.title,
    'Human changes',
  );
});

test('the category tool publishes a clean public article at once, retries to the same result and never touches pending edits or private articles', async (t) => {
  // Admin saves use the real clock; keep the publisher on it too.
  const f = fixture(t, Date.now);
  const releases = () => [...f.rows.keys()].filter((k) => k.startsWith('articleReleaseTasks/'));
  const accepted = (articleId) => f.rows.get(`articleAccepted/${articleId}`)?.publication;
  const first = await publishKbDocument(f.client, binding, selected, approval, {
    request: f.request,
  });
  const ask = {
    documentId: selected.documentId,
    workspaceId: selected.workspaceId,
    intent: 'quality',
    approval: { messageRef: 'wecom:owner:category-1', instruction: '把这篇归到验厂与品质' },
  };
  const set = await setArticleCategory(f.client, binding, ask);
  assert.equal(set.outcome, 'published');
  assert.equal(set.visibleNow, true);
  assert.equal(set.articleId, first.articleId);
  assert.equal(set.message, '已改为「验厂与品质」并更新公开文章，访客现在可见。');
  assert.equal(accepted(first.articleId).content.intent, 'quality');
  let tasks = releases().length;
  const retried = await setArticleCategory(f.client, binding, ask);
  assert.deepEqual({ ...retried, replayed: false, message: set.message }, set);
  assert.match(retried.message, /上次.*验厂与品质.*本次没有重复操作/);
  assert.equal(retried.replayed, true);
  assert.equal(releases().length, tasks);
  // Publishing the same knowledge-base document again still works: no human edit was recorded.
  const again = await publishKbDocument(
    f.client,
    binding,
    selected,
    { ...approval, messageRef: 'wecom:customer:message-again' },
    { request: f.request },
  );
  assert.equal(again.alreadyPublished, true);
  // A revised original that still says 'oem-development' is synced and published; the category stays.
  const revised = await publishKbDocument(
    f.client,
    binding,
    { ...selected, article: { ...selected.article, title: 'Prepared article, revised' } },
    { ...approval, messageRef: 'wecom:customer:message-revised' },
    { request: f.request },
  );
  assert.equal(revised.state, 'published');
  assert.equal(accepted(first.articleId).content.title, 'Prepared article, revised');
  assert.equal(accepted(first.articleId).content.intent, 'quality');
  tasks = releases().length;

  // Pending edits: the category goes to the draft only, visitors keep the published version.
  const d = await f.repo.get({ actorId: 'admin', articleId: first.articleId });
  await f.repo.save({
    actorId: 'admin',
    articleId: d.id,
    expectedRevision: d.revision,
    content: { ...d.content, excerpt: 'An editor is still reviewing this.' },
  });
  const pending = await setArticleCategory(f.client, binding, {
    ...ask,
    intent: 'wholesale',
    approval: { ...ask.approval, messageRef: 'wecom:owner:category-2' },
  });
  assert.equal(pending.outcome, 'saved-to-draft');
  assert.match(pending.message, /未发布的修改，分类在下次发布后显示/);
  assert.equal(accepted(first.articleId).content.intent, 'quality');
  const draft = await f.repo.get({ actorId: 'admin', articleId: first.articleId });
  assert.equal(draft.content.intent, 'wholesale');
  assert.equal(draft.content.excerpt, 'An editor is still reviewing this.');
  assert.equal(releases().length, tasks);

  // A private draft stays private.
  const privateSource = {
    documentId: 43,
    workspaceId: '2',
    article: { ...selected.article, title: 'Private article', slug: 'private-article' },
  };
  const created = await f.client.createDraft(kbDraftRequest(binding, privateSource));
  const hidden = await setArticleCategory(f.client, binding, {
    ...ask,
    documentId: 43,
    intent: 'costs-quotes',
  });
  assert.equal(hidden.outcome, 'saved-to-draft');
  assert.equal(hidden.state, 'ready');
  assert.equal(hidden.publicUrl, null);
  assert.equal(accepted(created.articleId), undefined);
  assert.match(hidden.message, /尚未公开，发布后显示/);

  // Unknown categories and URLs are refused without a change.
  const before = structuredClone(f.rows);
  await assert.rejects(setArticleCategory(f.client, binding, { ...ask, intent: 'unclassified' }));
  await assert.rejects(
    f.client.setCategory({
      requestId: 'raw-unknown-category',
      target: { slug: 'prepared-article' },
      intent: 'unclassified',
      approval: ask.approval,
    }),
    (e) => e instanceof BlogToolError && e.status === 400,
  );
  await assert.rejects(
    setArticleCategory(f.client, binding, {
      slug: 'no-such-article',
      intent: 'quality',
      approval: ask.approval,
    }),
    /这个网址没有发布过文章/,
  );
  assert.deepEqual(f.rows, before);
  // The same live article is also reachable by its public URL.
  const byUrl = await setArticleCategory(f.client, binding, {
    slug: 'prepared-article',
    intent: 'wholesale',
    approval: ask.approval,
  });
  assert.equal(byUrl.outcome, 'unchanged');
  assert.equal(byUrl.articleId, first.articleId);
  assert.match(byUrl.message, /草稿已经是「批发与选品」/);
});

test('a category replay reports what it did; errors say whether the draft holds the category', async (t) => {
  const f = fixture(t);
  await publishKbDocument(f.client, binding, selected, approval, { request: f.request });
  const ask = {
    documentId: selected.documentId,
    workspaceId: selected.workspaceId,
    intent: 'quality',
    approval: { messageRef: 'wecom:owner:category-replay', instruction: '把这篇归到验厂与品质' },
  };
  const first = await setArticleCategory(f.client, binding, ask);
  assert.equal(first.outcome, 'published');
  const later = await setArticleCategory(f.client, binding, {
    ...ask,
    intent: 'wholesale',
    approval: { ...ask.approval, messageRef: 'wecom:owner:category-later' },
  });
  assert.equal(later.outcome, 'published');
  // The receipt check accepts the replay: it is what the first request did, not today's state.
  const replay = await setArticleCategory(f.client, binding, ask);
  assert.deepEqual({ ...replay, replayed: false, message: first.message }, first);
  assert.match(replay.message, /上次.*验厂与品质.*本次没有重复操作/);
  assert.doesNotMatch(replay.message, /现在可见/);
  assert.equal(replay.replayed, true);

  const stubbed = (status, data) =>
    createBlogToolClient(
      {
        apiOrigin:
          'https://diversity-123-d9grnqfux221323bb-1443560658.ap-shanghai.app.tcloudbase.com',
        siteOrigin: 'https://supplychainsai.com',
        integrationId: binding.integrationId,
        credential,
      },
      {
        request: async () => ({ status, headers: new Headers(), body: Buffer.from(data) }),
        pause: async () => {},
      },
    );
  const failure = (status, code, message) =>
    setArticleCategory(
      stubbed(status, JSON.stringify({ ok: false, error: { code, message } })),
      binding,
      { slug: 'prepared-article', intent: 'quality', approval: ask.approval },
    );
  // A website from before the category route answers from its router.
  for (const reply of [
    () => failure(404, 'NOT_FOUND', 'Route not found.'),
    () =>
      setArticleCategory(stubbed(404, 'Not Found'), binding, {
        slug: 'prepared-article',
        intent: 'quality',
        approval: ask.approval,
      }),
  ])
    await assert.rejects(reply(), /网站还没有更新到支持改分类的版本，未做改动/);
  await assert.rejects(
    failure(404, 'NOT_FOUND', 'No article has been published at this URL.'),
    /这个网址没有发布过文章/,
  );
  // Saved to the draft, not public: never "未做改动".
  await assert.rejects(
    failure(409, 'SAVED_NOT_PUBLISHED', 'The category is saved in the draft, but ...'),
    (error) =>
      /已改为「验厂与品质」并存入草稿，但公开文章没有更新/.test(error.message) &&
      !/未做改动/.test(error.message),
  );
  await assert.rejects(
    failure(503, 'UNAVAILABLE', 'The category is saved in the draft; ...'),
    (error) => /同一指令重试/.test(error.message) && !/未做改动/.test(error.message),
  );
  await assert.rejects(
    failure(429, 'RATE_LIMITED', 'Category change limit reached. Retry later.'),
    /已达上限，这次未做改动。请稍后/,
  );
  await assert.rejects(
    failure(400, 'INVALID_REQUEST', 'Invalid publication request.'),
    /七个分类之一，未做改动/,
  );
  // Another release was running: the category waits in the draft, and the message says why.
  const busy = await setArticleCategory(
    stubbed(
      200,
      JSON.stringify({
        ok: true,
        data: {
          ...first,
          message: undefined,
          replayed: false,
          outcome: 'release-in-progress',
          visibleNow: false,
        },
      }),
    ),
    binding,
    ask,
  );
  assert.match(busy.message, /另有一次发布正在进行或待核查/);
});

const revised = {
  ...selected,
  article: {
    ...selected.article,
    title: 'Revised',
    body: `New opening.\n\n${selected.article.body}`,
  },
};
test('private saves revise one KB article, retain its website category, and replay without a release', async (t) => {
  const f = fixture(t);
  const first = await saveKbDocument(f.client, binding, selected);
  const root = '/api/integrations/v1/article-drafts';
  const path = `${root}/${first.operationId}`;
  const create = [
    ['POST', root],
    ['GET', path],
  ];
  assert.deepEqual(f.calls, create);
  await setArticleCategory(f.client, binding, {
    documentId: selected.documentId,
    workspaceId: selected.workspaceId,
    intent: 'quality',
    approval: { messageRef: 'category-1', instruction: '用验厂与品质分类' },
  });
  f.calls.length = 0;
  const saved = await saveKbDocument(f.client, binding, revised);
  assert.deepEqual(f.calls, [
    ['POST', root],
    ['GET', `${path}/publication`],
    ['POST', `${path}/source`],
    ['GET', path],
  ]);
  assert.equal(saved.revision, 3);
  assert.equal(saved.articleId, first.articleId);
  assert.equal(saved.sourceSynced, true);
  f.calls.length = 0;
  assert.equal((await saveKbDocument(f.client, binding, revised)).articleId, first.articleId);
  assert.deepEqual(f.calls, create);
  const row = await f.repo.get({ actorId: 'admin', articleId: first.articleId });
  assert.equal(row.revision, 3);
  assert.equal(row.content.intent, 'quality');
  assert.equal(row.content.title, 'Revised');
  assert.match(JSON.stringify(row.content.body), /New opening/);
  assert.equal(row.published, null);
  assert.equal([...f.rows.keys()].filter((k) => k.startsWith('articleDrafts/')).length, 1);
  assert.equal([...f.rows.keys()].filter((k) => k.startsWith('articleReleaseTasks/')).length, 0);
});

test('a KB revision stays private when a previous version is already public', async (t) => {
  const f = fixture(t);
  const first = await publishKbDocument(f.client, binding, selected, approval, {
    request: f.request,
  });
  const accepted = () => f.rows.get(`articleAccepted/${first.articleId}`);
  const original = structuredClone(accepted());
  assert.equal(original.publication.content.title, selected.article.title);
  f.calls.length = 0;
  const saved = await saveKbDocument(f.client, binding, revised);
  assert.equal(saved.revision, 2);
  assert.deepEqual(accepted(), original);
  assert.equal(
    (await f.repo.get({ actorId: 'admin', articleId: first.articleId })).content.title,
    'Revised',
  );
  assert(!f.calls.some(([method, path]) => method === 'POST' && path.endsWith('/publication')));
});

test('a human edit before or during source sync wins, including after a category change', async (t) => {
  const f = fixture(t, Date.now);
  const first = await saveKbDocument(f.client, binding, selected);
  const read = () => f.repo.get({ actorId: 'admin', articleId: first.articleId });
  const before = await read();
  const client = {
    ...f.client,
    syncSource: async (...args) => {
      await f.repo.save({
        actorId: 'admin',
        articleId: before.id,
        expectedRevision: before.revision,
        content: { ...before.content, title: 'Reviewed by editor' },
      });
      return f.client.syncSource(...args);
    },
  };
  await assert.rejects(saveKbDocument(client, binding, revised), { status: 409 });
  await setArticleCategory(f.client, binding, {
    documentId: selected.documentId,
    workspaceId: selected.workspaceId,
    intent: 'quality',
    approval: { messageRef: 'category-2', instruction: '用验厂与品质分类' },
  });
  f.calls.length = 0;
  await assert.rejects(saveKbDocument(f.client, binding, revised), /人工修改/);
  assert.equal(f.calls.length, 2);
  assert.equal((await read()).content.title, 'Reviewed by editor');
});

test('default metadata never overwrites a previous author or URL; revoked access stops before sync', async (t) => {
  const f = fixture(t);
  const first = await saveKbDocument(f.client, binding, selected);
  const plain = { ...revised, article: { ...revised.article, slug: 'vibekb-42' } };
  await assert.rejects(saveKbDocument(f.client, binding, plain), /作者和网址/);
  f.rows.delete(`articleIntegrations/${publicationAccessId('publisher')}`);
  f.calls.length = 0;
  await assert.rejects(saveKbDocument(f.client, binding, revised), { status: 401 });
  assert.equal(f.calls.length, 2);
  assert.equal((await f.repo.get({ actorId: 'admin', articleId: first.articleId })).revision, 1);
});

test('an uncategorized new Markdown draft is refused; the same ID with a category saves once', async (t) => {
  const f = fixture(t);
  const raw = {
    ...selected,
    article: {
      title: 'An ordinary document',
      slug: 'vibekb-42',
      authorName: 'SupplyChainsAI',
      format: 'markdown',
      body: 'An opening without a heading.\n\n## Details\n\nOne paragraph.',
    },
  };
  await assert.rejects(saveKbDocument(f.client, binding, raw), {
    status: 400,
    code: 'INVALID_REQUEST',
  });
  assert(![...f.rows.keys()].some((k) => k.startsWith('articleDrafts/')));
  const categorized = { ...raw, article: { ...raw.article, intent: 'wholesale' } };
  const created = await saveKbDocument(f.client, binding, categorized);
  assert.equal(created.replayed, false);
  const again = await saveKbDocument(f.client, binding, categorized);
  assert.equal(again.replayed, true);
  const row = await f.repo.get({ actorId: 'admin', articleId: created.articleId });
  assert.equal(again.articleId, row.id);
  assert.equal(row.content.intent, 'wholesale');
  assert.equal(row.revision, 1);
  assert.match(JSON.stringify(row.content.body), /An opening without a heading/);
  assert.equal(row.published, null);
});

test('a lost source update reply replays the identical request, even after the first write committed', async (t) => {
  const f = fixture(t);
  const first = await saveKbDocument(f.client, binding, selected);
  const attempts = [];
  const client = createBlogToolClient(config, {
    pause: async () => {},
    request: async (method, url, options) => {
      const response = await f.request(method, url, options);
      if (url.endsWith('/source')) {
        attempts.push(options.body.toString());
        if (attempts.length === 1)
          throw Object.assign(new Error('reply lost'), { code: 'ECONNRESET' });
      }
      return response;
    },
  });
  const saved = await saveKbDocument(client, binding, revised);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0], attempts[1]);
  assert.equal(saved.articleId, first.articleId);
  assert.equal(saved.revision, 2);
  assert.equal(saved.replayed, true);
  assert.equal((await f.repo.get({ actorId: 'admin', articleId: first.articleId })).revision, 2);
});

test('a metadata-only KB revision keeps placed images; a text revision cannot discard them', async (t) => {
  const f = fixture(t);
  const first = await saveKbDocument(f.client, binding, selected);
  const id = first.articleId;
  // Seed the shape left by the image service. Its real upload/attach path is in image-store.integration.ts.
  const stored = structuredClone(f.rows.get(`articleDrafts/${id}`));
  const image = {
    type: 'articleImage',
    attrs: { mediaId: 'cover', alt: 'Original cover', caption: 'Photo', align: 'center' },
  };
  stored.draft.content.body.document.content.splice(1, 0, image);
  stored.draft.revision++;
  f.put('articleDrafts', id, stored);
  const meta = { ...selected, article: { ...selected.article, title: 'New heading' } };
  assert.equal((await saveKbDocument(f.client, binding, meta)).revision, 3);
  await assert.rejects(
    saveKbDocument(f.client, binding, revised),
    (error) => error.status === 409 && /image placement/.test(error.serverMessage),
  );
  const row = await f.repo.get({ actorId: 'admin', articleId: id });
  assert.equal(row.revision, 3);
  assert.deepEqual(row.content.body, stored.draft.content.body);
  assert.equal(row.published, null);
});
