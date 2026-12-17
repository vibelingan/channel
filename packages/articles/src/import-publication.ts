import { z } from 'zod';
import { ArticleDraftError, parseArticleDraft } from './draft-repository.ts';
import { type ArticleDraft, articleContentHash, saveArticleDraft } from './drafts.ts';
import {
  type ArticleIntegration,
  authorizedIntegration,
  parseIntegrationCredential,
} from './import-credentials.ts';
import { validateStoredArticleImport } from './import-store.ts';
import { ArticleImportError, importHash, prepareArticleImport } from './import.ts';
import { type ArticleIntent, ArticleIntentSchema, effectiveArticleIntent } from './intents.ts';
import { articleImageIds } from './media.ts';
import { parsePublishedArticle, publicationModifiedAt } from './publication.ts';
import { createArticleReleaseStore } from './release-store.ts';
import { ArticleReleaseStateSchema, articleReleaseActive } from './release.ts';
import type { ArticleStore, ArticleStoreTransaction } from './transaction-store.ts';

const identity = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const operationIdentity = z.string().regex(/^article-import-[a-f0-9]{64}$/);
const accessSchema = z
  .object({
    _id: z.string(),
    siteId: z.literal('supplychainsai.com'),
    keyId: z.string(),
    integrationId: z.string(),
    enabled: z.boolean(),
  })
  .strict();
export const publicationAccessId = (keyId: string) => `publication-access-${keyId}`;
export const ArticleImportPublicationRequestSchema = z
  .object({
    operation: z.enum(['publish', 'withdraw']),
    requestId: identity,
    expectedRevision: z.number().int().positive().safe(),
    expectedContentHash: hash,
    expectedSourceHash: hash,
    approval: z
      .object({
        decision: z.enum(['publish-now', 'withdraw-now']),
        messageRef: z.string().trim().min(1).max(200),
        instruction: z.string().trim().min(1).max(1000),
      })
      .strict(),
  })
  .strict()
  .refine((r) => r.approval.decision === `${r.operation}-now`);
export interface ArticleImportPublicationReceipt {
  operationId: string;
  articleId: string;
  revision: number;
  contentHash: string;
  state: 'ready' | 'published' | 'withdrawn';
  publicUrl: string | null;
  sourceHash: string;
  publishedModifiedAt: string | null;
  publishedRevision: number | null;
  publishedContentHash: string | null;
  canPublish: boolean;
  replayed: boolean;
  releaseId: string | null;
}
const fail = (code: ArticleImportError['code'], message: string): never => {
  throw new ArticleImportError(code, message);
};
function parsed<S extends z.ZodType<unknown, z.ZodTypeDef, unknown>>(
  schema: S,
  value: unknown,
): z.output<S> {
  const p = schema.safeParse(value);
  if (!p.success) return fail('INVALID_REQUEST', 'Invalid publication request.');
  return p.data;
}
function known(error: unknown): ArticleImportError | null {
  if (error instanceof ArticleImportError) return error;
  if (error instanceof ArticleDraftError) {
    if (['UNAUTHORIZED', 'FORBIDDEN'].includes(error.code))
      return new ArticleImportError('UNAUTHORIZED', 'Publication access is unavailable.');
    if (error.code === 'CONFLICT') return new ArticleImportError('CONFLICT', error.message);
    if (error.code === 'NOT_FOUND')
      return new ArticleImportError('NOT_FOUND', 'Owned article was not found.');
    if (error.code === 'VALIDATION_ERROR')
      return new ArticleImportError('INVALID_REQUEST', error.message);
  }
  return null;
}
/**
 * Per-key request counters in fixed minute and day windows. Nothing is written here: the caller
 * writes the returned counters in the same transaction as the work they pay for.
 */
