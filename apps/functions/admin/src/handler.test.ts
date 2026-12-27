import { strict as assert } from 'node:assert';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { format } from 'node:util';
import { type SessionClaims, signSession } from '@vibelingan-channel/auth/jwt';
import { hashPassword, verifyPassword } from '@vibelingan-channel/auth/password';
import { sourceObservationDocumentId } from '@vibelingan-channel/catalog-import/observations';
import { type ImageUploadCommand, runImageUpload } from '@vibelingan-channel/db';
import { type ImageDeletionCommand, runImageDeletion } from '@vibelingan-channel/db';
import {
  type AdapterListQuery,
  type CatalogProductSaveInput,
  type CatalogProductSaveResult,
  type DbAdapter,
  type ImageMutationAcquireResult,
  type ImageMutationReleaseResult,
  backfillPublishedRefCounts,
  incrementField,
  nextCounterValue,
  planCatalogProductSave,
  setAdapter,
  transitionImageMutationAcquire,
  transitionImageMutationRelease,
} from '@vibelingan-channel/db';
import {
  type ApprovalPersistenceCommand,
  runStagedApproval,
} from '@vibelingan-channel/db/catalog-detail-staging';
import { approvedVariantDocumentId } from '@vibelingan-channel/db/catalog-detail-storage';
import { publicationContentFingerprint } from '@vibelingan-channel/db/catalog-publication-fingerprint';
import {
  type MediaStorageAdapter,
  type UploadCredential,
  setMediaStorage,
} from '@vibelingan-channel/media-storage';
import {
  CATALOG_IMAGE_MAX_BYTES,
  type CollectionDoc,
  LOGIN_RATE_MAX_PER_SOURCE,
  type ListResult,
  OEM_FILE_MAX_BYTES,
  OEM_LEGACY_DRAWING_MAX_BASE64_CHARS,
  OEM_MAX_PENDING_INTENTS_PER_SOURCE,
  RECOVER_RATE_MAX_PER_SOURCE,
  RESET_PASSWORD_RATE_MAX_PER_SOURCE,
  SUBMIT_PROJECT_RATE_MAX_GLOBAL,
  SUBMIT_PROJECT_RATE_MAX_PER_SOURCE,
  compareBySort,
  matchesFilter,
  ok,
} from '@vibelingan-channel/shared';
import { CatalogIssueSchema } from '@vibelingan-channel/shared/catalog-issues';
import { z } from 'zod';
import { completeSourceMirrorFixtures } from '../../alibaba-catalog-sync/src/testing/source-observation-fixture.ts';
import {
  type AdminConfig,
  type AdminResult,
  type RequestContext,
  handleAdminRequest,
  isTransactionConflict,
} from './handler.ts';

type Store = Record<string, CollectionDoc[]>;

class MemoryAdapter implements DbAdapter {
  private nextId = 1;
  /** Records every list() query so tests can assert pagination parameters. */
  readonly listQueries: AdapterListQuery[] = [];

  constructor(private readonly store: Store) {
    completeSourceMirrorFixtures(store);
  }

  async list(query: AdapterListQuery): Promise<ListResult<CollectionDoc>> {
    this.listQueries.push(query);
    let docs = [...(this.store[query.collection] ?? [])];
    if (query.hidePreparing) docs = docs.filter((doc) => doc.alibabaPhotosPending !== true);
    if (query.needsClassification) {
      docs = docs.filter((doc) =>
        matchesFilter(doc, {
          combinator: 'and',
          clauses: [{ field: 'productFamily', op: 'hasNoProductFamily' }],
        }),
      );
    }
    if (query.productFamily) {
      docs = docs.filter((doc) =>
        matchesFilter(doc, {
          combinator: 'and',
          clauses: [
            {
              field: 'productFamily',
              op: 'matchesProductFamily',
              value: query.productFamily,
            },
          ],
        }),
      );
    }
    const subcategoryScope = query.productSubcategories;
    if (subcategoryScope) {
      docs = docs.filter((doc) =>
        matchesFilter(doc, {
          combinator: 'and',
          clauses: [
            { field: 'subcategoryIds', op: 'matchesProductSubcategories', value: subcategoryScope },
          ],
        }),
      );
    }
    if (query.filter) {
      const filter = query.filter;
      docs = docs.filter((doc) => matchesFilter(doc, filter));
    }
    // Honor sort so tests faithfully model production ordering (e.g. the
    // oldest-first `rateLimitHits` sweep) instead of silently ignoring it.
    if (query.sort && query.sort.length > 0) {
      docs.sort((a, b) => compareBySort(a, b, query.sort ?? []));
    }
    const total = docs.length;
    const start = (query.page - 1) * query.pageSize;
    return {
      items: docs.slice(start, start + query.pageSize),
      total,
      page: query.page,
      pageSize: query.pageSize,
    };
  }

  async get(collection: string, id: string): Promise<CollectionDoc | null> {
    return this.store[collection]?.find((doc) => doc._id === id) ?? null;
  }

  async findByField(
    collection: string,
    field: string,
    value: unknown,
  ): Promise<CollectionDoc | null> {
    return this.store[collection]?.find((doc) => doc[field] === value) ?? null;
  }

  async create(collection: string, data: Record<string, unknown>): Promise<CollectionDoc> {
    const doc: CollectionDoc = { _id: `${collection}-${this.nextId}`, ...data };
    this.nextId += 1;
    this.store[collection] = [...(this.store[collection] ?? []), doc];
    return doc;
  }

  async update(
    collection: string,
    id: string,
    data: Record<string, unknown>,
  ): Promise<CollectionDoc | null> {
    const docs = this.store[collection] ?? [];
    const index = docs.findIndex((doc) => doc._id === id);
    if (index < 0) return null;
    const updated = { ...(docs[index] as CollectionDoc), ...data };
    docs[index] = updated;
    return updated;
  }

  async remove(collection: string, id: string): Promise<boolean> {
    const docs = this.store[collection] ?? [];
    const index = docs.findIndex((doc) => doc._id === id);
    if (index < 0) return false;
    docs.splice(index, 1);
    return true;
  }

  async incrementField(
    collection: string,
    id: string,
    field: string,
    delta: number,
  ): Promise<number | null> {
    const docs = this.store[collection] ?? [];
    const index = docs.findIndex((doc) => doc._id === id);
    if (index < 0) return null;
    const existing = docs[index] as CollectionDoc;
    const next = nextCounterValue(existing[field], delta);
    docs[index] = { ...existing, [field]: next };
    return next;
  }

  async manageImageUpload(command: ImageUploadCommand) {
    return runImageUpload(
      {
        get: (collection, id) => this.get(collection, id),
        set: async (collection, row) => {
          if (!(await this.update(collection, row._id, row)))
            throw new Error('Unconfirmed image quarantine');
        },
        remove: async (collection, id) => {
          if (!(await this.remove(collection, id))) throw new Error('Unconfirmed image removal');
        },
      },
      command,
    );
  }
  async manageImageDeletion(command: ImageDeletionCommand) {
    return runImageDeletion(
      {
        get: (collection, id) => this.get(collection, id),
        set: async (collection, row) => {
          if (!(await this.update(collection, row._id, row)))
            throw new Error('Unconfirmed image quarantine');
        },
        remove: async (collection, id) => {
          if (!(await this.remove(collection, id))) throw new Error('Unconfirmed image removal');
        },
      },
      command,
    );
  }
  async acquireImageMutation(
    imageId: string,
    owner: string,
    startedAt: string,
  ): Promise<ImageMutationAcquireResult> {
    const docs = this.store.images ?? [];
    const index = docs.findIndex((doc) => doc._id === imageId);
    if (index < 0) return 'missing';
    const existing = docs[index] as CollectionDoc;
    const transition = transitionImageMutationAcquire(existing, owner, startedAt);
    if (transition.result !== 'acquired') return transition.result;
    docs[index] = { ...existing, ...transition.patch };
    return 'acquired';
  }

  async releaseImageMutation(imageId: string, owner: string): Promise<ImageMutationReleaseResult> {
    const docs = this.store.images ?? [];
    const index = docs.findIndex((doc) => doc._id === imageId);
    if (index < 0) return 'missing';
    const existing = docs[index] as CollectionDoc;
    const transition = transitionImageMutationRelease(existing, owner);
    if (transition.result !== 'released') return transition.result;
    docs[index] = { ...existing, ...transition.patch };
    return 'released';
  }

  async saveCatalogProductWithIdentities(
    input: CatalogProductSaveInput,
  ): Promise<CatalogProductSaveResult> {
    const products = this.store.products ?? [];
    this.store.products = products;
    const productIndex = products.findIndex((doc) => doc._id === input.productId);
    const existing = productIndex >= 0 ? (products[productIndex] as CollectionDoc) : null;
    const plan = planCatalogProductSave(existing, input, '2026-08-20T00:00:00.000Z');
    if (plan.result !== 'ready') return plan;
    const identities = this.store.catalogProductIdentities ?? [];
    this.store.catalogProductIdentities = identities;
    for (const identity of plan.identities) {
      const row = identities.find((doc) => doc._id === identity.id);
      if (
        row &&
        (row.productId !== input.productId ||
          row.kind !== identity.kind ||
          row.normalizedValue !== identity.normalizedValue)
      ) {
        return {
          result: 'conflict',
          kind: identity.kind,
          normalizedValue: identity.normalizedValue,
        };
      }
    }
    for (const identity of plan.identities) {
      if (!identities.some((doc) => doc._id === identity.id)) {
        identities.push({
          _id: identity.id,
          kind: identity.kind,
          normalizedValue: identity.normalizedValue,
          productId: input.productId,
        });
      }
    }
    if (productIndex >= 0) products[productIndex] = plan.doc;
    else products.push(plan.doc);
    for (const stale of plan.staleIdentities) {
      const index = identities.findIndex(
        (doc) => doc._id === stale.id && doc.productId === input.productId,
      );
      if (index >= 0) identities.splice(index, 1);
    }
    return { result: 'saved', doc: plan.doc, previous: existing };
  }
}

const config = {
  jwtSecret: 'test-secret',
  bootstrap: {
    enabled: true,
    adminToken: 'bootstrap-token',
    adminEmail: 'Owner@Example.com',
    adminPasswordHash: '$argon2id$prehashed-admin-password',
  },
} satisfies AdminConfig;

/** The store wired into the adapter by the LAST `setup()` call. Token helpers
 *  seed their matching users row here so sessions revalidate (V3). */
let currentStore: Store = { users: [] };

function setup(store: Store = { users: [] }): Store {
  setAdapter(new MemoryAdapter(store));
  currentStore = store;
  return store;
}

/**
 * Seed an ACTIVE users row for a session subject (idempotent). Session tokens
 * are revalidated against the live row on every authenticated action, so a
 * signed token alone no longer authenticates — the row must exist and not be
 * suspended. Bootstrap tests never call the token helpers, so their "no admin
 * exists yet" premise is unaffected.
 */
function seedSessionUser(claims: SessionClaims): void {
  currentStore.users = currentStore.users ?? [];
  if (!currentStore.users.some((u) => u._id === claims.sub)) {
    currentStore.users.push({
      _id: claims.sub,
      username: claims.name,
      email: claims.email,
      role: claims.role,
      status: 'active',
    });
  }
}

/** Seed the matching ACTIVE users row, then sign a session for it. */
function sessionToken(claims: SessionClaims): Promise<string> {
  seedSessionUser(claims);
  return signSession('test-secret', claims);
}

function expectErr(result: AdminResult, code: string): void {
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, code);
}

function reviewProduct(overrides: Partial<CollectionDoc> = {}): CollectionDoc {
  return {
    _id: 'review-product',
    name: 'Review headset',
    description: 'Review description',
    productFamily: 'headphones',
    imageIds: ['review-image'],
    published: false,
    archived: false,
    alibabaPrimarySourceKey: 'source-a',
    alibabaLinkRevision: 1,
    alibabaReviewPending: true,
    ...overrides,
  };
}

class ReviewRaceAdapter extends MemoryAdapter {
  private raced = false;

  constructor(
    store: Store,
    private readonly concurrentPatch: Partial<CollectionDoc>,
  ) {
    super(store);
  }

  private async race(collection: string, id: string): Promise<void> {
    if (collection !== 'products' || this.raced) return;
    this.raced = true;
    await super.update(collection, id, this.concurrentPatch);
  }

  override async update(collection: string, id: string, data: Record<string, unknown>) {
    await this.race(collection, id);
    return super.update(collection, id, data);
  }

  override async saveCatalogProductWithIdentities(input: CatalogProductSaveInput) {
    await this.race('products', input.productId);
    return super.saveCatalogProductWithIdentities(input);
  }
}

test('publishing an approval built from older supplier data keeps the "changed" flag', async () => {
  // A sync saw newer data (last-seen digest) after the approval's prepare read
  // the older one (receipt digest): clearing the flag would hide that change.
  const product = (id: string, lastSeen: string) =>
    ({
      _id: id,
      ...publishableProduct({ published: false }),
      alibabaPrimarySourceKey: `source-${id}`,
      alibabaReviewPending: true,
      alibabaReviewReason: 'changed',
      alibabaSourcePublicDigest: lastSeen,
      catalogDetailApprovalReceipt: { revision: 'r1', sourceDigest: 'a'.repeat(64) },
    }) as CollectionDoc;
  const store = setup({
    users: [],
    products: [product('older', 'b'.repeat(64)), product('current', 'a'.repeat(64))],
    catalogProductIdentities: [],
  });
  const admin = await adminToken();
  const row = (id: string) => store.products?.find((item) => item._id === id) as CollectionDoc;
  okData(
    await call(
      'update',
      { collection: 'products', id: 'older', values: { published: true } },
      admin,
    ),
  );
  assert.equal(row('older').published, true);
  assert.deepEqual(
    { pending: row('older').alibabaReviewPending, reason: row('older').alibabaReviewReason },
    { pending: true, reason: 'changed' },
  );
  okData(
    await call(
      'update',
      { collection: 'products', id: 'current', values: { published: true } },
      admin,
    ),
  );
  // Archiving takes the product out of the catalog: the flag clears regardless.
  store.products?.push(product('archived', 'b'.repeat(64)));
  okData(
    await call(
      'update',
      { collection: 'products', id: 'archived', values: { archived: true } },
      admin,
    ),
  );
  assert.deepEqual(
    { pending: row('archived').alibabaReviewPending, reason: row('archived').alibabaReviewReason },
    { pending: false, reason: null },
  );
  assert.deepEqual(
    { pending: row('current').alibabaReviewPending, reason: row('current').alibabaReviewReason },
    { pending: false, reason: null },
  );
});

test('publish and archive clear the review reason; unpublish never does; mark reviewed is for "new" only (MIU-21)', async () => {
  const flagged = (id: string, reason: string, published = false) =>
    ({
      _id: id,
      ...publishableProduct({ published }),
      alibabaPrimarySourceKey: `source-${id}`,
      alibabaReviewPending: true,
      alibabaReviewReason: reason,
    }) as CollectionDoc;
  const store = setup({
    users: [],
    products: [
      flagged('changed-publish', 'changed'),
      flagged('changed-unpublish', 'changed', true),
      flagged('changed-archive', 'changed'),
      flagged('changed-mark', 'changed'),
      flagged('new-mark', 'new'),
    ],
    catalogProductIdentities: [],
  });
  const row = (id: string) => store.products?.find((item) => item._id === id) as CollectionDoc;
  const flag = (id: string) => ({
    pending: row(id).alibabaReviewPending,
    reason: row(id).alibabaReviewReason,
  });
  const admin = await adminToken();
  const update = (id: string, values: Record<string, unknown>) =>
    call('update', { collection: 'products', id, values }, admin);

  okData(await update('changed-publish', { published: true }));
  assert.deepEqual(flag('changed-publish'), { pending: false, reason: null });

  // Hiding a product publishes nothing: the change still needs review (DEC-11).
  okData(await update('changed-unpublish', { published: false }));
  assert.deepEqual(flag('changed-unpublish'), { pending: true, reason: 'changed' });

  okData(await update('changed-archive', { archived: true }));
  assert.deepEqual(flag('changed-archive'), { pending: false, reason: null });

  // Allow-list: an unknown reason is not "new" either.
  store.products?.push(flagged('odd-mark', 'something-else'));
  expectErr(await call('markProductReviewed', { productId: 'odd-mark' }, admin), 'CONFLICT');
  const before = structuredClone(row('changed-mark'));
  expectErr(await call('markProductReviewed', { productId: 'changed-mark' }, admin), 'CONFLICT');
  assert.deepEqual(row('changed-mark'), before, 'refused without a write');

  okData(await call('markProductReviewed', { productId: 'new-mark' }, admin));
  assert.deepEqual(flag('new-mark'), { pending: false, reason: null });
  const reviewed = structuredClone(row('new-mark'));
  const again = okData<CollectionDoc>(
    await call('markProductReviewed', { productId: 'new-mark' }, admin),
  );
  assert.equal(Reflect.get(again, 'alreadyReviewed'), true);
  assert.deepEqual(row('new-mark'), reviewed, 're-acknowledging leaves the row unchanged');
});

for (const action of ['mark', 'publish', 'archive'] as const) {
  test(`Alibaba review acknowledgement ${action} rejects a concurrent relink at the write boundary`, async () => {
    const product = reviewProduct();
    const store = setup({ users: [], products: [product] });
    const concurrentPatch = {
      alibabaPrimarySourceKey: 'source-b',
      alibabaLinkRevision: 2,
      alibabaReviewPending: true,
      description: 'Concurrent source B description',
    };
    setAdapter(new ReviewRaceAdapter(store, concurrentPatch));
    const token = await adminToken();
    const result = await handleAdminRequest(
      action === 'mark'
        ? { action: 'markProductReviewed', token, data: { productId: product._id } }
        : {
            action: 'update',
            token,
            data: {
              collection: 'products',
              id: product._id,
              values: action === 'publish' ? { published: true } : { archived: true },
            },
          },
      config,
    );
    expectErr(result, 'CONFLICT');
    assert.deepEqual(store.products?.[0], { ...product, ...concurrentPatch });
    assert.deepEqual(store.catalogProductIdentities ?? [], []);
    assert.deepEqual(store.auditLogs ?? [], []);
  });

  test(`Alibaba review acknowledgement ${action} preserves the first concurrent review and other fields`, async () => {
    const product = reviewProduct();
    const store = setup({ users: [], products: [product] });
    const concurrentPatch = {
      alibabaReviewPending: false,
      alibabaReviewedAt: '2026-09-15T00:00:00.000Z',
      alibabaReviewedByUserId: 'first-reviewer',
      description: 'Concurrent description',
    };
    setAdapter(new ReviewRaceAdapter(store, concurrentPatch));
    const token = await adminToken();
    const result = await handleAdminRequest(
      action === 'mark'
        ? { action: 'markProductReviewed', token, data: { productId: product._id } }
        : {
            action: 'update',
            token,
            data: {
              collection: 'products',
              id: product._id,
              values: {
                ...(action === 'publish' ? { published: true } : { archived: true }),
                slug: ' Review Headset ',
                skuCode: ' review-1 ',
              },
            },
          },
      config,
    );
    assert.equal(result.ok, true);
    const saved = store.products?.[0];
    assert.ok(saved);
    for (const [field, value] of Object.entries(concurrentPatch)) {
      assert.equal(saved[field], value);
    }
    if (action === 'mark') {
      assert.deepEqual(saved, { ...product, ...concurrentPatch });
      if (result.ok) assert.equal(Reflect.get(result.data as object, 'alreadyReviewed'), true);
    } else {
      assert.equal(saved.published, action === 'publish');
      assert.equal(saved.archived, action === 'archive');
      assert.equal(saved.slug, 'review-headset');
      assert.equal(saved.skuCode, 'review-1');
    }
  });

  test(`Alibaba review acknowledgement ${action} denies non-admins without changing the product`, async () => {
    const product = reviewProduct();
    const store = setup({ users: [], products: [product] });
    const token = await sessionToken({
      sub: 'review-member',
      name: 'Review member',
      email: 'review-member@example.com',
      role: 'member',
    });
    const result = await handleAdminRequest(
      action === 'mark'
        ? { action: 'markProductReviewed', token, data: { productId: product._id } }
        : {
            action: 'update',
            token,
            data: {
              collection: 'products',
              id: product._id,
              values: action === 'publish' ? { published: true } : { archived: true },
            },
          },
      config,
    );
    expectErr(result, 'FORBIDDEN');
    assert.deepEqual(store.products?.[0], product);
  });
}

test('Alibaba review acknowledgement preserves unrelated edits across a relink', async () => {
  const product = reviewProduct();
  const store = setup({ users: [], products: [product] });
  setAdapter(
    new ReviewRaceAdapter(store, {
      alibabaPrimarySourceKey: 'source-b',
      alibabaLinkRevision: 2,
    }),
  );
  const result = await handleAdminRequest(
    {
      action: 'update',
      token: await adminToken(),
      data: { collection: 'products', id: product._id, values: { name: 'Ordinary edit' } },
    },
    config,
  );
  assert.equal(result.ok, true);
  assert.equal(store.products?.[0]?.name, 'Ordinary edit');
  assert.equal(store.products?.[0]?.alibabaPrimarySourceKey, 'source-b');
  assert.equal(store.products?.[0]?.alibabaReviewPending, true);
  assert.equal(store.products?.[0]?.alibabaReviewedAt, undefined);
});

test('Alibaba review acknowledgement is idempotent for a legacy unchanged source and denies non-admins', async () => {
  const product = reviewProduct({ alibabaLinkRevision: undefined });
  const store = setup({ users: [], products: [product] });
  const token = await adminToken();
  const request = { action: 'markProductReviewed', token, data: { productId: product._id } };
  assert.equal((await handleAdminRequest(request, config)).ok, true);
  const reviewed = structuredClone(store.products?.[0]);
  assert.equal(reviewed?.alibabaReviewPending, false);
  assert.equal(typeof reviewed?.alibabaReviewedAt, 'string');
  assert.equal(typeof reviewed?.alibabaReviewedByUserId, 'string');
  assert.equal((await handleAdminRequest(request, config)).ok, true);
  assert.deepEqual(store.products?.[0], reviewed);
  const denied = await handleAdminRequest(
    {
      ...request,
      token: await sessionToken({
        sub: 'review-member',
        name: 'Review member',
        email: 'review-member@example.com',
        role: 'member',
      }),
    },
    config,
  );
  expectErr(denied, 'FORBIDDEN');
  assert.deepEqual(store.products?.[0], reviewed);
});

test('inquiry cloud actions are opt-in, admin-only and unavailable to generic CRUD', async () => {
  const store = setup();
  const token = await adminToken();
  assert.deepEqual(
    await handleAdminRequest({ action: 'inquiryCapabilities', token }, config),
    ok({ enabled: false, notification: 'disabled' }),
  );
  expectErr(
    await handleAdminRequest({ action: 'inquiry', token, data: { action: 'list' } }, config),
    'FORBIDDEN',
  );
  const enabled = { ...config, enableInquiries: true };
  expectErr(
    await handleAdminRequest({ action: 'inquiry', data: { action: 'list' } }, enabled),
    'UNAUTHORIZED',
  );
  expectErr(
    await handleAdminRequest(
      { action: 'inquiry', token, data: { note: 'x'.repeat(16385) } },
      enabled,
    ),
    'VALIDATION_ERROR',
  );
  expectErr(
    await handleAdminRequest(
      { action: 'list', token, data: { collection: 'catalogQuoteRequests' } },
      enabled,
    ),
    'UNKNOWN_COLLECTION',
  );
  const actor = store.users?.[0];
  assert.ok(actor);
  actor.role = 'member';
  expectErr(
    await handleAdminRequest({ action: 'inquiryCapabilities', token }, enabled),
    'FORBIDDEN',
  );
  expectErr(
    await handleAdminRequest({ action: 'inquiry', token, data: { action: 'list' } }, enabled),
    'FORBIDDEN',
  );
});

test('incrementField atomically adjusts a numeric field; null for a missing doc', async () => {
  const store = setup({
    users: [],
    images: [{ _id: 'img1', name: 'p.jpg', mimeType: 'image/jpeg', publishedRefCount: 0 }],
  });
  assert.equal(await incrementField('images', 'img1', 'publishedRefCount', 1), 1);
  assert.equal(await incrementField('images', 'img1', 'publishedRefCount', 1), 2);
  assert.equal(await incrementField('images', 'img1', 'publishedRefCount', -1), 1);
  assert.equal(store.images?.[0]?.publishedRefCount, 1);
  // An absent field initialises from 0; a missing document returns null.
  assert.equal(await incrementField('images', 'img1', 'newCounter', 5), 5);
  assert.equal(await incrementField('images', 'missing', 'publishedRefCount', 1), null);
});

test('incrementField rejects non-integer deltas (NaN, Infinity, fractional)', () => {
  setup({
    users: [],
    images: [{ _id: 'img1', name: 'p.jpg', mimeType: 'image/jpeg', publishedRefCount: 0 }],
  });
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1.5]) {
    // The facade guard throws synchronously, like assertKnown — counters must stay integral.
    assert.throws(
      () => incrementField('images', 'img1', 'publishedRefCount', bad),
      /finite integer/,
    );
  }
});

test('incrementField surfaces a non-numeric stored counter as a corruption error', async () => {
  // Mirrors CloudBase: db.command.inc rejects a non-numeric field instead of
  // silently treating it as 0 (which would diverge from production).
  setup({
    users: [],
    images: [{ _id: 'imgX', name: 'p.jpg', mimeType: 'image/jpeg', publishedRefCount: 'oops' }],
  });
  await assert.rejects(
    () => incrementField('images', 'imgX', 'publishedRefCount', 1),
    /non-numeric counter value/,
  );
});

test('nextCounterValue: init-from-0, add, and corruption guard', () => {
  assert.equal(nextCounterValue(undefined, 3), 3);
  assert.equal(nextCounterValue(null, -2), -2);
  assert.equal(nextCounterValue(4, 1), 5);
  assert.throws(() => nextCounterValue('5', 1), /non-numeric counter value/);
  assert.throws(() => nextCounterValue(Number.NaN, 1), /non-numeric counter value/);
});

test('bootstrapAdmin creates the first active admin from configured hash', async () => {
  const store = setup();

  const result = await handleAdminRequest(
    { action: 'bootstrapAdmin', data: { token: 'bootstrap-token' } },
    config,
  );

  assert.deepEqual(
    result,
    ok({
      user: {
        id: 'users-1',
        email: 'owner@example.com',
        username: 'owner',
        role: 'admin',
        status: 'active',
      },
      bootstrap: { disableRequired: true },
    }),
  );
  assert.equal(store.users?.length, 1);
  assert.deepEqual(store.users?.[0], {
    _id: 'users-1',
    email: 'owner@example.com',
    username: 'owner',
    role: 'admin',
    status: 'active',
    passwordHash: '$argon2id$prehashed-admin-password',
    loginCount: 0,
  });
});

test('bootstrapAdmin rejects invalid data token without writing', async () => {
  const store = setup();

  const result = await handleAdminRequest(
    {
      action: 'bootstrapAdmin',
      data: { token: 'wrong-token' },
      token: 'bootstrap-token',
    },
    config,
  );

  expectErr(result, 'UNAUTHORIZED');
  assert.deepEqual(store.users, []);
});

test('bootstrapAdmin does not overwrite an existing active admin', async () => {
  const existingAdmin = {
    _id: 'admin-1',
    email: 'admin@example.com',
    username: 'admin',
    role: 'admin',
    status: 'active',
    passwordHash: 'old-hash',
    loginCount: 7,
  };
  const store = setup({ users: [existingAdmin] });

  const result = await handleAdminRequest(
    { action: 'bootstrapAdmin', data: { token: 'bootstrap-token' } },
    config,
  );

  expectErr(result, 'CONFLICT');
  assert.equal(store.users?.length, 1);
  assert.equal(store.users?.[0]?.passwordHash, 'old-hash');
});

test('bootstrapAdmin does not overwrite an existing account with the admin email', async () => {
  const existingUser = {
    _id: 'user-1',
    email: 'owner@example.com',
    username: 'owner-member',
    role: '',
    status: 'active',
    passwordHash: 'member-hash',
    loginCount: 0,
  };
  const store = setup({ users: [existingUser] });

  const result = await handleAdminRequest(
    { action: 'bootstrapAdmin', data: { token: 'bootstrap-token' } },
    config,
  );

  expectErr(result, 'CONFLICT');
  assert.deepEqual(store.users, [existingUser]);
});

// --- V3: session revalidation (suspend / demote / delete take effect now) ----

