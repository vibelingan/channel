/**
 * File-backed implementation of `DbAdapter` for local development.
 *
 * Persists every collection to a single JSON file so edits made through the
 * admin UI survive restarts — a lightweight stand-in for the remote CloudBase
 * database. One process owns each database file; in-process reads/writes are
 * serialized and persisted by same-directory atomic rename.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { setImmediate as yieldToIo } from 'node:timers/promises';
import {
  type ImageUploadCommand,
  ImageUploadCommandSchema,
  runImageUpload,
} from '@vibelingan-channel/db';
import {
  type SourceMediaImportCommand,
  SourceMediaImportCommandSchema,
  runSourceMediaImport,
} from '@vibelingan-channel/db';
import {
  type ImageDeletionCommand,
  ImageDeletionCommandSchema,
  runImageDeletion,
} from '@vibelingan-channel/db';
import {
  ALIBABA_SYNC_LEASE_COLLECTION,
  type AdapterListQuery,
  type AlibabaLeaseGrant,
  type AlibabaLeaseGuard,
  type AlibabaSyncRunClaimResult,
  type CatalogProductSaveInput,
  type CatalogProductSaveResult,
  type CatalogSourceObservationUpsertResult,
  type DbAdapter,
  type ImageMutationAcquireResult,
  type ImageMutationReleaseResult,
  holdsAlibabaLease,
  nextCounterValue,
  planCatalogProductSave,
  transitionAlibabaLeaseAcquire,
  transitionAlibabaLeaseRelease,
  transitionAlibabaLeaseRenew,
  transitionImageMutationAcquire,
  transitionImageMutationRelease,
} from '@vibelingan-channel/db';
import {
  type AcquisitionStore,
  checkImport,
  mergeDays,
  readDays,
  collection as searchCollection,
  snapshotId,
} from '@vibelingan-channel/db/acquisition';
import {
  ALIBABA_PRODUCT_LINK_LIMIT,
  type AlibabaProductMutationInput,
  catalogSuggestionChanged,
  listSearchFields,
  parseCatalogExpectedSuggestion,
  planCatalogSuggestionSave,
  planProductSubcategorySave,
  runAlibabaProductMutation,
} from '@vibelingan-channel/db/adapter';
import { firstApprovalImageHold } from '@vibelingan-channel/db/catalog-approval-image-hold';
import {
  CatalogApprovalManifestSchema,
  commitCatalogApproval,
} from '@vibelingan-channel/db/catalog-detail-commit';
import {
  type ApprovalPersistenceCommand,
  captureApprovalPersistenceCommand,
  captureProductOperationSave,
  prepareProductOperationSave,
  productOperationSaveReceipt,
  runStagedApproval,
} from '@vibelingan-channel/db/catalog-detail-staging';
import {
  approvedVariantTarget,
  canonicalApprovedVariant,
} from '@vibelingan-channel/db/catalog-detail-storage';
import {
  CatalogImageReferenceIncrementSchema,
  type CatalogImageReferenceReadCommand,
  CatalogImageReferenceReadSchema,
  type CatalogImageReferenceStore,
  runCatalogImageReferenceIncrement,
  runCatalogImageReferenceRead,
} from '@vibelingan-channel/db/catalog-image-reference-store';
import {
  assertOrdinaryImageReferenceRemoval,
  assertOrdinaryImageReferenceWrite,
} from '@vibelingan-channel/db/catalog-image-reference-write';
import {
  type CatalogPreparationAuthority,
  type CatalogPreparationJobCommand,
  runCatalogPreparationJob,
} from '@vibelingan-channel/db/catalog-preparation-jobs';
import {
  projectProductListResult,
  usesProductListView,
} from '@vibelingan-channel/db/catalog-product-list-view';
import { assertCatalogProductVersions } from '@vibelingan-channel/db/catalog-product-state';
import {
  hashQuoteValue,
  planCatalogQuote,
  quoteFingerprint,
} from '@vibelingan-channel/db/catalog-quote';
import {
  catalogReadinessSort,
  matchesCatalogReadiness,
} from '@vibelingan-channel/db/catalog-readiness-query';
import {
  type CatalogRowMutation,
  type CatalogRowMutationResult,
  isCatalogRowCollection,
  runCatalogRowMutation,
} from '@vibelingan-channel/db/catalog-row-mutation';
import {
  catalogSeoControlId,
  planCatalogSeoWriteFromControl,
} from '@vibelingan-channel/db/catalog-seo-control';
import {
  type CatalogSeoRecordingConfig,
  CatalogSeoRecordingConfigSchema,
  catalogSeoRequestsForStore,
} from '@vibelingan-channel/db/catalog-seo-requests';
import { planSourceInvalidation } from '@vibelingan-channel/db/catalog-source-invalidation';
import { runCategoryCommand } from '@vibelingan-channel/db/category-transaction';
import type { NodeSdkDatabase } from '@vibelingan-channel/db/cloudbase';
import {
  type FinalizedSalesOemInput,
  type SalesCaptureScope,
  assertSalesInstallation,
  createInitialSourceDelivery,
  parseSalesCaptureScope,
  planSalesSubmission,
  registrationKey,
  saveFinalizedOemInCloud,
} from '@vibelingan-channel/db/sales-inquiry-submission';
import { categorySyncBaseline } from '@vibelingan-channel/shared';
import {
  type CollectionDoc,
  type ListResult,
  compareBySort,
  getCollection,
  matchesFilter,
  normalizeProductSlug,
  normalizeSkuCode,
} from '@vibelingan-channel/shared';
import { planCatalogDetailApproval } from '@vibelingan-channel/shared/catalog-detail-approval';
import type { InquiryResult } from '@vibelingan-channel/shared/catalog-inquiry';
import { CatalogQuoteSubmissionSchema } from '@vibelingan-channel/shared/catalog-quote';
import { createLocalArticleRepository } from './article-repository.ts';
import { processCatalogInquiry } from './catalog-inquiry-store.ts';

type Store = Record<string, CollectionDoc[]>;

const mutationQueues = new Map<string, Promise<void>>();
const ownedDatabaseFiles = new Set<string>();
let ownerCleanupRegistered = false;

function parseStore(raw: string): Store {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Local database root must be an object of collection arrays.');
  }
  for (const [collection, rows] of Object.entries(parsed)) {
    if (
      !Array.isArray(rows) ||
      rows.some((row) => typeof row !== 'object' || row === null || Array.isArray(row))
    ) {
      throw new Error(`Local database collection ${collection} must be an array of objects.`);
    }
  }
  return parsed as Store;
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(
      error instanceof Error &&
      'code' in error &&
      (error as NodeJS.ErrnoException).code === 'ESRCH'
    );
  }
}

function ownerFileFor(file: string): string {
  return `${file}.owner`;
}

function parseStoreOwner(raw: string): { pid: number } {
  const parsed: unknown = JSON.parse(raw);
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    Array.isArray(parsed) ||
    !('pid' in parsed) ||
    typeof parsed.pid !== 'number' ||
    !Number.isSafeInteger(parsed.pid) ||
    parsed.pid <= 0
  ) {
    throw new Error('Local database owner file is invalid.');
  }
  return { pid: parsed.pid };
}

function isErrnoCode(error: unknown, code: string): boolean {
  return (
    error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === code
  );
}

/** Read a small marker file, mapping ENOENT to null. */
function readMarkerFile(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return null;
    throw error;
  }
}

function registerOwnerCleanup(): void {
  if (ownerCleanupRegistered) return;
  ownerCleanupRegistered = true;
  process.once('exit', () => {
    for (const file of ownedDatabaseFiles) {
      const ownerFile = ownerFileFor(file);
      try {
        const owner = JSON.parse(readFileSync(ownerFile, 'utf8')) as { pid?: unknown };
        if (owner.pid === process.pid) rmSync(ownerFile, { force: true });
      } catch {
        // A malformed/replaced owner file is not ours to remove.
      }
    }
  });
}