async function charge(
  store: ArticleStore,
  integrationId: string,
  prefix: 'publication-limit' | 'category-limit',
  windows: readonly (readonly ['minute' | 'day', number, number])[],
  time: number,
  message: string,
) {
  const limits: { id: string; body: Record<string, unknown> }[] = [];
  for (const [kind, milliseconds, maximum] of windows) {
    const id = `${prefix}-${importHash([integrationId, kind])}`;
    const current = z
      .object({
        _id: z.literal(id),
        integrationId: z.literal(integrationId),
        kind: z.literal(kind),
        window: z.number().int().nonnegative().safe(),
        count: z.number().int().nonnegative().safe(),
      })
      .strict()
      .nullable()
      .parse(await store.read('articleImportLimits', id));
    const window = Math.floor(time / milliseconds);
    if (current && current.window > window) throw Error('Publication clock moved backwards');
    const count = current?.window === window ? current.count : 0;
    if (count >= maximum)
      throw new ArticleImportError(
        'RATE_LIMITED',
        message,
        Math.ceil(((window + 1) * milliseconds - time) / 1000),
      );
    limits.push({ id, body: { integrationId, kind, window, count: count + 1 } });
  }
  return limits;
}
/** Re-categorising a dozen articles at once fits; a runaway loop stops within a minute. */
export const CATEGORY_LIMITS = [
  ['minute', 60000, 30],
  ['day', 86400000, 300],
] as const;
/** The separately granted publication capability; draft-only keys never pass. */
async function publisher(store: ArticleStore, credential: string, time: number) {
  const auth = parseIntegrationCredential(credential);
  const key = await authorizedIntegration(store, auth, time);
  if (!key) return fail('UNAUTHORIZED', 'Publication access is unavailable.');
  const access = accessSchema.safeParse(
    await store.read('articleIntegrations', publicationAccessId(key._id)),
  );
  if (
    !access.success ||
    !access.data.enabled ||
    access.data._id !== publicationAccessId(key._id) ||
    access.data.keyId !== key._id ||
    access.data.integrationId !== key.integrationId
  )
    return fail('UNAUTHORIZED', 'Publication access is unavailable.');
  return key;
}
async function owned(store: ArticleStore, credential: string, operationId: string, time: number) {
  const key = await publisher(store, credential, time);
  const value = await store.read('articleImports', operationId);
  if (
    !value ||
    typeof value !== 'object' ||
    Reflect.get(value, 'integrationId') !== key.integrationId
  )
    return fail('NOT_FOUND', 'Owned article was not found.');
  const imported = await validateStoredArticleImport(store, value, key);
  if (imported._id !== operationId) throw Error('Publication import identity differs');
  const draftValue = await store.read('articleDrafts', imported.articleId);
  const draft = parseArticleDraft(
    draftValue && typeof draftValue === 'object' ? Reflect.get(draftValue, 'draft') : null,
  );
  return { key, imported, draft };
}
/** The publication visitors see now; it must be the one the draft refers to. */
async function currentPublication(store: ArticleStore, draft: ArticleDraft) {
  const accepted = await store.read('articleAccepted', draft.id);
  const published =
    accepted && typeof accepted === 'object' ? Reflect.get(accepted, 'publication') : null;
  const article =
    published === null || published === undefined ? null : parsePublishedArticle(published);
  if (
    article &&
    (article.articleId !== draft.id ||
      article.contentHash !== draft.published?.contentHash ||
      article.revision !== draft.published?.revision)
  )
    throw Error('Current publication reference differs');
  if (!article && draft.published) throw Error('Current publication is unavailable');
  return article;
}
async function snapshot(
  store: ArticleStore,
  operationId: string,
  key: ArticleIntegration,
  draft: ArticleDraft,
  sourceHash: string,
): Promise<ArticleImportPublicationReceipt> {
  const article = await currentPublication(store, draft);
  const head = await store.read('articleReleaseHeads', draft.id);
  const wasPublished =
    head && typeof head === 'object' && Reflect.get(head, 'firstPublishedAt') != null;
  return {
    operationId,
    articleId: draft.id,
    revision: draft.revision,
    sourceHash,
    publishedModifiedAt: article?.modifiedAt ?? null,
    contentHash: articleContentHash(draft.content),
    state: article ? 'published' : wasPublished ? 'withdrawn' : 'ready',
    publicUrl: article ? `https://supplychainsai.com/blog/${article.content.slug}/` : null,
    publishedRevision: article?.revision ?? null,
    publishedContentHash: article?.contentHash ?? null,
    canPublish: draft.updatedBy === `integration:${key.integrationId}`,
    replayed: false,
    releaseId:
      head && typeof head === 'object' && typeof Reflect.get(head, 'taskId') === 'string'
        ? Reflect.get(head, 'taskId')
        : null,
  };
}
const auditSchema = z
  .object({
    _id: z.string(),
    kind: z.literal('publication'),
    siteId: z.literal('supplychainsai.com'),
    integrationId: z.string(),
    operationId: operationIdentity,
    requestHash: hash,
    releaseId: identity,
    createdAt: z.string().datetime(),
    messageRefHash: hash,
  })
  .strict();