test('a valid token for a SUSPENDED user is rejected on every authenticated action', async () => {
  const store = setup({ users: [], products: [] });
  const token = await adminToken(); // seeds an active admin-1 row
  const row = store.users?.find((u) => u._id === 'admin-1');
  assert.ok(row);
  row.status = 'suspended';
  expectErr(await call('list', { collection: 'products' }, token), 'UNAUTHORIZED');
  expectErr(
    await call(
      'create',
      { collection: 'products', values: { name: 'X', category: 'wired' } },
      token,
    ),
    'UNAUTHORIZED',
  );
});

test('a valid token for a DELETED user is rejected (row gone → session dead)', async () => {
  const store = setup({ users: [], products: [] });
  const token = await adminToken();
  store.users = store.users?.filter((u) => u._id !== 'admin-1') ?? [];
  expectErr(await call('list', { collection: 'products' }, token), 'UNAUTHORIZED');
});

test('a DEMOTED admin immediately drops to the current role (users access revoked)', async () => {
  const store = setup({ users: [], products: [] });
  const token = await adminToken(); // token claims role admin
  const row = store.users?.find((u) => u._id === 'admin-1');
  assert.ok(row);
  row.role = 'viewer'; // demoted after the token was issued
  // Admin-only surface is gone…
  expectErr(await call('list', { collection: 'users' }, token), 'FORBIDDEN');
  // …and so are content edits (viewer cannot edit products).
  expectErr(
    await call(
      'create',
      { collection: 'products', values: { name: 'X', category: 'wired' } },
      token,
    ),
    'FORBIDDEN',
  );
});

test('a PROMOTED user gains the current role without re-login', async () => {
  const store = setup({ users: [], products: [] });
  const token = await sessionToken({
    sub: 'c-9',
    email: 'c9@example.com',
    name: 'c9',
    role: 'contributor',
  });
  expectErr(await call('list', { collection: 'users' }, token), 'FORBIDDEN'); // contributor: no users access
  const row = store.users?.find((u) => u._id === 'c-9');
  assert.ok(row);
  row.role = 'admin'; // promoted after issuance
  assert.equal((await call('list', { collection: 'users' }, token)).ok, true);
});

test('a legacy users row WITHOUT a status field still authenticates (not fail-locked)', async () => {
  const store = setup({ users: [], products: [] });
  const token = await adminToken();
  // Replace the seeded row with a legacy shape (status field ABSENT) — only an
  // explicit 'suspended' revokes; absence must not lock the account out.
  store.users = (store.users ?? []).map((u) =>
    u._id === 'admin-1' ? { _id: u._id, username: u.username, email: u.email, role: u.role } : u,
  );
  assert.equal((await call('list', { collection: 'products' }, token)).ok, true);
});

// --- MIU-04 Phase B: publishedRefCount visibility maintenance ----------------

/** A store seeded with image docs (publishedRefCount 0) ready to be referenced. */
function imageStore(imageIds: string[]): Store {
  return {
    users: [],
    images: imageIds.map((id) => ({
      _id: id,
      name: `${id}.jpg`,
      mimeType: 'image/jpeg',
      publishedRefCount: 0,
    })),
  };
}

function refCount(store: Store, imageId: string): unknown {
  return store.images?.find((doc) => doc._id === imageId)?.publishedRefCount;
}

function adminToken(): Promise<string> {
  return sessionToken({
    sub: 'admin-1',
    email: 'admin@example.com',
    name: 'admin',
    role: 'admin',
  });
}

async function call(action: string, data: unknown, token: string) {
  return handleAdminRequest(
    { action, token, data } as Parameters<typeof handleAdminRequest>[0],
    config,
  );
}

/** Invoke a PUBLIC action (no token), optionally with request context (client IP). */
function callPublic(action: string, data: unknown, context?: RequestContext) {
  return handleAdminRequest({ action, data }, config, context);
}

const validOemIntent = {
  fileName: 'part.step',
  mimeType: 'application/octet-stream',
  byteSize: 4096,
};

/** Extract the `data` payload of a successful ApiResult (asserts ok first). */
function okData<T = Record<string, unknown>>(res: AdminResult): T {
  assert.equal(res.ok, true);
  if (!res.ok) throw new Error('unreachable');
  return res.data as T;
}

let publishableProductSequence = 0;

function publishableProduct(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  publishableProductSequence += 1;
  return {
    name: `Product ${publishableProductSequence}`,
    productFamily: 'headphones',
    slug: `product-${publishableProductSequence}`,
    skuCode: `sku-${publishableProductSequence}`,
    description: 'Complete product fixture.',
    imageIds: ['imgA'],
    published: true,
    archived: false,
    ...overrides,
  };
}

test('health returns safe release metadata without a session', async () => {
  setup();
  const res = await handleAdminRequest({ action: 'health' }, config);
  const data = okData<{
    status: string;
    service: string;
    releaseId: string;
    buildTime: string;
  }>(res);

  assert.equal(data.status, 'ok');
  assert.equal(data.service, 'admin');
  assert.equal(typeof data.releaseId, 'string');
  assert.notEqual(data.releaseId.length, 0);
  assert.equal(typeof data.buildTime, 'string');
  assert.notEqual(data.buildTime.length, 0);
});

test('product create defaults to draft and reserves canonical identities', async () => {
  const store = setup({ users: [], products: [], catalogProductIdentities: [] });
  const token = await adminToken();
  const result = await call(
    'create',
    {
      collection: 'products',
      values: {
        name: 'Desk Lamp',
        productFamily: 'ai-gadgets',
        slug: ' Desk Lamp ',
        skuCode: ' SKU-100 ',
      },
    },
    token,
  );
  const created = okData<CollectionDoc>(result);
  assert.equal(created.published, false);
  assert.equal(created.archived, false);
  assert.equal(created.slug, 'desk-lamp');
  assert.equal(created.skuCode, 'sku-100');
  assert.deepEqual(store.catalogProductIdentities?.map((doc) => doc._id).sort(), [
    'sku:sku-100',
    'slug:desk-lamp',
  ]);
});

test('manual tier pricing can be explicitly cleared only on product update', async () => {
  const pricing = {
    schemaVersion: 'manual-catalog-pricing-v1',
    currency: 'USD',
    tiers: [{ minQuantity: 1, unitAmountMinor: 100 }],
  };
  const store = setup({
    users: [],
    products: [
      {
        _id: 'product-tiered',
        name: 'Tiered product',
        productFamily: 'toys',
        manualCatalogPricing: pricing,
        published: false,
        archived: false,
      },
    ],
  });
  const token = await adminToken();
  expectErr(
    await call(
      'create',
      { collection: 'products', values: { name: 'Bad clear', manualCatalogPricing: null } },
      token,
    ),
    'VALIDATION_ERROR',
  );
  const cleared = okData<CollectionDoc>(
    await call(
      'update',
      { collection: 'products', id: 'product-tiered', values: { manualCatalogPricing: null } },
      token,
    ),
  );
  assert.equal(cleared.manualCatalogPricing, '');
  assert.equal(store.products?.[0]?.manualCatalogPricing, '');
});

test('pricing policy persists, rejects unknown modes, and source restoration retains manual values', async () => {
  const store = setup({
    users: [],
    products: [
      {
        _id: 'price-policy',
        name: 'Linked item',
        productFamily: 'headphones',
        alibabaPrimarySourceKey: 'linked',
        published: false,
        archived: false,
      },
    ],
  });
  const token = await adminToken();
  const updatePrice = (values: Record<string, unknown>) =>
    call('update', { collection: 'products', id: 'price-policy', values }, token);
  expectErr(await updatePrice({ catalogPricingMode: 'typo' }), 'VALIDATION_ERROR');
  expectErr(await updatePrice({ catalogPricingMode: 'manual' }), 'VALIDATION_ERROR');
  assert.equal(store.products?.[0]?.catalogPricingMode, undefined);
  const pricing = {
    schemaVersion: 'manual-catalog-pricing-v1',
    currency: 'USD',
    tiers: [{ minQuantity: 1000, unitAmountMinor: 310 }],
  };
  const manual = okData<CollectionDoc>(
    await updatePrice({ catalogPricingMode: 'manual', manualCatalogPricing: pricing }),
  );
  assert.equal(manual.catalogPricingMode, 'manual');
  assert.deepEqual(manual.manualCatalogPricing, pricing);
  const restored = okData<CollectionDoc>(await updatePrice({ catalogPricingMode: 'source' }));
  assert.equal(restored.catalogPricingMode, 'source');
  assert.deepEqual(restored.manualCatalogPricing, pricing);
  assert.deepEqual(store.products?.[0]?.manualCatalogPricing, pricing);
});

test('product review queue is admin-only, counted by family, and pending-first by default', async () => {
  const store = setup({
    users: [],
    products: [
      {
        _id: 'reviewed-newer',
        name: 'Reviewed newer',
        productFamily: 'headphones',
        alibabaPrimarySourceKey: 'source-reviewed',
        alibabaReviewPending: false,
        createdAt: '2026-09-04T12:00:00.000Z',
      },
      {
        _id: 'pending-headphones',
        name: 'Pending headphones',
        productFamily: 'headphones',
        alibabaPrimarySourceKey: 'source-hp',
        alibabaReviewPending: true,
        createdAt: '2026-09-04T10:00:00.000Z',
      },
      {
        _id: 'pending-unmapped',
        name: 'Pending unmapped',
        alibabaPrimarySourceKey: 'source-unmapped',
        alibabaReviewPending: true,
        createdAt: '2026-09-04T11:00:00.000Z',
      },
    ] as CollectionDoc[],
  });
  const contributor = await contributorToken();
  expectErr(await call('productReviewSummary', {}, contributor), 'FORBIDDEN');

  const admin = await adminToken();
  const summary = okData<{
    pendingTotal: number;
    byFamily: Record<string, number>;
  }>(await call('productReviewSummary', {}, admin));
  assert.equal(summary.pendingTotal, 2);
  assert.equal(summary.byFamily.headphones, 1);
  assert.equal(summary.byFamily['ai-gadgets'], 0);
  assert.equal(summary.byFamily.toys, 0);
  assert.equal(summary.byFamily.misc, 0);

  const listed = okData<ListResult<CollectionDoc>>(
    await call('list', { collection: 'products', page: 1, pageSize: 20 }, admin),
  );
  assert.deepEqual(
    listed.items.map((item) => item._id),
    ['pending-unmapped', 'pending-headphones', 'reviewed-newer'],
  );
  assert.equal(store.products?.length, 3);
});

test('admin can acknowledge one Alibaba draft and publishing also consumes New once', async () => {
  const store = setup({
    users: [],
    products: [
      {
        _id: 'pending-explicit',
        ...publishableProduct({ published: false }),
        alibabaPrimarySourceKey: 'source-explicit',
        alibabaReviewPending: true,
      },
      {
        _id: 'pending-publish',
        ...publishableProduct({ published: false }),
        alibabaPrimarySourceKey: 'source-publish',
        alibabaReviewPending: true,
      },
      { _id: 'manual', ...publishableProduct({ published: false }) },
    ] as CollectionDoc[],
    catalogProductIdentities: [],
  });
  const contributor = await contributorToken();
  expectErr(
    await call('markProductReviewed', { productId: 'pending-explicit' }, contributor),
    'FORBIDDEN',
  );
  const admin = await adminToken();
  expectErr(
    await call(
      'update',
      {
        collection: 'products',
        id: 'pending-publish',
        values: { published: true },
        expectedUpdatedAt: '2026-09-24T00:00:00.000Z',
      },
      admin,
    ),
    'CONFLICT',
  );
  assert.equal(
    store.products?.find((item) => item._id === 'pending-publish')?.alibabaReviewPending,
    true,
  );
  const reviewed = okData<CollectionDoc>(
    await call('markProductReviewed', { productId: 'pending-explicit' }, admin),
  );
  assert.equal(reviewed.alibabaReviewPending, false);
  assert.equal(reviewed.alibabaReviewedByUserId, undefined, 'reviewer id is not returned to UI');
  assert.equal(typeof reviewed.alibabaReviewedAt, 'string');
  assert.equal(
    store.products?.find((item) => item._id === 'pending-explicit')?.alibabaReviewedByUserId,
    'admin-1',
  );

  const published = okData<CollectionDoc>(
    await call(
      'update',
      { collection: 'products', id: 'pending-publish', values: { published: true } },
      admin,
    ),
  );
  assert.equal(published.published, true);
  assert.equal(published.alibabaReviewPending, false);
  assert.equal(published.alibabaReviewedByUserId, undefined);
  assert.equal(
    store.products?.find((item) => item._id === 'pending-publish')?.alibabaReviewedByUserId,
    'admin-1',
  );

  expectErr(await call('markProductReviewed', { productId: 'manual' }, admin), 'CONFLICT');
  assert.equal(
    store.products?.find((item) => item._id === 'manual')?.alibabaReviewPending,
    undefined,
  );
});

test('contributor cannot acknowledge pending supplier review through publish or archive', async () => {
  const store = setup({
    users: [],
    products: [
      reviewProduct({ _id: 'pending-publish', published: false }),
      reviewProduct({ _id: 'pending-archive', published: false }),
      { _id: 'manual', ...publishableProduct({ published: false }) },
    ] as CollectionDoc[],
    catalogProductIdentities: [],
  });
  const contributor = await contributorToken();
  for (const [id, values] of [
    ['pending-publish', { published: true }],
    ['pending-archive', { archived: true }],
  ] as const) {
    expectErr(
      await call('update', { collection: 'products', id, values }, contributor),
      'FORBIDDEN',
    );
    const row = store.products?.find((item) => item._id === id);
    assert.equal(row?.alibabaReviewPending, true);
    assert.equal(row?.alibabaReviewedByUserId, undefined);
    assert.equal(row?.published, false);
    assert.equal(row?.archived, false);
  }
  assert.equal(
    (
      await call(
        'update',
        { collection: 'products', id: 'manual', values: { archived: true } },
        contributor,
      )
    ).ok,
    true,
  );
});

for (const values of [{ published: true }, { archived: true }]) {
  test(`contributor cannot set ${Object.keys(values)[0]} when supplier review starts after the read`, async () => {
    const product = {
      _id: 'review-race',
      ...publishableProduct({ published: false }),
      updatedAt: '2026-08-19T00:00:00.000Z',
      alibabaPrimarySourceKey: 'source-a',
      alibabaReviewPending: false,
    } as CollectionDoc;
    const store = setup({ users: [], products: [product], catalogProductIdentities: [] });
    const concurrentPatch = {
      alibabaReviewPending: true,
      updatedAt: '2026-08-19T01:00:00.000Z',
    };
    setAdapter(new ReviewRaceAdapter(store, concurrentPatch));
    expectErr(
      await call(
        'update',
        { collection: 'products', id: product._id, values },
        await contributorToken(),
      ),
      'CONFLICT',
    );
    assert.deepEqual(store.products?.[0], { ...product, ...concurrentPatch });
  });

  test(`contributor cannot set ${Object.keys(values)[0]} when a supplier link is created after the read`, async () => {
    const product = {
      _id: 'new-link-race',
      ...publishableProduct({ published: false }),
      updatedAt: '2026-08-19T00:00:00.000Z',
    } as CollectionDoc;
    const store = setup({ users: [], products: [product], catalogProductIdentities: [] });
    const concurrentPatch = {
      alibabaPrimarySourceKey: 'source-a',
      alibabaReviewPending: true,
      updatedAt: '2026-08-19T01:00:00.000Z',
    };
    setAdapter(new ReviewRaceAdapter(store, concurrentPatch));
    expectErr(
      await call(
        'update',
        { collection: 'products', id: product._id, values },
        await contributorToken(),
      ),
      'CONFLICT',
    );
    assert.deepEqual(store.products?.[0], { ...product, ...concurrentPatch });
  });

  test(`admin cannot set ${Object.keys(values)[0]} without reviewing a supplier change after the read`, async () => {
    const product = {
      _id: 'admin-review-race',
      ...publishableProduct({ published: false }),
      updatedAt: '2026-08-19T00:00:00.000Z',
      alibabaPrimarySourceKey: 'source-a',
      alibabaReviewPending: false,
    } as CollectionDoc;
    const store = setup({ users: [], products: [product], catalogProductIdentities: [] });
    const concurrentPatch = {
      alibabaReviewPending: true,
      updatedAt: '2026-08-19T01:00:00.000Z',
    };
    setAdapter(new ReviewRaceAdapter(store, concurrentPatch));
    expectErr(
      await call('update', { collection: 'products', id: product._id, values }, await adminToken()),
      'CONFLICT',
    );
    assert.deepEqual(store.products?.[0], { ...product, ...concurrentPatch });
  });

  for (const role of ['admin', 'contributor'] as const) {
    test(`${role} status ${Object.keys(values)[0]} rejects a source linked after the read with no pending flag`, async () => {
      const product = {
        _id: 'explicit-link-race',
        ...publishableProduct({ published: false }),
      } as CollectionDoc;
      const store = setup({ users: [], products: [product], catalogProductIdentities: [] });
      const concurrentPatch = {
        alibabaPrimarySourceKey: 'source-a',
        alibabaReviewPending: null,
        updatedAt: '2026-08-19T01:00:00.000Z',
      };
      setAdapter(new ReviewRaceAdapter(store, concurrentPatch));
      expectErr(
        await call(
          'update',
          { collection: 'products', id: product._id, values },
          role === 'admin' ? await adminToken() : await contributorToken(),
        ),
        'CONFLICT',
      );
      assert.deepEqual(store.products?.[0], { ...product, ...concurrentPatch });
    });
  }
}

test('contributor status changes on reviewed supplier products honor the supplied revision', async () => {
  const product = {
    _id: 'reviewed-supplier',
    ...publishableProduct({ published: false }),
    updatedAt: '2026-08-19T00:00:00.000Z',
    alibabaPrimarySourceKey: 'source-a',
    alibabaReviewPending: false,
  } as CollectionDoc;
  const store = setup({ users: [], products: [product], catalogProductIdentities: [] });
  const contributor = await contributorToken();
  expectErr(
    await call(
      'update',
      {
        collection: 'products',
        id: product._id,
        values: { archived: true },
        expectedUpdatedAt: '2026-08-18T00:00:00.000Z',
      },
      contributor,
    ),
    'CONFLICT',
  );
  assert.deepEqual(store.products?.[0], product);
  assert.equal(
    (
      await call(
        'update',
        { collection: 'products', id: product._id, values: { archived: true } },
        contributor,
      )
    ).ok,
    true,
  );
  assert.equal(store.products?.[0]?.alibabaReviewPending, false);
  assert.equal(store.products?.[0]?.archived, true);
});

test('product publish requires the complete lifecycle contract', async () => {
  setup({ users: [], products: [] });
  const token = await adminToken();
  expectErr(
    await call(
      'create',
      { collection: 'products', values: { name: 'Incomplete', published: true } },
      token,
    ),
    'VALIDATION_ERROR',
  );
});

test('archive and unarchive both force a product back to draft', async () => {
  const store = setup({
    users: [],
    products: [
      {
        _id: 'product-1',
        name: 'Desk Lamp',
        productFamily: 'ai-gadgets',
        slug: 'desk-lamp',
        skuCode: 'sku-100',
        description: 'Lamp',
        imageIds: ['image-1'],
        published: true,
        archived: false,
      },
    ],
    catalogProductIdentities: [
      { _id: 'slug:desk-lamp', kind: 'slug', normalizedValue: 'desk-lamp', productId: 'product-1' },
      { _id: 'sku:sku-100', kind: 'sku', normalizedValue: 'sku-100', productId: 'product-1' },
    ],
  });
  const token = await adminToken();
  assert.equal(
    (
      await call(
        'update',
        { collection: 'products', id: 'product-1', values: { archived: true } },
        token,
      )
    ).ok,
    true,
  );
  assert.equal(store.products?.[0]?.archived, true);
  assert.equal(store.products?.[0]?.published, false);
  assert.equal(
    (
      await call(
        'update',
        { collection: 'products', id: 'product-1', values: { archived: false, published: true } },
        token,
      )
    ).ok,
    true,
  );
  assert.equal(store.products?.[0]?.archived, false);
  assert.equal(store.products?.[0]?.published, false);
});

test('submitting unchanged archived false does not unpublish an ordinary edit', async () => {
  const { archived: _archived, ...product } = publishableProduct({ _id: 'product-ordinary' });
  const store = setup({ users: [], products: [product as CollectionDoc] });
  const token = await adminToken();
  const result = await call(
    'update',
    {
      collection: 'products',
      id: 'product-ordinary',
      values: { name: 'Edited name', archived: false },
    },
    token,
  );
  assert.equal(result.ok, true);
  assert.equal(store.products?.[0]?.name, 'Edited name');
  assert.equal(store.products?.[0]?.published, true);
});

test('product identity conflict, VIP write, and hard delete fail without mutation', async () => {
  const store = setup({
    users: [],
    products: [],
    catalogProductIdentities: [
      { _id: 'slug:taken', kind: 'slug', normalizedValue: 'taken', productId: 'other' },
    ],
  });
  const token = await adminToken();
  expectErr(
    await call(
      'create',
      { collection: 'products', values: { name: 'Conflict', slug: 'taken', skuCode: 'free' } },
      token,
    ),
    'CONFLICT',
  );
  expectErr(
    await call('create', { collection: 'products', values: { name: 'VIP', vipPrice: 10 } }, token),
    'VALIDATION_ERROR',
  );
  expectErr(await call('remove', { collection: 'products', id: 'other' }, token), 'BAD_REQUEST');
  assert.equal(store.products?.length, 0);
});

test('forged Alibaba product fields reject create and update without identity writes', async () => {
  const product = publishableProduct({
    _id: 'product-1',
    slug: 'original',
    skuCode: 'sku-original',
  });
  const store = setup({
    users: [],
    products: [product as CollectionDoc],
    catalogProductIdentities: [
      { _id: 'slug:original', kind: 'slug', normalizedValue: 'original', productId: 'product-1' },
      {
        _id: 'sku:sku-original',
        kind: 'sku',
        normalizedValue: 'sku-original',
        productId: 'product-1',
      },
    ],
  });
  const token = await adminToken();
  const before = structuredClone(store);
  expectErr(
    await call(
      'create',
      {
        collection: 'products',
        values: {
          ...publishableProduct({ slug: 'forged-create', skuCode: 'forged-create' }),
          alibabaSourceStatus: 'available',
        },
      },
      token,
    ),
    'VALIDATION_ERROR',
  );
  expectErr(
    await call(
      'update',
      {
        collection: 'products',
        id: 'product-1',
        values: { alibabaPrimarySourceKey: 'forged-source' },
      },
      token,
    ),
    'VALIDATION_ERROR',
  );
  assert.deepEqual(store, before);
});

test('product update conflict and batch operations cannot bypass identity invariants', async () => {
  const original = publishableProduct({
    _id: 'product-1',
    slug: 'original',
    skuCode: 'original-sku',
  });
  const store = setup({
    users: [],
    products: [original as CollectionDoc],
    catalogProductIdentities: [
      { _id: 'slug:original', kind: 'slug', normalizedValue: 'original', productId: 'product-1' },
      {
        _id: 'sku:original-sku',
        kind: 'sku',
        normalizedValue: 'original-sku',
        productId: 'product-1',
      },
      { _id: 'slug:taken', kind: 'slug', normalizedValue: 'taken', productId: 'other' },
    ],
  });
  const token = await adminToken();
  expectErr(
    await call(
      'update',
      { collection: 'products', id: 'product-1', values: { slug: 'taken' } },
      token,
    ),
    'CONFLICT',
  );
  expectErr(
    await call(
      'batchUpdate',
      { collection: 'products', ids: ['product-1'], values: { published: false } },
      token,
    ),
    'BAD_REQUEST',
  );
  expectErr(
    await call('batchRemove', { collection: 'products', ids: ['product-1'] }, token),
    'BAD_REQUEST',
  );
  assert.equal(store.products?.[0]?.slug, 'original');
  assert.equal(
    store.catalogProductIdentities?.find((doc) => doc._id === 'slug:original')?.productId,
    'product-1',
  );
});

test('contributor can publish and archive while read-only or invalid sessions write nothing', async () => {
  const contributorStore = setup({ users: [], products: [], catalogProductIdentities: [] });
  const contributorClaims: SessionClaims = {
    sub: 'contributor-1',
    email: 'contributor@example.com',
    name: 'contributor',
    role: 'contributor',
  };
  const contributor = await sessionToken(contributorClaims);
  const created = okData<CollectionDoc>(
    await call('create', { collection: 'products', values: publishableProduct() }, contributor),
  );
  assert.equal(created.published, true);
  assert.equal(
    (
      await call(
        'update',
        { collection: 'products', id: created._id, values: { archived: true } },
        contributor,
      )
    ).ok,
    true,
  );
  assert.equal(contributorStore.products?.[0]?.archived, true);
  assert.equal(contributorStore.products?.[0]?.published, false);

  const attempt = {
    collection: 'products',
    values: publishableProduct({ slug: 'denied', skuCode: 'denied' }),
  };
  for (const role of ['member', ''] as const) {
    const store = setup({ users: [], products: [], catalogProductIdentities: [] });
    const token = await sessionToken({
      sub: `user-${role || 'blank'}`,
      email: `${role || 'blank'}@example.com`,
      name: role || 'blank',
      role,
    });
    expectErr(await call('create', attempt, token), 'FORBIDDEN');
    assert.equal(store.products?.length, 0);
    assert.equal(store.catalogProductIdentities?.length, 0);
  }

  for (const token of [undefined, 'invalid-token']) {
    const store = setup({ users: [], products: [], catalogProductIdentities: [] });
    expectErr(
      await handleAdminRequest(
        { action: 'create', data: attempt, ...(token ? { token } : {}) },
        config,
      ),
      'UNAUTHORIZED',
    );
    assert.equal(store.products?.length, 0);
    assert.equal(store.catalogProductIdentities?.length, 0);
  }

  const suspendedStore = setup({ users: [], products: [], catalogProductIdentities: [] });
  const suspendedToken = await sessionToken({
    sub: 'contributor-suspended',
    email: 'suspended@example.com',
    name: 'suspended',
    role: 'contributor',
  });
  const suspended = suspendedStore.users?.find((user) => user._id === 'contributor-suspended');
  if (suspended) suspended.status = 'suspended';
  expectErr(await call('create', attempt, suspendedToken), 'UNAUTHORIZED');
  assert.equal(suspendedStore.products?.length, 0);
  assert.equal(suspendedStore.catalogProductIdentities?.length, 0);
});

test('create published product increments publishedRefCount for each image', async () => {
  const store = imageStore(['imgA', 'imgB']);
  setup(store);
  const token = await adminToken();
  const res = await call(
    'create',
    {
      collection: 'products',
      values: publishableProduct({ imageIds: ['imgA', 'imgB'] }),
    },
    token,
  );
  assert.equal(res.ok, true);
  assert.equal(refCount(store, 'imgA'), 1);
  assert.equal(refCount(store, 'imgB'), 1);
});

test('create unpublished product leaves refcounts untouched', async () => {
  const store = imageStore(['imgA']);
  setup(store);
  const token = await adminToken();
  await call(
    'create',
    {
      collection: 'products',
      values: { name: 'P', category: 'wired', imageIds: ['imgA'], published: false },
    },
    token,
  );
  assert.equal(refCount(store, 'imgA'), 0);
});

test('publishing then unpublishing a product increments then decrements', async () => {
  const store = imageStore(['imgA']);
  setup(store);
  const token = await adminToken();
  await call(
    'create',
    {
      collection: 'products',
      values: publishableProduct({ imageIds: ['imgA'], published: false }),
    },
    token,
  );
  const id = store.products?.[0]?._id as string;
  assert.equal(refCount(store, 'imgA'), 0);
  await call('update', { collection: 'products', id, values: { published: true } }, token);
  assert.equal(refCount(store, 'imgA'), 1);
  await call('update', { collection: 'products', id, values: { published: false } }, token);
  assert.equal(refCount(store, 'imgA'), 0);
});

test('RACE: concurrent duplicate publish increments the image counter exactly once', async () => {
  const store = imageStore(['imgA']);
  setup(store);
  const token = await adminToken();
  await call(
    'create',
    {
      collection: 'products',
      values: publishableProduct({ imageIds: ['imgA'], published: false }),
    },
    token,
  );
  const id = store.products?.[0]?._id as string;
  const results = await Promise.all([
    call('update', { collection: 'products', id, values: { published: true } }, token),
    call('update', { collection: 'products', id, values: { published: true } }, token),
  ]);
  assert.ok(results.every((result) => result.ok));
  assert.equal(refCount(store, 'imgA'), 1);
  await call('update', { collection: 'products', id, values: { published: false } }, token);
  assert.equal(refCount(store, 'imgA'), 0);
});