export class JsonFileAdapter implements DbAdapter {
  readonly acquisition: AcquisitionStore = {
    read: () => this.withMutationLock(() => readDays(this.docs(searchCollection)[0] ?? null)),
    records: (_start, products) =>
      this.withMutationLock(() => ({
        oem: this.docs('oemProjects'),
        products: products ? this.docs('catalogQuoteRequests') : null,
      })),
    save: (input, actor, today) =>
      this.withMutationLock(() => {
        checkImport(this.docs('users').find((user) => user._id === actor) ?? null);
        const previous = this.docs(searchCollection);
        const before = readDays(previous[0] ?? null);
        const { days, changed } = mergeDays(before, input, 'manual', today);
        if (changed || before.length !== days.length) {
          this.store[searchCollection] = [{ _id: snapshotId, days }];
          try {
            this.persist();
          } catch (error) {
            this.store[searchCollection] = previous;
            throw error;
          }
        }
        return changed;
      }),
  };

  readonly articleRepository = createLocalArticleRepository((operation) =>
    this.withMutationLock(async () => {
      const copy = structuredClone(this.store);
      const result = await operation(copy);
      if (result.changed) {
        const previous = this.store;
        this.store = copy;
        try {
          this.persist();
        } catch (error) {
          this.store = previous;
          throw error;
        }
      }
      return result.value;
    }),
  );

  async readCatalogImageReference(input: CatalogImageReferenceReadCommand) {
    const command = CatalogImageReferenceReadSchema.parse(input);
    return this.imageReferenceTransaction((tx) => runCatalogImageReferenceRead(tx, command));
  }
  private imageReferenceTransaction<T>(
    run: (tx: CatalogImageReferenceStore) => Promise<T>,
  ): Promise<T> {
    return this.withMutationLock(async () => {
      const copy = structuredClone(this.store);
      let changed = false;
      const result = await run({
        get: async (collection, id) =>
          structuredClone(copy[collection]?.find((row) => row._id === id) ?? null),
        set: async (collection, row) => {
          const rows = copy[collection];
          const index = rows?.findIndex((existing) => existing._id === row._id) ?? -1;
          if (!rows || index < 0) throw Error('Reference image disappeared');
          rows[index] = structuredClone(row);
          changed = true;
        },
      });
      if (changed) {
        const previous = this.store;
        this.store = copy;
        try {
          this.persist();
        } catch (error) {
          this.store = previous;
          throw error;
        }
      }
      return result;
    });
  }
  async manageCatalogPreparationJob(
    authority: CatalogPreparationAuthority,
    command: CatalogPreparationJobCommand,
    now?: number,
  ) {
    return this.withMutationLock(async () => {
      const copy = structuredClone(this.store);
      let changed = false;
      const result = await runCatalogPreparationJob(
        {
          get: async (collection, id) =>
            structuredClone(copy[collection]?.find((row) => row._id === id) ?? null),
          remove: async (collection, id) => {
            const rows = copy[collection] ?? [];
            const index = rows.findIndex((row) => row._id === id);
            if (index < 0) throw Error('Database document removal was not confirmed');
            rows.splice(index, 1);
            changed = true;
          },
          set: async (collection, row) => {
            copy[collection] ??= [];
            const rows = copy[collection];
            const index = rows.findIndex((existing) => existing._id === row._id);
            if (index < 0) rows.push(structuredClone(row));
            else rows[index] = structuredClone(row);
            changed = true;
          },
        },
        authority,
        command,
        now,
      );
      if (changed) {
        const previous = this.store;
        this.store = copy;
        try {
          this.persist();
        } catch (error) {
          this.store = previous;
          throw error;
        }
      }
      return result;
    });
  }

  async manageSourceMediaImport(command: SourceMediaImportCommand) {
    const input = SourceMediaImportCommandSchema.parse(command);
    return this.withMutationLock(async () => {
      const copy = structuredClone(this.store);
      let changed = false;
      const result = await runSourceMediaImport(
        {
          get: async (collection, id) =>
            structuredClone(copy[collection]?.find((row) => row._id === id) ?? null),
          set: async (collection, row) => {
            copy[collection] ??= [];
            const rows = copy[collection];
            const index = rows.findIndex((existing) => existing._id === row._id);
            if (index < 0) rows.push(structuredClone(row));
            else rows[index] = structuredClone(row);
            changed = true;
          },
          remove: async (collection, id) => {
            const rows = copy[collection];
            const index = rows?.findIndex((row) => row._id === id) ?? -1;
            if (!rows || index < 0) throw new Error('Pending source image disappeared');
            rows.splice(index, 1);
            changed = true;
          },
        },
        input,
      );
      if (changed) {
        const previous = this.store;
        this.store = copy;
        try {
          this.persist();
        } catch (error) {
          this.store = previous;
          throw error;
        }
      }
      return result;
    });
  }