const slug = z
  .string()
  .max(120)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
/** Sets one of the seven categories on an existing article; nothing else in the article changes. */
export const ArticleCategoryRequestSchema = z
  .object({
    requestId: identity,
    target: z.union([
      // An article this integration imported from its knowledge base.
      z
        .object({ operationId: operationIdentity })
        .strict(),
      // Any article that has been published at this URL, including ones written in the admin.
      z
        .object({ slug })
        .strict(),
    ]),
    intent: ArticleIntentSchema,
    approval: z
      .object({
        messageRef: z.string().trim().min(1).max(200),
        instruction: z.string().trim().min(1).max(1000),
      })
      .strict(),
  })
  .strict();
const categoryRecordSchema = z
  .object({
    _id: z.string().regex(/^category-request-[a-f0-9]{64}$/),
    kind: z.literal('category'),
    siteId: z.literal('supplychainsai.com'),
    integrationId: z.string(),
    requestHash: hash,
    articleId: identity,
    intent: ArticleIntentSchema,
    previousIntent: ArticleIntentSchema.nullable(),
    revisionBefore: z.number().int().positive().safe(),
    revision: z.number().int().positive().safe(),
    publishedRevisionBefore: z.number().int().positive().safe().nullable(),
    publish: z.boolean(),
    createdAt: z.string().datetime(),
    messageRefHash: hash,
  })
  .strict();
/** What one category request did, recorded when it finished; a replay returns this. */
const categoryReceiptSchema = z
  .object({
    articleId: identity,
    slug: z.string().max(120),
    intent: ArticleIntentSchema,
    previousIntent: ArticleIntentSchema.nullable(),
    changed: z.boolean(),
    revision: z.number().int().positive().safe(),
    state: z.enum(['ready', 'published', 'withdrawn']),
    publicUrl: z.string().nullable(),
    outcome: z.enum(['unchanged', 'published', 'saved-to-draft', 'release-in-progress']),
    visibleNow: z.boolean(),
  })
  .strict();
const categoryResultSchema = z
  .object({
    _id: z.string().regex(/^category-result-[a-f0-9]{64}$/),
    kind: z.literal('category-result'),
    integrationId: z.string(),
    receipt: categoryReceiptSchema,
  })
  .strict();
const categoryResultId = (recordId: string) =>
  `category-result-${recordId.slice('category-request-'.length)}`;
export interface ArticleCategoryReceipt {
  articleId: string;
  slug: string;
  intent: ArticleIntent;
  previousIntent: ArticleIntent | null;
  changed: boolean;
  revision: number;
  state: 'ready' | 'published' | 'withdrawn';
  publicUrl: string | null;
  /**
   * unchanged: it already had this category. published: visitors see it now. saved-to-draft: it
   * shows after the next publish. release-in-progress: saved to the draft while another release
   * of this article was running or needed a check, so nothing was republished.
   */
  outcome: 'unchanged' | 'published' | 'saved-to-draft' | 'release-in-progress';
  visibleNow: boolean;
  replayed: boolean;
}
/**
 * Another release of the article is running or needs a check; the category waits in the draft.
 * A draft error, so transaction wrappers pass it through unchanged instead of hiding it.
 */