test('changing imageIds on a published product moves the refcounts', async () => {
  const store = imageStore(['imgA', 'imgB', 'imgC']);
  setup(store);
  const token = await adminToken();
  await call(
    'create',
    {
      collection: 'products',
      values: publishableProduct({ imageIds: ['imgA', 'imgB'] }),
    },
    token,
  );
  const id = store.products?.[0]?._id as string;
  assert.equal(refCount(store, 'imgA'), 1);
  assert.equal(refCount(store, 'imgB'), 1);
  await call(
    'update',
    { collection: 'products', id, values: { imageIds: ['imgA', 'imgC'] } },
    token,
  );
  assert.equal(refCount(store, 'imgA'), 1); // kept
  assert.equal(refCount(store, 'imgB'), 0); // dropped
  assert.equal(refCount(store, 'imgC'), 1); // added
});

test('removing a published Overstock row decrements its images', async () => {
  const store = imageStore(['imgA']);
  setup(store);
  const token = await adminToken();
  await call(
    'create',
    {
      collection: 'overstock',
      values: { name: 'O', category: 'electronics', imageIds: ['imgA'], published: true },
    },
    token,
  );
  const id = store.overstock?.[0]?._id as string;
  assert.equal(refCount(store, 'imgA'), 1);
  await call('remove', { collection: 'overstock', id }, token);
  assert.equal(refCount(store, 'imgA'), 0);
});

test('refcount reflects the number of publishing catalog docs', async () => {
  const store = imageStore(['imgA']);
  setup(store);
  const token = await adminToken();
  await call(
    'create',
    {
      collection: 'products',
      values: publishableProduct({ imageIds: ['imgA'] }),
    },
    token,
  );
  await call(
    'create',
    {
      collection: 'products',
      values: publishableProduct({ imageIds: ['imgA'] }),
    },
    token,
  );
  assert.equal(refCount(store, 'imgA'), 2);
  const firstId = store.products?.[0]?._id as string;
  await call(
    'update',
    { collection: 'products', id: firstId, values: { published: false } },
    token,
  );
  assert.equal(refCount(store, 'imgA'), 1);
});

test('Overstock batchUpdate publish then unpublish updates refcounts per doc', async () => {
  const store = imageStore(['imgA', 'imgB']);
  setup(store);
  const token = await adminToken();
  await call(
    'create',
    {
      collection: 'overstock',
      values: { name: 'O1', category: 'electronics', imageIds: ['imgA'], published: false },
    },
    token,
  );
  await call(
    'create',
    {
      collection: 'overstock',
      values: { name: 'O2', category: 'electronics', imageIds: ['imgB'], published: false },
    },
    token,
  );
  const ids = (store.overstock ?? []).map((product) => product._id);
  await call('batchUpdate', { collection: 'overstock', ids, values: { published: true } }, token);
  assert.equal(refCount(store, 'imgA'), 1);
  assert.equal(refCount(store, 'imgB'), 1);
  await call('batchUpdate', { collection: 'overstock', ids, values: { published: false } }, token);
  assert.equal(refCount(store, 'imgA'), 0);
  assert.equal(refCount(store, 'imgB'), 0);
});

test('Overstock batchRemove decrements refcounts for published docs', async () => {
  const store = imageStore(['imgA', 'imgB']);
  setup(store);
  const token = await adminToken();
  await call(
    'create',
    {
      collection: 'overstock',
      values: { name: 'O1', category: 'electronics', imageIds: ['imgA'], published: true },
    },
    token,
  );
  await call(
    'create',
    {
      collection: 'overstock',
      values: { name: 'O2', category: 'electronics', imageIds: ['imgB'], published: true },
    },
    token,
  );
  const ids = (store.overstock ?? []).map((product) => product._id);
  await call('batchRemove', { collection: 'overstock', ids }, token);
  assert.equal(refCount(store, 'imgA'), 0);
  assert.equal(refCount(store, 'imgB'), 0);
});

test('duplicate Overstock ids in a batch do not double-count', async () => {
  const store = imageStore(['imgA']);
  setup(store);
  const token = await adminToken();
  await call(
    'create',
    {
      collection: 'overstock',
      values: { name: 'O', category: 'electronics', imageIds: ['imgA'], published: false },
    },
    token,
  );
  const id = store.overstock?.[0]?._id as string;
  await call(
    'batchUpdate',
    { collection: 'overstock', ids: [id, id, id], values: { published: true } },
    token,
  );
  assert.equal(refCount(store, 'imgA'), 1); // not 3
});

test('publishing a product that references a missing image is a no-op (no throw)', async () => {
  const store = imageStore([]); // no image docs
  setup(store);
  const token = await adminToken();
  const res = await call(
    'create',
    {
      collection: 'products',
      values: publishableProduct({ imageIds: ['ghost'] }),
    },
    token,
  );
  assert.equal(res.ok, true);
});

test('overstock is tracked for image visibility too', async () => {
  const store = imageStore(['imgA']);
  setup(store);
  const token = await adminToken();
  await call(
    'create',
    {
      collection: 'overstock',
      values: { name: 'O', category: 'electronics', imageIds: ['imgA'], published: true },
    },
    token,
  );
  assert.equal(refCount(store, 'imgA'), 1);
});

// --- MIU-04 Phase B: review-hardening regression guards ----------------------

test('hard deleting an unpublished product is rejected and preserves the row', async () => {
  const store = imageStore(['imgA']);
  setup(store);
  const token = await adminToken();
  await call(
    'create',
    {
      collection: 'products',
      values: publishableProduct({ imageIds: ['imgA'], published: false }),
    },
    token,
  );
  const id = store.products?.[0]?._id as string;
  expectErr(await call('remove', { collection: 'products', id }, token), 'BAD_REQUEST');
  assert.equal(store.products?.length, 1);
  assert.equal(refCount(store, 'imgA'), 0);
});

test('changing imageIds on an UNpublished product moves nothing', async () => {
  const store = imageStore(['imgA', 'imgB']);
  setup(store);
  const token = await adminToken();
  await call(
    'create',
    {
      collection: 'products',
      values: publishableProduct({ imageIds: ['imgA'], published: false }),
    },
    token,
  );
  const id = store.products?.[0]?._id as string;
  const result = await call(
    'update',
    { collection: 'products', id, values: { imageIds: ['imgB'] } },
    token,
  );
  assert.equal(result.ok, true);
  assert.deepEqual(store.products?.[0]?.imageIds, ['imgB']);
  assert.equal(refCount(store, 'imgA'), 0);
  assert.equal(refCount(store, 'imgB'), 0);
});

test('the same image listed twice in one imageIds array counts once', async () => {
  const store = imageStore(['imgA']);
  setup(store);
  const token = await adminToken();
  await call(
    'create',
    {
      collection: 'products',
      values: publishableProduct({ imageIds: ['imgA', 'imgA'] }),
    },
    token,
  );
  assert.equal(refCount(store, 'imgA'), 1); // not 2
});

test('Overstock null / non-array / empty / empty-string imageIds are handled safely', async () => {
  const store = imageStore(['imgA']);
  setup(store);
  const token = await adminToken();
  // null, a bare string, [], and [''] all pass the json write schema and must
  // not throw nor produce a spurious increment.
  for (const imageIds of [null, 'imgA', [], ['']]) {
    const res = await call(
      'create',
      {
        collection: 'overstock',
        values: { name: 'O', category: 'electronics', imageIds, published: true },
      },
      token,
    );
    assert.equal(res.ok, true);
  }
  assert.equal(refCount(store, 'imgA'), 0);
  assert.equal(refCount(store, ''), undefined); // empty-string id was filtered out
});

test('publishing a legacy product without the new identity contract is rejected', async () => {
  const imageIds = [
    ' linked-image ',
    ...Array.from({ length: 17 }, (_, index) => `in-bound-${index + 2}`),
    'out-of-bound-image',
  ];
  const store: Store = {
    users: [],
    images: [
      { _id: 'linked-image', name: 'linked.png', mimeType: 'image/png', publishedRefCount: 0 },
      {
        _id: 'out-of-bound-image',
        name: 'outside.png',
        mimeType: 'image/png',
        publishedRefCount: 0,
      },
    ],
    products: [
      {
        _id: 'legacy-product',
        name: 'Legacy Product',
        category: 'wired',
        imageIds,
        published: false,
      },
    ],
  };
  setup(store);
  const token = await adminToken();

  const result = await call(
    'update',
    { collection: 'products', id: 'legacy-product', values: { published: true } },
    token,
  );

  expectErr(result, 'VALIDATION_ERROR');
  assert.equal(refCount(store, 'linked-image'), 0);
  assert.equal(refCount(store, 'out-of-bound-image'), 0);
});

test('Overstock batchRemove with duplicate ids does not over-decrement', async () => {
  const store = imageStore(['imgA']);
  setup(store);
  const token = await adminToken();
  await call(
    'create',
    {
      collection: 'overstock',
      values: { name: 'O', category: 'electronics', imageIds: ['imgA'], published: true },
    },
    token,
  );
  const id = store.overstock?.[0]?._id as string;
  const res = await call('batchRemove', { collection: 'overstock', ids: [id, id, id] }, token);
  assert.equal(res.ok, true);
  if (res.ok) assert.equal((res.data as { removed: number }).removed, 1);
  assert.equal(refCount(store, 'imgA'), 0); // exactly once, not −2
});

test('Overstock batch ops with a non-existent id only move the real docs', async () => {
  const store = imageStore(['imgA']);
  setup(store);
  const token = await adminToken();
  await call(
    'create',
    {
      collection: 'overstock',
      values: { name: 'O', category: 'electronics', imageIds: ['imgA'], published: false },
    },
    token,
  );
  const id = store.overstock?.[0]?._id as string;
  const upd = await call(
    'batchUpdate',
    { collection: 'overstock', ids: [id, 'ghost-id'], values: { published: true } },
    token,
  );
  if (upd.ok) assert.equal((upd.data as { updated: number }).updated, 1);
  assert.equal(refCount(store, 'imgA'), 1);
  const rem = await call('batchRemove', { collection: 'overstock', ids: [id, 'ghost-id'] }, token);
  if (rem.ok) assert.equal((rem.data as { removed: number }).removed, 1);
  assert.equal(refCount(store, 'imgA'), 0);
});

test('a corrupted sibling counter does not strand other images in an Overstock batch remove', async () => {
  // imgA has a corrupted (non-numeric) counter; imgB is healthy at 1. Removing
  // both publishing products must still decrement imgB even though imgA throws.
  const store: Store = {
    users: [],
    images: [
      { _id: 'imgA', name: 'a.jpg', mimeType: 'image/jpeg', publishedRefCount: 'oops' },
      { _id: 'imgB', name: 'b.jpg', mimeType: 'image/jpeg', publishedRefCount: 1 },
    ],
    overstock: [
      { _id: 'o1', name: 'O1', category: 'electronics', imageIds: ['imgA'], published: true },
      { _id: 'o2', name: 'O2', category: 'electronics', imageIds: ['imgB'], published: true },
    ],
  };
  setup(store);
  const token = await adminToken();
  const res = await call('batchRemove', { collection: 'overstock', ids: ['o1', 'o2'] }, token);
  assert.equal(res.ok, true); // the committed deletes are not masked as a 500
  if (res.ok) assert.equal((res.data as { removed: number }).removed, 2);
  assert.equal(refCount(store, 'imgB'), 0); // healthy sibling still decremented
  assert.equal(refCount(store, 'imgA'), 'oops'); // corrupt counter left for backfill
});

// --- MIU-04 Phase D: publishedRefCount backfill ------------------------------

function catalogStore(): Store {
  return {
    users: [],
    images: [
      { _id: 'imgA', name: 'a.png', mimeType: 'image/png' }, // no counter yet
      { _id: 'imgB', name: 'b.png', mimeType: 'image/png', publishedRefCount: 99 }, // stale
      { _id: 'imgC', name: 'c.png', mimeType: 'image/png' }, // unreferenced
    ],
    products: [
      // imgA listed twice in one doc must count once.
      { _id: 'p1', name: 'P1', category: 'wired', imageIds: ['imgA', 'imgA'], published: true },
      { _id: 'p2', name: 'P2', category: 'wired', imageIds: ['imgA', 'imgB'], published: true },
      // unpublished → ignored.
      { _id: 'p3', name: 'P3', category: 'wired', imageIds: ['imgB', 'imgC'], published: false },
    ],
    overstock: [
      { _id: 'o1', name: 'O1', category: 'electronics', imageIds: ['imgB'], published: true },
    ],
  };
}

test('backfillPublishedRefCounts recomputes counters from the published catalog', async () => {
  const store = catalogStore();
  setup(store);
  const report = await backfillPublishedRefCounts();
  assert.equal(report.dryRun, false);
  assert.equal(report.imagesScanned, 3);
  assert.equal(refCount(store, 'imgA'), 2); // p1 (dup → 1) + p2
  assert.equal(refCount(store, 'imgB'), 2); // p2 + o1 (p3 unpublished ignored)
  assert.equal(refCount(store, 'imgC'), 0); // referenced only by an unpublished doc
});

test('backfill normalizes and bounds legacy imageIds identically to online updates', async () => {
  const imageIds = [
    ' linked-image ',
    ...Array.from({ length: 17 }, (_, index) => `in-bound-${index + 2}`),
    'out-of-bound-image',
  ];
  const store: Store = {
    users: [],
    images: [
      { _id: 'linked-image', name: 'linked.png', mimeType: 'image/png' },
      { _id: 'out-of-bound-image', name: 'outside.png', mimeType: 'image/png' },
    ],
    products: [
      {
        _id: 'legacy-product',
        name: 'Legacy Product',
        category: 'wired',
        imageIds,
        published: true,
      },
    ],
  };
  setup(store);

  await backfillPublishedRefCounts();

  assert.equal(refCount(store, 'linked-image'), 1);
  assert.equal(refCount(store, 'out-of-bound-image'), 0);
});

test('backfillPublishedRefCounts dryRun reports changes without writing', async () => {
  const store = catalogStore();
  setup(store);
  const report = await backfillPublishedRefCounts({ dryRun: true });
  assert.equal(report.dryRun, true);
  // imgA null→2, imgB 99→2, imgC null→0 all differ.
  assert.equal(report.changes.length, 3);
  assert.ok(report.changes.some((c) => c.imageId === 'imgB' && c.from === 99 && c.to === 2));
  // Nothing persisted.
  assert.equal(refCount(store, 'imgA'), undefined);
  assert.equal(refCount(store, 'imgB'), 99);
});

test('backfillImageRefCounts action is admin-only (contributor forbidden)', async () => {
  setup({ users: [], images: [] });
  const token = await sessionToken({
    sub: 'c-1',
    email: 'c@example.com',
    name: 'contributor',
    role: 'contributor',
  });
  expectErr(await call('backfillImageRefCounts', {}, token), 'FORBIDDEN');
});

test('backfillImageRefCounts action runs for an admin (dryRun then apply)', async () => {
  const store = catalogStore();
  setup(store);
  const token = await adminToken();
  const dry = await call('backfillImageRefCounts', { dryRun: true }, token);
  assert.equal(dry.ok, true);
  if (dry.ok) assert.equal((dry.data as { dryRun: boolean }).dryRun, true);
  assert.equal(refCount(store, 'imgA'), undefined); // dry-run wrote nothing
  const applied = await call('backfillImageRefCounts', {}, token);
  assert.equal(applied.ok, true);
  assert.equal(refCount(store, 'imgA'), 2); // applied
});

test('backfillPublishedRefCounts pages past the 100-row boundary correctly', async () => {
  const n = 150;
  const store: Store = {
    users: [],
    images: Array.from({ length: n }, (_, i) => ({
      _id: `img-${i}`,
      name: `img-${i}.png`,
      mimeType: 'image/png',
    })),
    products: Array.from({ length: n }, (_, i) => ({
      _id: `p-${i}`,
      name: `P${i}`,
      category: 'wired',
      imageIds: [`img-${i}`],
      published: true,
    })),
  };
  // An extra published product also references img-0 → count 2 (accumulates
  // across the catalog page split, since p-extra lands on page 2).
  store.products?.push({
    _id: 'p-extra',
    name: 'Pextra',
    category: 'wired',
    imageIds: ['img-0'],
    published: true,
  });
  setup(store);
  const report = await backfillPublishedRefCounts();
  assert.equal(report.imagesScanned, n); // every image visited despite 2 pages
  assert.equal(refCount(store, 'img-0'), 2); // referenced twice
  assert.equal(refCount(store, 'img-100'), 1); // page 2 of the images loop
  assert.equal(refCount(store, 'img-149'), 1); // last row, page 2
});

test('backfill requests _id-sorted pages so CloudBase skip/limit paging is stable', async () => {
  // Construct the adapter directly to inspect the queries the backfill issues.
  const adapter = new MemoryAdapter({
    users: [],
    images: [{ _id: 'i1', name: 'i.png', mimeType: 'image/png' }],
    products: [],
    overstock: [],
  });
  setAdapter(adapter);
  await backfillPublishedRefCounts();
  assert.ok(adapter.listQueries.length > 0);
  for (const q of adapter.listQueries) {
    // Every paged scan must carry the unique-key tiebreaker (the P2 fix).
    assert.deepEqual(q.sort, [{ field: '_id', dir: 'asc' }]);
  }
});

// --- MIU-Upload (U1): createUploadIntent / completeUpload --------------------

/** Configurable media-storage fake: canned credential + object bytes, with
 *  switches for the mint-failure and missing-object paths. */
function makeFakeMediaStorage(
  opts: {
    uploadThrows?: boolean;
    objectBytes?: Buffer | null;
    omitByteSize?: boolean; // exercise the byteSize ?? bytes.byteLength fallback
    reportByteSize?: number; // report a size without allocating (oversize test)
    credential?: Partial<UploadCredential>;
    tempUrl?: { url: string; expiresAt?: string };
    tempUrlThrows?: boolean;
    deleteFailFor?: string[]; // storage ids whose deleteObject should reject
  } = {},
): MediaStorageAdapter & { deleted: string[] } {
  const deleted: string[] = [];
  return {
    deleted,
    async putObject() {
      throw new Error('fake: putObject not used in admin upload tests');
    },
    async getTempUrl(): Promise<{ url: string; expiresAt?: string }> {
      if (opts.tempUrlThrows) throw new Error('fake: temp URL mint failed');
      return (
        opts.tempUrl ?? {
          url: 'https://cos.example/temp/oem',
          expiresAt: '2026-01-01T00:01:00.000Z',
        }
      );
    },
    async deleteObject(fileId: string) {
      if (opts.deleteFailFor?.includes(fileId)) throw new Error('fake: delete rejected');
      deleted.push(fileId);
    },
    async getUploadCredential(cloudPath: string): Promise<UploadCredential> {
      if (opts.uploadThrows) throw new Error('fake: credential mint failed');
      return {
        uploadUrl: 'https://cos.example/put',
        method: 'PUT',
        headers: {
          Signature: 'q-sign-algorithm=...',
          'x-cos-security-token': 'sts-token',
          'x-cos-meta-fileid': 'cos-meta',
          authorization: 'q-sign-algorithm=...',
          key: encodeURIComponent(cloudPath),
        },
        storageFileId: `cloud://env.bucket/${cloudPath}`,
        ...opts.credential,
      };
    },
    async getObjectAsBase64(_fileId: string): Promise<{ body: string; byteSize?: number }> {
      if (opts.objectBytes === null) throw new Error('fake: object not found');
      const buf = opts.objectBytes ?? jpegBytes('IMG');
      const body = buf.toString('base64');
      if (opts.omitByteSize) return { body };
      return { body, byteSize: opts.reportByteSize ?? buf.byteLength };
    },
  };
}

/** Payload bytes behind a real JPEG magic-byte prefix, so the landed object
 *  passes completeUpload's signature-vs-declared-MIME sniff. */
function jpegBytes(payload: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(payload)]);
}

const validUpload = { fileName: 'photo.jpg', mimeType: 'image/jpeg', byteSize: 2048 };

test('createUploadIntent mints a credential and writes a pending image doc', async () => {
  const store = imageStore([]);
  setup(store);
  setMediaStorage(makeFakeMediaStorage());
  const token = await adminToken();
  const res = await call('createUploadIntent', validUpload, token);
  const data = okData<{
    imageId: string;
    uploadIntentId: string;
    storageFileId: string;
    upload: { method: 'PUT'; url: string; headers: Record<string, string> };
  }>(res);

  assert.ok(data.imageId);
  assert.equal(data.upload.method, 'PUT');
  assert.equal(data.upload.url, 'https://cos.example/put');
  assert.equal(data.upload.headers.Signature, 'q-sign-algorithm=...');
  assert.equal(data.upload.headers['x-cos-security-token'], 'sts-token');
  assert.equal(data.upload.headers['x-cos-meta-fileid'], 'cos-meta');

  const doc = store.images?.find((i) => i._id === data.imageId);
  assert.equal(doc?.status, 'pending');
  assert.equal(doc?.storageProvider, 'cloudbase-storage');
  assert.equal(doc?.publishedRefCount, 0);
  // A fresh upload row carries no mutation-lock fields: absent reads as free.
  assert.equal(doc?.imageMutationOwner, undefined);
  assert.equal(doc?.imageMutationStartedAt, undefined);
  assert.equal(doc?.uploadedByUserId, 'admin-1');
  assert.equal(doc?.uploadIntentId, data.uploadIntentId);
  assert.equal(doc?.storageFileId, data.storageFileId);
  assert.ok(
    typeof doc?.storagePath === 'string' && (doc.storagePath as string).startsWith('catalog/'),
  );
});

test('createUploadIntent rejects a disallowed mime (svg) and writes nothing', async () => {
  const store = imageStore([]);
  setup(store);
  setMediaStorage(makeFakeMediaStorage());
  const token = await adminToken();
  const res = await call(
    'createUploadIntent',
    { fileName: 'x.svg', mimeType: 'image/svg+xml', byteSize: 100 },
    token,
  );
  expectErr(res, 'VALIDATION_ERROR');
  assert.equal((store.images ?? []).length, 0);
});

test('createUploadIntent is forbidden for a non-editor role (viewer)', async () => {
  setup(imageStore([]));
  setMediaStorage(makeFakeMediaStorage());
  const token = await sessionToken({
    sub: 'v-1',
    email: 'v@example.com',
    name: 'viewer',
    role: 'viewer',
  });
  expectErr(await call('createUploadIntent', validUpload, token), 'FORBIDDEN');
});

test('createUploadIntent: a credential-mint failure leaves no orphan doc', async () => {
  const store = imageStore([]);
  setup(store);
  setMediaStorage(makeFakeMediaStorage({ uploadThrows: true }));
  const token = await adminToken();
  // Minted before any DB write → the failure surfaces but nothing is persisted.
  expectErr(await call('createUploadIntent', validUpload, token), 'INTERNAL_ERROR');
  assert.equal((store.images ?? []).length, 0);
});

test('completeUpload verifies bytes, records size+checksum, flips pending → active', async () => {
  const store = imageStore([]);
  setup(store);
  const bytes = jpegBytes('the real image bytes');
  setMediaStorage(makeFakeMediaStorage({ objectBytes: bytes }));
  const token = await adminToken();
  const intent = okData<{ imageId: string }>(
    await call('createUploadIntent', { ...validUpload, byteSize: bytes.byteLength }, token),
  );
  const res = await call('completeUpload', { imageId: intent.imageId }, token);
  assert.equal(res.ok, true);
  const doc = store.images?.find((i) => i._id === intent.imageId);
  assert.equal(doc?.status, 'active');
  assert.equal(doc?.byteSize, bytes.byteLength);
  assert.equal(doc?.checksumSha256, createHash('sha256').update(bytes).digest('hex'));
});

test('abandonUpload deletes an owned unreferenced image storage-first', async () => {
  const store = imageStore([]);
  setup(store);
  const storage = makeFakeMediaStorage();
  setMediaStorage(storage);
  const token = await adminToken();
  const intent = okData<{ imageId: string; storageFileId: string }>(
    await call('createUploadIntent', validUpload, token),
  );
  assert.equal((await call('completeUpload', { imageId: intent.imageId }, token)).ok, true);
  const migratedStorageFileId = 'cloud://env.bucket/catalog/staged-copy.jpg';
  store.images = (store.images ?? []).map((image) =>
    image._id === intent.imageId
      ? { ...image, migrationStorageFileId: migratedStorageFileId }
      : image,
  );

  const removed = await call('abandonUpload', { imageId: intent.imageId }, token);

  assert.equal(removed.ok, true);
  assert.deepEqual(storage.deleted, [intent.storageFileId, migratedStorageFileId]);
  assert.equal(
    store.images?.some((image) => image._id === intent.imageId),
    false,
  );
});

test('abandonUpload is refused while any registered collection references the image', async () => {
  const store = imageStore([]);
  setup(store);
  const storage = makeFakeMediaStorage();
  setMediaStorage(storage);
  const token = await adminToken();
  const intent = okData<{ imageId: string }>(await call('createUploadIntent', validUpload, token));
  assert.equal((await call('completeUpload', { imageId: intent.imageId }, token)).ok, true);
  store.successStories = [
    {
      _id: 'story-1',
      title: 'Referenced story',
      summary: 'Uses the uploaded image outside the public catalog.',
      imageIds: [intent.imageId],
    },
  ];

  const result = await call('abandonUpload', { imageId: intent.imageId }, token);

  expectErr(result, 'CONFLICT');
  assert.deepEqual(storage.deleted, []);
  assert.equal(
    store.images?.some((image) => image._id === intent.imageId),
    true,
  );
});

test('abandonUpload is refused while an unfinished approval would publish the image (DEC-21)', async () => {
  const store = imageStore([]);
  setup(store);
  const storage = makeFakeMediaStorage();
  setMediaStorage(storage);
  const token = await adminToken();
  const intent = okData<{ imageId: string }>(await call('createUploadIntent', validUpload, token));
  assert.equal((await call('completeUpload', { imageId: intent.imageId }, token)).ok, true);
  // Approval reads shared photos without writing them, so the job itself is
  // what tells a delete the photo is in use.
  store.catalogDetailApprovals = [
    {
      _id: 'job-1',
      productId: 'p-1',
      state: 'staging',
      createdAt: new Date().toISOString(),
      publication: {
        state: 'approved',
        revision: 'r1',
        variantCount: 0,
        variantImageIds: [intent.imageId],
        header: { _id: 'p-1', name: 'Headset', images: [], facts: [], offers: [] },
      },
    },
  ];

  const result = await call('abandonUpload', { imageId: intent.imageId }, token);

  expectErr(result, 'CONFLICT');
  assert.deepEqual(storage.deleted, []);
  store.catalogDetailApprovals = [
    { ...(store.catalogDetailApprovals[0] as CollectionDoc), state: 'complete' },
  ];
  assert.equal((await call('abandonUpload', { imageId: intent.imageId }, token)).ok, true);
});

test('a photo whose approval finishes between the delete checks is not deleted (DEC-21)', async () => {
  const store = imageStore([]);
  setup(store);
  const storage = makeFakeMediaStorage();
  setMediaStorage(storage);
  const token = await adminToken();
  const intent = okData<{ imageId: string }>(await call('createUploadIntent', validUpload, token));
  assert.equal((await call('completeUpload', { imageId: intent.imageId }, token)).ok, true);
  const publication = {
    state: 'approved',
    revision: 'r1',
    variantCount: 0,
    variantImageIds: [intent.imageId],
    header: { _id: 'p-1', name: 'Headset', images: [], facts: [], offers: [] },
  };
  store.products = [{ _id: 'p-1', name: 'Headset', published: false }];
  store.catalogDetailApprovals = [
    {
      _id: 'job-1',
      productId: 'p-1',
      state: 'staging',
      createdAt: new Date().toISOString(),
      publication,
    },
  ];
  // The approval commits (product and job in one transaction) right after the
  // delete has read the products: whichever check comes second must see it.
  let committed = false;
  class CommitDuringScan extends MemoryAdapter {
    override async list(query: AdapterListQuery) {
      const page = await super.list(query);
      if (query.collection === 'products' && !committed) {
        committed = true;
        store.products = [
          { _id: 'p-1', name: 'Headset', published: false, catalogDetailPublication: publication },
        ];
        store.catalogDetailApprovals = [
          {
            _id: 'job-1',
            productId: 'p-1',
            state: 'complete',
            createdAt: new Date().toISOString(),
            publication,
          },
        ];
      }
      return page;
    }
  }
  setAdapter(new CommitDuringScan(store));

  const result = await call('abandonUpload', { imageId: intent.imageId }, token);

  expectErr(result, 'CONFLICT');
  assert.deepEqual(storage.deleted, []);
  assert.ok(store.images?.some((image) => image._id === intent.imageId));
});