  /** Isolated UI-02 fixture preparation only; absent from DbAdapter and cloud/HTTP actions. */
  async prepareLocalDetailClone(
    input: {
      productId: string;
      owner: string;
      revision: string;
    } & ({ action: 'begin' } | { action: 'seal'; expectedGeneration: number }),
  ): Promise<void> {
    return this.withMutationLock(() => {
      const product = this.docs('products').find((row) => row._id === input.productId);
      if (
        !product ||
        product.localDetailClone !== true ||
        !input.owner.startsWith('ui02:') ||
        product.detailSourceOwner !== input.owner
      )
        throw new Error('Not an owned UI-02 local clone');
      assertCatalogProductVersions(product);
      let next: CollectionDoc;
      if (input.action === 'begin') {
        CatalogApprovalManifestSchema.parse({ revision: input.revision, variantIds: [] });
        next = {
          ...product,
          detailSourceReady: false,
          localDetailPreparationRevision: input.revision,
          localDetailPreparationState: 'writing',
        };
      } else {
        if (
          product.localDetailPreparationRevision !== input.revision ||
          product.detailSourceRevision !== input.revision ||
          !Number.isSafeInteger(input.expectedGeneration) ||
          input.expectedGeneration !== (product.catalogContentGeneration ?? 0)
        )
          throw new Error('Local preparation inputs changed');
        const manifest = CatalogApprovalManifestSchema.parse(product.detailSourceManifest);
        const rows = this.docs('productVariants').filter(
          (row) =>
            row.productId === product._id &&
            row.detailSourceOwner === input.owner &&
            row.detailSourceMissing === false &&
            row.archived !== true,
        );
        const ids = new Set(manifest.variantIds);
        if (
          manifest.revision !== input.revision ||
          rows.length !== ids.size ||
          rows.some((row) => !ids.has(row._id) || row.detailSourceRevision !== input.revision)
        )
          throw new Error('Incomplete local source manifest');
        next = {
          ...product,
          detailSourceReady: true,
          detailSourceContentGeneration: input.expectedGeneration,
          localDetailPreparationState: 'complete',
        };
        planCatalogDetailApproval({ product: next, variants: rows, revision: 'local-validation' });
      }
      const previous = this.store;
      this.store = {
        ...this.store,
        products: this.docs('products').map((row) => (row._id === product._id ? next : row)),
      };
      try {
        this.persist();
      } catch (error) {
        this.store = previous;
        throw error;
      }
    });
  }
  async mutateAlibabaProduct(input: AlibabaProductMutationInput) {
    return this.withMutationLock(async () => {
      const copy = structuredClone(this.store);
      const links = (copy.alibabaProductLinks ?? [])
        .filter((row) => row.productId === input.productId)
        .slice(0, ALIBABA_PRODUCT_LINK_LIMIT + 1);
      let changed = false;
      const result = await runAlibabaProductMutation(
        {
          get: async (collection, id) =>
            structuredClone(copy[collection]?.find((row) => row._id === id) ?? null),
          set: async (collection, row) => {
            copy[collection] ??= [];
            const rows = copy[collection];
            const index = rows.findIndex((existing) => existing._id === row._id);
            if (index < 0) rows.push(structuredClone(row));
            else rows[index] = structuredClone(row);
            changed = true;
          },
          remove: async (collection, id) => {
            const rows = copy[collection];
            const index = rows?.findIndex((row) => row._id === id) ?? -1;
            if (!rows || index < 0) throw new Error('Alibaba link disappeared');
            rows.splice(index, 1);
            changed = true;
          },
        },
        links,
        input,
      );
      if (result.ok && changed) {
        const previous = this.store;
        this.store = copy;
        try {
          this.persist();
        } catch (error) {
          this.store = previous;
          throw error;
        }
      }
      return result;
    });
  }
  async persistCatalogDetailApproval(actorId: string, input: ApprovalPersistenceCommand) {
    const captured = captureApprovalPersistenceCommand(input);
    if (!captured.ok) return captured;
    return this.withMutationLock(async () => {
      const copy = structuredClone(this.store);
      let changed = false;
      const result = await runStagedApproval(
        {
          get: async (collection, id) =>
            structuredClone(copy[collection]?.find((row) => row._id === id) ?? null),
          set: async (collection, row) => {
            changed = true;
            copy[collection] ??= [];
            const rows = copy[collection];
            const index = rows.findIndex((existing) => existing._id === row._id);
            if (index < 0) rows.push(structuredClone(row));
            else rows[index] = structuredClone(row);
          },
          patch: async (collection, id, fields) => {
            const row = copy[collection]?.find((item) => item._id === id);
            if (!row) throw new Error('Approval mutex row disappeared');
            changed = true;
            Object.assign(row, structuredClone(fields));
          },
        },
        actorId,
        captured.command,
      );
      if (result.ok && changed) {
        const previous = this.store;
        this.store = copy;
        try {
          this.persist();
        } catch (error) {
          this.store = previous;
          throw error;
        }
      }
      return result;
    });
  }
  async manageCatalogCategory(actorId: string, input: unknown) {
    return this.withMutationLock(async () => {
      const copy = structuredClone(this.store);
      const result = await runCategoryCommand(
        {
          get: async (collection, id) =>
            structuredClone(copy[collection]?.find((row) => row._id === id) ?? null),
          set: async (collection, row) => {
            copy[collection] ??= [];
            const rows = copy[collection];
            const index = rows.findIndex((existing) => existing._id === row._id);
            if (index < 0) rows.push(structuredClone(row));
            else rows[index] = structuredClone(row);
          },
        },
        actorId,
        input,
        new Date().toISOString(),
      );
      if (result.status === 'applied' || result.status === 'configured') {
        const previous = this.store;
        this.store = copy;
        try {
          this.persist();
        } catch (error) {
          this.store = previous;
          throw error;
        }
      }
      return result;
    });
  }
  async approveCatalogDetail(actorId: string, input: unknown) {
    return this.withMutationLock(async () => {
      const copy = structuredClone(this.store);
      const result = await commitCatalogApproval(
        {
          get: async (collection, id) =>
            structuredClone(copy[collection]?.find((row) => row._id === id) ?? null),
          set: async (collection, row) => {
            const rows = copy[collection];
            const index = rows?.findIndex((existing) => existing._id === row._id) ?? -1;
            if (!rows || index < 0) throw new Error('Approval target disappeared');
            rows[index] = structuredClone(row);
          },
        },
        actorId,
        input,
      );
      if (result.ok && !result.replayed) {
        this.store = copy;
        this.persist();
      }
      return result;
    });
  }
  private readonly file: string;
  private store: Store;
  private readonly catalogSeo: CatalogSeoRecordingConfig | undefined;

  constructor(
    file: string,
    private readonly enablePublicInquiries = false,
    catalogSeo?: CatalogSeoRecordingConfig,
  ) {
    this.catalogSeo =
      catalogSeo === undefined
        ? undefined
        : Object.freeze(CatalogSeoRecordingConfigSchema.parse(catalogSeo));
    this.file = resolve(file);
    this.claimProcessOwnership();
    this.store = this.load();
  }