class CategoryReleaseBusy extends ArticleDraftError {
  constructor() {
    super('CONFLICT', 'An article release is already in progress or requires a check.');
  }
}
async function categoryTarget(
  store: ArticleStore,
  key: ArticleIntegration,
  target: z.infer<typeof ArticleCategoryRequestSchema>['target'],
): Promise<string> {
  if ('operationId' in target) {
    const value = await store.read('articleImports', target.operationId);
    if (
      !value ||
      typeof value !== 'object' ||
      Reflect.get(value, 'integrationId') !== key.integrationId
    )
      return fail('NOT_FOUND', 'Owned article was not found.');
    const imported = await validateStoredArticleImport(store, value, key);
    if (imported._id !== target.operationId) throw Error('Category import identity differs');
    return imported.articleId;
  }
  // Published URLs are reserved permanently; unpublished drafts have no unique URL.
  const owner = z
    .object({ _id: z.literal(target.slug), articleId: identity })
    .strict()
    .nullable()
    .parse(await store.read('articleSlugs', target.slug));
  if (!owner)
    return fail(
      'NOT_FOUND',
      'No article has been published at this URL. Use its knowledge-base document, or set the category in the admin.',
    );
  return owner.articleId;
}

/** Publication is a separately granted server capability; old draft keys remain draft-only. */
export function createArticleImportPublicationService(
  transaction: ArticleStoreTransaction,
  clock = Date.now,
) {
  async function transact<T>(work: (store: ArticleStore) => Promise<T>): Promise<T> {
    try {
      const result = await transaction(async (raw) => {
        let wrote = false;
        const reads = new Map<string, Promise<unknown>>();
        const store: ArticleStore = {
          read: (collection, id) => {
            const name = `${collection}/${id}`;
            let value = reads.get(name);
            if (!value) {
              value = raw.read(collection, id);
              reads.set(name, value);
            }
            return value;
          },
          write: async (collection, id, value) => {
            wrote = true;
            await raw.write(collection, id, value);
          },
        };
        try {
          return { value: await work(store) };
        } catch (error) {
          const expected = known(error);
          // Never turn a write/commit failure into a successful partial transaction.
          if (!wrote && expected) return { failure: expected };
          throw error;
        }
      });
      if ('failure' in result) throw result.failure;
      return result.value;
    } catch (error) {
      throw (
        known(error) ??
        new ArticleImportError(
          'UNAVAILABLE',
          'Publication could not be confirmed. Keep the same request.',
        )
      );
    }
  }
  return {
    state: (credential: string, operationId: string) =>
      transact(async (store) => {
        parsed(operationIdentity, operationId);
        const { key, draft, imported } = await owned(store, credential, operationId, clock());
        return snapshot(store, operationId, key, draft, imported.requestHash);
      }),
    sync: async (
      credential: string,
      operationId: string,
      value: unknown,
    ): Promise<ArticleImportPublicationReceipt> => {
      parsed(operationIdentity, operationId);
      const input = parsed(
        z
          .object({
            requestId: identity,
            expectedRevision: z.number().int().positive().safe(),
            expectedContentHash: hash,
            expectedSourceHash: hash,
            source: z.unknown(),
          })
          .strict(),
        value,
      );
      const prepared = prepareArticleImport(input.source);
      return transact(async (store) => {
        const time = clock();
        const { key, imported, draft } = await owned(store, credential, operationId, time);
        const before = await snapshot(store, operationId, key, draft, imported.requestHash);
        const id = `source-sync-request-${importHash([key.integrationId, input.requestId])}`;
        const digest = importHash([operationId, input]);
        const prior = await store.read('articleImports', id);
        if (prior !== null) {
          const saved = z
            .object({
              _id: z.literal(id),
              kind: z.literal('source-sync'),
              integrationId: z.literal(key.integrationId),
              operationId: z.literal(operationId),
              requestHash: hash,
            })
            .strict()
            .parse(prior);
          if (saved.requestHash !== digest)
            return fail(
              'CONFLICT',
              'This source update request was already used for other content.',
            );
          return { ...before, replayed: true };
        }
        if (
          draft.updatedBy !== `integration:${key.integrationId}` ||
          draft.revision !== input.expectedRevision ||
          before.contentHash !== input.expectedContentHash ||
          imported.requestHash !== input.expectedSourceHash
        )
          return fail(
            'CONFLICT',
            'The website draft changed. Preserve human changes instead of replacing it.',
          );
        const oldSource = prepareArticleImport(imported.source);
        if (
          prepared.source.idempotencyKey !== oldSource.source.idempotencyKey ||
          prepared.source.externalTaskId !== oldSource.source.externalTaskId
        )
          return fail('CONFLICT', 'Source identity cannot be replaced.');
        if (prepared.requestHash === imported.requestHash) return { ...before, replayed: true };
        if (
          articleImageIds(draft.content.body).length &&
          importHash(prepared.content.body) !== importHash(oldSource.content.body)
        )
          return fail(
            'CONFLICT',
            'The text changed after image placement. Confirm the intended layout; images will not be silently removed.',
          );
        // Sync never changes a stored category: only the admin and the category tool do.
        // The original's category is taken only when the article has none stored yet.
        const intent = draft.content.intent ?? prepared.content.intent;
        const content = {
          ...prepared.content,
          ...(intent === undefined ? {} : { intent }),
          body:
            importHash(prepared.content.body) === importHash(oldSource.content.body)
              ? draft.content.body
              : prepared.content.body,
        };
        const next = saveArticleDraft(draft, {
          expectedRevision: draft.revision,
          editorId: `integration:${key.integrationId}`,
          now: new Date(time).toISOString(),
          content,
        });
        const rawDraft = await store.read('articleDrafts', draft.id);
        if (!rawDraft || typeof rawDraft !== 'object' || Array.isArray(rawDraft))
          throw Error('Owned draft disappeared');
        const { _id: _draftId, ...draftBody } = z.record(z.unknown()).parse(rawDraft);
        const { _id: _importId, ...importBody } = imported;
        await store.write('articleDrafts', draft.id, {
          ...draftBody,
          draft: next,
          searchTitle: next.content.title.toLowerCase(),
        });
        await store.write('articleImports', operationId, {
          ...importBody,
          source: prepared.source,
          requestHash: prepared.requestHash,
        });
        await store.write('articleImports', id, {
          kind: 'source-sync',
          integrationId: key.integrationId,
          operationId,
          requestHash: digest,
        });
        return {
          ...before,
          revision: next.revision,
          contentHash: articleContentHash(next.content),
          sourceHash: prepared.requestHash,
        };
      });
    },
    /**
     * Changes only the category, as a new draft revision. If the article was public with no
     * unpublished changes, that revision is published too; otherwise visitors see it after the
     * next publish. The last editor stays recorded, so source sync keeps its human-edit check.
     */
    category: async (credential: string, value: unknown): Promise<ArticleCategoryReceipt> => {
      const input = parsed(ArticleCategoryRequestSchema, value);
      const auth = parseIntegrationCredential(credential);
      const actorId = `publisher:${auth.keyId}`;
      const requestHash = importHash(['category', input]);
      const decided = await transact(async (store) => {
        const time = clock();
        const key = await publisher(store, credential, time);
        const id = `category-request-${importHash([key.integrationId, input.requestId])}`;
        const prior = await store.read('articleImports', id);
        if (prior !== null) {
          const record = categoryRecordSchema.parse(prior);
          if (
            record._id !== id ||
            record.integrationId !== key.integrationId ||
            record.requestHash !== requestHash
          )
            return fail('CONFLICT', 'This category request was already used for another change.');
          const result = await store.read('articleImports', categoryResultId(id));
          const done = result === null ? null : categoryResultSchema.parse(result);
          if (done && done.integrationId !== key.integrationId)
            throw Error('Category result identity differs');
          return { record, replayed: true, done: done?.receipt ?? null };
        }
        // Counted before anything is written; replays above are free.
        const limits = await charge(
          store,
          key.integrationId,
          'category-limit',
          CATEGORY_LIMITS,
          time,
          'Category change limit reached. Retry later.',
        );
        const articleId = await categoryTarget(store, key, input.target);
        const rawDraft = await store.read('articleDrafts', articleId);
        if (!rawDraft || typeof rawDraft !== 'object' || Array.isArray(rawDraft))
          return fail('NOT_FOUND', 'Article was not found.');
        const { _id: draftId, ...draftBody } = z.record(z.unknown()).parse(rawDraft);
        const draft = parseArticleDraft(draftBody.draft);
        if (draftId !== articleId || draft.id !== articleId)
          throw Error('Article identity differs');
        const previousIntent = effectiveArticleIntent(draft.content) ?? null;
        const changed = previousIntent !== input.intent;
        const next = changed
          ? saveArticleDraft(draft, {
              expectedRevision: draft.revision,
              // Keep the last editor: a category change is neither a human edit nor a source sync.
              editorId: draft.updatedBy,
              now: new Date(time).toISOString(),
              content: { ...draft.content, intent: input.intent },
            })
          : draft;
        const { _id: _recordId, ...record } = categoryRecordSchema.parse({
          _id: id,
          kind: 'category',
          siteId: key.siteId,
          integrationId: key.integrationId,
          requestHash,
          articleId,
          intent: input.intent,
          previousIntent,
          revisionBefore: draft.revision,
          revision: next.revision,
          publishedRevisionBefore: draft.published?.revision ?? null,
          // Only a public article with no unpublished changes is republished. Never a private or
          // withdrawn one, and never someone else's pending edits.
          publish: changed && draft.published?.revision === draft.revision,
          createdAt: new Date(time).toISOString(),
          messageRefHash: importHash(input.approval.messageRef),
        });
        for (const counter of limits)
          await store.write('articleImportLimits', counter.id, counter.body);
        if (changed) await store.write('articleDrafts', articleId, { ...draftBody, draft: next });
        await store.write('articleImports', id, record);
        return { record: { _id: id, ...record }, replayed: false, done: null };
      });
      const { record } = decided;
      // A replay reports what the first request did, not what the article looks like now.
      if (decided.done) return { ...decided.done, replayed: true };
      let busy = false;
      if (record.publish) {
        const release = createArticleReleaseStore(transaction, clock, {
          mode: 'server',
          authorizeRequest: async (store, actor, request) => {
            await publisher(store, credential, clock());
            const current = categoryRecordSchema.parse(
              await store.read('articleImports', record._id),
            );
            const rawDraft = await store.read('articleDrafts', record.articleId);
            const draft = parseArticleDraft(
              rawDraft && typeof rawDraft === 'object' ? Reflect.get(rawDraft, 'draft') : null,
            );
            if (
              actor !== actorId ||
              request.operation !== 'publish' ||
              request.articleId !== record.articleId ||
              request.expectedRevision !== record.revision ||
              JSON.stringify(current) !== JSON.stringify(record)
            )
              throw Error('Category publication target differs');
            if (
              draft.revision !== record.revision ||
              draft.published?.revision !== record.publishedRevisionBefore
            )
              throw new ArticleDraftError(
                'CONFLICT',
                'The article changed after its category was saved; it shows after the next publish.',
              );
            const head = await store.read('articleReleaseHeads', record.articleId);
            const taskId = head && typeof head === 'object' ? Reflect.get(head, 'taskId') : null;
            if (typeof taskId === 'string') {
              const task = await store.read('articleReleaseTasks', taskId);
              const state = ArticleReleaseStateSchema.parse(
                task && typeof task === 'object' ? Reflect.get(task, 'state') : null,
              );
              if (articleReleaseActive(state)) throw new CategoryReleaseBusy();
            }
          },
        });
        try {
          await release.request(actorId, {
            operation: 'publish',
            articleId: record.articleId,
            expectedRevision: record.revision,
            requestId: `category:${record._id.slice('category-request-'.length)}`,
          });
        } catch (error) {
          if (error instanceof CategoryReleaseBusy) busy = true;
          // Already published by an earlier attempt, or edited since: the final read reports it.
          else if (!(error instanceof ArticleDraftError && error.code === 'CONFLICT')) {
            // The draft already holds the category; only the public update did not happen.
            const reason = known(error);
            throw reason && reason.code !== 'UNAVAILABLE'
              ? new ArticleImportError(
                  'SAVED_NOT_PUBLISHED',
                  `The category is saved in the draft, but the public article was not updated: ${reason.message}`,
                )
              : new ArticleImportError(
                  'UNAVAILABLE',
                  'The category is saved in the draft; the public update could not be confirmed. Keep the same request.',
                );
          }
        }
      }
      return transact(async (store) => {
        const key = await publisher(store, credential, clock());
        const current = categoryRecordSchema.parse(await store.read('articleImports', record._id));
        if (JSON.stringify(current) !== JSON.stringify(record))
          throw Error('Category request record changed');
        const resultId = categoryResultId(record._id);
        const earlier = await store.read('articleImports', resultId);
        const rawDraft = await store.read('articleDrafts', record.articleId);
        const draft = parseArticleDraft(
          rawDraft && typeof rawDraft === 'object' ? Reflect.get(rawDraft, 'draft') : null,
        );
        const accepted = await store.read('articleAccepted', record.articleId);
        const head = await store.read('articleReleaseHeads', record.articleId);
        // A concurrent delivery of the same request finished first: report what it recorded.
        if (earlier !== null) {
          const done = categoryResultSchema.parse(earlier);
          if (done.integrationId !== key.integrationId)
            throw Error('Category result identity differs');
          return { ...done.receipt, replayed: true };
        }
        const published =
          accepted && typeof accepted === 'object' ? Reflect.get(accepted, 'publication') : null;
        const article =
          published === null || published === undefined ? null : parsePublishedArticle(published);
        if (
          article &&
          (article.articleId !== draft.id || article.revision !== draft.published?.revision)
        )
          throw Error('Current publication reference differs');
        const changed = record.revision !== record.revisionBefore;
        const receipt = categoryReceiptSchema.parse({
          articleId: record.articleId,
          slug: article?.content.slug ?? draft.content.slug,
          intent: record.intent,
          previousIntent: record.previousIntent,
          changed,
          revision: record.revision,
          state: article
            ? 'published'
            : head && typeof head === 'object' && Reflect.get(head, 'firstPublishedAt') != null
              ? 'withdrawn'
              : 'ready',
          publicUrl: article ? `https://supplychainsai.com/blog/${article.content.slug}/` : null,
          outcome: !changed
            ? 'unchanged'
            : record.publish && (draft.published?.revision ?? 0) >= record.revision
              ? 'published'
              : busy
                ? 'release-in-progress'
                : 'saved-to-draft',
          visibleNow: article ? effectiveArticleIntent(article.content) === record.intent : false,
        });
        await store.write('articleImports', resultId, {
          kind: 'category-result',
          integrationId: key.integrationId,
          receipt,
        });
        return { ...receipt, replayed: decided.replayed } satisfies ArticleCategoryReceipt;
      });
    },
    change: async (
      credential: string,
      operationId: string,
      value: unknown,
    ): Promise<ArticleImportPublicationReceipt> => {
      parsed(operationIdentity, operationId);
      const input = parsed(ArticleImportPublicationRequestSchema, value);
      const auth = parseIntegrationCredential(credential);
      const actorId = `publisher:${auth.keyId}`;
      const requestHash = importHash([operationId, input]);
      const auditId = `publication-request-${importHash([actorId, input.requestId])}`;
      const state: {
        proof:
          | {
              key: ArticleIntegration;
              draft: ArticleDraft;
              before: ArticleImportPublicationReceipt;
              current: Awaited<ReturnType<typeof currentPublication>>;
              audit: z.infer<typeof auditSchema> | null;
              limits: { id: string; body: Record<string, unknown> }[];
            }
          | undefined;
        receipt?: ArticleImportPublicationReceipt;
      } = { proof: undefined };
      function requireProof() {
        const proof = state.proof;
        if (!proof) throw Error('Publication authority was not established');
        return proof;
      }
      const guarded: ArticleStoreTransaction = <T>(work: (store: ArticleStore) => Promise<T>) =>
        transact(async (store) => {
          state.proof = undefined;
          const result = await work(store);
          const proof = requireProof();
          const task = z
            .object({
              id: identity,
              state: z.literal('SUCCEEDED'),
              updatedAt: z.string().datetime(),
            })
            .passthrough()
            .parse(result);
          if (proof.audit) {
            if (proof.audit.releaseId !== task.id) throw Error('Publication receipt differs');
            state.receipt = { ...proof.before, replayed: true };
          } else {
            const published = input.operation === 'publish';
            state.receipt = {
              ...proof.before,
              state: published ? 'published' : 'withdrawn',
              publicUrl: published
                ? `https://supplychainsai.com/blog/${proof.draft.content.slug}/`
                : null,
              publishedRevision: published ? proof.draft.revision : null,
              publishedContentHash: published ? articleContentHash(proof.draft.content) : null,
              // The same date the release store gave the publication: a category-only change
              // keeps the current one.
              publishedModifiedAt: published
                ? publicationModifiedAt(proof.current, proof.draft.content, task.updatedAt)
                : null,
              releaseId: task.id,
              replayed: false,
            };
            for (const counter of proof.limits)
              await store.write('articleImportLimits', counter.id, counter.body);
            await store.write('articleImports', auditId, {
              kind: 'publication',
              siteId: proof.key.siteId,
              integrationId: proof.key.integrationId,
              operationId,
              requestHash,
              releaseId: task.id,
              createdAt: new Date(clock()).toISOString(),
              messageRefHash: importHash(input.approval.messageRef),
            });
          }
          return result;
        });
      const release = createArticleReleaseStore(guarded, clock, {
        mode: 'server',
        authorizeRequest: async (store, actor, request) => {
          const { key, draft, imported } = await owned(store, credential, operationId, clock());
          if (
            actor !== actorId ||
            request.articleId !== draft.id ||
            request.operation !== input.operation
          )
            throw Error('Publication authority target differs');
          const rawAudit = await store.read('articleImports', auditId);
          const audit = rawAudit === null ? null : auditSchema.parse(rawAudit);
          if (
            audit &&
            (audit._id !== auditId ||
              audit.requestHash !== requestHash ||
              audit.integrationId !== key.integrationId ||
              audit.operationId !== operationId)
          )
            return fail(
              'CONFLICT',
              'This publication request was already used for another result.',
            );
          const before = await snapshot(store, operationId, key, draft, imported.requestHash);
          if (
            !audit &&
            (draft.updatedBy !== `integration:${key.integrationId}` ||
              draft.revision !== input.expectedRevision ||
              before.contentHash !== input.expectedContentHash ||
              before.sourceHash !== input.expectedSourceHash)
          )
            return fail(
              'CONFLICT',
              'The prepared article changed. Preserve human edits and confirm the intended version.',
            );
          const limits = audit
            ? []
            : await charge(
                store,
                key.integrationId,
                'publication-limit',
                [
                  ['minute', 60000, 10],
                  ['day', 86400000, 100],
                ],
                clock(),
                'Publication limit reached.',
              );
          const current = await currentPublication(store, draft);
          state.proof = { key, draft, before, current, audit, limits };
        },
      });
      await release.request(actorId, {
        operation: input.operation,
        articleId: operationId.replace('article-import-', 'article-'),
        expectedRevision: input.expectedRevision,
        requestId: input.requestId,
      });
      if (!state.receipt)
        throw new ArticleImportError('UNAVAILABLE', 'Publication receipt is unavailable.');
      return state.receipt;
    },
  };
}