test('abandonUpload keeps metadata retryable when storage deletion fails', async () => {
  const store = imageStore([]);
  setup(store);
  const storageFileId = 'cloud://env.bucket/catalog/delete-fails.jpg';
  const storage = makeFakeMediaStorage({
    credential: { storageFileId },
    deleteFailFor: [storageFileId],
  });
  setMediaStorage(storage);
  const token = await adminToken();
  const intent = okData<{ imageId: string }>(await call('createUploadIntent', validUpload, token));
  assert.equal((await call('completeUpload', { imageId: intent.imageId }, token)).ok, true);

  expectErr(await call('abandonUpload', { imageId: intent.imageId }, token), 'INTERNAL_ERROR');
  assert.equal(
    store.images?.some((image) => image._id === intent.imageId),
    true,
  );
  // The failed abandonment must release its mutation lock: cleared fields
  // (empty strings) read as free for the next caller.
  assert.equal(store.images?.find((image) => image._id === intent.imageId)?.imageMutationOwner, '');
});

test('generic single and batch removal cannot bypass the image lifecycle', async () => {
  const store = imageStore(['legacy-image']);
  setup(store);
  setMediaStorage(makeFakeMediaStorage());
  const token = await adminToken();

  expectErr(
    await call('remove', { collection: 'images', id: 'legacy-image' }, token),
    'BAD_REQUEST',
  );
  expectErr(
    await call('batchRemove', { collection: 'images', ids: ['legacy-image'] }, token),
    'BAD_REQUEST',
  );
  assert.equal(
    store.images?.some((image) => image._id === 'legacy-image'),
    true,
  );
});

test('abandonUpload is owner-bound and scans references beyond the first page', async () => {
  const store = imageStore([]);
  setup(store);
  const storage = makeFakeMediaStorage();
  setMediaStorage(storage);
  const ownerToken = await adminToken();
  const intent = okData<{ imageId: string }>(
    await call('createUploadIntent', validUpload, ownerToken),
  );
  assert.equal((await call('completeUpload', { imageId: intent.imageId }, ownerToken)).ok, true);
  store.successStories = Array.from({ length: 101 }, (_, index) => ({
    _id: `story-${String(index).padStart(3, '0')}`,
    title: `Story ${index}`,
    summary: 'Pagination fixture',
    imageIds: index === 100 ? [intent.imageId] : [],
  }));
  const otherToken = await sessionToken({
    sub: 'admin-2',
    email: 'admin-2@example.com',
    name: 'admin 2',
    role: 'admin',
  });

  expectErr(await call('abandonUpload', { imageId: intent.imageId }, otherToken), 'FORBIDDEN');
  expectErr(await call('abandonUpload', { imageId: intent.imageId }, ownerToken), 'CONFLICT');
  assert.deepEqual(storage.deleted, []);
});

test('a deletion claim blocks a concurrent imageIds writer', async () => {
  const store = imageStore([]);
  setup(store);
  let releaseDelete: (() => void) | undefined;
  let signalDeleteStarted: (() => void) | undefined;
  const deleteStarted = new Promise<void>((resolve) => {
    signalDeleteStarted = resolve;
  });
  const continueDelete = new Promise<void>((resolve) => {
    releaseDelete = resolve;
  });
  const storage = makeFakeMediaStorage();
  const originalDelete = storage.deleteObject.bind(storage);
  storage.deleteObject = async (fileId) => {
    signalDeleteStarted?.();
    await continueDelete;
    await originalDelete(fileId);
  };
  setMediaStorage(storage);
  const token = await adminToken();
  const intent = okData<{ imageId: string }>(await call('createUploadIntent', validUpload, token));
  assert.equal((await call('completeUpload', { imageId: intent.imageId }, token)).ok, true);

  const abandonment = call('abandonUpload', { imageId: intent.imageId }, token);
  await deleteStarted;
  const createResult = await call(
    'create',
    {
      collection: 'successStories',
      values: {
        title: 'Concurrent story',
        summary: 'Must not commit a dangling image reference.',
        imageIds: [intent.imageId],
      },
    },
    token,
  );
  releaseDelete?.();

  // The quarantined image is unavailable: nothing may save a dangling reference.
  expectErr(createResult, 'CONFLICT');
  assert.equal((await abandonment).ok, true);
  assert.equal(store.successStories?.length ?? 0, 0);
});

test('abandonUpload refuses a pending upload so finalization cannot race deletion', async () => {
  const store = imageStore([]);
  setup(store);
  setMediaStorage(makeFakeMediaStorage());
  const token = await adminToken();
  const intent = okData<{ imageId: string }>(await call('createUploadIntent', validUpload, token));

  expectErr(await call('abandonUpload', { imageId: intent.imageId }, token), 'CONFLICT');
  assert.equal(
    store.images?.some((image) => image._id === intent.imageId),
    true,
  );
});

test('catalog writes reject managed uploads until they are active', async () => {
  const store = imageStore([]);
  setup(store);
  setMediaStorage(makeFakeMediaStorage());
  const token = await adminToken();
  const intent = okData<{ imageId: string }>(await call('createUploadIntent', validUpload, token));

  expectErr(
    await call(
      'create',
      {
        collection: 'successStories',
        values: {
          title: 'Pending image story',
          summary: 'Must not retain a pending upload.',
          imageIds: [intent.imageId],
        },
      },
      token,
    ),
    'CONFLICT',
  );
  assert.equal(store.successStories?.length ?? 0, 0);
});

test('completeUpload leaves the doc PENDING (retryable) when the object is not yet retrievable', async () => {
  const store = imageStore([]);
  setup(store);
  setMediaStorage(makeFakeMediaStorage({ objectBytes: null })); // mint ok, object not (yet) there
  const token = await adminToken();
  const intent = okData<{ imageId: string }>(await call('createUploadIntent', validUpload, token));
  expectErr(await call('completeUpload', { imageId: intent.imageId }, token), 'NOT_FOUND');
  // Not dead-ended to failed — a transient/eventually-consistent miss can retry;
  // a truly abandoned intent is reaped by orphan cleanup (MIU-06).
  assert.equal(store.images?.find((i) => i._id === intent.imageId)?.status, 'pending');
});

test('completeUpload: an unconfirmed activation preserves its tracked object and reports conflict', async () => {
  const store = imageStore([]);
  setup(store);
  const bytes = jpegBytes('valid image');
  const fake = makeFakeMediaStorage({ objectBytes: bytes });
  setMediaStorage(fake);
  const token = await adminToken();
  const intent = okData<{ imageId: string }>(
    await call('createUploadIntent', { ...validUpload, byteSize: bytes.byteLength }, token),
  );
  class MissingActivation extends MemoryAdapter {
    override async manageImageUpload() {
      return { status: 'missing' as const };
    }
  }
  setAdapter(new MissingActivation(store));
  expectErr(await call('completeUpload', { imageId: intent.imageId }, token), 'CONFLICT');
  assert.deepEqual(fake.deleted, []);
  assert.equal(store.images?.find((row) => row._id === intent.imageId)?.status, 'pending');
});

// --- Password reset: token issuance + consume-once (timing-safe recover) -----

function resetUser(overrides: Partial<CollectionDoc> = {}): CollectionDoc {
  return {
    _id: 'users-1',
    email: 'user@example.com',
    username: 'user',
    role: '',
    status: 'active',
    passwordHash: 'ORIGINAL-HASH',
    ...overrides,
  };
}

test('recover NEVER mutates the password and issues a single-use token for a known email', async () => {
  const store = setup({ users: [resetUser()] });
  const res = await callPublic('recover', { email: 'user@example.com' });
  assert.equal(res.ok, true);
  assert.equal(store.users?.[0]?.passwordHash, 'ORIGINAL-HASH'); // never rotated
  const rows = store.passwordResets ?? [];
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.userId, 'users-1');
  assert.equal(rows[0]?.consumeClaim, 0);
  assert.equal(typeof rows[0]?.tokenHash, 'string');
  assert.equal((rows[0]?.tokenHash as string).length, 64); // sha256 hex, not the raw token
});

test('recover: known and unknown email do EQUAL observable work (no enumeration by side effect)', async () => {
  // Known email.
  const known = setup({ users: [resetUser()] });
  const kres = await callPublic('recover', { email: 'user@example.com' });
  // Unknown email — same store shape, no matching user.
  const unknown = setup({ users: [resetUser({ email: 'someone@else.com' })] });
  const ures = await callPublic('recover', { email: 'nobody@example.com' });

  // Identical response…
  assert.deepEqual(kres, ures);
  // …identical side effect: exactly ONE passwordResets row written in BOTH cases,
  // and no user mutated. The unknown-email row is inert (empty userId).
  assert.equal((known.passwordResets ?? []).length, 1);
  assert.equal((unknown.passwordResets ?? []).length, 1);
  assert.equal((known.passwordResets ?? [])[0]?.userId, 'users-1');
  assert.equal((unknown.passwordResets ?? [])[0]?.userId, ''); // inert token
  assert.equal(unknown.users?.[0]?.passwordHash, 'ORIGINAL-HASH');
});

test('resetPassword consumes a valid token, sets the new hash, and rejects replay', async () => {
  // Drive the token through a KNOWN sha256 by writing the row directly (the raw
  // token → tokenHash mapping is what resetPassword verifies).
  const rawToken = 'a'.repeat(64);
  const tokenHash = createHash('sha256').update(rawToken).digest('hex');
  const store = setup({
    users: [resetUser()],
    passwordResets: [
      {
        _id: 'pr-1',
        userId: 'users-1',
        tokenHash,
        expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
        consumeClaim: 0,
      },
    ],
  });
  const res = await callPublic('resetPassword', { token: rawToken, newPassword: 'brand-new-pw' });
  assert.equal(res.ok, true);
  const hash = store.users?.[0]?.passwordHash as string;
  assert.notEqual(hash, 'ORIGINAL-HASH');
  assert.equal(await verifyPassword(hash, 'brand-new-pw'), true);
  assert.equal(store.passwordResets?.[0]?.consumeClaim, 1); // consumed
  // Replay the SAME token → rejected by the consume-once CAS.
  expectErr(
    await callPublic('resetPassword', { token: rawToken, newPassword: 'second-attempt' }),
    'BAD_REQUEST',
  );
});

test('resetPassword rejects an expired token (TTL) without touching the password', async () => {
  const rawToken = 'b'.repeat(64);
  const tokenHash = createHash('sha256').update(rawToken).digest('hex');
  const store = setup({
    users: [resetUser()],
    passwordResets: [
      {
        _id: 'pr-x',
        userId: 'users-1',
        tokenHash,
        expiresAt: new Date(Date.now() - 1000).toISOString(), // already expired
        consumeClaim: 0,
      },
    ],
  });
  expectErr(
    await callPublic('resetPassword', { token: rawToken, newPassword: 'x'.repeat(8) }),
    'BAD_REQUEST',
  );
  assert.equal(store.users?.[0]?.passwordHash, 'ORIGINAL-HASH');
});

test('resetPassword rejects an unknown token and an inert (empty-userId) token', async () => {
  const rawToken = 'c'.repeat(64);
  const tokenHash = createHash('sha256').update(rawToken).digest('hex');
  const store = setup({
    users: [resetUser()],
    passwordResets: [
      {
        _id: 'pr-inert',
        userId: '', // inert token an unknown-email recover wrote
        tokenHash,
        expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
        consumeClaim: 0,
      },
    ],
  });
  // Unknown token.
  expectErr(
    await callPublic('resetPassword', { token: 'z'.repeat(64), newPassword: 'x'.repeat(8) }),
    'BAD_REQUEST',
  );
  // Inert token (matches a row, but no user bound) → also rejected.
  expectErr(
    await callPublic('resetPassword', { token: rawToken, newPassword: 'x'.repeat(8) }),
    'BAD_REQUEST',
  );
  assert.equal(store.users?.[0]?.passwordHash, 'ORIGINAL-HASH');
});

test('resetPassword is rate-limited per source', async () => {
  setup({ users: [resetUser()], passwordResets: [] });
  const attempt = () =>
    callPublic(
      'resetPassword',
      { token: 'no-such-token', newPassword: 'x'.repeat(8) },
      { sourceIp: '9.9.9.9' },
    );
  for (let i = 0; i < RESET_PASSWORD_RATE_MAX_PER_SOURCE; i += 1) {
    expectErr(await attempt(), 'BAD_REQUEST'); // invalid token, but within the cap
  }
  expectErr(await attempt(), 'RATE_LIMITED'); // (cap+1)th from the same source
});

test('passwordResets is admin-only and tokenHash is not queryable', async () => {
  setup({
    users: [],
    passwordResets: [
      {
        _id: 'p1',
        userId: 'u',
        tokenHash: 'h',
        expiresAt: new Date().toISOString(),
        consumeClaim: 0,
      },
    ],
  });
  const contributor = await sessionToken({
    sub: 'c-pr',
    email: 'cpr@example.com',
    name: 'cpr',
    role: 'contributor',
  });
  expectErr(await call('list', { collection: 'passwordResets' }, contributor), 'FORBIDDEN');
  expectErr(
    await call('remove', { collection: 'passwordResets', id: 'p1' }, contributor),
    'FORBIDDEN',
  );
  const admin = await adminToken();
  expectErr(
    await call(
      'list',
      {
        collection: 'passwordResets',
        filter: { clauses: [{ field: 'tokenHash', op: 'startsWith', value: 'h' }] },
      },
      admin,
    ),
    'BAD_REQUEST',
  );
});

/** Seed a live reset token bound to `resetUser()` and return the raw token. */
function seedResetToken(rawToken: string, overrides: Partial<CollectionDoc> = {}): Store {
  const tokenHash = createHash('sha256').update(rawToken).digest('hex');
  return setup({
    users: [resetUser()],
    passwordResets: [
      {
        _id: 'pr-seed',
        userId: 'users-1',
        tokenHash,
        expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
        consumeClaim: 0,
        ...overrides,
      },
    ],
  });
}

test('resetPassword: the new password actually works in a subsequent login (end-to-end)', async () => {
  const rawToken = 'e'.repeat(64);
  seedResetToken(rawToken);
  assert.equal(
    (await callPublic('resetPassword', { token: rawToken, newPassword: 'new-pw-123' })).ok,
    true,
  );
  // Prove the hash resetPassword wrote is a real, login-usable argon2id hash.
  const loginRes = await callPublic('login', { email: 'user@example.com', password: 'new-pw-123' });
  const data = okData<{ token: string; user: { id: string } }>(loginRes);
  assert.equal(data.user.id, 'users-1');
  assert.equal(typeof data.token, 'string');
});

test('resetPassword: a user deleted AFTER the token was issued is rejected (token burned, no write)', async () => {
  const rawToken = 'f'.repeat(64);
  const store = seedResetToken(rawToken);
  store.users = []; // account removed after the token was minted
  expectErr(
    await callPublic('resetPassword', { token: rawToken, newPassword: 'x'.repeat(8) }),
    'BAD_REQUEST',
  );
  // The claim was consumed (burned) so the token cannot be retried.
  assert.equal(store.passwordResets?.[0]?.consumeClaim, 1);
});

test('resetPassword: two concurrent consumes of the same token — exactly one wins (CAS)', async () => {
  // Both requests pass the advisory pre-check (consumeClaim 0) and race the atomic
  // increment; only the winner (claim===1) sets a password. (The in-memory adapter
  // is synchronous, so this exercises the pre-check→CAS ordering deterministically;
  // the real single-winner guarantee lives in CloudBase's atomic db.command.inc.)
  const rawToken = 'g'.repeat(64);
  const store = seedResetToken(rawToken);
  const results = await Promise.allSettled([
    callPublic('resetPassword', { token: rawToken, newPassword: 'pw-alpha' }),
    callPublic('resetPassword', { token: rawToken, newPassword: 'pw-beta' }),
  ]);
  const ok = results.filter((r) => r.status === 'fulfilled' && r.value.ok);
  assert.equal(ok.length, 1, 'exactly one reset succeeds');
  // consumeClaim ends >= 1 (winner flipped 0→1; the loser's increment bumps it
  // further and is rejected on claim !== 1) — the point is that only the 0→1
  // winner sets a password.
  assert.ok((store.passwordResets?.[0]?.consumeClaim as number) >= 1);
  // Exactly ONE of the two passwords is now active (not both).
  const hash = store.users?.[0]?.passwordHash as string;
  const alpha = await verifyPassword(hash, 'pw-alpha');
  const beta = await verifyPassword(hash, 'pw-beta');
  assert.equal(Number(alpha) + Number(beta), 1, 'exactly one password is active');
});

test('recover message says "reset link", not the old "new password" copy', async () => {
  setup({ users: [resetUser()] });
  const data = okData<{ message: string }>(
    await callPublic('recover', { email: 'user@example.com' }),
  );
  assert.match(data.message, /reset link/i);
  assert.doesNotMatch(data.message, /new password/i);
});

test('list rejects a filter/sort on a redacted or unknown field (no extraction oracle)', async () => {
  setup({ users: [] });
  const token = await adminToken();
  expectErr(
    await call(
      'list',
      {
        collection: 'users',
        filter: { clauses: [{ field: 'passwordHash', op: 'contains', value: 'a' }] },
      },
      token,
    ),
    'BAD_REQUEST',
  );
  expectErr(
    await call(
      'list',
      { collection: 'users', sort: [{ field: 'passwordHash', dir: 'asc' }] },
      token,
    ),
    'BAD_REQUEST',
  );
  expectErr(
    await call(
      'list',
      { collection: 'users', filter: { clauses: [{ field: 'nope', op: 'eq', value: 'x' }] } },
      token,
    ),
    'BAD_REQUEST',
  );
  // A legitimate field still lists.
  assert.equal(
    (
      await call(
        'list',
        { collection: 'users', filter: { clauses: [{ field: 'email', op: 'eq', value: 'x' }] } },
        token,
      )
    ).ok,
    true,
  );
});

test('products list composes closed family filtering independently from an OR filter', async () => {
  setup({
    products: [
      {
        _id: 'ai-camera',
        name: 'Smart Camera',
        skuCode: 'AI-100',
        productFamily: 'ai-gadgets',
      },
      {
        _id: 'toy-camera',
        name: 'Smart Camera Toy',
        skuCode: 'TOY-100',
        productFamily: 'toys',
      },
      {
        _id: 'legacy-headphones',
        name: 'Legacy Office Headset',
        skuCode: 'HP-100',
        category: 'office',
      },
    ],
  });
  const token = await adminToken();
  const ai = okData<{ items: { _id: string }[] }>(
    await call(
      'list',
      {
        collection: 'products',
        productFamily: 'ai-gadgets',
        filter: {
          combinator: 'or',
          clauses: [
            { field: 'name', op: 'contains', value: 'Camera' },
            { field: 'skuCode', op: 'startsWith', value: 'HP-' },
          ],
        },
      },
      token,
    ),
  );
  assert.deepEqual(
    ai.items.map((item) => item._id),
    ['ai-camera'],
  );

  const headphones = okData<{ items: { _id: string }[] }>(
    await call('list', { collection: 'products', productFamily: 'headphones' }, token),
  );
  assert.deepEqual(
    headphones.items.map((item) => item._id),
    ['legacy-headphones'],
  );
});

test('list rejects unknown families and family filters on non-product collections', async () => {
  setup({ users: [], products: [] });
  const token = await adminToken();
  expectErr(
    await call('list', { collection: 'products', productFamily: 'garden' }, token),
    'BAD_REQUEST',
  );
  expectErr(
    await call('list', { collection: 'users', productFamily: 'toys' }, token),
    'BAD_REQUEST',
  );
});

function toysTaxonomy(overrides: Partial<CollectionDoc> = {}): CollectionDoc {
  return {
    _id: 'toys',
    family: 'toys',
    revision: 3,
    name: 'Toys',
    children: [
      { id: 'toys-blocks', name: 'Blocks', slug: 'blocks', order: 0, status: 'active' },
      { id: 'toys-retired', name: 'Retired', slug: 'retired', order: 1, status: 'archived' },
    ],
    ...overrides,
  };
}

test('admin subcategory filter scopes one family before counting and paging, without writes', async () => {
  const store = setup({
    users: [],
    catalogTaxonomies: [toysTaxonomy()],
    products: [
      { _id: 't1', name: 'Blocks A', productFamily: 'toys', subcategoryIds: ['toys-blocks'] },
      {
        _id: 't2',
        name: 'Blocks B',
        productFamily: 'toys',
        subcategoryIds: ['toys-blocks', 'toys-retired'],
      },
      { _id: 't3', name: 'Retired C', productFamily: 'toys', subcategoryIds: ['toys-retired'] },
      { _id: 't4', name: 'Empty D', productFamily: 'toys', subcategoryIds: [] },
      { _id: 't5', name: 'Unassigned E', productFamily: 'toys' },
      { _id: 't6', name: 'Unknown F', productFamily: 'toys', subcategoryIds: ['toys-gone'] },
      { _id: 'm1', name: 'Blocks misc', productFamily: 'misc', subcategoryIds: ['toys-blocks'] },
      { _id: 'h1', name: 'Legacy wired', category: 'wired' },
      {
        _id: 'h2',
        name: 'Assigned wired',
        productFamily: 'headphones',
        subcategoryIds: ['headphones-wired'],
      },
      {
        _id: 'h3',
        name: 'Cleared wired',
        productFamily: 'headphones',
        category: 'wired',
        subcategoryIds: [],
      },
    ],
  });
  const token = await adminToken();
  const before = structuredClone(store);
  const scoped = (data: Record<string, unknown>) =>
    call('list', { collection: 'products', sort: [{ field: '_id', dir: 'asc' }], ...data }, token);

  const secondPage = okData<ListResult<CollectionDoc>>(
    await scoped({ productFamily: 'toys', subcategoryIds: ['toys-blocks'], page: 2, pageSize: 1 }),
  );
  assert.equal(secondPage.total, 2);
  assert.deepEqual(
    secondPage.items.map((row) => row._id),
    ['t2'],
  );

  const archived = okData<ListResult<CollectionDoc>>(
    await scoped({ productFamily: 'toys', subcategoryIds: ['toys-retired'] }),
  );
  assert.deepEqual(
    archived.items.map((row) => row._id),
    ['t2', 't3'],
  );

  const withOrFilter = okData<ListResult<CollectionDoc>>(
    await scoped({
      productFamily: 'toys',
      subcategoryIds: ['toys-blocks'],
      filter: {
        combinator: 'or',
        clauses: [
          { field: 'name', op: 'contains', value: 'Blocks' },
          { field: 'name', op: 'contains', value: 'Empty' },
        ],
      },
    }),
  );
  assert.equal(withOrFilter.total, 2);
  assert.deepEqual(
    withOrFilter.items.map((row) => row._id),
    ['t1', 't2'],
  );

  const legacy = okData<ListResult<CollectionDoc>>(
    await scoped({ productFamily: 'headphones', subcategoryIds: ['headphones-wired'] }),
  );
  assert.deepEqual(
    legacy.items.map((row) => row._id),
    ['h1', 'h2'],
  );
  assert.deepEqual(store, before);
});

test('admin subcategory filter rejects unsafe scopes, non-admins and unknown registry ids', async () => {
  const store = setup({
    users: [],
    catalogTaxonomies: [toysTaxonomy()],
    products: [
      { _id: 't1', name: 'Blocks A', productFamily: 'toys', subcategoryIds: ['toys-blocks'] },
      { _id: 't2', name: 'Plain B', productFamily: 'toys' },
    ],
  });
  const admin = await adminToken();
  const contributor = await contributorToken();
  const query = { collection: 'products', productFamily: 'toys', subcategoryIds: ['toys-blocks'] };

  expectErr(await call('list', query, contributor), 'FORBIDDEN');
  expectErr(await call('list', query, ''), 'UNAUTHORIZED');
  const { productFamily: _family, ...withoutFamily } = query;
  expectErr(await call('list', withoutFamily, admin), 'BAD_REQUEST');
  expectErr(
    await call('list', { ...withoutFamily, needsClassification: true }, admin),
    'BAD_REQUEST',
  );
  expectErr(await call('list', { ...query, collection: 'users' }, admin), 'BAD_REQUEST');
  for (const subcategoryIds of [
    [],
    ['Bad Id'],
    ['toys-blocks', 'toys-blocks'],
    Array.from({ length: 17 }, (_, index) => `toys-${index}`),
    'toys-blocks',
    ['toys-gone'],
    ['headphones-wired'],
  ]) {
    expectErr(await call('list', { ...query, subcategoryIds }, admin), 'BAD_REQUEST');
  }
  expectErr(
    await call(
      'list',
      {
        collection: 'products',
        productFamily: 'toys',
        filter: {
          combinator: 'and',
          clauses: [
            {
              field: 'productFamily',
              op: 'matchesProductSubcategories',
              value: { family: 'toys', ids: ['toys-blocks'], knownIds: ['toys-blocks'] },
            },
          ],
        },
      },
      admin,
    ),
    'BAD_REQUEST',
  );
  const injected = okData<ListResult<CollectionDoc>>(
    await call(
      'list',
      {
        collection: 'products',
        productFamily: 'toys',
        productSubcategories: { family: 'toys', ids: ['toys-blocks'], knownIds: ['toys-blocks'] },
      },
      admin,
    ),
  );
  assert.equal(injected.total, 2, 'server-built scope cannot be supplied by the client');

  store.catalogTaxonomies = [toysTaxonomy({ children: 'corrupt' })];
  expectErr(await call('list', query, admin), 'INTERNAL_ERROR');
});

test('unclassified queue is paginated server-side, excludes legacy headphones, and rejects contradictory scopes', async () => {
  setup({
    products: [
      { _id: 'unmapped-a', name: 'Desk Clock', published: false },
      { _id: 'unmapped-b', name: 'Wall Clock', published: false },
      { _id: 'legacy', name: 'Headset', category: 'office' },
      { _id: 'mapped', name: 'Toy Clock', productFamily: 'toys' },
      { _id: 'invalid', name: 'Invalid Clock', productFamily: null, category: 'office' },
    ],
  });
  const token = await adminToken();
  const query = {
    collection: 'products',
    needsClassification: true,
    pageSize: 1,
    sort: [{ field: '_id', dir: 'asc' }],
  };
  const result = okData<{ items: CollectionDoc[]; total: number }>(
    await call('list', { ...query, page: 2 }, token),
  );
  assert.equal(result.total, 3);
  assert.deepEqual(
    result.items.map((row) => row._id),
    ['unmapped-a'],
  );
  const filtered = okData<{ items: CollectionDoc[]; total: number }>(
    await call(
      'list',
      {
        ...query,
        filter: {
          combinator: 'or',
          clauses: [
            { field: 'name', op: 'contains', value: 'Desk' },
            { field: 'name', op: 'contains', value: 'Toy' },
          ],
        },
      },
      token,
    ),
  );
  assert.equal(filtered.total, 1);
  assert.equal(filtered.items[0]?._id, 'unmapped-a');
  expectErr(await call('list', { ...query, productFamily: 'headphones' }, token), 'BAD_REQUEST');
  expectErr(await call('list', { ...query, collection: 'users' }, token), 'BAD_REQUEST');
  expectErr(await call('list', { ...query, needsClassification: 'true' }, token), 'BAD_REQUEST');
  expectErr(await call('list', query, ''), 'UNAUTHORIZED');
  expectErr(
    await call(
      'create',
      { collection: 'products', values: { name: 'Invalid', productFamily: 'unclassified' } },
      token,
    ),
    'VALIDATION_ERROR',
  );
});

test('completeUpload rejects an over-cap landed object (server re-checks size)', async () => {
  const store = imageStore([]);
  setup(store);
  // Declared small at intent (passes), but the object that landed is over the cap.
  setMediaStorage(
    makeFakeMediaStorage({
      objectBytes: Buffer.concat([jpegBytes('over cap'), Buffer.alloc(CATALOG_IMAGE_MAX_BYTES)]),
    }),
  );
  const token = await adminToken();
  const intent = okData<{ imageId: string }>(await call('createUploadIntent', validUpload, token));
  expectErr(await call('completeUpload', { imageId: intent.imageId }, token), 'VALIDATION_ERROR');
  assert.equal(store.images?.find((i) => i._id === intent.imageId)?.status, 'failed');
});

test('completeUpload records the SERVER-measured size, not the client-declared one', async () => {
  const store = imageStore([]);
  setup(store);
  const landed = jpegBytes('the actual landed bytes are longer than the declared 8');
  setMediaStorage(makeFakeMediaStorage({ objectBytes: landed }));
  const token = await adminToken();
  const intent = okData<{ imageId: string }>(
    await call('createUploadIntent', { ...validUpload, byteSize: 8 }, token), // declared 8 (a lie)
  );
  await call('completeUpload', { imageId: intent.imageId }, token);
  assert.equal(store.images?.find((i) => i._id === intent.imageId)?.byteSize, landed.byteLength);
});