  private claimProcessOwnership(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const ownerFile = ownerFileFor(this.file);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        writeFileSync(ownerFile, JSON.stringify({ pid: process.pid }), {
          encoding: 'utf8',
          flag: 'wx',
        });
        ownedDatabaseFiles.add(this.file);
        registerOwnerCleanup();
        return;
      } catch (error) {
        if (!isErrnoCode(error, 'EEXIST')) throw error;
      }
      const raw = readMarkerFile(ownerFile);
      if (raw === null) continue;
      let ownerPid: number | null;
      try {
        ownerPid = parseStoreOwner(raw).pid;
      } catch {
        // A malformed owner file (torn write from a crashed claimant) is
        // stale; it is only ever removed through the verified takeover below.
        ownerPid = null;
      }
      if (ownerPid === process.pid) {
        ownedDatabaseFiles.add(this.file);
        registerOwnerCleanup();
        return;
      }
      if (ownerPid !== null && processIsAlive(ownerPid)) {
        throw new Error(`Local database is already owned by process ${ownerPid}.`);
      }
      this.removeStaleOwner(ownerFile, raw);
    }
    throw new Error('Could not claim local database process ownership.');
  }

  /**
   * Remove a stale (dead-pid or malformed) owner file without the blind-delete
   * race: two concurrent claimants may both observe the same dead owner, and an
   * unconditional delete lets the loser remove the winner's freshly written
   * claim, leaving BOTH processes convinced they own the store. Deletion
   * therefore happens only while holding an exclusively created (`wx`)
   * takeover mutex, and only after re-verifying the owner file still holds the
   * exact stale content originally observed.
   */
  private removeStaleOwner(ownerFile: string, observedRaw: string): void {
    const takeoverFile = `${ownerFile}.takeover`;
    try {
      writeFileSync(takeoverFile, JSON.stringify({ pid: process.pid }), {
        encoding: 'utf8',
        flag: 'wx',
      });
    } catch (error) {
      if (!isErrnoCode(error, 'EEXIST')) throw error;
      // Another process is mid-takeover. If it crashed there, clear its stale
      // mutex; the owner file itself stays protected by wx + re-verify.
      const takeoverRaw = readMarkerFile(takeoverFile);
      let takeoverPid: number | null = null;
      if (takeoverRaw !== null) {
        try {
          takeoverPid = parseStoreOwner(takeoverRaw).pid;
        } catch {
          takeoverPid = null;
        }
      }
      if (takeoverPid === null || !processIsAlive(takeoverPid)) {
        rmSync(takeoverFile, { force: true });
      }
      return;
    }
    try {
      if (readMarkerFile(ownerFile) === observedRaw) rmSync(ownerFile, { force: true });
    } finally {
      rmSync(takeoverFile, { force: true });
    }
  }

  private load(): Store {
    try {
      return parseStore(readFileSync(this.file, 'utf8'));
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        (error as NodeJS.ErrnoException).code === 'ENOENT'
      ) {
        return {};
      }
      throw error;
    }
  }

  private persist(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const temporaryFile = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
    const previous = this.catalogSeo ? this.load() : undefined;
    try {
      if (this.catalogSeo && previous) {
        const requests = catalogSeoRequestsForStore(
          previous,
          this.store,
          this.catalogSeo,
          new Date().toISOString(),
        );
        if (requests.length) {
          const previousProducts = new Map((previous.products ?? []).map((row) => [row._id, row]));
          const nextProducts = new Map((this.store.products ?? []).map((row) => [row._id, row]));
          const changes = requests.flatMap((request) =>
            request.kind === 'product'
              ? [
                  {
                    collection: 'products',
                    before: previousProducts.get(request.productId) ?? null,
                    after: nextProducts.get(request.productId) ?? null,
                  },
                ]
              : [],
          );
          const controlId = catalogSeoControlId(this.catalogSeo.siteOrigin);
          const permit = planCatalogSeoWriteFromControl(
            (previous.catalogSeoControl ?? []).find((row) => row._id === controlId) ?? null,
            this.catalogSeo,
            changes,
            requests,
            new Date().toISOString(),
          );
          if (permit) {
            const controls = new Map(
              (this.store.catalogSeoControl ?? []).map((row) => [row._id, row]),
            );
            controls.set(permit.control._id, permit.control);
            const pages = new Map((this.store.catalogSeoPages ?? []).map((row) => [row._id, row]));
            for (const page of permit.pages) pages.set(page._id, page);
            this.store = {
              ...this.store,
              catalogSeoControl: [...controls.values()],
              catalogSeoPages: [...pages.values()],
            };
          }
          const existing = new Map(
            (this.store.catalogSeoRequests ?? []).map((row) => [row._id, row]),
          );
          for (const request of requests) existing.set(request._id, request);
          this.store = { ...this.store, catalogSeoRequests: [...existing.values()] };
        }
      }
      writeFileSync(temporaryFile, JSON.stringify(this.store, null, 2), 'utf8');
      renameSync(temporaryFile, this.file);
    } catch (error) {
      if (previous) this.store = previous;
      throw error;
    } finally {
      rmSync(temporaryFile, { force: true });
    }
  }

  private docs(collection: string): CollectionDoc[] {
    if (!this.store[collection]) this.store[collection] = [];
    return this.store[collection];
  }

  private async withMutationLock<T>(operation: () => Promise<T> | T): Promise<T> {
    const previous = mutationQueues.get(this.file) ?? Promise.resolve();
    let release: (() => void) | undefined;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    mutationQueues.set(this.file, tail);
    await previous;
    try {
      // Whole-file transactions do synchronous IO. A promise-only queue can
      // starve socket delivery and timers across many publication stages.
      // Yield while owning the FIFO slot and its fresh snapshot;
      // each transaction and its atomic rename still run under the same lock.
      this.store = this.load();
      await yieldToIo();
      return await operation();
    } finally {
      release?.();
      if (mutationQueues.get(this.file) === tail) mutationQueues.delete(this.file);
    }
  }

  async findUnfinishedApprovalUsingImage(
    imageId: string,
    startedAfter: string,
  ): Promise<string | null> {
    return this.withMutationLock(() =>
      firstApprovalImageHold(this.docs('catalogDetailApprovals'), imageId, startedAfter),
    );
  }

  readCatalogSeoPageRows(ids: readonly string[]): CollectionDoc[] {
    const wanted = new Set(ids);
    return structuredClone(
      (this.load().catalogSeoPages ?? []).filter((row) => wanted.has(row._id)),
    );
  }

  async list(query: AdapterListQuery): Promise<ListResult<CollectionDoc>> {
    const summary = usesProductListView(query);
    return this.withMutationLock(() => {
      const def = getCollection(query.collection);
      let docs = [...this.docs(query.collection)];

      if (query.hidePreparing) docs = docs.filter((doc) => doc.alibabaPhotosPending !== true);
      if (query.catalogReadiness) {
        if (query.collection !== 'products')
          throw Error('Readiness scope is only available for products');
        const scope = query.catalogReadiness;
        docs = docs.filter((doc) => matchesCatalogReadiness(doc, scope));
      }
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
              {
                field: 'subcategoryIds',
                op: 'matchesProductSubcategories',
                value: subcategoryScope,
              },
            ],
          }),
        );
      }

      if (query.search && def) {
        const needle = query.search.toLowerCase();
        const searchFields = listSearchFields(query, def);
        docs = docs.filter((doc) =>
          searchFields.some((field) =>
            String(doc[field] ?? '')
              .toLowerCase()
              .includes(needle),
          ),
        );
      }

      if (query.filter && query.filter.clauses.length > 0) {
        const filter = query.filter;
        docs = docs.filter((doc) => matchesFilter(doc, filter));
      }

      const sort = query.catalogReadiness ? catalogReadinessSort(query.sort) : query.sort;
      if (sort && sort.length > 0) {
        docs.sort((a, b) => compareBySort(a, b, sort));
      } else {
        docs.sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')));
      }

      const total = docs.length;
      const start = (query.page - 1) * query.pageSize;
      const items = docs.slice(start, start + query.pageSize);
      const result = { items, total, page: query.page, pageSize: query.pageSize };
      return summary ? projectProductListResult(result) : result;
    });
  }

  async get(collection: string, id: string): Promise<CollectionDoc | null> {
    return this.withMutationLock(() => this.docs(collection).find((d) => d._id === id) ?? null);
  }

  /** The same snapshot policy as CloudBase, inside the local catalog write lock. */
  async submitCatalogQuote(
    input: unknown,
    capture?: SalesCaptureScope,
  ): Promise<{ ok: true; requestId: string } | { ok: false; code: string }> {
    const parsed = CatalogQuoteSubmissionSchema.safeParse(input);
    if (!parsed.success) return { ok: false, code: 'validation' };
    const configured = capture === undefined ? undefined : parseSalesCaptureScope(capture);
    return this.withMutationLock(async () => {
      const keyHash = hashQuoteValue(parsed.data.idempotencyKey);
      const previous = this.docs('catalogQuoteRequests').find((row) => row.keyHash === keyHash);
      if (previous)
        return previous.fingerprint === quoteFingerprint(parsed.data)
          ? { ok: true, requestId: previous._id }
          : { ok: false, code: 'idempotency-conflict' };
      const product = this.docs('products').find((row) => row._id === parsed.data.target.productId);
      if (!this.enablePublicInquiries && product?.localDetailClone !== true)
        return { ok: false, code: 'unavailable' };
      const target = parsed.data.target.variantId
        ? approvedVariantTarget(product, parsed.data.target.variantId)
        : null;
      const variant = target
        ? canonicalApprovedVariant(
            target,
            this.docs(target.collection).find((row) => row._id === target.id),
          )
        : null;
      const planned = planCatalogQuote(parsed.data, product, variant, {
        notification: 'disabled-local',
        now: new Date().toISOString(),
      });
      if (!planned.ok) return planned;
      let record: CollectionDoc = planned.record;
      let registration: Awaited<ReturnType<typeof planSalesSubmission>>['registration'] | undefined;
      const at = Math.floor(Date.parse(String(record.createdAt)) / 1000);
      const activeCapture = configured && at >= configured.cutover_at ? configured : undefined;
      if (activeCapture) {
        assertSalesInstallation(
          this.docs('channelSalesInstallations').find(
            (row) => row._id === activeCapture.source_installation_id,
          )?.record,
          activeCapture,
        );
        const plan = await planSalesSubmission(activeCapture, 'product', record, null, at);
        record = plan.project;
        registration = plan.registration;
        if (
          this.docs('channelSalesSourceRegistrations').some(
            (row) => row._id === registrationKey(plan.registration),
          )
        )
          throw new Error('Source registration conflict');
        if (
          this.docs('channelSalesSourceDeliveries').some(
            (row) => row._id === registrationKey(plan.registration),
          )
        )
          throw new Error('Source delivery conflict');
      }
      this.docs('catalogQuoteRequests').push(record);
      if (registration)
        this.docs('channelSalesSourceRegistrations').push({
          _id: registrationKey(registration),
          record: registration,
        });
      if (registration)
        this.docs('channelSalesSourceDeliveries').push({
          _id: registrationKey(registration),
          record: createInitialSourceDelivery(registration),
        });
      this.persist();
      return { ok: true, requestId: planned.record._id };
    });
  }

  async saveFinalizedSalesOemSubmission(
    input: FinalizedSalesOemInput,
    scope: SalesCaptureScope,
  ): Promise<CollectionDoc> {
    return this.withMutationLock(async () => {
      const copy = structuredClone(this.store);
      const db: NodeSdkDatabase = {
        command: { set: (value) => value },
        runTransaction: async (operation) =>
          operation({
            collection: (collection) => ({
              doc: (id) => ({
                get: async () => ({
                  data: copy[collection]?.find((row) => row._id === id) ?? null,
                }),
                set: async (data) => {
                  copy[collection] ??= [];
                  const rows = copy[collection];
                  const index = rows.findIndex((row) => row._id === id);
                  const row = { ...data, _id: id };
                  if (index < 0) rows.push(row);
                  else rows[index] = row;
                  return { updated: 1 };
                },
                update: async () => {
                  throw new Error('Unsupported local sales transaction update');
                },
                remove: async () => {
                  throw new Error('Unsupported local sales transaction remove');
                },
              }),
            }),
          }),
      };
      const project = await saveFinalizedOemInCloud(db, input, scope);
      this.store = copy;
      this.persist();
      return project;
    });
  }

  async manageCatalogInquiry(actorId: string, input: unknown): Promise<InquiryResult> {
    return this.withMutationLock(() => {
      const outcome = processCatalogInquiry(this.store, actorId, input);
      if (outcome.changed) {
        const rows = this.docs('catalogQuoteRequests');
        const index = rows.findIndex((row) => row._id === outcome.changed?._id);
        if (index < 0) throw new Error('Inquiry disappeared within transaction');
        rows[index] = outcome.changed;
        this.persist();
      }
      return outcome.result;
    });
  }

  async findByField(
    collection: string,
    field: string,
    value: unknown,
  ): Promise<CollectionDoc | null> {
    return this.withMutationLock(
      () => this.docs(collection).find((d) => d[field] === value) ?? null,
    );
  }

  private catalogRowMutation(command: CatalogRowMutation, now: string) {
    return runCatalogRowMutation(
      {
        get: async (collection, id) => this.docs(collection).find((row) => row._id === id) ?? null,
        set: async (collection, row) => {
          const docs = this.docs(collection);
          const index = docs.findIndex((doc) => doc._id === row._id);
          if (index < 0) docs.push(row);
          else docs[index] = row;
        },
        remove: async (collection, id) => {
          const docs = this.docs(collection);
          const index = docs.findIndex((doc) => doc._id === id);
          if (index < 0) throw new Error('Catalog row disappeared during its mutation');
          docs.splice(index, 1);
        },
      },
      command,
      now,
    );
  }
  private writtenCatalogRow(result: CatalogRowMutationResult): CollectionDoc {
    if (result.status !== 'written') throw new Error('Catalog row was not written');
    this.persist();
    return result.doc;
  }

  async create(collection: string, data: Record<string, unknown>): Promise<CollectionDoc> {
    const input = collection === 'images' ? structuredClone(data) : data;
    if (collection === 'images') assertOrdinaryImageReferenceWrite(null, input);
    if (isCatalogRowCollection(collection))
      return this.withMutationLock(async () => {
        const id = input._id === undefined ? randomUUID() : input._id;
        if (typeof id !== 'string') throw new Error('Catalog row identity must be a string');
        return this.writtenCatalogRow(
          await this.catalogRowMutation(
            { action: 'create', collection, id, data: input },
            new Date().toISOString(),
          ),
        );
      });
    return this.withMutationLock(() => {
      const now = new Date().toISOString();
      const doc: CollectionDoc = { _id: randomUUID(), ...input, createdAt: now, updatedAt: now };
      this.docs(collection).push(doc);
      this.persist();
      return doc;
    });
  }

  async update(
    collection: string,
    id: string,
    data: Record<string, unknown>,
  ): Promise<CollectionDoc | null> {
    const input = collection === 'images' ? structuredClone(data) : data;
    if (isCatalogRowCollection(collection))
      return this.withMutationLock(async () => {
        const result = await this.catalogRowMutation(
          { action: 'update', collection, id, data: input },
          new Date().toISOString(),
        );
        return result.status === 'missing' ? null : this.writtenCatalogRow(result);
      });
    return this.withMutationLock(() => {
      const docs = this.docs(collection);
      const index = docs.findIndex((d) => d._id === id);
      if (index === -1) return null;
      const existing = docs[index] as CollectionDoc;
      if (collection === 'images') assertOrdinaryImageReferenceWrite(existing, input);
      const updated: CollectionDoc = { ...existing, ...input, updatedAt: new Date().toISOString() };
      if (collection === 'images') updated._id = id;
      docs[index] = updated;
      this.persist();
      return updated;
    });
  }

  async remove(collection: string, id: string): Promise<boolean> {
    if (isCatalogRowCollection(collection))
      return this.withMutationLock(async () => {
        const result = await this.catalogRowMutation(
          { action: 'remove', collection, id },
          new Date().toISOString(),
        );
        if (result.status === 'missing') return false;
        this.persist();
        return result.status === 'removed';
      });
    return this.withMutationLock(() => {
      const docs = this.docs(collection);
      const index = docs.findIndex((d) => d._id === id);
      if (index === -1) return false;
      if (collection === 'images')
        assertOrdinaryImageReferenceRemoval(docs[index] as CollectionDoc);
      docs.splice(index, 1);
      this.persist();
      return true;
    });
  }

  async incrementField(
    collection: string,
    id: string,
    field: string,
    delta: number,
  ): Promise<number | null> {
    if (collection === 'images' && field === 'publishedRefCount') {
      const command = CatalogImageReferenceIncrementSchema.parse({ imageId: id, delta });
      return this.imageReferenceTransaction((tx) => runCatalogImageReferenceIncrement(tx, command));
    }
    if (collection === 'images') assertOrdinaryImageReferenceWrite(null, { [field]: delta });
    if (isCatalogRowCollection(collection))
      return this.withMutationLock(async () => {
        const result = await this.catalogRowMutation(
          { action: 'increment', collection, id, field, delta },
          new Date().toISOString(),
        );
        if (result.status === 'missing') return null;
        const doc = this.writtenCatalogRow(result);
        const value = doc[field];
        if (typeof value !== 'number') throw new Error('Catalog counter result was not numeric');
        return value;
      });
    return this.withMutationLock(() => {
      const docs = this.docs(collection);
      const index = docs.findIndex((d) => d._id === id);
      if (index === -1) return null;
      const existing = docs[index] as CollectionDoc;
      const next = nextCounterValue(existing[field], delta);
      docs[index] = { ...existing, [field]: next, updatedAt: new Date().toISOString() };
      this.persist();
      return next;
    });
  }

  async manageImageUpload(command: ImageUploadCommand) {
    const input = ImageUploadCommandSchema.parse(command);
    return this.withMutationLock(async () => {
      const copy = structuredClone(this.store);
      let changed = false;
      const result = await runImageUpload(
        {
          get: async (collection, id) =>
            structuredClone(copy[collection]?.find((row) => row._id === id) ?? null),
          set: async (collection, row) => {
            copy[collection] ??= [];
            const rows = copy[collection];
            const index = rows.findIndex((value) => value._id === row._id);
            if (index < 0) rows.push(structuredClone(row));
            else rows[index] = structuredClone(row);
            changed = true;
          },
          remove: async (collection, id) => {
            const rows = copy[collection] ?? [];
            const index = rows.findIndex((row) => row._id === id);
            if (index < 0) throw new Error('Image disappeared during deletion');
            rows.splice(index, 1);
            changed = true;
          },
        },
        input,
      );
      if (changed) {
        const previous = this.store;
        this.store = copy;
        try {
          this.persist();
        } catch (error) {
          this.store = previous;
          throw error;
        }
      }
      return result;
    });
  }

  async manageImageDeletion(command: ImageDeletionCommand) {
    const input = ImageDeletionCommandSchema.parse(command);
    return this.withMutationLock(async () => {
      const copy = structuredClone(this.store);
      let changed = false;
      const result = await runImageDeletion(
        {
          get: async (collection, id) =>
            structuredClone(copy[collection]?.find((row) => row._id === id) ?? null),
          set: async (collection, row) => {
            copy[collection] ??= [];
            const rows = copy[collection];
            const index = rows.findIndex((value) => value._id === row._id);
            if (index < 0) rows.push(structuredClone(row));
            else rows[index] = structuredClone(row);
            changed = true;
          },
          remove: async (collection, id) => {
            const rows = copy[collection] ?? [];
            const index = rows.findIndex((row) => row._id === id);
            if (index < 0) throw new Error('Image disappeared during deletion');
            rows.splice(index, 1);
            changed = true;
          },
        },
        input,
      );
      if (changed) {
        const previous = this.store;
        this.store = copy;
        try {
          this.persist();
        } catch (error) {
          this.store = previous;
          throw error;
        }
      }
      return result;
    });
  }

  async acquireImageMutation(
    imageId: string,
    owner: string,
    startedAt: string,
  ): Promise<ImageMutationAcquireResult> {
    return this.withMutationLock(() => {
      const docs = this.docs('images');
      const index = docs.findIndex((document) => document._id === imageId);
      if (index < 0) return 'missing';
      const existing = docs[index] as CollectionDoc;
      const transition = transitionImageMutationAcquire(existing, owner, startedAt);
      if (transition.result !== 'acquired') return transition.result;
      docs[index] = { ...existing, ...transition.patch };
      this.persist();
      return 'acquired';
    });
  }

  async releaseImageMutation(imageId: string, owner: string): Promise<ImageMutationReleaseResult> {
    return this.withMutationLock(() => {
      const docs = this.docs('images');
      const index = docs.findIndex((document) => document._id === imageId);
      if (index < 0) return 'missing';
      const existing = docs[index] as CollectionDoc;
      const transition = transitionImageMutationRelease(existing, owner);
      if (transition.result !== 'released') return transition.result;
      docs[index] = { ...existing, ...transition.patch };
      this.persist();
      return 'released';
    });
  }

  // Deterministic-id writes + Alibaba sync lease (ARCHITECTURE §9). Each
  // method is ONE withMutationLock critical section — the local analogue of
  // the CloudBase runTransaction envelope — sharing the same pure transition
  // functions, so all adapters run one state machine.

  async createDocWithId(
    collection: string,
    id: string,
    data: Record<string, unknown>,
  ): Promise<'created' | 'exists'> {
    const input = collection === 'images' ? structuredClone(data) : data;
    if (isCatalogRowCollection(collection))
      return this.withMutationLock(async () => {
        const result = await this.catalogRowMutation(
          { action: 'create-if-missing', collection, id, data: input },
          new Date().toISOString(),
        );
        if (result.status === 'exists') return 'exists';
        this.writtenCatalogRow(result);
        return 'created';
      });
    return this.withMutationLock(() => {
      const docs = this.docs(collection);
      if (docs.some((document) => document._id === id)) return 'exists';
      const { _id, ...payload } = input as Record<string, unknown> & { _id?: unknown };
      if (collection === 'images') assertOrdinaryImageReferenceWrite(null, payload);
      docs.push({ _id: id, ...payload } as CollectionDoc);
      this.persist();
      return 'created';
    });
  }

  async removeDocIfFieldEquals(
    collection: string,
    id: string,
    field: string,
    expectedValue: unknown,
  ): Promise<boolean> {
    if (isCatalogRowCollection(collection))
      return this.withMutationLock(async () => {
        const result = await this.catalogRowMutation(
          { action: 'remove', collection, id, expectedField: { field, value: expectedValue } },
          new Date().toISOString(),
        );
        if (result.status === 'missing') return false;
        this.persist();
        return result.status === 'removed';
      });
    return this.withMutationLock(() => {
      const docs = this.docs(collection);
      const index = docs.findIndex(
        (document) => document._id === id && document[field] === expectedValue,
      );
      if (index < 0) return false;
      if (collection === 'images')
        assertOrdinaryImageReferenceRemoval(docs[index] as CollectionDoc);
      docs.splice(index, 1);
      this.persist();
      return true;
    });
  }

  async saveCatalogProductWithIdentities(
    request: CatalogProductSaveInput,
  ): Promise<CatalogProductSaveResult> {
    const input = captureProductOperationSave(request);
    if (!input) return { result: 'stale' };
    return this.withMutationLock(async () => {
      const expectedSuggestion =
        input.expectedSuggestion === undefined
          ? undefined
          : parseCatalogExpectedSuggestion(input.expectedSuggestion);
      if (expectedSuggestion === null || (expectedSuggestion && input.mode !== 'update'))
        return catalogSuggestionChanged();
      const copy = structuredClone(this.store);
      copy.products ??= [];
      const products = copy.products;
      const productIndex = products.findIndex((document) => document._id === input.productId);
      const existing = productIndex >= 0 ? (products[productIndex] as CollectionDoc) : null;
      if (expectedSuggestion && !existing) return catalogSuggestionChanged();
      const operationTx = {
        get: async (collection: string, id: string) =>
          copy[collection]?.find((row) => row._id === id) ?? null,
        set: async (collection: string, row: CollectionDoc) => {
          copy[collection] ??= [];
          const index = copy[collection].findIndex((existing) => existing._id === row._id);
          if (index < 0) copy[collection].push(row);
          else copy[collection][index] = row;
        },
      };
      const operation = await prepareProductOperationSave(operationTx, existing, input);
      if (
        operation.result === 'stale' ||
        operation.result === 'invalid-product' ||
        operation.result === 'media-busy'
      )
        return operation;
      if (operation.result === 'replay' && existing)
        return { result: 'saved', doc: existing, previous: existing };
      const plan = planCatalogProductSave(existing, input, new Date().toISOString(), {
        cancelPendingPublication:
          operation.result === 'ready' && operation.record.operation.intent !== 'refresh-live',
        clearManualPricing: operation.result === 'ready',
      });
      if (plan.result !== 'ready') return plan;

      const family = expectedSuggestion
        ? expectedSuggestion.family
        : Object.hasOwn(input.data, 'productFamily')
          ? input.data.productFamily
          : existing?.productFamily;
      const registry = copy.catalogTaxonomies?.find((document) => document._id === family) ?? null;
      const actor =
        copy.users?.find((document) => document._id === input.expectedClassification?.actorId) ??
        null;
      const source = expectedSuggestion
        ? (copy.alibabaSourceProducts?.find(
            (document) => document._id === expectedSuggestion.source.primarySourceKey,
          ) ?? null)
        : null;
      const link = expectedSuggestion
        ? (copy.alibabaProductLinks?.find(
            (document) => document._id === expectedSuggestion.source.primarySourceKey,
          ) ?? null)
        : null;
      const mapping = expectedSuggestion
        ? (copy.sourceCategoryMappings?.find(
            (document) => document._id === expectedSuggestion.mapping.id,
          ) ?? null)
        : null;
      const suggestion = planCatalogSuggestionSave(
        existing,
        input,
        { source, link, mapping, registry },
        randomUUID(),
      );
      if (suggestion.result !== 'ready') return suggestion;
      const classification = planProductSubcategorySave(existing, input, registry, actor);
      if (classification.result !== 'ready') return classification;
      if (
        operation.result === 'unbound' &&
        plan.doc === existing &&
        !actor &&
        !classification.registryFence &&
        suggestion.fences.length === 0
      )
        return { result: 'saved', doc: existing, previous: existing };

      copy.catalogProductIdentities ??= [];
      const identityDocs = copy.catalogProductIdentities;
      for (const identity of plan.identities) {
        const existingIdentity = identityDocs.find((document) => document._id === identity.id);
        if (
          existingIdentity &&
          (existingIdentity.productId !== input.productId ||
            existingIdentity.kind !== identity.kind ||
            existingIdentity.normalizedValue !== identity.normalizedValue)
        ) {
          return {
            result: 'conflict',
            kind: identity.kind,
            normalizedValue: identity.normalizedValue,
          };
        }
      }
      for (const identity of plan.identities) {
        if (!identityDocs.some((document) => document._id === identity.id)) {
          identityDocs.push({
            _id: identity.id,
            kind: identity.kind,
            normalizedValue: identity.normalizedValue,
            productId: input.productId,
            createdAt: plan.doc.updatedAt,
            updatedAt: plan.doc.updatedAt,
          } as CollectionDoc);
        }
      }
      if (actor && input.expectedClassification) actor.classificationAuthFence = randomUUID();
      if (classification.registryFence) {
        copy.catalogTaxonomies ??= [];
        const taxonomies = copy.catalogTaxonomies;
        const registryIndex = taxonomies.findIndex(
          (document) => document._id === classification.registryFence?._id,
        );
        if (registryIndex < 0) taxonomies.push(classification.registryFence);
        else taxonomies[registryIndex] = classification.registryFence;
      }
      for (const { collection, doc } of suggestion.fences) {
        const documents = copy[collection];
        const index = documents?.findIndex((document) => document._id === doc._id) ?? -1;
        if (!documents || index < 0) throw new Error('Suggestion fence document disappeared');
        documents[index] = doc;
      }
      if (productIndex >= 0) products[productIndex] = plan.doc;
      else products.push(plan.doc);
      for (const identity of plan.staleIdentities) {
        const index = identityDocs.findIndex(
          (document) => document._id === identity.id && document.productId === input.productId,
        );
        if (index >= 0) identityDocs.splice(index, 1);
      }
      if (operation.result === 'ready')
        await operationTx.set(
          'catalogDetailApprovals',
          productOperationSaveReceipt(operation.record, plan.doc),
        );
      if (operation.result === 'ready' && operation.referenceProof)
        await operationTx.set('catalogDetailApprovals', operation.referenceProof);
      const previous = this.store;
      this.store = copy;
      try {
        this.persist();
      } catch (error) {
        this.store = previous;
        throw error;
      }
      return { result: 'saved', doc: plan.doc, previous: existing };
    });
  }

  async upsertDocWithId(
    collection: string,
    id: string,
    data: Record<string, unknown>,
    createOnly: Record<string, unknown> = {},
  ): Promise<CollectionDoc> {
    const input = collection === 'images' ? structuredClone(data) : data;
    const initial = collection === 'images' ? structuredClone(createOnly) : createOnly;
    if (isCatalogRowCollection(collection))
      return this.withMutationLock(async () =>
        this.writtenCatalogRow(
          await this.catalogRowMutation(
            { action: 'upsert', collection, id, data: input, createOnly: initial },
            new Date().toISOString(),
          ),
        ),
      );
    return this.withMutationLock(() => {
      const docs = this.docs(collection);
      const index = docs.findIndex((document) => document._id === id);
      const now = new Date().toISOString();
      const { _id, ...patch } = input as Record<string, unknown> & { _id?: unknown };
      if (index >= 0) {
        if (collection === 'images') assertOrdinaryImageReferenceWrite(docs[index] ?? null, patch);
        const next = { ...(docs[index] as CollectionDoc), ...patch, updatedAt: now };
        docs[index] = next;
        this.persist();
        return next;
      }
      const { _id: _createId, ...safeCreateOnly } = initial as Record<string, unknown> & {
        _id?: unknown;
      };
      const created = {
        _id: id,
        createdAt: now,
        updatedAt: now,
        ...safeCreateOnly,
        ...patch,
      } as CollectionDoc;
      if (collection === 'images')
        assertOrdinaryImageReferenceWrite(null, { ...safeCreateOnly, ...patch });
      docs.push(created);
      this.persist();
      return created;
    });
  }

  private sourceInvalidation(before: CollectionDoc | null, next: CollectionDoc, now: string) {
    return planSourceInvalidation(
      {
        get: async (collection, id) => this.docs(collection).find((row) => row._id === id) ?? null,
      },
      before,
      next,
      now,
    );
  }

  private writeInvalidatedProduct(product: CollectionDoc | null): void {
    if (!product) return;
    const products = this.docs('products');
    const index = products.findIndex((row) => row._id === product._id);
    if (index < 0) throw new Error('Bound product disappeared inside the mutation lock');
    products[index] = product;
  }

  async upsertCatalogSourceObservation(
    id: string,
    data: Record<string, unknown>,
    createOnly: Record<string, unknown>,
  ): Promise<CatalogSourceObservationUpsertResult> {
    return this.withMutationLock(async () => {
      const docs = this.docs('catalogSourceObservations');
      const index = docs.findIndex((document) => document._id === id);
      const existing = index >= 0 ? (docs[index] as CollectionDoc) : null;
      const now = new Date().toISOString();
      const {
        _id: _patchId,
        catalogBindingGeneration: _incomingFence,
        ...patch
      } = data as Record<string, unknown> & { _id?: unknown };
      if (
        existing &&
        Date.parse(String(existing.observedAt ?? '')) > Date.parse(String(patch.observedAt ?? ''))
      )
        return { result: 'stale', doc: existing };
      const {
        _id: _createId,
        catalogBindingGeneration: _createdFence,
        ...safeCreateOnly
      } = createOnly as Record<string, unknown> & {
        _id?: unknown;
      };
      const next = existing
        ? { ...existing, ...patch, updatedAt: now }
        : { ...safeCreateOnly, ...patch, _id: id, createdAt: now, updatedAt: now };
      const invalidated = await this.sourceInvalidation(existing, next, now);
      if (index >= 0) docs[index] = next;
      else docs.push(next);
      this.writeInvalidatedProduct(invalidated);
      this.persist();
      return { result: 'applied', doc: next };
    });
  }

  async acquireAlibabaSyncLease(
    connectionId: string,
    holder: string,
    now: string,
    ttlMs: number,
  ): Promise<AlibabaLeaseGrant> {
    return this.withMutationLock(() => {
      const docs = this.docs(ALIBABA_SYNC_LEASE_COLLECTION);
      const index = docs.findIndex((document) => document._id === connectionId);
      const existing = index >= 0 ? (docs[index] as CollectionDoc) : null;
      const transition = transitionAlibabaLeaseAcquire(existing, holder, now, ttlMs);
      if (transition.result !== 'granted') return { result: transition.result };
      const next = { _id: connectionId, ...transition.doc, updatedAt: now } as CollectionDoc;
      if (index >= 0) docs[index] = next;
      else docs.push(next);
      this.persist();
      return { result: 'granted', fence: transition.fence };
    });
  }

  async renewAlibabaSyncLease(
    connectionId: string,
    holder: string,
    fence: number,
    now: string,
    ttlMs: number,
  ): Promise<boolean> {
    return this.withMutationLock(() => {
      const docs = this.docs(ALIBABA_SYNC_LEASE_COLLECTION);
      const index = docs.findIndex((document) => document._id === connectionId);
      const existing = index >= 0 ? (docs[index] as CollectionDoc) : null;
      const transition = transitionAlibabaLeaseRenew(existing, holder, fence, now, ttlMs);
      if (transition.result !== 'applied') return false;
      docs[index] = { ...(existing as CollectionDoc), ...transition.patch, updatedAt: now };
      this.persist();
      return true;
    });
  }

  async releaseAlibabaSyncLease(
    connectionId: string,
    holder: string,
    fence: number,
    now: string,
  ): Promise<boolean> {
    return this.withMutationLock(() => {
      const docs = this.docs(ALIBABA_SYNC_LEASE_COLLECTION);
      const index = docs.findIndex((document) => document._id === connectionId);
      const existing = index >= 0 ? (docs[index] as CollectionDoc) : null;
      const transition = transitionAlibabaLeaseRelease(existing, holder, fence, now);
      if (transition.result !== 'applied') return false;
      if (Object.keys(transition.patch).length > 0) {
        docs[index] = { ...(existing as CollectionDoc), ...transition.patch, updatedAt: now };
        this.persist();
      }
      return true;
    });
  }

  async updateDocWithAlibabaLease(
    collection: string,
    id: string,
    patch: Record<string, unknown>,
    guard: AlibabaLeaseGuard,
  ): Promise<boolean> {
    const input = collection === 'images' ? structuredClone(patch) : patch;
    if (collection === 'images') Reflect.deleteProperty(input, '_id');
    return this.withMutationLock(async () => {
      const lease =
        this.docs(ALIBABA_SYNC_LEASE_COLLECTION).find((row) => row._id === guard.connectionId) ??
        null;
      if (!holdsAlibabaLease(lease, guard.holder, guard.fence, guard.now)) return false;
      if (isCatalogRowCollection(collection)) {
        const result = await this.catalogRowMutation(
          { action: 'update', collection, id, data: input },
          guard.now,
        );
        if (result.status === 'missing') return false;
        this.writtenCatalogRow(result);
        return true;
      }
      const docs = this.docs(collection);
      const index = docs.findIndex((row) => row._id === id);
      if (index < 0) return false;
      const existing = docs[index] as CollectionDoc;
      if (collection === 'images') assertOrdinaryImageReferenceWrite(existing, input);
      const baseline = collection === 'products' ? categorySyncBaseline(existing, input) : {};
      const next = { ...existing, ...input, ...baseline, updatedAt: guard.now };
      const invalidated =
        collection === 'catalogSourceObservations'
          ? await this.sourceInvalidation(existing, next, guard.now)
          : null;
      docs[index] = next;
      this.writeInvalidatedProduct(invalidated);
      this.persist();
      return true;
    });
  }

  async upsertDocWithAlibabaLease(
    collection: string,
    id: string,
    patch: Record<string, unknown>,
    createOnly: Record<string, unknown>,
    guard: AlibabaLeaseGuard,
  ): Promise<boolean> {
    const input = collection === 'images' ? structuredClone(patch) : patch;
    const initial = collection === 'images' ? structuredClone(createOnly) : createOnly;
    return this.withMutationLock(async () => {
      const lease =
        this.docs(ALIBABA_SYNC_LEASE_COLLECTION).find((row) => row._id === guard.connectionId) ??
        null;
      if (!holdsAlibabaLease(lease, guard.holder, guard.fence, guard.now)) return false;
      if (isCatalogRowCollection(collection)) {
        this.writtenCatalogRow(
          await this.catalogRowMutation(
            { action: 'upsert', collection, id, data: input, createOnly: initial },
            guard.now,
          ),
        );
        return true;
      }
      const docs = this.docs(collection);
      const index = docs.findIndex((row) => row._id === id);
      const existing = index >= 0 ? (docs[index] as CollectionDoc) : null;
      const { _id: _patchId, ...safePatch } = input as Record<string, unknown> & { _id?: unknown };
      const { _id: _createId, ...safeCreateOnly } = initial as Record<string, unknown> & {
        _id?: unknown;
      };
      if (collection === 'images')
        assertOrdinaryImageReferenceWrite(
          existing,
          existing ? safePatch : { ...safeCreateOnly, ...safePatch },
        );
      const next = existing
        ? { ...existing, ...safePatch, updatedAt: guard.now }
        : { ...safeCreateOnly, ...safePatch, _id: id, createdAt: guard.now, updatedAt: guard.now };
      const invalidated =
        collection === 'catalogSourceObservations'
          ? await this.sourceInvalidation(existing, next, guard.now)
          : null;
      if (index >= 0) docs[index] = next;
      else docs.push(next);
      this.writeInvalidatedProduct(invalidated);
      this.persist();
      return true;
    });
  }

  async claimAlibabaSyncRun(
    runId: string,
    run: Record<string, unknown>,
    checkpointPatch: Record<string, unknown>,
    guard: AlibabaLeaseGuard,
  ): Promise<AlibabaSyncRunClaimResult> {
    return this.withMutationLock(() => {
      const lease =
        this.docs(ALIBABA_SYNC_LEASE_COLLECTION).find(
          (document) => document._id === guard.connectionId,
        ) ?? null;
      if (!holdsAlibabaLease(lease, guard.holder, guard.fence, guard.now)) return 'lease-lost';

      const checkpoints = this.docs('alibabaSyncCheckpoints');
      const checkpointIndex = checkpoints.findIndex(
        (document) => document._id === guard.connectionId,
      );
      if (checkpointIndex < 0) return 'checkpoint-missing';
      const checkpoint = checkpoints[checkpointIndex] as CollectionDoc;
      if (checkpoint.activeRunId !== undefined && checkpoint.activeRunId !== '') {
        return 'checkpoint-busy';
      }

      const runs = this.docs('alibabaSyncRuns');
      if (runs.some((document) => document._id === runId)) return 'run-exists';

      const { _id: _runId, ...safeRun } = run as Record<string, unknown> & { _id?: unknown };
      const { _id: _checkpointId, ...safeCheckpointPatch } = checkpointPatch as Record<
        string,
        unknown
      > & { _id?: unknown };
      runs.push({
        _id: runId,
        ...safeRun,
        createdAt: guard.now,
        updatedAt: guard.now,
      } as CollectionDoc);
      checkpoints[checkpointIndex] = {
        ...checkpoint,
        ...safeCheckpointPatch,
        updatedAt: guard.now,
      } as CollectionDoc;
      this.persist();
      return 'claimed';
    });
  }

  /** Seed a collection only when it is currently empty. */
  async ensureCatalogProductIdentityReservations(): Promise<void> {
    await this.withMutationLock(() => {
      const expected = new Map<
        string,
        { kind: 'slug' | 'sku'; normalizedValue: string; productId: string }
      >();
      for (const product of this.docs('products')) {
        const identities = [
          ['slug', normalizeProductSlug(product.slug)],
          ['sku', normalizeSkuCode(product.skuCode)],
        ] as const;
        for (const [kind, normalizedValue] of identities) {
          if (normalizedValue === null) continue;
          const id = `${kind}:${normalizedValue}`;
          const candidate = { kind, normalizedValue, productId: product._id };
          const duplicate = expected.get(id);
          if (duplicate && duplicate.productId !== product._id) {
            throw new Error(`Local product identity ${id} is claimed by multiple products.`);
          }
          expected.set(id, candidate);
        }
      }

      const reservations = this.docs('catalogProductIdentities');
      const missing: CollectionDoc[] = [];
      for (const [id, identity] of expected) {
        const existing = reservations.find((document) => document._id === id);
        if (!existing) {
          missing.push({ _id: id, ...identity });
          continue;
        }
        if (
          existing.productId !== identity.productId ||
          existing.kind !== identity.kind ||
          existing.normalizedValue !== identity.normalizedValue
        ) {
          throw new Error(`Local product identity ${id} has conflicting reservation data.`);
        }
      }
      if (missing.length === 0) return;
      const now = new Date().toISOString();
      reservations.push(
        ...missing.map((identity) => ({ ...identity, createdAt: now, updatedAt: now })),
      );
      this.persist();
    });
  }

  /** Seed a collection only when it is currently empty. */
  seedIfEmpty(collection: string, rows: Record<string, unknown>[]): void {
    // Startup-only API: seed.ts invokes this synchronously before the server
    // accepts requests. Reload first so another adapter instance cannot be
    // overwritten by a stale constructor snapshot.
    this.store = this.load();
    if (this.docs(collection).length > 0) return;
    const now = new Date().toISOString();
    for (const row of rows) {
      this.docs(collection).push({ _id: randomUUID(), ...row, createdAt: now, updatedAt: now });
    }
    this.persist();
  }
}