test('completeUpload byteSize falls back to the decoded length when the adapter omits it', async () => {
  const store = imageStore([]);
  setup(store);
  const landed = jpegBytes('bytes-without-a-reported-size');
  setMediaStorage(makeFakeMediaStorage({ objectBytes: landed, omitByteSize: true }));
  const token = await adminToken();
  const intent = okData<{ imageId: string }>(
    await call('createUploadIntent', { ...validUpload, byteSize: landed.byteLength }, token),
  );
  await call('completeUpload', { imageId: intent.imageId }, token);
  assert.equal(store.images?.find((i) => i._id === intent.imageId)?.byteSize, landed.byteLength);
});

test('completeUpload requires an imageId (BAD_REQUEST)', async () => {
  setup(imageStore([]));
  setMediaStorage(makeFakeMediaStorage());
  const token = await adminToken();
  expectErr(await call('completeUpload', {}, token), 'BAD_REQUEST');
});

test('createUploadIntent allows a contributor (positive auth case)', async () => {
  const store = imageStore([]);
  setup(store);
  setMediaStorage(makeFakeMediaStorage());
  const token = await sessionToken({
    sub: 'c-1',
    email: 'c@example.com',
    name: 'contributor',
    role: 'contributor',
  });
  const res = await call('createUploadIntent', validUpload, token);
  assert.equal(res.ok, true);
  assert.equal((store.images ?? []).length, 1);
  assert.equal(store.images?.[0]?.status, 'pending');
});

test('completeUpload marks the doc failed on a checksum mismatch', async () => {
  const store = imageStore([]);
  setup(store);
  const bytes = Buffer.from('actual landed bytes');
  setMediaStorage(makeFakeMediaStorage({ objectBytes: bytes }));
  const token = await adminToken();
  const intent = okData<{ imageId: string }>(
    await call(
      'createUploadIntent',
      { ...validUpload, byteSize: bytes.byteLength, checksumSha256: 'deadbeef' }, // wrong
      token,
    ),
  );
  expectErr(await call('completeUpload', { imageId: intent.imageId }, token), 'VALIDATION_ERROR');
  assert.equal(store.images?.find((i) => i._id === intent.imageId)?.status, 'failed');
});

test('completeUpload: unknown id → NOT_FOUND; finalizing twice replays the confirmed completion', async () => {
  const store = imageStore([]);
  setup(store);
  setMediaStorage(makeFakeMediaStorage({ objectBytes: jpegBytes('x') }));
  const token = await adminToken();
  expectErr(await call('completeUpload', { imageId: 'does-not-exist' }, token), 'NOT_FOUND');
  const intent = okData<{ imageId: string }>(await call('createUploadIntent', validUpload, token));
  await call('completeUpload', { imageId: intent.imageId }, token); // → active
  assert.equal((await call('completeUpload', { imageId: intent.imageId }, token)).ok, true);
});

test('completeUpload rejects landed bytes that are not the declared image type (HTML payload)', async () => {
  // The pre-signed credential fixes only the KEY, so the browser can PUT
  // arbitrary bytes. An HTML/JS document behind photo.jpg must fail the magic-
  // byte sniff, mark the row failed and retain its target for cleanup — otherwise it would
  // later be served from the API origin with an attacker-useful Content-Type.
  const store = imageStore([]);
  setup(store);
  const fake = makeFakeMediaStorage({
    objectBytes: Buffer.from('<html><script>alert(document.domain)</script></html>'),
  });
  setMediaStorage(fake);
  const token = await adminToken();
  const intent = okData<{ imageId: string }>(await call('createUploadIntent', validUpload, token));
  expectErr(await call('completeUpload', { imageId: intent.imageId }, token), 'VALIDATION_ERROR');
  const doc = store.images?.find((i) => i._id === intent.imageId);
  assert.equal(doc?.status, 'failed');
  assert.deepEqual(fake.deleted, [], 'failed target stays tracked for safe expiry cleanup');
});

test('completeUpload rejects bytes whose signature is a DIFFERENT image type than declared', async () => {
  // PNG bytes behind an image/jpeg intent: still an image, but the declared
  // MIME (which becomes the delivery Content-Type) does not match the content.
  const store = imageStore([]);
  setup(store);
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('png-payload'),
  ]);
  const fake = makeFakeMediaStorage({ objectBytes: png });
  setMediaStorage(fake);
  const token = await adminToken();
  const intent = okData<{ imageId: string }>(await call('createUploadIntent', validUpload, token));
  expectErr(await call('completeUpload', { imageId: intent.imageId }, token), 'VALIDATION_ERROR');
  const doc = store.images?.find((i) => i._id === intent.imageId);
  assert.equal(doc?.status, 'failed');
  // Same contract as HTML rejection: keep the failed target for safe cleanup.
  assert.deepEqual(fake.deleted, [], 'failed target stays tracked for safe expiry cleanup');
});

test('completeUpload ACCEPTS a valid PNG under an image/png intent (sniff does not over-reject)', async () => {
  // Guards against the sniff gate rejecting a legitimate non-JPEG type: a real
  // PNG declared as image/png must sniff-match and activate.
  const store = imageStore([]);
  setup(store);
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('png-payload'),
  ]);
  setMediaStorage(makeFakeMediaStorage({ objectBytes: png }));
  const token = await adminToken();
  const intent = okData<{ imageId: string }>(
    await call(
      'createUploadIntent',
      { fileName: 'photo.png', mimeType: 'image/png', byteSize: png.byteLength },
      token,
    ),
  );
  const res = await call('completeUpload', { imageId: intent.imageId }, token);
  assert.equal(res.ok, true);
  assert.equal(store.images?.find((i) => i._id === intent.imageId)?.status, 'active');
});

test('generic update cannot rewrite images.mimeType (readOnly in the registry)', async () => {
  // A contributor relabeling landed bytes as text/html was the second half of
  // the stored-XSS chain; mimeType is server-managed via the media actions only.
  const store = imageStore(['img-1']);
  setup(store);
  setMediaStorage(makeFakeMediaStorage());
  const token = await adminToken();
  expectErr(
    await call(
      'update',
      { collection: 'images', id: 'img-1', values: { mimeType: 'text/html' } },
      token,
    ),
    'VALIDATION_ERROR',
  );
  assert.equal(store.images?.find((i) => i._id === 'img-1')?.mimeType, 'image/jpeg');
});

// --- MIU-05 (U2b): admin-authenticated image preview -------------------------

test('getImagePreview returns legacy base64 bytes (admin-authed, no refcount gate)', async () => {
  const store: Store = {
    users: [],
    images: [
      {
        _id: 'imgL',
        name: 'l.svg',
        mimeType: 'image/svg+xml',
        data: Buffer.from('<svg/>').toString('base64'),
      },
    ],
  };
  setup(store);
  setMediaStorage(makeFakeMediaStorage());
  const data = okData<{ id: string; mimeType: string; dataBase64: string }>(
    await call('getImagePreview', { id: 'imgL' }, await adminToken()),
  );
  assert.equal(data.mimeType, 'image/svg+xml');
  assert.equal(data.dataBase64, Buffer.from('<svg/>').toString('base64'));
});

test('getImagePreview proxies an UNPUBLISHED storage image (refCount 0) — the admin-preview fix', async () => {
  const store: Store = {
    users: [],
    images: [
      {
        _id: 'imgS',
        name: 's.png',
        mimeType: 'image/png',
        storageProvider: 'cloudbase-storage',
        storageFileId: 'cloud://x',
        status: 'active',
        publishedRefCount: 0, // public route would 404; admin preview must NOT
      },
    ],
  };
  setup(store);
  const bytes = Buffer.from('storage-preview-bytes');
  setMediaStorage(makeFakeMediaStorage({ objectBytes: bytes }));
  const data = okData<{ dataBase64: string }>(
    await call('getImagePreview', { id: 'imgS' }, await adminToken()),
  );
  assert.equal(data.dataBase64, bytes.toString('base64'));
});

test('getImagePreview refuses non-servable storage rows (pending/failed/deleted/unknown provider)', async () => {
  // Each has FETCHABLE bytes — so a 404 proves the refusal is by status/provider,
  // not a fetch miss. Pre-activation previews are the client's job (object URL);
  // failed/deleted/unknown-provider must never be served.
  const row = (id: string, status: string, storageProvider = 'cloudbase-storage') => ({
    _id: id,
    name: `${id}.png`,
    mimeType: 'image/png',
    storageProvider,
    storageFileId: 'cloud://x',
    status,
    publishedRefCount: 0,
  });
  const store: Store = {
    users: [],
    images: [
      row('imgPending', 'pending'),
      row('imgFailed', 'failed'),
      row('imgDeleted', 'deleted'),
      row('imgUnknown', 'active', 'mystery-provider'),
    ],
  };
  setup(store);
  setMediaStorage(makeFakeMediaStorage({ objectBytes: Buffer.from('fetchable-bytes') }));
  const token = await adminToken();
  for (const id of ['imgPending', 'imgFailed', 'imgDeleted', 'imgUnknown']) {
    expectErr(await call('getImagePreview', { id }, token), 'NOT_FOUND');
  }
});

test('getImagePreview: viewer forbidden; unknown id → 404; unfetchable object → 404', async () => {
  const store: Store = {
    users: [],
    images: [
      {
        _id: 'imgN',
        name: 'n.png',
        mimeType: 'image/png',
        storageProvider: 'cloudbase-storage',
        storageFileId: 'cloud://missing',
        status: 'active',
        publishedRefCount: 1,
      },
    ],
  };
  setup(store);
  setMediaStorage(makeFakeMediaStorage({ objectBytes: null })); // object unfetchable
  const viewer = await sessionToken({
    sub: 'v-1',
    email: 'v@example.com',
    name: 'viewer',
    role: 'viewer',
  });
  expectErr(await call('getImagePreview', { id: 'imgN' }, viewer), 'FORBIDDEN');
  const admin = await adminToken();
  expectErr(await call('getImagePreview', { id: 'does-not-exist' }, admin), 'NOT_FOUND');
  expectErr(await call('getImagePreview', { id: 'imgN' }, admin), 'NOT_FOUND');
});

// --- MIU-06 (Phase 1): orphan cleanup ----------------------------------------

/** Media-storage fake that records deleteObject calls and can fail specific ids. */
function makeTrackingStorage(failFor: string[] = []): MediaStorageAdapter & { deleted: string[] } {
  const deleted: string[] = [];
  return {
    deleted,
    async putObject() {
      throw new Error('fake: putObject unused');
    },
    async getTempUrl() {
      throw new Error('fake: getTempUrl unused');
    },
    async getUploadCredential() {
      throw new Error('fake: getUploadCredential unused');
    },
    async getObjectAsBase64() {
      throw new Error('fake: getObjectAsBase64 unused');
    },
    async deleteObject(fileId: string) {
      if (failFor.includes(fileId)) throw new Error('fake: delete rejected');
      deleted.push(fileId);
    },
  };
}

const ORPHAN_OLD = '2000-01-01T00:00:00.000Z';

function orphanStore(): Store {
  return {
    users: [],
    images: [
      // abandoned, old, with a storage object → reaped + object deleted
      {
        _id: 'op',
        name: 'op.jpg',
        mimeType: 'image/jpeg',
        status: 'pending',
        publishedRefCount: 0,
        storageProvider: 'cloudbase-storage',
        storageFileId: 'cloud://b/op',
        createdAt: ORPHAN_OLD,
      },
      {
        _id: 'of',
        name: 'of.jpg',
        mimeType: 'image/jpeg',
        status: 'failed',
        publishedRefCount: 0,
        storageProvider: 'cloudbase-storage',
        storageFileId: 'cloud://b/of',
        createdAt: ORPHAN_OLD,
      },
      // old pending with no storage object yet (direct upload never happened) → reaped, no delete
      {
        _id: 'on',
        name: 'on.jpg',
        mimeType: 'image/jpeg',
        status: 'pending',
        publishedRefCount: 0,
        createdAt: ORPHAN_OLD,
      },
      // recent pending → within TTL, kept
      {
        _id: 'recent',
        name: 'r.jpg',
        mimeType: 'image/jpeg',
        status: 'pending',
        publishedRefCount: 0,
        storageProvider: 'cloudbase-storage',
        storageFileId: 'cloud://b/recent',
        createdAt: new Date().toISOString(),
      },
      // active, old → never reaped (live catalog)
      {
        _id: 'active',
        name: 'a.jpg',
        mimeType: 'image/jpeg',
        status: 'active',
        publishedRefCount: 1,
        storageProvider: 'cloudbase-storage',
        storageFileId: 'cloud://b/active',
        createdAt: ORPHAN_OLD,
      },
    ],
  };
}

test('cleanupOrphanImages reaps stale pending/failed docs and deletes their storage objects', async () => {
  const store = setup(orphanStore());
  const storage = makeTrackingStorage();
  setMediaStorage(storage);
  const token = await adminToken();

  const data = okData(await call('cleanupOrphanImages', {}, token));

  assert.deepEqual([...(data.removed as string[])].sort(), ['of', 'on', 'op']);
  assert.equal(data.docsRemoved, 3);
  assert.deepEqual([...storage.deleted].sort(), ['cloud://b/of', 'cloud://b/op']); // 'on' had no object
  assert.deepEqual(data.storageFailed, []);
  assert.deepEqual((store.images ?? []).map((d) => d._id).sort(), ['active', 'recent']);
});

test('cleanupOrphanImages dryRun reports candidates without deleting anything', async () => {
  const store = setup(orphanStore());
  const storage = makeTrackingStorage();
  setMediaStorage(storage);
  const token = await adminToken();

  const data = okData(await call('cleanupOrphanImages', { dryRun: true }, token));
  assert.equal(data.dryRun, true);
  assert.deepEqual([...(data.removed as string[])].sort(), ['of', 'on', 'op']);
  assert.equal(data.docsRemoved, 0);
  assert.deepEqual(storage.deleted, []);
  assert.equal((store.images ?? []).length, 5);
});

test('cleanupOrphanImages keeps a doc whose storage delete fails (retryable) and reports it', async () => {
  const store = setup(orphanStore());
  setMediaStorage(makeTrackingStorage(['cloud://b/op'])); // op's object delete rejects
  const token = await adminToken();

  const data = okData(await call('cleanupOrphanImages', {}, token));
  assert.deepEqual(
    (data.storageFailed as Array<{ id: string }>).map((f) => f.id),
    ['op'],
  );
  assert.ok((store.images ?? []).some((d) => d._id === 'op')); // kept for retry
  assert.equal(
    (store.images ?? []).some((d) => d._id === 'of'),
    false,
  );
  assert.equal(
    (store.images ?? []).some((d) => d._id === 'on'),
    false,
  );
});

test('cleanupOrphanImages is admin-only', async () => {
  setup(orphanStore());
  setMediaStorage(makeTrackingStorage());
  const contributor = await sessionToken({
    sub: 'c-1',
    email: 'c@example.com',
    name: 'contributor',
    role: 'contributor',
  });
  expectErr(await call('cleanupOrphanImages', {}, contributor), 'FORBIDDEN');
});

test('cleanupOrphanImages respects olderThanMs (a huge TTL reaps nothing)', async () => {
  const store = setup(orphanStore());
  setMediaStorage(makeTrackingStorage());
  const token = await adminToken();
  // cutoff far in the past → even the 2000-era rows are newer than it → none reaped.
  const data = okData(
    await call('cleanupOrphanImages', { olderThanMs: 100 * 365 * 24 * 3600 * 1000 }, token),
  );
  assert.equal(data.docsRemoved, 0);
  assert.deepEqual(data.removed, []);
  assert.equal((store.images ?? []).length, 5);
});

test('cleanupOrphanImages honors a limit above the DB page cap by collecting stable pages', async () => {
  const store = setup({
    users: [],
    images: Array.from({ length: 105 }, (_, i) => ({
      _id: `old-${String(i).padStart(3, '0')}`,
      name: `old-${i}.jpg`,
      mimeType: 'image/jpeg',
      status: 'pending',
      publishedRefCount: 0,
      createdAt: ORPHAN_OLD,
    })),
  });
  setMediaStorage(makeTrackingStorage());
  const token = await adminToken();

  const data = okData(await call('cleanupOrphanImages', { limit: 105 }, token));

  assert.equal(data.scanned, 105);
  assert.equal(data.total, 105);
  assert.equal(data.docsRemoved, 105);
  assert.equal((store.images ?? []).length, 0);
});

// --- MIU-06 (Phase 2): legacy data → storage migration -----------------------

/** Media-storage fake that records putObject uploads; can fail a given logicalId. */
function makeMigrationStorage(
  opts: { putThrowsFor?: string[]; deleteThrows?: boolean } = {},
): MediaStorageAdapter & {
  uploaded: Array<{ logicalId: string; fileName: string; byteSize: number }>;
  deleted: string[];
} {
  const uploaded: Array<{ logicalId: string; fileName: string; byteSize: number }> = [];
  const deleted: string[] = [];
  return {
    uploaded,
    deleted,
    async putObject(input) {
      if (opts.putThrowsFor?.includes(input.logicalId)) throw new Error('fake: upload rejected');
      const byteSize = input.content instanceof Uint8Array ? input.content.byteLength : 0;
      uploaded.push({ logicalId: input.logicalId, fileName: input.fileName, byteSize });
      return {
        storageProvider: 'cloudbase-storage',
        storageMode: 'classic-nosql-storage',
        storageFileId: `cloud://env.bucket/catalog/${input.logicalId}/${input.fileName}`,
        storagePath: `catalog/${input.logicalId}/${input.fileName}`,
        byteSize,
      };
    },
    async getObjectAsBase64() {
      throw new Error('fake: unused');
    },
    async getTempUrl() {
      throw new Error('fake: unused');
    },
    async deleteObject(fileId: string) {
      if (opts.deleteThrows) throw new Error('fake: delete rejected');
      deleted.push(fileId);
    },
    async getUploadCredential() {
      throw new Error('fake: unused');
    },
  };
}

/** Wrap a MemoryAdapter but force `update` to fail, to exercise the migration's
 *  post-upload compensation path (object uploaded, then staging fails). */
function setupFailingUpdate(store: Store, mode: 'null' | 'throw'): Store {
  const mem = new MemoryAdapter(store);
  const adapter: DbAdapter = {
    list: (q) => mem.list(q),
    get: (c, i) => mem.get(c, i),
    findByField: (c, f, v) => mem.findByField(c, f, v),
    create: (c, d) => mem.create(c, d),
    remove: (c, i) => mem.remove(c, i),
    incrementField: (c, i, f, d) => mem.incrementField(c, i, f, d),
    async update() {
      if (mode === 'throw') throw new Error('fake: update rejected');
      return null;
    },
  };
  setAdapter(adapter);
  currentStore = store; // keep sessionToken seeding aimed at THIS store
  return store;
}

function oneLegacyStore(): Store {
  return {
    users: [],
    images: [
      {
        _id: 'leg1',
        name: 'a.jpg',
        mimeType: 'image/jpeg',
        data: LEGACY_B64,
        publishedRefCount: 0,
      },
    ],
  };
}

const LEGACY_B64 = Buffer.from('hello-legacy-image').toString('base64');

function legacyStore(): Store {
  return {
    users: [],
    images: [
      // legacy inline-data, not migrated → migrate
      {
        _id: 'leg1',
        name: 'a.jpg',
        mimeType: 'image/jpeg',
        data: LEGACY_B64,
        publishedRefCount: 0,
      },
      { _id: 'leg2', name: 'b.png', mimeType: 'image/png', data: LEGACY_B64, publishedRefCount: 0 },
      // already-staged legacy → excluded by the filter (idempotency)
      {
        _id: 'done1',
        name: 'c.jpg',
        mimeType: 'image/jpeg',
        data: LEGACY_B64,
        migrationStorageFileId: 'cloud://x/done',
        publishedRefCount: 0,
      },
      // storage-backed (no inline data) → not a candidate
      {
        _id: 'sb1',
        name: 'd.jpg',
        mimeType: 'image/jpeg',
        status: 'active',
        storageProvider: 'cloudbase-storage',
        storageFileId: 'cloud://x/sb',
        publishedRefCount: 1,
      },
    ],
  };
}

test('migrateLegacyImages stages legacy images: uploads + records migration fields, keeps data/provider', async () => {
  const store = setup(legacyStore());
  const storage = makeMigrationStorage();
  setMediaStorage(storage);
  const token = await adminToken();

  const data = okData(await call('migrateLegacyImages', {}, token));
  assert.deepEqual([...(data.migrated as string[])].sort(), ['leg1', 'leg2']);
  assert.equal(data.migratedCount, 2);
  assert.deepEqual(data.skipped, []);
  assert.deepEqual(storage.uploaded.map((u) => u.logicalId).sort(), ['leg1', 'leg2']);

  const leg1 = store.images?.find((i) => i._id === 'leg1');
  assert.equal(typeof leg1?.migrationStorageFileId, 'string'); // staged
  assert.ok(leg1?.migratedAt);
  assert.equal(leg1?.data, LEGACY_B64); // inline data KEPT (rollback-safe)
  assert.equal(leg1?.storageProvider, undefined); // provider untouched
  // already-staged + storage-backed rows untouched
  assert.equal(
    store.images?.find((i) => i._id === 'done1')?.migrationStorageFileId,
    'cloud://x/done',
  );
  assert.equal(
    storage.uploaded.some((u) => u.logicalId === 'sb1'),
    false,
  );
});

test('migrateLegacyImages dryRun reports candidates without uploading or writing', async () => {
  const store = setup(legacyStore());
  const storage = makeMigrationStorage();
  setMediaStorage(storage);
  const token = await adminToken();

  const data = okData(await call('migrateLegacyImages', { dryRun: true }, token));
  assert.deepEqual([...(data.migrated as string[])].sort(), ['leg1', 'leg2']);
  assert.equal(data.migratedCount, 0);
  assert.deepEqual(storage.uploaded, []);
  assert.equal(store.images?.find((i) => i._id === 'leg1')?.migrationStorageFileId, undefined);
});

test('migrateLegacyImages is idempotent — a second run migrates nothing', async () => {
  setup(legacyStore());
  setMediaStorage(makeMigrationStorage());
  const token = await adminToken();
  await call('migrateLegacyImages', {}, token);
  const data = okData(await call('migrateLegacyImages', {}, token));
  assert.equal(data.scanned, 0);
  assert.deepEqual(data.migrated, []);
});

test('migrateLegacyImages skips malformed base64 but continues the batch', async () => {
  const store = setup({
    users: [],
    images: [
      {
        _id: 'bad',
        name: 'x.jpg',
        mimeType: 'image/jpeg',
        data: '!!!not-base64!!!',
        publishedRefCount: 0,
      },
      {
        _id: 'good',
        name: 'y.jpg',
        mimeType: 'image/jpeg',
        data: LEGACY_B64,
        publishedRefCount: 0,
      },
    ],
  });
  setMediaStorage(makeMigrationStorage());
  const token = await adminToken();
  const data = okData(await call('migrateLegacyImages', {}, token));
  assert.deepEqual(
    (data.skipped as Array<{ id: string }>).map((s) => s.id),
    ['bad'],
  );
  assert.deepEqual(data.migrated, ['good']);
  assert.ok(store.images?.find((i) => i._id === 'good')?.migrationStorageFileId);
});

test('migrateLegacyImages is admin-only', async () => {
  setup(legacyStore());
  setMediaStorage(makeMigrationStorage());
  const contributor = await sessionToken({
    sub: 'c-1',
    email: 'c@example.com',
    name: 'contributor',
    role: 'contributor',
  });
  expectErr(await call('migrateLegacyImages', {}, contributor), 'FORBIDDEN');
});

test('migrateLegacyImages rolls back the uploaded object when staging returns null (row vanished)', async () => {
  setupFailingUpdate(oneLegacyStore(), 'null');
  const storage = makeMigrationStorage();
  setMediaStorage(storage);
  const token = await adminToken();

  const data = okData(await call('migrateLegacyImages', {}, token));
  assert.deepEqual(data.migrated, []);
  assert.equal(storage.uploaded.length, 1); // the object WAS uploaded
  assert.deepEqual(storage.deleted, ['cloud://env.bucket/catalog/leg1/migrated-a.jpg']); // then rolled back
  const skipped = data.skipped as Array<{ id: string; reason: string }>;
  assert.equal(skipped[0]?.id, 'leg1');
  assert.match(skipped[0]?.reason ?? '', /rolled back/);
});

test('migrateLegacyImages rolls back the uploaded object when staging throws', async () => {
  setupFailingUpdate(oneLegacyStore(), 'throw');
  const storage = makeMigrationStorage();
  setMediaStorage(storage);
  const token = await adminToken();

  const data = okData(await call('migrateLegacyImages', {}, token));
  assert.deepEqual(data.migrated, []);
  assert.deepEqual(storage.deleted, ['cloud://env.bucket/catalog/leg1/migrated-a.jpg']);
  assert.match(
    (data.skipped as Array<{ reason: string }>)[0]?.reason ?? '',
    /staging failed after upload/,
  );
});

test('migrateLegacyImages reports a leaked object when the rollback delete also fails', async () => {
  setupFailingUpdate(oneLegacyStore(), 'throw');
  const storage = makeMigrationStorage({ deleteThrows: true });
  setMediaStorage(storage);
  const token = await adminToken();

  const data = okData(await call('migrateLegacyImages', {}, token));
  assert.deepEqual(data.migrated, []);
  assert.deepEqual(storage.deleted, []); // delete threw → no confirmed deletion
  assert.match(
    (data.skipped as Array<{ reason: string }>)[0]?.reason ?? '',
    /ROLLBACK FAILED|leaked/,
  );
});

// --- MIU-08: getOemFileDownloadUrl (admin OEM-file delivery) -----------------

/** A finalized, deliverable OEM file row (all download guards satisfied). */
function activeOemFile(overrides: Partial<CollectionDoc> = {}): CollectionDoc {
  return {
    _id: 'file1',
    name: 'assembly.step',
    mimeType: 'application/octet-stream',
    purpose: 'oem-drawing',
    storageProvider: 'cloudbase-storage',
    storageMode: 'classic-nosql-storage',
    storageFileId: 'cloud://env.bucket/oem/2026/06/intent1/assembly.step',
    status: 'active',
    ownerProjectId: 'oemProjects-1',
    ...overrides,
  };
}

test('getOemFileDownloadUrl returns a short-TTL temp URL + attachment disposition', async () => {
  setup({ users: [], files: [activeOemFile()] });
  setMediaStorage(makeFakeMediaStorage({ tempUrl: { url: 'https://cos/temp/x', expiresAt: 'E' } }));
  const token = await adminToken();

  const data = okData<{
    fileId: string;
    url: string;
    expiresAt?: string;
    fileName: string;
    mimeType: string;
    contentDisposition: string;
  }>(await call('getOemFileDownloadUrl', { fileId: 'file1' }, token));

  assert.equal(data.fileId, 'file1');
  assert.equal(data.url, 'https://cos/temp/x');
  assert.equal(data.expiresAt, 'E');
  assert.equal(data.fileName, 'assembly.step');
  assert.equal(data.mimeType, 'application/octet-stream');
  assert.equal(data.contentDisposition, 'attachment; filename="assembly.step"');
});

test('getOemFileDownloadUrl fails closed for every non-deliverable row', async () => {
  const cases: Array<{ label: string; doc: CollectionDoc }> = [
    { label: 'pending (never finalized)', doc: activeOemFile({ status: 'pending' }) },
    { label: 'failed (rejected)', doc: activeOemFile({ status: 'failed' }) },
    { label: 'deleted', doc: activeOemFile({ status: 'deleted' }) },
    { label: 'wrong purpose', doc: activeOemFile({ purpose: 'catalog-image' }) },
    { label: 'no owner project', doc: activeOemFile({ ownerProjectId: undefined }) },
    { label: 'empty owner project', doc: activeOemFile({ ownerProjectId: '' }) },
    { label: 'legacy-base64 provider', doc: activeOemFile({ storageProvider: 'legacy-base64' }) },
    { label: 'unknown provider', doc: activeOemFile({ storageProvider: 'bogus' }) },
    { label: 'missing storageFileId', doc: activeOemFile({ storageFileId: undefined }) },
  ];
  for (const { label, doc } of cases) {
    setup({ users: [], files: [doc] });
    setMediaStorage(makeFakeMediaStorage());
    const token = await adminToken();
    const res = await call('getOemFileDownloadUrl', { fileId: 'file1' }, token);
    assert.equal(res.ok, false, `expected ${label} to be rejected`);
    if (!res.ok) assert.equal(res.error.code, 'NOT_FOUND', `expected NOT_FOUND for ${label}`);
  }
});

test('getOemFileDownloadUrl sanitizes a header-injecting filename', async () => {
  setup({ users: [], files: [activeOemFile({ name: 'a"b\r\nc.pdf' })] });
  setMediaStorage(makeFakeMediaStorage());
  const token = await adminToken();

  const data = okData<{ fileName: string; contentDisposition: string }>(
    await call('getOemFileDownloadUrl', { fileId: 'file1' }, token),
  );
  // CR/LF and quotes are stripped, so the header value cannot be split/injected.
  assert.equal(data.fileName, 'abc.pdf');
  assert.equal(data.contentDisposition, 'attachment; filename="abc.pdf"');
  // No CR/LF can reach the header (the quotes here are the disposition's own
  // legitimate delimiters; the filename itself is asserted quote-free above).
  assert.equal(/[\r\n]/.test(data.contentDisposition), false);
});

test('getOemFileDownloadUrl requires read permission', async () => {
  setup({ users: [], files: [activeOemFile()] });
  setMediaStorage(makeFakeMediaStorage());
  const memberToken = await sessionToken({
    sub: 'member-1',
    email: 'member@example.com',
    name: 'member',
    role: 'member',
  });
  expectErr(await call('getOemFileDownloadUrl', { fileId: 'file1' }, memberToken), 'FORBIDDEN');
});

test('getOemFileDownloadUrl returns NOT_FOUND when the temp URL mint fails', async () => {
  setup({ users: [], files: [activeOemFile()] });
  setMediaStorage(makeFakeMediaStorage({ tempUrlThrows: true }));
  const token = await adminToken();
  expectErr(await call('getOemFileDownloadUrl', { fileId: 'file1' }, token), 'NOT_FOUND');
});

test('getOemFileDownloadUrl validates input and missing rows', async () => {
  setup({ users: [], files: [] });
  setMediaStorage(makeFakeMediaStorage());
  const token = await adminToken();
  expectErr(await call('getOemFileDownloadUrl', {}, token), 'BAD_REQUEST');
  expectErr(await call('getOemFileDownloadUrl', { fileId: 'nope' }, token), 'NOT_FOUND');
});

// --- MIU-08: createOemFileUploadIntent (public intent + abuse controls) -------

/** A `files` row shaped like one intent already created this minute by a source. */
function oemWindowDoc(id: string, sourceHash?: string): CollectionDoc {
  return {
    _id: id,
    name: 'a.step',
    mimeType: 'application/octet-stream',
    purpose: 'oem-drawing',
    status: 'active',
    createdAt: new Date().toISOString(),
    ...(sourceHash ? { uploadSourceHash: sourceHash } : {}),
  };
}

/** A live (non-expired) pending intent held by a source. */
function oemPendingDoc(id: string, sourceHash: string, expiresAt: string): CollectionDoc {
  return {
    _id: id,
    name: 'a.step',
    mimeType: 'application/octet-stream',
    purpose: 'oem-drawing',
    status: 'pending',
    uploadExpiresAt: expiresAt,
    uploadSourceHash: sourceHash,
  };
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

test('createOemFileUploadIntent mints a credential, writes a pending row, returns a one-time secret', async () => {
  const store = setup({ users: [], files: [] });
  setMediaStorage(makeFakeMediaStorage());

  const data = okData<{
    fileId: string;
    uploadIntentId: string;
    uploadSecret: string;
    upload: { method: string; url: string; headers: Record<string, string> };
  }>(await callPublic('createOemFileUploadIntent', validOemIntent, { sourceIp: '1.2.3.4' }));

  assert.ok(data.fileId);
  assert.ok(data.uploadIntentId);
  assert.ok(data.uploadSecret.length >= 32);
  assert.equal(data.upload.method, 'PUT');
  assert.equal(data.upload.url, 'https://cos.example/put');

  const doc = store.files?.find((f) => f._id === data.fileId);
  assert.ok(doc);
  assert.equal(doc?.status, 'pending');
  assert.equal(doc?.purpose, 'oem-drawing');
  assert.equal(doc?.storageProvider, 'cloudbase-storage');
  // The single-winner claim counter is initialised to 0 so finalization
  // increments a concrete field. (The live failure was an SDK bug — wx-server-sdk
  // `db.command.inc` not applying in the CloudBase runtime, fixed in the db
  // adapter — not absent-field semantics; keeping `0` mirrors publishedRefCount.)
  assert.equal(doc?.finalizeClaim, 0);
  assert.equal(typeof doc?.uploadExpiresAt, 'string');
  // The plaintext secret is NEVER stored — only its SHA-256 hash.
  assert.notEqual(doc?.uploadSecretHash, data.uploadSecret);
  assert.equal(doc?.uploadSecretHash, sha256(data.uploadSecret));
  // The client IP is hashed, never persisted raw.
  assert.equal(doc?.uploadSourceHash, sha256('1.2.3.4'));
  assert.notEqual(doc?.uploadSourceHash, '1.2.3.4');
});

test('createOemFileUploadIntent sweeps expired pending OEM uploads (object first; keep on failure; no over-delete; leave live rows)', async () => {
  const past = new Date(Date.now() - 60_000).toISOString();
  const future = new Date(Date.now() + 60_000).toISOString();
  const oem = (id: string, expiresAt: string, storageFileId?: string): CollectionDoc => ({
    _id: id,
    name: 'x.step',
    mimeType: 'application/zip',
    purpose: 'oem-drawing',
    status: 'pending',
    uploadExpiresAt: expiresAt,
    ...(storageFileId ? { storageFileId, storageProvider: 'cloudbase-storage' } : {}),
  });
  const store = setup({
    users: [],
    files: [
      oem('exp-obj', past, 'cloud://b/exp-obj'), // expired + object -> swept + object deleted
      oem('exp-noobj', past), // expired + no object -> row retired, no delete call
      oem('exp-fail', past, 'cloud://b/failme'), // expired + object delete FAILS -> kept for retry
      oem('live', future, 'cloud://b/live'), // NOT expired -> untouched
    ],
  });
  const storage = makeFakeMediaStorage({ deleteFailFor: ['cloud://b/failme'] });
  setMediaStorage(storage);

  // A brand-new intent triggers the piggyback sweep and still succeeds.
  const data = okData<{ fileId: string }>(
    await callPublic('createOemFileUploadIntent', validOemIntent, { sourceIp: '9.9.9.9' }),
  );
  assert.ok(data.fileId);

  const ids = new Set((store.files ?? []).map((f) => String(f._id)));
  assert.equal(ids.has('exp-obj'), false); // expired row with object is swept
  assert.equal(ids.has('exp-noobj'), false); // expired row without object is retired
  assert.equal(ids.has('exp-fail'), true); // kept when its object delete fails (retryable)
  assert.equal(ids.has('live'), true); // unexpired pending row untouched
  assert.ok(storage.deleted.includes('cloud://b/exp-obj')); // object deleted first
  assert.equal(storage.deleted.includes('cloud://b/failme'), false); // no over-delete on failure
  assert.equal(storage.deleted.includes('cloud://b/live'), false); // live object untouched
});

test('createOemFileUploadIntent rejects an unsupported type or oversize file before minting', async () => {
  const store = setup({ users: [], files: [] });
  setMediaStorage(makeFakeMediaStorage({ uploadThrows: true })); // would throw IF it minted
  expectErr(
    await callPublic('createOemFileUploadIntent', {
      fileName: 'malware.exe',
      mimeType: 'application/octet-stream',
      byteSize: 10,
    }),
    'VALIDATION_ERROR',
  );
  expectErr(
    await callPublic('createOemFileUploadIntent', {
      fileName: 'big.pdf',
      mimeType: 'application/pdf',
      byteSize: OEM_FILE_MAX_BYTES + 1,
    }),
    'VALIDATION_ERROR',
  );
  // Nothing was written (validation fails closed before any DB/credential work).
  assert.equal(store.files?.length, 0);
});

test('createOemFileUploadIntent enforces the per-source fixed-window rate limit', async () => {
  const src = sha256('9.9.9.9');
  // Five intents already created this minute by the same source (the per-source cap).
  const store = setup({
    users: [],
    files: Array.from({ length: 5 }, (_, i) => oemWindowDoc(`w${i}`, src)),
  });
  setMediaStorage(makeFakeMediaStorage());

  const limited = await callPublic('createOemFileUploadIntent', validOemIntent, {
    sourceIp: '9.9.9.9',
  });
  expectErr(limited, 'RATE_LIMITED');
  if (!limited.ok) {
    assert.ok((limited.error.retryAfterSeconds ?? 0) >= 1);
  }
  // Reserve-first: the rejected reservation is rolled back, not left behind.
  assert.equal(store.files?.length, 5);
  // A different source is under the global ceiling and still allowed.
  assert.equal(
    (await callPublic('createOemFileUploadIntent', validOemIntent, { sourceIp: '8.8.8.8' })).ok,
    true,
  );
});

test('createOemFileUploadIntent enforces the global rate ceiling when the source is unknown', async () => {
  // 30 intents this minute (the global ceiling) with no per-source signal.
  setup({ users: [], files: Array.from({ length: 30 }, (_, i) => oemWindowDoc(`g${i}`)) });
  setMediaStorage(makeFakeMediaStorage());
  // No sourceIp -> only the global ceiling applies; the 31st is blocked.
  const limited = await callPublic('createOemFileUploadIntent', validOemIntent);
  expectErr(limited, 'RATE_LIMITED');
  if (!limited.ok) {
    assert.ok((limited.error.retryAfterSeconds ?? 0) >= 1);
  }
});

test('createOemFileUploadIntent enforces the per-source pending-intent cap', async () => {
  const src = sha256('7.7.7.7');
  const future = new Date(Date.now() + 10 * 60_000).toISOString();
  setup({
    users: [],
    files: Array.from({ length: 3 }, (_, i) => oemPendingDoc(`p${i}`, src, future)),
  });
  setMediaStorage(makeFakeMediaStorage());
  const limited = await callPublic('createOemFileUploadIntent', validOemIntent, {
    sourceIp: '7.7.7.7',
  });
  expectErr(limited, 'RATE_LIMITED');
  if (!limited.ok) {
    assert.ok((limited.error.retryAfterSeconds ?? 0) >= 1);
  }
});

test('createOemFileUploadIntent ignores EXPIRED pending intents when applying the cap', async () => {
  const src = sha256('7.7.7.7');
  const past = new Date(Date.now() - 1000).toISOString();
  // Five pending rows but all expired (uploadExpiresAt < now) -> none count.
  setup({
    users: [],
    files: Array.from({ length: 5 }, (_, i) => oemPendingDoc(`x${i}`, src, past)),
  });
  setMediaStorage(makeFakeMediaStorage());
  assert.equal(
    (await callPublic('createOemFileUploadIntent', validOemIntent, { sourceIp: '7.7.7.7' })).ok,
    true,
  );
});

test('createOemFileUploadIntent returns INTERNAL_ERROR when the credential mint fails', async () => {
  const store = setup({ users: [], files: [] });
  setMediaStorage(makeFakeMediaStorage({ uploadThrows: true }));
  expectErr(
    await callPublic('createOemFileUploadIntent', validOemIntent, { sourceIp: '1.2.3.4' }),
    'INTERNAL_ERROR',
  );
  // The reservation is rolled back when the mint fails — no leaked pending row.
  assert.equal(store.files?.length, 0);
});

test('createOemFileUploadIntent rolls back the reservation when storageFileId attach fails', async () => {
  for (const mode of ['null', 'throw'] as const) {
    const store = setupFailingUpdate({ users: [], files: [] }, mode);
    setMediaStorage(makeFakeMediaStorage());
    expectErr(
      await callPublic('createOemFileUploadIntent', validOemIntent, { sourceIp: '6.6.6.6' }),
      'INTERNAL_ERROR',
    );
    assert.equal(store.files?.length, 0, `${mode} attach failure should not leak a reservation`);
  }
});

test('createOemFileUploadIntent admits at most the cap as reservations accumulate', async () => {
  // Reserve-first bound: each admitted intent persists as a pending row that the
  // NEXT request counts, so the per-source pending cap admits exactly N then
  // blocks — proving a concurrent burst cannot overshoot the ceiling.
  const store = setup({ users: [], files: [] });
  setMediaStorage(makeFakeMediaStorage());
  const ctx = { sourceIp: '5.5.5.5' };
  for (let i = 0; i < OEM_MAX_PENDING_INTENTS_PER_SOURCE; i++) {
    assert.equal(
      (await callPublic('createOemFileUploadIntent', validOemIntent, ctx)).ok,
      true,
      `reservation ${i + 1} should be admitted`,
    );
  }
  // The cap is full; the next reservation is rejected AND rolled back.
  expectErr(await callPublic('createOemFileUploadIntent', validOemIntent, ctx), 'RATE_LIMITED');
  assert.equal(store.files?.length, OEM_MAX_PENDING_INTENTS_PER_SOURCE);
});

// --- MIU-08 Increment 3: submitProject OEM finalization ----------------------

// Magic-byte fixtures (see packages/shared/src/media-content.ts `sniffMagicBytes`).
const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj\n');
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const ZIP_BYTES = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]);
const STEP_BYTES = Buffer.from('ISO-10303-21;\nHEADER;\nENDSEC;\n'); // CAD → sniff 'unknown'
const OEM_STORAGE_ID = 'cloud://env.bucket/oem/2026/07/intent1/drawing.pdf';
const OEM_SECRET = 'a'.repeat(64);
const sha256Bytes = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** Media-storage fake that serves configurable bytes and RECORDS deletes. */
function makeFinalizeStorage(
  opts: { bytes?: Buffer; getThrows?: boolean; deleteThrows?: boolean } = {},
): MediaStorageAdapter & { deleted: string[]; reads: string[] } {
  const deleted: string[] = [];
  const reads: string[] = [];
  return {
    deleted,
    reads,
    async putObject() {
      throw new Error('fake: putObject unused');
    },
    async getTempUrl() {
      throw new Error('fake: getTempUrl unused');
    },
    async getUploadCredential() {
      throw new Error('fake: getUploadCredential unused');
    },
    async getObjectAsBase64(fileId: string) {
      reads.push(fileId);
      if (opts.getThrows) throw new Error('fake: object not retrievable');
      const buf = opts.bytes ?? PDF_BYTES;
      return { body: buf.toString('base64'), byteSize: buf.byteLength };
    },
    async deleteObject(fileId: string) {
      if (opts.deleteThrows) throw new Error('fake: delete rejected');
      deleted.push(fileId);
    },
  };
}

/** A pending OEM upload row bound to `OEM_SECRET`. */
function pendingOemRow(overrides: Partial<CollectionDoc> = {}): CollectionDoc {
  return {
    _id: 'file1',
    name: 'drawing.pdf',
    mimeType: 'application/pdf',
    purpose: 'oem-drawing',
    storageProvider: 'cloudbase-storage',
    storageMode: 'classic-nosql-storage',
    storageFileId: OEM_STORAGE_ID,
    storagePath: 'oem/2026/07/intent1/drawing.pdf',
    status: 'pending',
    uploadIntentId: 'intent1',
    uploadSecretHash: sha256(OEM_SECRET),
    uploadExpiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    ...overrides,
  };
}

function finalizeInput(overrides: Record<string, unknown> = {}) {
  return {
    company: 'ACME',
    contact: 'Jo',
    email: 'jo@acme.com',
    drawingFileId: 'file1',
    uploadIntentId: 'intent1',
    uploadSecret: OEM_SECRET,
    ...overrides,
  };
}

test('submitProject storage finalize activates the drawing, creates the project, consumes the secret', async () => {
  const store = setup({ users: [], files: [pendingOemRow()], oemProjects: [] });
  const storage = makeFinalizeStorage({ bytes: PDF_BYTES });
  setMediaStorage(storage);

  const data = okData<{ id: string }>(await callPublic('submitProject', finalizeInput()));
  const project = store.oemProjects?.find((p) => p._id === data.id);
  assert.equal(project?.drawing, 'file1');
  assert.equal(project?.status, 'new');

  const file = store.files?.find((f) => f._id === 'file1');
  assert.equal(file?.status, 'active');
  assert.equal(file?.ownerProjectId, data.id);
  assert.equal(file?.byteSize, PDF_BYTES.byteLength); // SERVER-recomputed
  assert.equal(file?.checksumSha256, sha256Bytes(PDF_BYTES));
  assert.equal(file?.uploadSecretHash, ''); // consumed
  assert.equal(file?.finalizeClaim, 1); // single-winner claim
  assert.deepEqual(storage.deleted, []); // success never deletes
});

test('submitProject accepts a CAD file by extension when the bytes sniff unknown', async () => {
  const store = setup({
    users: [],
    files: [pendingOemRow({ name: 'part.step', mimeType: 'application/octet-stream' })],
    oemProjects: [],
  });
  setMediaStorage(makeFinalizeStorage({ bytes: STEP_BYTES }));
  const data = okData<{ id: string }>(await callPublic('submitProject', finalizeInput()));
  assert.ok(store.oemProjects?.find((p) => p._id === data.id));
  assert.equal(store.files?.find((f) => f._id === 'file1')?.status, 'active');
});

test('submitProject legacy drawingData derives mimeType from a byte sniff, not the client string', async () => {
  // Anonymous caller tries to persist an HTML payload labelled text/html via the
  // legacy inline path. The stored mimeType must be sniff-derived (octet-stream
  // for non-image bytes), never the attacker-supplied value — files.mimeType is
  // reflected by OEM download delivery.
  const store = setup({ users: [], files: [], oemProjects: [] });
  setMediaStorage(makeFinalizeStorage());
  const html = Buffer.from('<html><script>alert(1)</script></html>').toString('base64');
  const data = okData<{ id: string }>(
    await callPublic('submitProject', {
      company: 'ACME',
      contact: 'Jo',
      email: 'jo@acme.com',
      drawingName: 'evil.html',
      drawingType: 'text/html',
      drawingData: html,
    }),
  );
  const project = store.oemProjects?.find((p) => p._id === data.id);
  const file = store.files?.find((f) => f._id === project?.drawing);
  assert.equal(file?.mimeType, 'application/octet-stream');

  // A real PNG under a lying drawingType is stored as its true canonical MIME.
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString(
    'base64',
  );
  const data2 = okData<{ id: string }>(
    await callPublic('submitProject', {
      company: 'ACME',
      contact: 'Jo',
      email: 'jo@acme.com',
      drawingName: 'real.png',
      drawingType: 'text/html',
      drawingData: png,
    }),
  );
  const project2 = store.oemProjects?.find((p) => p._id === data2.id);
  const file2 = store.files?.find((f) => f._id === project2?.drawing);
  assert.equal(file2?.mimeType, 'image/png');
});

test('submitProject rejects a WRONG SECRET without deleting or failing the object (no unauth DoS)', async () => {
  const store = setup({ users: [], files: [pendingOemRow()], oemProjects: [] });
  const storage = makeFinalizeStorage({ bytes: PDF_BYTES });
  setMediaStorage(storage);
  expectErr(
    await callPublic('submitProject', finalizeInput({ uploadSecret: 'b'.repeat(64) })),
    'FORBIDDEN',
  );
  // Critical: a caller who lacks the secret must not be able to mutate/destroy the
  // legit upload just by knowing its fileId + intentId.
  assert.equal(store.files?.find((f) => f._id === 'file1')?.status, 'pending'); // NOT failed
  assert.deepEqual(storage.deleted, []); // NOT deleted
  assert.equal(store.oemProjects?.length, 0);
});

test('submitProject rejects structural failures without mutating the row or object', async () => {
  const cases: Array<{ label: string; row: CollectionDoc | undefined; code: string }> = [
    { label: 'not found', row: undefined, code: 'NOT_FOUND' },
    { label: 'not pending', row: pendingOemRow({ status: 'active' }), code: 'CONFLICT' },
    { label: 'wrong purpose', row: pendingOemRow({ purpose: 'catalog-image' }), code: 'NOT_FOUND' },
    { label: 'wrong intent', row: pendingOemRow({ uploadIntentId: 'other' }), code: 'NOT_FOUND' },
    {
      label: 'expired',
      row: pendingOemRow({ uploadExpiresAt: new Date(Date.now() - 1000).toISOString() }),
      code: 'CONFLICT',
    },
    {
      label: 'non-oem path',
      row: pendingOemRow({ storagePath: 'catalog/x/y.pdf' }),
      code: 'NOT_FOUND',
    },
    {
      label: 'missing secret hash',
      row: pendingOemRow({ uploadSecretHash: '' }),
      code: 'NOT_FOUND',
    },
  ];
  for (const { label, row, code } of cases) {
    const store = setup({ users: [], files: row ? [row] : [], oemProjects: [] });
    const storage = makeFinalizeStorage({ bytes: PDF_BYTES });
    setMediaStorage(storage);
    const res = await callPublic('submitProject', finalizeInput());
    assert.equal(res.ok, false, `${label} should reject`);
    if (!res.ok) assert.equal(res.error.code, code, `${label} code`);
    assert.deepEqual(storage.deleted, [], `${label} must not delete`);
    if (row) {
      assert.notEqual(
        store.files?.find((f) => f._id === 'file1')?.status,
        'failed',
        `${label} must not fail the row`,
      );
    }
    assert.equal(store.oemProjects?.length, 0, `${label} no project`);
  }
});

test('submitProject fails the row + deletes the object for post-secret byte failures', async () => {
  const oversized = Buffer.concat([PDF_BYTES, Buffer.alloc(OEM_FILE_MAX_BYTES)]); // > cap
  const cases: Array<{ label: string; row: CollectionDoc; bytes: Buffer }> = [
    { label: 'oversize', row: pendingOemRow(), bytes: oversized },
    {
      label: 'checksum mismatch',
      row: pendingOemRow({ checksumSha256: 'deadbeef' }),
      bytes: PDF_BYTES,
    },
    { label: 'sniff mismatch', row: pendingOemRow(), bytes: PNG_BYTES }, // pdf name, png bytes
    { label: 'CAD disguise', row: pendingOemRow({ name: 'x.dwg' }), bytes: ZIP_BYTES }, // dwg name, zip bytes
    { label: 'empty', row: pendingOemRow(), bytes: Buffer.alloc(0) },
  ];
  for (const { label, row, bytes } of cases) {
    const store = setup({ users: [], files: [row], oemProjects: [] });
    const storage = makeFinalizeStorage({ bytes });
    setMediaStorage(storage);
    expectErr(await callPublic('submitProject', finalizeInput()), 'VALIDATION_ERROR');
    assert.equal(
      store.files?.find((f) => f._id === 'file1')?.status,
      'failed',
      `${label} row failed`,
    );
    assert.deepEqual(storage.deleted, [OEM_STORAGE_ID], `${label} object deleted`);
    // The single-winner claim ran BEFORE the destructive validation (Codex P1).
    assert.equal(
      store.files?.find((f) => f._id === 'file1')?.finalizeClaim,
      1,
      `${label} claim consumed before destructive validation`,
    );
    assert.equal(store.oemProjects?.length, 0, `${label} no project`);
  }
});

test('submitProject treats an unreadable object as terminal (claim consumed, row failed, re-upload)', async () => {
  const store = setup({ users: [], files: [pendingOemRow()], oemProjects: [] });
  const storage = makeFinalizeStorage({ getThrows: true });
  setMediaStorage(storage);
  // The claim is taken BEFORE the download, so an unreadable object is terminal for
  // the (now consumed) intent: the row is failed + best-effort deleted; re-upload.
  expectErr(await callPublic('submitProject', finalizeInput()), 'VALIDATION_ERROR');
  const file = store.files?.find((f) => f._id === 'file1');
  assert.equal(file?.status, 'failed');
  assert.equal(file?.finalizeClaim, 1); // claimed before the download attempt
  assert.deepEqual(storage.deleted, [OEM_STORAGE_ID]); // best-effort cleanup
  assert.equal(store.oemProjects?.length, 0);
});

test('submitProject consume-once: a concurrent loser (claim already 1) is rejected with no side effects', async () => {
  const store = setup({ users: [], files: [pendingOemRow({ finalizeClaim: 1 })], oemProjects: [] });
  const storage = makeFinalizeStorage({ bytes: PDF_BYTES });
  setMediaStorage(storage);
  expectErr(await callPublic('submitProject', finalizeInput()), 'CONFLICT');
  // The loser loses the claim BEFORE any storage call: it must NOT download the
  // object (no ~10 MiB amplification), delete it, or create a project.
  assert.deepEqual(storage.reads, []); // never downloaded
  assert.deepEqual(storage.deleted, []);
  assert.equal(store.oemProjects?.length, 0);
  // The atomic gate ran (claim advanced 1→2) but the row is otherwise untouched.
  assert.equal(store.files?.find((f) => f._id === 'file1')?.finalizeClaim, 2);
  assert.equal(store.files?.find((f) => f._id === 'file1')?.status, 'pending');
});

test('submitProject downloads the object at most once per intent (winner-only storage read)', async () => {
  const store = setup({ users: [], files: [pendingOemRow()], oemProjects: [] });
  const storage = makeFinalizeStorage({ bytes: PDF_BYTES });
  setMediaStorage(storage);
  // First finalize wins and reads the object exactly once.
  okData(await callPublic('submitProject', finalizeInput()));
  assert.equal(storage.reads.length, 1);
  // A repeat finalize of the same intent is rejected at the status gate (the row is
  // now `active`) BEFORE any second download — so the read never runs twice.
  expectErr(await callPublic('submitProject', finalizeInput()), 'CONFLICT');
  assert.equal(storage.reads.length, 1);
  assert.equal(store.oemProjects?.length, 1); // exactly one project
});

test('submitProject compensation: activation failure rolls back the project and surfaces an error', async () => {
  const store = setupFailingUpdate(
    { users: [], files: [pendingOemRow()], oemProjects: [] },
    'null',
  );
  setMediaStorage(makeFinalizeStorage({ bytes: PDF_BYTES }));
  expectErr(await callPublic('submitProject', finalizeInput()), 'INTERNAL_ERROR');
  // The project must not survive holding a non-active drawing.
  assert.equal(store.oemProjects?.length, 0);
});

test('submitProject rejects an incomplete storage triad', async () => {
  setup({ users: [], files: [pendingOemRow()], oemProjects: [] });
  setMediaStorage(makeFinalizeStorage({ bytes: PDF_BYTES }));
  expectErr(
    await callPublic('submitProject', {
      company: 'A',
      contact: 'B',
      email: 'a@b.com',
      drawingFileId: 'file1', // no intent/secret
    }),
    'VALIDATION_ERROR',
  );
});

test('submitProject legacy base64 path still works (no storage calls)', async () => {
  const store = setup({ users: [], files: [], oemProjects: [] });
  const storage = makeFinalizeStorage({ bytes: PDF_BYTES });
  setMediaStorage(storage);
  const data = okData<{ id: string }>(
    await callPublic('submitProject', {
      company: 'A',
      contact: 'B',
      email: 'a@b.com',
      drawingName: 'legacy.pdf',
      drawingType: 'application/pdf',
      drawingData: Buffer.from('legacy-bytes').toString('base64'),
    }),
  );
  const project = store.oemProjects?.find((p) => p._id === data.id);
  const file = store.files?.find((f) => f._id === project?.drawing);
  assert.equal(typeof file?.data, 'string'); // inline base64
  assert.deepEqual(storage.deleted, []); // no storage interaction
});

test('submitProject no-drawing path creates a project with an empty drawing', async () => {
  const store = setup({ users: [], files: [], oemProjects: [] });
  setMediaStorage(makeFinalizeStorage());
  const data = okData<{ id: string }>(
    await callPublic('submitProject', { company: 'A', contact: 'B', email: 'a@b.com' }),
  );
  assert.equal(store.oemProjects?.find((p) => p._id === data.id)?.drawing, '');
  assert.equal(store.files?.length, 0);
});

test('submitProject rejects missing/invalid required text fields', async () => {
  setup({ users: [], files: [], oemProjects: [] });
  setMediaStorage(makeFinalizeStorage());
  expectErr(
    await callPublic('submitProject', { contact: 'B', email: 'a@b.com' }),
    'VALIDATION_ERROR',
  );
  expectErr(
    await callPublic('submitProject', { company: 'A', contact: 'B', email: 'not-an-email' }),
    'VALIDATION_ERROR',
  );
});

// --- Public-endpoint rate limiting (round-5 #1 submitProject / #2 recover / #6 login) ---

/** Seed N admitted `rateLimitHits` for a scope in the CURRENT window (fast way to
 *  approach a ceiling without making N real calls). */
function seedRateHits(store: Store, count: number, scope: string, sourceHash = ''): void {
  const now = new Date().toISOString();
  store.rateLimitHits = store.rateLimitHits ?? [];
  for (let i = 0; i < count; i += 1) {
    store.rateLimitHits.push({ _id: `seed-${scope}-${i}`, scope, sourceHash, createdAt: now });
  }
}

test('login throttles per source after the cap (before the credential check) and isolates other sources', async () => {
  setup({
    users: [
      {
        _id: 'rl-1',
        email: 'rl@example.com',
        username: 'rl',
        role: '',
        status: 'active',
        passwordHash: 'not-a-valid-argon2-hash', // verifyPassword → false → UNAUTHORIZED
      },
    ],
  });
  const attempt = (ip: string) =>
    callPublic('login', { email: 'rl@example.com', password: 'wrong' }, { sourceIp: ip });

  for (let i = 0; i < LOGIN_RATE_MAX_PER_SOURCE; i += 1) {
    expectErr(await attempt('1.1.1.1'), 'UNAUTHORIZED'); // within cap → reaches (failed) auth
  }
  // The limiter sits BEFORE the DB lookup + argon2, so the (cap+1)th is a 429 even
  // though the credentials are wrong (no CPU spent hashing).
  expectErr(await attempt('1.1.1.1'), 'RATE_LIMITED');
  // A different source has its own budget — one hostile IP cannot lock others out.
  expectErr(await attempt('2.2.2.2'), 'UNAUTHORIZED');
});

test('recover throttles per source and the 429 does not leak account existence', async () => {
  setup({ users: [] }); // no accounts at all
  const attempt = (ip: string) =>
    callPublic('recover', { email: 'nobody@example.com' }, { sourceIp: ip });

  for (let i = 0; i < RECOVER_RATE_MAX_PER_SOURCE; i += 1) {
    assert.equal((await attempt('3.3.3.3')).ok, true); // uniform ok for an unknown email
  }
  // The limit is decided BEFORE the user lookup, so an unknown email is rate-limited
  // exactly like a known one — the 429 cannot be used to probe which emails exist.
  expectErr(await attempt('3.3.3.3'), 'RATE_LIMITED');
  assert.equal((await attempt('4.4.4.4')).ok, true); // a different source is unaffected
});

test('submitProject throttles per source; the email/reputation bomb is bounded and rejected hits roll back', async () => {
  const store = setup({ users: [], files: [], oemProjects: [] });
  setMediaStorage(makeFinalizeStorage());
  const submit = (ip: string) =>
    callPublic(
      'submitProject',
      { company: 'A', contact: 'B', email: 'victim@example.com' },
      { sourceIp: ip },
    );

  for (let i = 0; i < SUBMIT_PROJECT_RATE_MAX_PER_SOURCE; i += 1) {
    assert.equal((await submit('5.5.5.5')).ok, true);
  }
  expectErr(await submit('5.5.5.5'), 'RATE_LIMITED');
  expectErr(await submit('5.5.5.5'), 'RATE_LIMITED'); // still blocked in-window

  // Only `max` projects were created (and `max` confirmation emails attempted) — the
  // reputation bomb is bounded to the per-source cap.
  assert.equal(store.oemProjects?.length, SUBMIT_PROJECT_RATE_MAX_PER_SOURCE);
  // Denied reservations were rolled back: the ledger holds exactly `max` admitted
  // hits for this source, not the two rejected ones.
  const src = sha256('5.5.5.5');
  const hits = (store.rateLimitHits ?? []).filter(
    (h) => h.scope === 'submitProject' && h.sourceHash === src,
  );
  assert.equal(hits.length, SUBMIT_PROJECT_RATE_MAX_PER_SOURCE);
});

test('submitProject global backstop rejects a source-less flood (temporary 429, no account lock)', async () => {
  const store = setup({ users: [], files: [], oemProjects: [] });
  setMediaStorage(makeFinalizeStorage());
  // Pre-fill the window to one below the global ceiling, then two real source-less calls.
  seedRateHits(store, SUBMIT_PROJECT_RATE_MAX_GLOBAL - 1, 'submitProject', '');
  const submit = () =>
    callPublic('submitProject', { company: 'A', contact: 'B', email: 'a@b.com' });
  assert.equal((await submit()).ok, true); // the (max)th sourceless request is admitted
  expectErr(await submit(), 'RATE_LIMITED'); // the (max+1)th trips the global ceiling
});

test('a valid login still succeeds under the limiter (limiter is not fail-closed for normal traffic)', async () => {
  setup({
    users: [
      {
        _id: 'ok-1',
        email: 'ok@example.com',
        username: 'ok',
        role: 'admin',
        status: 'active',
        passwordHash: await hashPassword('correct horse'),
      },
    ],
  });
  const res = await callPublic(
    'login',
    { email: 'ok@example.com', password: 'correct horse' },
    { sourceIp: '6.6.6.6' },
  );
  const data = okData<{ token: string }>(res);
  assert.equal(typeof data.token, 'string');
});

test('submitProject rejects a legacy drawingData whose base64 exceeds the char cap (schema)', async () => {
  const store = setup({ users: [], files: [], oemProjects: [] });
  setMediaStorage(makeFinalizeStorage());
  const tooLong = 'A'.repeat(OEM_LEGACY_DRAWING_MAX_BASE64_CHARS + 4);
  expectErr(
    await callPublic('submitProject', {
      company: 'A',
      contact: 'B',
      email: 'a@b.com',
      drawingData: tooLong,
    }),
    'VALIDATION_ERROR',
  );
  assert.equal(store.oemProjects?.length ?? 0, 0);
  assert.equal(store.files?.length ?? 0, 0);
});

test('submitProject rejects a max-length unpadded legacy drawingData that DECODES over the byte cap (handler belt)', async () => {
  const store = setup({ users: [], files: [], oemProjects: [] });
  setMediaStorage(makeFinalizeStorage());
  // Exactly the schema char cap but with NO '=' padding, so it decodes to
  // (cap/4)*3 bytes = OEM_FILE_MAX_BYTES + 2 — passes the schema, caught by the
  // handler's exact decoded-byteLength check.
  const maxUnpadded = 'A'.repeat(OEM_LEGACY_DRAWING_MAX_BASE64_CHARS);
  assert.ok(Buffer.from(maxUnpadded, 'base64').byteLength > OEM_FILE_MAX_BYTES); // guard the guard
  expectErr(
    await callPublic('submitProject', {
      company: 'A',
      contact: 'B',
      email: 'a@b.com',
      drawingData: maxUnpadded,
    }),
    'VALIDATION_ERROR',
  );
  assert.equal(store.files?.length ?? 0, 0);
});

test('rate-limit counts a hit at the EXACT window boundary (gte, not gt — no over-admit)', async () => {
  const store = setup({ users: [], files: [], oemProjects: [] });
  setMediaStorage(makeFinalizeStorage());
  const windowStart = new Date(Math.floor(Date.now() / 60_000) * 60_000).toISOString();
  // Seed the whole global ceiling at EXACTLY the window-start timestamp.
  store.rateLimitHits = [];
  for (let i = 0; i < SUBMIT_PROJECT_RATE_MAX_GLOBAL; i += 1) {
    store.rateLimitHits.push({
      _id: `bnd-${i}`,
      scope: 'submitProject',
      sourceHash: '',
      createdAt: windowStart,
    });
  }
  // The next sourceless submit counts the boundary rows (createdAt >= windowStart)
  // plus itself = max+1 -> 429. If the window filter were `gt`, the boundary rows
  // would be excluded and this would be wrongly admitted.
  expectErr(
    await callPublic('submitProject', { company: 'A', contact: 'B', email: 'a@b.com' }),
    'RATE_LIMITED',
  );
});

test('the stale-hit sweep reaps the OLDEST expired rows first (oldest-first sort is honored)', async () => {
  const store = setup({ users: [] });
  const older = new Date(Date.now() - 5 * 60_000).toISOString();
  const oldest = new Date(Date.now() - 10 * 60_000).toISOString();
  // Insert 'older' BEFORE 'oldest' so insertion order != time order — a sweep that
  // ignored sort would reap the (insertion-first) 'older' rows and KEEP the oldest.
  store.rateLimitHits = [];
  for (let i = 0; i < 20; i += 1) {
    store.rateLimitHits.push({ _id: `older-${i}`, scope: 'x', sourceHash: '', createdAt: older });
  }
  for (let i = 0; i < 5; i += 1) {
    store.rateLimitHits.push({ _id: `oldest-${i}`, scope: 'x', sourceHash: '', createdAt: oldest });
  }
  // Any public call runs the bounded sweep (<= RATE_LIMIT_HITS_SWEEP_LIMIT=20 oldest).
  await callPublic('recover', { email: 'nobody@example.com' });
  const remaining = store.rateLimitHits ?? [];
  assert.equal(
    remaining.some((r) => String(r._id).startsWith('oldest-')),
    false,
    'the 5 oldest rows must be reaped first',
  );
});

test('a failed rollback still returns 429 (fail-safe: over-restrict, never 500 or over-admit)', async () => {
  const store: Store = { users: [], files: [], oemProjects: [] };
  const mem = new MemoryAdapter(store);
  const adapter: DbAdapter = {
    list: (q) => mem.list(q),
    get: (c, i) => mem.get(c, i),
    findByField: (c, f, v) => mem.findByField(c, f, v),
    create: (c, d) => mem.create(c, d),
    update: (c, i, d) => mem.update(c, i, d),
    incrementField: (c, i, f, d) => mem.incrementField(c, i, f, d),
    async remove(c, i) {
      if (c === 'rateLimitHits') throw new Error('fake: remove rejected');
      return mem.remove(c, i);
    },
  };
  setAdapter(adapter);
  setMediaStorage(makeFinalizeStorage());
  seedRateHits(store, SUBMIT_PROJECT_RATE_MAX_GLOBAL, 'submitProject', ''); // already at ceiling
  // The next submit is denied -> rollback -> remove() throws -> caught. The caller
  // still gets a clean 429, not an INTERNAL_ERROR; the orphaned row lingers (a
  // future window's sweep reaps it) and only over-restricts in the meantime.
  const res = await callPublic('submitProject', { company: 'A', contact: 'B', email: 'a@b.com' });
  expectErr(res, 'RATE_LIMITED');
  const hits = (store.rateLimitHits ?? []).filter((h) => h.scope === 'submitProject');
  assert.equal(hits.length, SUBMIT_PROJECT_RATE_MAX_GLOBAL + 1); // orphaned reservation persists
});

test('rateLimitHits is admin-only: a contributor cannot read or delete the abuse ledger', async () => {
  setup({
    users: [],
    rateLimitHits: [
      { _id: 'h1', scope: 'login', sourceHash: 'x', createdAt: new Date().toISOString() },
    ],
  });
  const contributor = await sessionToken({
    sub: 'c-rl',
    email: 'crl@example.com',
    name: 'crl',
    role: 'contributor',
  });
  // Reading it would expose source hashes; deleting a row would reset a throttle.
  expectErr(await call('list', { collection: 'rateLimitHits' }, contributor), 'FORBIDDEN');
  expectErr(
    await call('remove', { collection: 'rateLimitHits', id: 'h1' }, contributor),
    'FORBIDDEN',
  );
  // An admin may still inspect it for debugging.
  const admin = await adminToken();
  assert.equal((await call('list', { collection: 'rateLimitHits' }, admin)).ok, true);
});

test('rateLimitHits sourceHash is not queryable (no startsWith/contains oracle)', async () => {
  setup({ users: [] });
  const admin = await adminToken();
  expectErr(
    await call(
      'list',
      {
        collection: 'rateLimitHits',
        filter: { clauses: [{ field: 'sourceHash', op: 'startsWith', value: 'a' }] },
      },
      admin,
    ),
    'BAD_REQUEST',
  );
});

// ---------------------------------------------------------------------------
// Alibaba linked catalog sync — generic-CRUD access matrix (MIU 3, R1)
// ---------------------------------------------------------------------------

function contributorToken(): Promise<string> {
  return sessionToken({
    sub: 'contrib-alibaba',
    email: 'contrib-alibaba@example.com',
    name: 'contrib-alibaba',
    role: 'contributor',
  });
}

test('collections dump omits adminAccess:none defs for every role', async () => {
  setup();
  for (const token of [await adminToken(), await contributorToken()]) {
    const data = okData<{ collections: { name: string }[] }>(await call('collections', {}, token));
    const names = data.collections.map((c) => c.name);
    for (const hidden of [
      'alibabaConnections',
      'alibabaOAuthStates',
      'alibabaSyncLeases',
      'alibabaSyncCheckpoints',
    ]) {
      assert.equal(names.includes(hidden), false, `${hidden} must not be dumped`);
    }
    assert.ok(names.includes('alibabaSyncRuns'), 'readOnly def stays visible');
    assert.ok(names.includes('alibabaCategoryMappings'), 'crud def stays visible');
    assert.ok(names.includes('products'));
  }
});

test('adminAccess none blocks generic reads and writes for admin AND contributor', async () => {
  setup({ users: [], alibabaConnections: [{ _id: 'conn-1', status: 'active' }] });
  for (const token of [await adminToken(), await contributorToken()]) {
    expectErr(await call('list', { collection: 'alibabaConnections' }, token), 'FORBIDDEN');
    expectErr(
      await call('get', { collection: 'alibabaConnections', id: 'conn-1' }, token),
      'FORBIDDEN',
    );
    expectErr(
      await call('create', { collection: 'alibabaConnections', values: {} }, token),
      'FORBIDDEN',
    );
    expectErr(
      await call('remove', { collection: 'alibabaConnections', id: 'conn-1' }, token),
      'FORBIDDEN',
    );
  }
});

test('adminAccess readOnly allows reads but rejects every generic write', async () => {
  setup({
    users: [],
    alibabaSyncRuns: [{ _id: 'run-1', mode: 'incremental', status: 'completed' }],
  });
  for (const token of [await adminToken(), await contributorToken()]) {
    const listed = okData<{ items: { _id: string }[] }>(
      await call('list', { collection: 'alibabaSyncRuns' }, token),
    );
    assert.equal(listed.items.length, 1);
    expectErr(
      await call('create', { collection: 'alibabaSyncRuns', values: {} }, token),
      'FORBIDDEN',
    );
    expectErr(
      await call('update', { collection: 'alibabaSyncRuns', id: 'run-1', values: {} }, token),
      'FORBIDDEN',
    );
    expectErr(
      await call('remove', { collection: 'alibabaSyncRuns', id: 'run-1' }, token),
      'FORBIDDEN',
    );
  }
});

test('category mappings stay contributor-writable (crud) with enum validation', async () => {
  const store = setup();
  const token = await contributorToken();
  const created = okData<{ _id: string }>(
    await call(
      'create',
      {
        collection: 'alibabaCategoryMappings',
        values: { alibabaCategoryId: 'cat-100', channelCategory: 'bluetooth' },
      },
      token,
    ),
  );
  assert.ok(created._id);
  assert.equal(store.alibabaCategoryMappings?.length, 1);
  expectErr(
    await call(
      'create',
      {
        collection: 'alibabaCategoryMappings',
        values: { alibabaCategoryId: 'cat-101', channelCategory: 'not-a-category' },
      },
      token,
    ),
    'VALIDATION_ERROR',
  );
});

test('generic product writes cannot touch Alibaba-owned fields (unknown-key rejection)', async () => {
  const store = setup({
    users: [],
    products: [{ _id: 'p-1', name: 'Legacy', category: 'wired', unitPrice: 12.5 }],
  });
  const token = await adminToken();
  expectErr(
    await call(
      'update',
      {
        collection: 'products',
        id: 'p-1',
        values: { alibabaPrimarySourceKey: 'forged-key' },
      },
      token,
    ),
    'VALIDATION_ERROR',
  );
  // Legacy pricing writes stay exactly as before.
  const updated = okData<{ unitPrice: number }>(
    await call('update', { collection: 'products', id: 'p-1', values: { unitPrice: 13 } }, token),
  );
  assert.equal(updated.unitPrice, 13);
  assert.equal(store.products?.[0]?.alibabaPrimarySourceKey, undefined);
});

test('Alibaba hash/envelope fields are not filterable or sortable (query oracle gate)', async () => {
  setup({ users: [], alibabaSourcePayloads: [{ _id: 'pl-1', responseSha256: 'abc' }] });
  const token = await adminToken();
  expectErr(
    await call(
      'list',
      {
        collection: 'alibabaSourcePayloads',
        filter: {
          clauses: [{ field: 'responseSha256', op: 'eq', value: 'abc' }],
          combinator: 'and',
        },
      },
      token,
    ),
    'BAD_REQUEST',
  );
});

// ── MIU-7: price summary backfill ──────────────────────────────────────────────
const approvalConfig = { ...config, enableDetailApproval: true } satisfies AdminConfig;
const backfillHeader = {
  schemaVersion: 'catalog-product-detail-v1',
  _id: 'approved-1',
  name: 'Headset',
  images: [],
  facts: [],
  offers: [],
};
const approvedVariantRow = (variantId: string, amountMinor: number, position: number) => ({
  _id: approvedVariantDocumentId('approved-1', 'r1', variantId),
  productId: 'approved-1',
  variantId,
  catalogDetailRevision: 'r1',
  catalogDetailPosition: position,
  catalogDetailApproved: {
    id: variantId,
    options: [],
    images: [],
    inventory: { state: 'unknown' },
    offers: [
      {
        kind: 'supplier',
        basis: 'source-quote',
        pricing: { mode: 'fixed', currency: 'USD', amountMinor },
      },
    ],
  },
});
function backfillStore(): Store {
  return {
    users: [],
    products: [
      {
        _id: 'approved-1',
        name: 'Headset',
        published: true,
        catalogDetailPublication: {
          state: 'approved',
          revision: 'r1',
          header: backfillHeader,
          variantCount: 2,
          variantStorage: 'immutable-v1',
        },
      },
      { _id: 'manual-1', name: 'Manual', published: true },
    ],
    catalogDetailVariants: [approvedVariantRow('a', 500, 0), approvedVariantRow('b', 120, 1)],
  };
}
class BackfillAdapter extends MemoryAdapter {
  constructor(private readonly backing: Store) {
    super(backing);
  }
  async persistCatalogDetailApproval(actorId: string, input: ApprovalPersistenceCommand) {
    return runStagedApproval(
      {
        get: async (collection, id) =>
          structuredClone(this.backing[collection]?.find((row) => row._id === id) ?? null),
        set: async (collection, row) => {
          const rows = this.backing[collection] ?? [];
          this.backing[collection] = rows;
          const index = rows.findIndex((existing) => existing._id === row._id);
          if (index < 0) rows.push(structuredClone(row));
          else rows[index] = structuredClone(row);
        },
      },
      actorId,
      input,
    );
  }
}
const backfillCall = (data: unknown, token: string, override: AdminConfig = approvalConfig) =>
  handleAdminRequest(
    { action: 'backfillPublicationPriceSummary', token, data } as Parameters<
      typeof handleAdminRequest
    >[0],
    override,
  );

test('price summary backfill is admin-only and needs catalog detail approval', async () => {
  setup(backfillStore());
  const contributor = await sessionToken({
    sub: 'c-1',
    email: 'c@example.com',
    name: 'contributor',
    role: 'contributor',
  });
  expectErr(await backfillCall({ mode: 'plan' }, contributor), 'FORBIDDEN');
  expectErr(await backfillCall({ mode: 'plan' }, await adminToken(), config), 'FORBIDDEN');
  expectErr(await backfillCall({ mode: 'delete' }, await adminToken()), 'VALIDATION_ERROR');
});

test('price summary backfill plans read-only, then applies only reviewed rows idempotently', async () => {
  const store = backfillStore();
  setAdapter(new BackfillAdapter(store));
  currentStore = store;
  const token = await adminToken();
  const plan = okData<{ rows: Array<Record<string, unknown>>; nextAfterId: string; done: boolean }>(
    await backfillCall({ mode: 'plan' }, token),
  );
  const summary = {
    source: 'sku',
    variantId: 'b',
    pricing: { mode: 'fixed', currency: 'USD', amountMinor: 120 },
  };
  assert.deepEqual(plan.rows, [
    {
      productId: 'approved-1',
      revision: 'r1',
      variantCount: 2,
      outcome: 'ready',
      priceSummary: summary,
    },
    { productId: 'manual-1', outcome: 'not-approved' },
  ]);
  assert.equal(plan.done, true);
  assert.equal(
    Object.hasOwn(store.products?.[0]?.catalogDetailPublication as object, 'priceSummary'),
    false,
    'planning writes nothing',
  );
  const rows = [{ productId: 'approved-1', revision: 'r1', priceSummary: summary }];
  const applied = okData<{ results: unknown[] }>(
    await backfillCall({ mode: 'apply', rows }, token),
  );
  assert.deepEqual(applied.results, [
    { productId: 'approved-1', result: { ok: true, backfill: 'applied' } },
  ]);
  assert.deepEqual(
    (store.products?.[0]?.catalogDetailPublication as Record<string, unknown>).priceSummary,
    summary,
  );
  const again = okData<{ results: unknown[] }>(await backfillCall({ mode: 'apply', rows }, token));
  assert.deepEqual(again.results, [
    {
      productId: 'approved-1',
      result: { ok: true, backfill: 'skipped', reason: 'already-present' },
    },
  ]);
  expectErr(
    await backfillCall({ mode: 'apply', rows: Array.from({ length: 21 }, () => rows[0]) }, token),
    'VALIDATION_ERROR',
  );
});

test('price summary backfill apply writes the server-derived summary, never a caller-supplied one', async () => {
  const store = backfillStore();
  setAdapter(new BackfillAdapter(store));
  currentStore = store;
  const token = await adminToken();
  const forged = {
    source: 'sku',
    variantId: 'b',
    pricing: { mode: 'fixed', currency: 'USD', amountMinor: 1 },
  };
  const result = okData<{ results: unknown[] }>(
    await backfillCall(
      { mode: 'apply', rows: [{ productId: 'approved-1', revision: 'r1', priceSummary: forged }] },
      token,
    ),
  );
  assert.deepEqual(result.results, [
    {
      productId: 'approved-1',
      result: { ok: true, backfill: 'skipped', reason: 'summary-changed' },
    },
  ]);
  assert.equal(
    Object.hasOwn(store.products?.[0]?.catalogDetailPublication as object, 'priceSummary'),
    false,
  );
  const stale = okData<{ results: unknown[] }>(
    await backfillCall(
      { mode: 'apply', rows: [{ productId: 'manual-1', revision: 'r1', priceSummary: forged }] },
      token,
    ),
  );
  assert.deepEqual(stale.results, [
    { productId: 'manual-1', result: { ok: true, backfill: 'skipped', reason: 'plan-changed' } },
  ]);
  const tooLarge = await backfillCall({ mode: 'plan', afterId: 'x'.repeat(70_000) }, token);
  expectErr(tooLarge, 'VALIDATION_ERROR');
  // The size cap answers before the schema does.
  assert.equal(
    tooLarge.ok ? undefined : tooLarge.error.message,
    'Price summary backfill request is too large.',
  );
});

test('price summary backfill apply skips a row reviewed against an older revision', async () => {
  const store = backfillStore();
  setAdapter(new BackfillAdapter(store));
  currentStore = store;
  const token = await adminToken();
  const plan = okData<{ rows: Array<Record<string, unknown>> }>(
    await backfillCall({ mode: 'plan' }, token),
  );
  const current = plan.rows[0];
  const result = okData<{ results: unknown[] }>(
    await backfillCall(
      {
        mode: 'apply',
        rows: [{ productId: 'approved-1', revision: 'r0', priceSummary: current?.priceSummary }],
      },
      token,
    ),
  );
  assert.deepEqual(result.results, [
    {
      productId: 'approved-1',
      result: { ok: true, backfill: 'skipped', reason: 'summary-changed' },
    },
  ]);
  assert.equal(
    Object.hasOwn(store.products?.[0]?.catalogDetailPublication as object, 'priceSummary'),
    false,
  );
});

// --- MIU-38: one-time "changed since approval" audit, through the handler ---

const auditCall = (data: unknown, token: string, override: AdminConfig = approvalConfig) =>
  handleAdminRequest(
    { action: 'auditChangesSinceApproval', token, data } as Parameters<
      typeof handleAdminRequest
    >[0],
    override,
  );

test('change audit is admin-only, needs detail approval and validates its request', async () => {
  setup(backfillStore());
  const contributor = await sessionToken({
    sub: 'c-1',
    email: 'c@example.com',
    name: 'contributor',
    role: 'contributor',
  });
  expectErr(await auditCall({ mode: 'plan' }, contributor), 'FORBIDDEN');
  const admin = await adminToken();
  expectErr(await auditCall({ mode: 'plan' }, admin, config), 'FORBIDDEN');
  expectErr(await auditCall({ mode: 'apply', rows: [] }, admin), 'VALIDATION_ERROR');
  expectErr(
    await auditCall(
      { mode: 'apply', rows: [{ productId: 'p', revision: 'r', outcome: 'maybe' }] },
      admin,
    ),
    'VALIDATION_ERROR',
  );
});

test('change audit plan reads products through the real wiring and writes nothing', async () => {
  const store = backfillStore();
  setAdapter(new BackfillAdapter(store));
  currentStore = store;
  const before = structuredClone(store.products);
  const plan = okData<{ rows: Array<Record<string, unknown>>; done: boolean }>(
    await auditCall({ mode: 'plan' }, await adminToken()),
  );
  assert.equal(plan.done, true);
  assert.equal(plan.rows.length, store.products?.length);
  // Neither fixture product has an Alibaba source with a stored observation.
  assert.ok(plan.rows.every((row) => row.outcome === 'skipped'));
  assert.deepEqual(store.products, before);
});

// --- DEC-19: the read-only supplier review, through the handler ---

test('supplier review is admin-only and read-only through the approval action', async () => {
  const store = setup({ users: [{ _id: 'admin-1', role: 'admin' }], products: [] });
  const supplierReview = (token: string, override: AdminConfig = approvalConfig) =>
    handleAdminRequest(
      {
        action: 'catalogDetailApproval',
        token,
        data: { action: 'supplier-review', productId: 'missing' },
      } as Parameters<typeof handleAdminRequest>[0],
      override,
    );
  const contributor = await sessionToken({
    sub: 'c-1',
    email: 'c@example.com',
    name: 'contributor',
    role: 'contributor',
  });
  expectErr(await supplierReview(contributor), 'FORBIDDEN');
  expectErr(await supplierReview(await adminToken(), config), 'FORBIDDEN');
  const before = structuredClone(store);
  expectErr(await supplierReview(await adminToken()), 'NOT_FOUND');
  assert.deepEqual(store, before);
});

// --- DEC-19: supplier decisions gate the Changed flag; contributors cannot save flagged products ---

function supplierObservation(sourceKey: string, text: string) {
  return {
    _id: sourceObservationDocumentId('alibaba', sourceKey),
    observation: {
      schemaVersion: 'catalog-source-observation-v1',
      source: {
        provider: 'alibaba',
        sourceProductKey: sourceKey,
        externalProductId: '987',
        observedAt: '2026-10-01T00:00:00.000Z',
        captureMode: 'full',
        completeness: 'full-product',
      },
      identity: { title: 'Supplier title', matchHints: {}, attributes: [] },
      content: {
        description: {
          text,
          placeholder: false,
          sanitized: true,
          provenance: 'provider-description',
        },
        media: [],
      },
      lifecycle: { sourceListingStatus: 'published' },
      variants: [],
      offers: [],
      evidence: [{ kind: 'raw-payload', evidenceId: 'a'.repeat(64) }],
      warnings: [],
    },
  };
}
const descriptionDigest = (text: string) =>
  createHash('sha256')
    .update(JSON.stringify(['description', text]))
    .digest('hex');

test('publishing keeps the Changed flag until every supplier change has a decision', async () => {
  const flagged = (id: string, extra: Record<string, unknown> = {}) =>
    ({
      _id: id,
      ...publishableProduct({ published: false, description: 'Our text' }),
      alibabaPrimarySourceKey: `source-${id}`,
      alibabaReviewPending: true,
      alibabaReviewReason: 'changed',
      ...extra,
    }) as CollectionDoc;
  const store = setup({
    users: [],
    products: [
      flagged('undecided'),
      flagged('kept', {
        supplierDecisions: {
          description: { choice: 'keep', incomingDigest: descriptionDigest('Supplier text') },
        },
      }),
      flagged('stale-decision', {
        supplierDecisions: {
          description: { choice: 'keep', incomingDigest: descriptionDigest('Older text') },
        },
      }),
      flagged('taken'),
    ],
    catalogProductIdentities: [],
    catalogSourceObservations: ['undecided', 'kept', 'stale-decision', 'taken'].map((id) =>
      supplierObservation(`source-${id}`, 'Supplier text'),
    ),
  });
  const admin = await adminToken();
  const row = (id: string) => store.products?.find((item) => item._id === id) as CollectionDoc;
  const publish = (id: string, values: Record<string, unknown> = {}) =>
    call('update', { collection: 'products', id, values: { ...values, published: true } }, admin);
  okData(await publish('undecided'));
  okData(await publish('kept'));
  okData(await publish('stale-decision'));
  // "Use incoming": the website now shows the supplier's text, nothing is left to decide.
  okData(await publish('taken', { description: 'Supplier text' }));
  const flags = (id: string) => [
    row(id).published,
    row(id).alibabaReviewPending,
    row(id).alibabaReviewReason,
  ];
  assert.deepEqual(flags('undecided'), [true, true, 'changed']);
  assert.deepEqual(flags('kept'), [true, false, null]);
  assert.deepEqual(flags('stale-decision'), [true, true, 'changed'], 'decided for an older value');
  assert.deepEqual(flags('taken'), [true, false, null]);
});

test('an admin edit to a part that matched Alibaba is recorded as kept, so publishing clears the flag', async () => {
  const store = setup({
    users: [],
    products: [
      {
        _id: 'price-only',
        ...publishableProduct({ published: false, description: 'Supplier text' }),
        alibabaPrimarySourceKey: 'source-price-only',
        alibabaReviewPending: true,
        alibabaReviewReason: 'changed',
      } as CollectionDoc,
    ],
    catalogProductIdentities: [],
    catalogSourceObservations: [supplierObservation('source-price-only', 'Supplier text')],
  });
  const admin = await adminToken();
  const row = () => store.products?.find((item) => item._id === 'price-only') as CollectionDoc;
  // Flagged for a price change only; the admin fixes a typo in the description.
  okData(
    await call(
      'update',
      { collection: 'products', id: 'price-only', values: { description: 'Our fixed text' } },
      admin,
    ),
  );
  assert.deepEqual(row().supplierDecisions, {
    description: { choice: 'keep', incomingDigest: descriptionDigest('Supplier text') },
  });
  okData(
    await call(
      'update',
      { collection: 'products', id: 'price-only', values: { published: true } },
      admin,
    ),
  );
  assert.deepEqual(
    [row().description, row().alibabaReviewPending, row().alibabaReviewReason],
    ['Our fixed text', false, null],
  );
});

test('contributors cannot save a flagged product or write supplier decisions and photo choices', async () => {
  const store = setup({
    users: [],
    products: [
      {
        _id: 'flagged',
        ...publishableProduct({ published: true }),
        alibabaPrimarySourceKey: 'source-flagged',
        alibabaReviewPending: true,
        alibabaReviewReason: 'changed',
      } as CollectionDoc,
      { _id: 'plain', ...publishableProduct({ published: false }) } as CollectionDoc,
    ],
    catalogProductIdentities: [],
  });
  const contributor = await contributorToken();
  const before = structuredClone(store.products);
  expectErr(
    await call(
      'update',
      { collection: 'products', id: 'flagged', values: { name: 'Edit' } },
      contributor,
    ),
    'FORBIDDEN',
  );
  for (const values of [
    { supplierDecisions: { description: { choice: 'keep', incomingDigest: 'a'.repeat(64) } } },
    { configurationPhotos: { v1: ['imgA'] } },
  ]) {
    expectErr(
      await call('update', { collection: 'products', id: 'plain', values }, contributor),
      'FORBIDDEN',
    );
    expectErr(
      await call(
        'create',
        {
          collection: 'products',
          values: { ...publishableProduct({ published: false }), ...values },
        },
        contributor,
      ),
      'FORBIDDEN',
    );
  }
  assert.deepEqual(store.products, before);
});

// --- MIU-37, OWN-1: with approval on, products go live only as their approved version ---

const callWithApproval = (action: string, data: unknown, token: string) =>
  handleAdminRequest(
    { action, token, data } as Parameters<typeof handleAdminRequest>[0],
    approvalConfig,
  );

test('with approval on, a new product cannot be created already published; a draft is stored (MIU-37)', async () => {
  const store = setup({ users: [], products: [], catalogProductIdentities: [] });
  const admin = await adminToken();
  const refused = await callWithApproval(
    'create',
    { collection: 'products', values: publishableProduct() },
    admin,
  );
  expectErr(refused, 'VALIDATION_ERROR');
  assert.match(refused.ok ? '' : refused.error.message, /starts as a draft/);
  assert.equal(store.products?.length, 0);
  assert.equal(store.catalogProductIdentities?.length, 0);
  const draft = okData<CollectionDoc>(
    await callWithApproval(
      'create',
      { collection: 'products', values: publishableProduct({ published: false }) },
      admin,
    ),
  );
  assert.equal(draft.published, false);
  assert.equal(store.products?.length, 1);
});

test('with approval on, a contributor edit on a live product is saved as a draft and flagged Edited (OWN-1)', async () => {
  const live = { _id: 'live', ...publishableProduct({ name: 'Approved name' }) } as CollectionDoc;
  live.catalogDetailApprovalReceipt = { contentFingerprint: publicationContentFingerprint(live) };
  const store = setup({
    users: [],
    products: [structuredClone(live)],
    catalogProductIdentities: [],
  });
  const row = () => store.products?.find((item) => item._id === 'live') as CollectionDoc;
  const contributor = await contributorToken();
  const edit = (values: Record<string, unknown>) =>
    callWithApproval('update', { collection: 'products', id: 'live', values }, contributor);
  // The edit form sends Published as it stands.
  okData(await edit({ name: 'Contributor name', published: true }));
  assert.deepEqual(
    [row().name, row().published, row().alibabaReviewPending, row().alibabaReviewReason],
    ['Contributor name', true, true, 'edited'],
  );
  assert.deepEqual(row().catalogDetailApprovalReceipt, live.catalogDetailApprovalReceipt);
  // A second edit while it waits is still an edit, not a refused review acknowledgement.
  okData(await edit({ description: 'More words', published: true }));
  assert.equal(row().alibabaReviewReason, 'edited');
  // An admin publishes it after approving the edited version; the flag clears.
  row().catalogDetailApprovalReceipt = { contentFingerprint: publicationContentFingerprint(row()) };
  okData(
    await callWithApproval(
      'update',
      { collection: 'products', id: 'live', values: { published: true } },
      await adminToken(),
    ),
  );
  assert.deepEqual([row().alibabaReviewPending, row().alibabaReviewReason], [false, null]);
  // Taking a product offline is not an edit to review.
  okData(await edit({ published: false }));
  assert.deepEqual([row().published, row().alibabaReviewPending], [false, false]);
});

test('a contributor Save with nothing changed does not flag a live product; a New flag becomes Edited', async () => {
  const live = { _id: 'live', ...publishableProduct({ name: 'Approved name' }) } as CollectionDoc;
  const store = setup({
    users: [],
    products: [structuredClone(live)],
    catalogProductIdentities: [],
  });
  const row = () => store.products?.find((item) => item._id === 'live') as CollectionDoc;
  const contributor = await contributorToken();
  const { _id, ...unchanged } = live;
  okData(
    await callWithApproval(
      'update',
      {
        collection: 'products',
        id: 'live',
        values: { ...unchanged, description: live.description },
      },
      contributor,
    ),
  );
  assert.equal(row().alibabaReviewPending, undefined);
  Object.assign(row(), { alibabaReviewPending: true, alibabaReviewReason: 'new' });
  okData(
    await callWithApproval(
      'update',
      { collection: 'products', id: 'live', values: { name: 'Edited name', published: true } },
      contributor,
    ),
  );
  assert.deepEqual([row().alibabaReviewPending, row().alibabaReviewReason], [true, 'edited']);
});

test('a contributor cannot change the category, URL or SKU of a live product (they go live from the row)', async () => {
  const live = { _id: 'live', ...publishableProduct() } as CollectionDoc;
  const store = setup({
    users: [],
    products: [structuredClone(live)],
    catalogProductIdentities: [],
  });
  const contributor = await contributorToken();
  for (const values of [
    { productFamily: 'toys' },
    { slug: 'another-url' },
    { skuCode: 'another-sku' },
  ]) {
    expectErr(
      await callWithApproval('update', { collection: 'products', id: 'live', values }, contributor),
      'FORBIDDEN',
    );
  }
  assert.deepEqual(store.products, [live]);
  // Sending the same values, as the edit form does, is fine.
  okData(
    await callWithApproval(
      'update',
      {
        collection: 'products',
        id: 'live',
        values: { productFamily: live.productFamily, slug: live.slug, skuCode: live.skuCode },
      },
      contributor,
    ),
  );
});

test('with approval off, contributor edits on live products save as before', async () => {
  const store = setup({
    users: [],
    products: [{ _id: 'live', ...publishableProduct() } as CollectionDoc],
    catalogProductIdentities: [],
  });
  okData(
    await call(
      'update',
      { collection: 'products', id: 'live', values: { name: 'Renamed', published: true } },
      await contributorToken(),
    ),
  );
  const product = store.products?.[0];
  assert.deepEqual(
    [product?.name, product?.published, product?.alibabaReviewPending],
    ['Renamed', true, undefined],
  );
});

// --- Classification "Save and publish" clears a New flag under the classification guard ---

test('publishing a New Alibaba draft with the classification revision acknowledges it; a stale revision is refused', async () => {
  const draft = (id: string) =>
    ({
      _id: id,
      ...publishableProduct({ published: false }),
      alibabaPrimarySourceKey: `source-${id}`,
      alibabaReviewPending: true,
      alibabaReviewReason: 'new',
      updatedAt: '2026-10-09T02:00:00.000Z',
    }) as CollectionDoc;
  const store = setup({
    users: [],
    products: [draft('fresh'), draft('stale')],
    catalogProductIdentities: [],
  });
  const admin = await adminToken();
  const row = (id: string) => store.products?.find((item) => item._id === id) as CollectionDoc;
  okData(
    await call(
      'update',
      {
        collection: 'products',
        id: 'fresh',
        values: { published: true },
        expectedUpdatedAt: '2026-10-09T02:00:00.000Z',
      },
      admin,
    ),
  );
  assert.deepEqual(
    [row('fresh').published, row('fresh').alibabaReviewPending, row('fresh').alibabaReviewReason],
    [true, false, null],
  );
  const before = structuredClone(row('stale'));
  expectErr(
    await call(
      'update',
      {
        collection: 'products',
        id: 'stale',
        values: { published: true },
        expectedUpdatedAt: '2026-10-09T01:00:00.000Z',
      },
      admin,
    ),
    'CONFLICT',
  );
  assert.deepEqual(row('stale'), before);
});

test('a contributor save that only clears an old Headphones category is not a category change', async () => {
  const live = {
    _id: 'live',
    ...publishableProduct({ productFamily: 'toys' }),
    category: 'wired',
  } as CollectionDoc;
  const store = setup({
    users: [],
    products: [structuredClone(live)],
    catalogProductIdentities: [],
  });
  okData(
    await callWithApproval(
      'update',
      {
        collection: 'products',
        id: 'live',
        values: { name: 'Renamed toy', productFamily: 'toys', category: '', published: true },
      },
      await contributorToken(),
    ),
  );
  const row = store.products?.[0];
  assert.deepEqual(
    [row?.name, row?.published, row?.alibabaReviewReason],
    ['Renamed toy', true, 'edited'],
  );
});

// --- PT-G: drafts waiting for their photos stay out of the admin list ---

test('the admin product list and review counts leave out drafts still waiting for photos', async () => {
  setup({
    users: [],
    products: [
      { _id: 'ready', name: 'Ready', published: false, alibabaReviewPending: true },
      {
        _id: 'preparing',
        name: 'Preparing',
        published: false,
        alibabaReviewPending: true,
        alibabaPhotosPending: true,
      },
      { _id: 'shown', name: 'Shown', published: false, alibabaPhotosPending: false },
    ],
  });
  const admin = await adminToken();
  const listed = okData<{ items: CollectionDoc[]; total: number }>(
    await call('list', { collection: 'products', page: 1, pageSize: 20 }, admin),
  );
  assert.deepEqual(listed.items.map((item) => item._id).sort(), ['ready', 'shown']);
  assert.equal(listed.total, 2);
  const summary = okData<{ pendingTotal: number }>(await call('productReviewSummary', {}, admin));
  assert.equal(summary.pendingTotal, 1);
  // Other collections are unaffected.
  const users = okData<{ items: CollectionDoc[] }>(
    await call('list', { collection: 'users', page: 1, pageSize: 20 }, admin),
  );
  assert.ok(users.items.length >= 1);
});

test('a database transaction conflict answers BUSY (nothing saved, retry), never a server error', async () => {
  const store = setup();
  const token = await adminToken();
  const mem = new MemoryAdapter(store);
  const conflict = Object.assign(new Error('write conflict'), {
    code: 'DATABASE_TRANSACTION_CONFLICT',
  });
  setAdapter({
    list: async () => {
      throw conflict;
    },
    get: (c, i) => mem.get(c, i),
    findByField: (c, f, v) => mem.findByField(c, f, v),
    create: (c, d) => mem.create(c, d),
    update: (c, i, d) => mem.update(c, i, d),
    remove: (c, i) => mem.remove(c, i),
    incrementField: (c, i, f, d) => mem.incrementField(c, i, f, d),
  });
  const result = await call('list', { collection: 'products', page: 1, pageSize: 1 }, token);
  expectErr(result, 'BUSY');
  assert.equal(isTransactionConflict(conflict), true);
  assert.equal(isTransactionConflict(new Error('other')), false);
});

test('prepare response identifies invalid website fields without returning private source values', async () => {
  const source = supplierObservation('clock-source', 'Safe description');
  const observation = {
    ...source.observation,
    identity: {
      ...source.observation.identity,
      attributes: [{ sourceName: 'Material', value: 'private-source-value-'.repeat(120) }],
    },
  };
  setup({
    users: [],
    products: [
      {
        _id: 'clock',
        name: 'Clock',
        alibabaPrimarySourceKey: 'clock-source',
        productFamily: 'misc',
      },
    ],
    catalogSourceObservations: [{ ...source, observation }],
  });
  const result = await handleAdminRequest(
    {
      action: 'catalogDetailApproval',
      token: await adminToken(),
      data: { action: 'prepare', productId: 'clock', page: 0 },
    },
    approvalConfig,
  );
  expectErr(result, 'VALIDATION_ERROR');
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.match(result.error.message, /preparing the product/);
    assert.match(result.error.message, /Specification 1 value/);
    const issues = z.array(CatalogIssueSchema).parse(Reflect.get(result.error, 'issues'));
    assert.equal(issues[0]?.path, 'facts.0.value');
    assert.equal(issues[0]?.remedy, 'resync');
    assert.match(result.error.message, /2000/);
    assert.doesNotMatch(result.error.message, /private-source-value|private-evidence/);
  }
});

for (const scenario of [
  'clear-reviewed',
  'missing-guard',
  'publication-patch',
  'withdrawn',
  'contributor',
] as const) {
  test(`refresh-live intent: ${scenario}`, async () => {
    const revision = '2026-10-13T00:00:00.000Z';
    const live = {
      _id: 'refresh-live',
      ...publishableProduct(),
      updatedAt: revision,
      alibabaReviewPending: true,
      alibabaReviewReason: 'edited',
    } as CollectionDoc;
    live.catalogDetailApprovalReceipt = { contentFingerprint: publicationContentFingerprint(live) };
    const store = setup({ users: [], products: [live], catalogProductIdentities: [] });
    const token = scenario === 'contributor' ? await contributorToken() : await adminToken();
    if (scenario === 'withdrawn') {
      live.published = false;
      live.updatedAt = '2026-10-13T00:00:01.000Z';
    }
    const before = structuredClone(store.products);
    const result = await callWithApproval(
      'update',
      {
        collection: 'products',
        id: live._id,
        intent: 'refresh-live',
        values: scenario === 'publication-patch' ? { published: false } : {},
        ...(scenario === 'missing-guard' ? {} : { expectedUpdatedAt: revision }),
      },
      token,
    );
    if (scenario === 'clear-reviewed') {
      const saved = okData<CollectionDoc>(result);
      assert.equal(saved.published, true);
      assert.equal(saved.alibabaReviewPending, false);
    } else {
      expectErr(
        result,
        scenario === 'contributor'
          ? 'FORBIDDEN'
          : scenario === 'withdrawn'
            ? 'CONFLICT'
            : 'BAD_REQUEST',
      );
      assert.deepEqual(store.products, before);
    }
  });
}

test('refresh-live CAS rejects a withdrawal between the handler read and the database write', async () => {
  const revision = '2026-10-13T00:00:00.000Z';
  const live = {
    _id: 'refresh-race',
    ...publishableProduct(),
    updatedAt: revision,
    alibabaReviewPending: true,
    alibabaReviewReason: 'edited',
  } as CollectionDoc;
  live.catalogDetailApprovalReceipt = { contentFingerprint: publicationContentFingerprint(live) };
  const store = setup({ users: [], products: [live], catalogProductIdentities: [] });
  const token = await adminToken();
  class WithdrawalAdapter extends MemoryAdapter {
    override async saveCatalogProductWithIdentities(input: CatalogProductSaveInput) {
      assert.equal(input.data.published, undefined);
      assert.equal(input.expectedUpdatedAt, revision);
      live.published = false;
      live.updatedAt = '2026-10-13T00:00:01.000Z';
      return super.saveCatalogProductWithIdentities(input);
    }
  }
  setAdapter(new WithdrawalAdapter(store));
  expectErr(
    await callWithApproval(
      'update',
      {
        collection: 'products',
        id: live._id,
        intent: 'refresh-live',
        expectedUpdatedAt: revision,
        values: {},
      },
      token,
    ),
    'CONFLICT',
  );
  assert.equal(live.published, false);
  assert.equal(live.alibabaReviewPending, true);
});

for (const cause of ['stale-source', 'undecided-source', 'unapproved-content'] as const) {
  test(`refresh-live preserves review boundaries: ${cause}`, async () => {
    const revision = '2026-10-13T00:00:00.000Z';
    const live = {
      _id: 'refresh-boundary',
      ...publishableProduct(),
      updatedAt: revision,
      alibabaPrimarySourceKey: 'refresh-source',
      alibabaReviewPending: true,
      alibabaReviewReason: 'changed',
      alibabaSourcePublicDigest: 'a'.repeat(64),
    } as CollectionDoc;
    live.catalogDetailApprovalReceipt = {
      contentFingerprint: publicationContentFingerprint(live),
      sourceDigest: cause === 'stale-source' ? 'b'.repeat(64) : 'a'.repeat(64),
    };
    if (cause === 'unapproved-content') live.name = 'Unapproved later edit';
    const store = setup({
      users: [],
      products: [live],
      catalogProductIdentities: [],
      catalogSourceObservations:
        cause === 'undecided-source'
          ? [supplierObservation('refresh-source', 'Unreviewed incoming text')]
          : [],
    });
    const token = await adminToken();
    const result = await callWithApproval(
      'update',
      {
        collection: 'products',
        id: live._id,
        intent: 'refresh-live',
        expectedUpdatedAt: revision,
        values: {},
      },
      token,
    );
    if (cause === 'unapproved-content') expectErr(result, 'VALIDATION_ERROR');
    else {
      const saved = okData<CollectionDoc>(result);
      assert.equal(saved.alibabaReviewPending, true);
      assert.equal(saved.alibabaReviewReason, 'changed');
    }
    assert.equal(store.products?.[0]?.published, true);
  });
}

for (const kind of ['conflict', 'transport'] as const) {
  test(`image lock acquisition ${kind} releases prior locks and preserves a safe retry result`, async (t) => {
    const store = imageStore(['imgA', 'imgB']);
    for (const image of store.images ?? [])
      Object.assign(image, { status: 'active', uploadedByUserId: 'admin-1' });
    store.products = [
      {
        _id: 'locked-draft',
        ...publishableProduct({ published: false, imageIds: [] }),
      } as CollectionDoc,
    ];
    setup(store);
    const token = await adminToken();
    const logs: string[] = [];
    t.mock.method(console, 'error', (...args: unknown[]) => logs.push(format(...args)));
    class ThrowingAcquireAdapter extends MemoryAdapter {
      override async acquireImageMutation(
        id: string,
        owner: string,
        at: string,
      ): Promise<ImageMutationAcquireResult> {
        if (id === 'imgB')
          throw Object.assign(new Error('private-link?token=synthetic-secret'), {
            code: kind === 'conflict' ? 'DATABASE_TRANSACTION_CONFLICT' : 'ETIMEDOUT',
          });
        return super.acquireImageMutation(id, owner, at);
      }
    }
    setAdapter(new ThrowingAcquireAdapter(store));
    const before = structuredClone(store.products);
    const result = await call(
      'update',
      { collection: 'products', id: 'locked-draft', values: { imageIds: ['imgA', 'imgB'] } },
      token,
    );
    expectErr(result, kind === 'conflict' ? 'BUSY' : 'INTERNAL_ERROR');
    assert.deepEqual(store.products, before);
    const first = store.images?.find((image) => image._id === 'imgA');
    assert.equal(first?.imageMutationOwner, '');
    assert.equal(first?.imageMutationStartedAt, '');
    assert.equal(JSON.stringify(logs).includes('synthetic-secret'), false);
  });
}

for (const prior of [undefined, null]) {
  test(`ordinary editor null CAS accepts legacy row once and rejects stale retry (${prior})`, async () => {
    const product = {
      _id: 'legacy-editor',
      ...publishableProduct(),
      published: false,
    } as CollectionDoc;
    Reflect.set(product, 'updatedAt', prior);
    const store = setup({ users: [], products: [product], catalogProductIdentities: [] });
    const token = await adminToken();
    const data = {
      collection: 'products',
      id: product._id,
      values: { name: 'First edit' },
      expectedUpdatedAt: null,
    };
    const saved = okData<CollectionDoc>(await callWithApproval('update', data, token));
    assert.equal(saved.name, 'First edit');
    assert.equal(typeof saved.updatedAt, 'string');
    const before = structuredClone(store.products);
    expectErr(
      await callWithApproval('update', { ...data, values: { name: 'Stale edit' } }, token),
      'CONFLICT',
    );
    assert.deepEqual(store.products, before);
  });
}

test('abandonUpload quarantines storage before deletion and resumes an unconfirmed row removal', async () => {
  const store = imageStore([]);
  setup(store);
  const storage = makeFakeMediaStorage();
  setMediaStorage(storage);
  const token = await adminToken();
  const intent = okData<{ imageId: string }>(await call('createUploadIntent', validUpload, token));
  assert.equal((await call('completeUpload', { imageId: intent.imageId }, token)).ok, true);
  class UnconfirmedRemoval extends MemoryAdapter {
    failNext = true;
    override async remove(collection: string, id: string) {
      if (collection === 'images' && this.failNext) {
        this.failNext = false;
        return false;
      }
      return super.remove(collection, id);
    }
  }
  setAdapter(new UnconfirmedRemoval(store));
  const originalDelete = storage.deleteObject.bind(storage);
  storage.deleteObject = async (fileId) => {
    assert.equal(store.images?.find((row) => row._id === intent.imageId)?.status, 'deleted');
    return originalDelete(fileId);
  };
  assert.equal((await call('abandonUpload', { imageId: intent.imageId }, token)).ok, false);
  assert.equal(store.images?.find((row) => row._id === intent.imageId)?.status, 'deleted');
  assert.equal((await call('abandonUpload', { imageId: intent.imageId }, token)).ok, true);
  assert.equal(
    store.images?.some((row) => row._id === intent.imageId),
    false,
  );
});

test('image get and list omit private protection protocol fields for both staff roles', async () => {
  setup({
    users: [],
    images: [
      {
        _id: 'private-protection-image',
        name: 'Clock photo',
        mimeType: 'image/png',
        status: 'active',
        storageProvider: 'local-disk',
        storageFileId: 'local-disk:private.png',
        catalogStorageProtection: {
          kind: 'catalog-protected-target-v1',
          intentId: 'private-intent',
          attemptId: 'private-attempt',
        },
        catalogProtectionIntentId: 'pending-private-intent',
      },
    ],
  });
  for (const token of [await adminToken(), await contributorToken()]) {
    const one = okData<CollectionDoc>(
      await call('get', { collection: 'images', id: 'private-protection-image' }, token),
    );
    const list = okData<ListResult<CollectionDoc>>(
      await call('list', { collection: 'images', page: 1, pageSize: 20 }, token),
    );
    for (const image of [one, ...list.items]) {
      assert.equal(image.name, 'Clock photo');
      assert.equal(Object.hasOwn(image, 'catalogStorageProtection'), false);
      assert.equal(Object.hasOwn(image, 'catalogProtectionIntentId'), false);
    }
  }
});
test('ordinary image updates cannot forge or remove protection fields and name edits preserve the server marker', async () => {
  const marker = {
    kind: 'catalog-protected-target-v1',
    intentId: 'private-intent',
    attemptId: 'private-attempt',
  };
  const store = setup({
    users: [],
    images: [
      {
        _id: 'protected-edit',
        name: 'Clock photo',
        mimeType: 'image/png',
        status: 'active',
        storageProvider: 'local-disk',
        storageFileId: 'local-disk:private.png',
        catalogStorageProtection: marker,
        catalogProtectionIntentId: 'pending-private-intent',
      },
    ],
  });
  const token = await adminToken();
  for (const values of [
    { catalogStorageProtection: null },
    { catalogProtectionIntentId: 'forged' },
  ]) {
    expectErr(
      await call('update', { collection: 'images', id: 'protected-edit', values }, token),
      'VALIDATION_ERROR',
    );
    assert.deepEqual(store.images?.[0]?.catalogStorageProtection, marker);
    assert.equal(store.images?.[0]?.catalogProtectionIntentId, 'pending-private-intent');
  }
  const edited = okData<CollectionDoc>(
    await call(
      'update',
      { collection: 'images', id: 'protected-edit', values: { name: 'My clock photo' } },
      token,
    ),
  );
  assert.equal(edited.name, 'My clock photo');
  assert.deepEqual(store.images?.[0]?.catalogStorageProtection, marker);
  assert.equal(Object.hasOwn(edited, 'catalogStorageProtection'), false);
  assert.equal(Object.hasOwn(edited, 'catalogProtectionIntentId'), false);
});

test('health reports applied Blog settings without returning a repository or credentials', async () => {
  setup();
  const result = await handleAdminRequest(
    { action: 'health' },
    { ...config, articleDeliveryMode: 'server', enableArticleReleases: true },
  );
  const data = okData<{ articleDeliveryMode: string; articlePublishingEnabled: boolean }>(result);
  assert.equal(data.articleDeliveryMode, 'server');
  assert.equal(data.articlePublishingEnabled, true);
  assert(!JSON.stringify(data).includes(config.jwtSecret));
  assert(!JSON.stringify(data).includes('articleRepository'));
});

test('acquisition enforces live admin role for read & import, rejects fake sources and generic collection access', async () => {
  const store = setup({ users: [], searchInsights: [{ _id: 'supplychainsai-web-v1', days: [] }] });
  const token = await adminToken();
  const end = '2026-12-18';
  const data = { operation: 'read', length: 7 };
  const batch = {
    operation: 'import',
    property: 'https://supplychainsai.com/',
    type: 'web',
    days: [{ date: end, impressions: 1, position: 3, clicks: 0 }],
  };
  let reads = 0;
  const options: AdminConfig = {
    ...config,
    acquisition: {
      read: async () => {
        reads++;
        return [];
      },
      save: async () => {
        throw Error('invalid request reached storage');
      },
      records: async () => ({ oem: [], products: null }),
    },
  };
  const run = (data: unknown) =>
    handleAdminRequest({ action: 'acquisition', data, token }, options);
  expectErr(await handleAdminRequest({ action: 'acquisition', data }, options), 'UNAUTHORIZED');
  assert.equal((await run(data)).ok, true);
  expectErr(await run({ ...batch, source: 'api' }), 'BAD_REQUEST');
  expectErr(await run({ ...batch, property: 'https://other.example/' }), 'BAD_REQUEST');
  expectErr(await run({ ...batch, days: [{ ...batch.days[0], pairs: [] }] }), 'BAD_REQUEST');
  expectErr(
    await call('get', { collection: 'searchInsights', id: 'supplychainsai-web-v1' }, token),
    'FORBIDDEN',
  );
  const user = store.users?.[0];
  assert.ok(user);
  user.role = 'contributor';
  for (const cmd of [data, batch]) expectErr(await run(cmd), 'FORBIDDEN');
  user.status = 'suspended';
  expectErr(await run(data), 'UNAUTHORIZED');
  assert.equal(reads, 1);
});
