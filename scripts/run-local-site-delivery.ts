import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import CloudBase from '@cloudbase/manager-node';
import COS from 'cos-nodejs-sdk-v5';
import { productPath } from '../apps/site/src/lib/seo/product-identity.ts';
import {
  assertRetainedProductImageWidths,
  decodeProductSnapshotImages,
  galleryOnlyProductSnapshotImages,
  readProductSnapshotImages,
} from '../apps/site/src/lib/seo/product-snapshot-images.ts';
import { ARTICLE_CONTENT_VERSION } from '../packages/articles/src/article.ts';
import { createCatalogSeoStore } from '../packages/db/src/catalog-seo-cloud.ts';
import { catalogSeoControlId } from '../packages/db/src/catalog-seo-control.ts';
import { catalogRegionalRequestHash } from '../packages/db/src/catalog-seo-regional.ts';
import { readCatalogSeoRecordingConfig } from '../packages/db/src/catalog-seo-requests.ts';
import { readFunctionRuntimeState } from './blog/runtime-health.mjs';
import { assertBlogDeliveryOwnership, assertServerBlogReady } from './blog/server-route-health.mjs';
import { blogWorkerSdk } from './blog/worker-source.ts';
import { createCatalogAcceptanceProof, finishCatalogAcceptance } from './catalog-acceptance.ts';
import { versionFreshCatalogBuildSnapshot } from './catalog-build-input.ts';
import { guardCatalogHostingAdapters, type prepareCatalogRefresh } from './catalog-refresh.ts';
import { createCatalogRegionalClient } from './catalog-regional-client.mjs';
import { auditHostingContract } from './hosting-contract.mjs';
import { createReleaseRegionalClient } from './release-regional-client.mjs';
import {
  assertIsolatedV1SiteBuild,
  assertRendererArticleCompatibility,
  assertRestoredArtifactArticleCompatibility,
  resolveBlogArticleCompatibility,
} from './release/blog-article-compat.mjs';
import { createCanaryProvider } from './release/canary-provider.mjs';
import {
  activateAcceptedCatalogRegistration,
  activateCatalogRenderer,
} from './release/catalog-activation.mjs';
import { completeCatalogRegistration } from './release/catalog-registration.mjs';
import { createRendererSource } from './release/catalog-renderer-source.mjs';
import { RENDERER_RUNTIME, unpackCatalogRenderer } from './release/catalog-renderer.mjs';
import { assertInitialCatalogRuntime } from './release/catalog-runtime-activation.mjs';
import {
  assertCatalogTrackingContinuity,
  checkCatalogRuntimeFlags,
} from './release/catalog-runtime-flags.mjs';
import { assertStoppedFunctionsAbsent } from './release/catalog-stopped-evidence.mjs';
import { recoverStoppedCatalogDelivery } from './release/catalog-stopped-recovery.mjs';
import {
  PARALLEL_ARCHIVE_COS_OPTIONS,
  createCosArchiveTransfer,
} from './release/cos-archive-transfer.mjs';
import { readObject, sha256 } from './release/input.mjs';
import {
  createExclusiveLeaseHeartbeat,
  renewCurrentSiteLease,
} from './release/lease-heartbeat.mjs';
import {
  assertLocalSiteDeliveryInvocation,
  createLocalSiteIdentity,
  verifyLocalTestSource,
} from './release/local-site-source.mjs';
import { createPrivateArchive } from './release/private-archive.mjs';
import { publicBuildEnvironment, serverBlogBuild } from './release/public-build-env.mjs';
import { releaseRegionalDiagnostic } from './release/regional-coordinator.mjs';
import {
  assertPublicSiteDeliveryFiles,
  assertSameAcceptedBlog,
  assertServerBlogRecoverySource,
  filesFromSiteBuild,
  ownedSitePaths,
  retainSiteAssets,
} from './release/site-files.mjs';
import { createSitePayload, siteArtifact } from './release/site-payload.mjs';
import { assertJournaledSiteCandidate } from './release/site-recovery.mjs';
import { createSiteRetention } from './release/site-retention.mjs';
import { deliverStaticContent } from './release/static-delivery.mjs';

interface SiteObjectEntry {
  path: string;
  bytes: number;
  sha256: string;
  objectVersion?: { etag: string; lastModified: string };
}

function reportSiteStop(phase: string, error: Error) {
  console.error(
    JSON.stringify({
      event: 'local-site-delivery-stopped',
      phase,
      ...releaseRegionalDiagnostic(error),
      message: error.message,
    }),
  );
}

const env = process.env;
const policy = assertLocalSiteDeliveryInvocation(env);
if (process.versions.node !== RENDERER_RUNTIME.node)
  throw Error(
    `Local formal site delivery requires Node ${RENDERER_RUNTIME.node}; found ${process.versions.node}`,
  );

const codeSha = policy.codeSha;
const programRestore = policy.mode === 'restore' && Boolean(env.SITE_RENDERER_SHA);
if (policy.mode === 'publish' || programRestore) {
  verifyLocalTestSource({ codeSha, requireCleanWorktree: true });
}

const blogServer = serverBlogBuild(env);
const adminRuntime = await readFunctionRuntimeState(policy.envId, 'admin');
assertBlogDeliveryOwnership(blogServer, adminRuntime.articleDeliveryMode);
const blogArticleCompat = blogServer
  ? await resolveBlogArticleCompatibility({
      siteOrigin: policy.siteOrigin,
      required: ARTICLE_CONTENT_VERSION,
      liveAdminVersion: adminRuntime.articleContentVersion,
      liveAdminReleaseId: adminRuntime.releaseId,
      repository: policy.repository,
      githubToken: env.GITHUB_TOKEN ?? null,
      allowSiteOnlyIsolation: true,
    })
  : null;
if (blogArticleCompat) {
  console.log(JSON.stringify({ event: 'blog-article-compatibility', ...blogArticleCompat }));
}

const cloudConfig = {
  env: policy.envId,
  region: policy.region,
  secretId: env.TENCENTCLOUD_SECRETID as string,
  secretKey: env.TENCENTCLOUD_SECRETKEY as string,
  ...(env.TENCENTCLOUD_SESSIONTOKEN ? { token: env.TENCENTCLOUD_SESSIONTOKEN } : {}),
};
const manager = new CloudBase({ ...cloudConfig, envId: policy.envId });
const provider = createCanaryProvider({ manager, policy });
await provider.controlPlane({ execute: true });

const sdk = blogWorkerSdk({
  env: policy.envId,
  region: policy.region,
  secretId: env.TENCENTCLOUD_SECRETID as string,
  secretKey: env.TENCENTCLOUD_SECRETKEY as string,
  ...(env.TENCENTCLOUD_SESSIONTOKEN ? { sessionToken: env.TENCENTCLOUD_SESSIONTOKEN } : {}),
});
const db = sdk.database();
const archiveCos = new COS({
  SecretId: env.TENCENTCLOUD_SECRETID as string,
  SecretKey: env.TENCENTCLOUD_SECRETKEY as string,
  ...(env.TENCENTCLOUD_SESSIONTOKEN ? { SecurityToken: env.TENCENTCLOUD_SESSIONTOKEN } : {}),
  ...PARALLEL_ARCHIVE_COS_OPTIONS,
});
const objects = createPrivateArchive({
  ...createCosArchiveTransfer({
    cos: archiveCos,
    policy,
    onStatus: (event: object) =>
      console.log(JSON.stringify({ event: 'private-archive-sdk', ...event })),
  }),
  sdk,
  manager,
  policy,
  readLifecycle: (params: COS.GetBucketLifecycleParams) => archiveCos.getBucketLifecycle(params),
  onTransfer: (event: object) =>
    console.log(JSON.stringify({ event: 'private-archive-transfer', ...event })),
  policyCacheMs: 10 * 60 * 1000,
  slowLinkBytesPerSecond: 8 * 1024,
});
const retention = createSiteRetention({
  db,
  objects,
  policy,
  onEvent: (event: object) => console.log(JSON.stringify({ event: 'site-retention', ...event })),
});

const catalogConfig = readCatalogSeoRecordingConfig(env);
if (!catalogConfig) {
  const active = await db.collection('catalogSeoBuilders').doc('active').get();
  assertCatalogTrackingContinuity(
    Array.isArray(active.data) ? active.data[0] : active.data,
    catalogConfig,
  );
}
if (catalogConfig) {
  await checkCatalogRuntimeFlags(manager, catalogConfig, policy.envId);
  const activation = await db.collection('catalogSeoBuilders').doc('runtime-activation').get();
  assertInitialCatalogRuntime(
    Array.isArray(activation.data) ? activation.data[0] : activation.data,
    policy.siteOrigin,
  );
  for (const name of ['admin', 'alibaba-catalog-sync'])
    if (!(await readFunctionRuntimeState(policy.envId, name)).catalogSeoRecording)
      throw Error(`The actual ${name} runtime has not enabled catalog change recording`);
}
if (policy.productSource === 'refresh' && !catalogConfig)
  throw Error('Enable all product writers before automatic refresh');
if (programRestore && (!catalogConfig || policy.productSource !== 'refresh'))
  throw Error('Program restoration requires current catalog tracking and refresh inputs');
if (catalogConfig && policy.mode === 'restore' && !programRestore)
  throw Error(
    'Historical content restoration is disabled while product recording is enabled; rebuild the approved program with current public data',
  );

const localId = createLocalSiteIdentity();
const runId = localId.runId;
const runnerRef = localId.runnerRef;
const directory = resolve(`output/local-site-delivery/${localId.releaseToken}`);
await mkdir(directory, { recursive: true });

let renderer:
  | {
      root: string;
      proof: {
        codeSha: string;
        manifestSha256: string;
        archiveSha256: string;
        archiveFileId: string;
        inputSchema: number;
      };
    }
  | undefined;

if (
  env.SITE_RENDERER_SHA ||
  policy.productSource === 'refresh' ||
  (catalogConfig && policy.mode === 'publish')
) {
  const active = await db.collection('catalogSeoBuilders').doc('active').get();
  const activeRow = Array.isArray(active.data) ? active.data[0] : active.data;
  const rendererSha =
    env.SITE_RENDERER_SHA || (policy.mode === 'publish' ? codeSha : activeRow?.codeSha);
  if (!/^[a-f0-9]{40}$/.test(rendererSha ?? ''))
    throw Error('An approved renderer SHA is required');
  const result = await db.collection('catalogSeoBuilders').doc(rendererSha).get();
  const approved = Array.isArray(result.data) ? result.data[0] : result.data;
  if (!approved || approved.codeSha !== rendererSha)
    throw Error(
      `Renderer approval is absent for ${rendererSha}; run scripts/archive-local-catalog-renderer.ts first`,
    );
  const source = await createRendererSource({ objects }).download(approved);
  const archiveFile = join(directory, 'renderer-download.tar.gz');
  await writeFile(archiveFile, source.archive, { flag: 'wx', mode: 0o600 });
  const rendererRoot = join(directory, 'approved-renderer');
  const proof = unpackCatalogRenderer({
    manifest: source.manifest,
    approved,
    archiveFile,
    directory: rendererRoot,
  });
  renderer = { root: rendererRoot, proof };
  if (blogArticleCompat) {
    assertRendererArticleCompatibility({
      rendererRoot: renderer.root,
      rendererSha: renderer.proof.codeSha,
      compat: blogArticleCompat,
    });
  }
}

const releaseRegional = await createReleaseRegionalClient({
  manager,
  policy,
  ownerRunId: runId,
  runnerRef,
  codeSha,
  directory: join(directory, 'release-regional'),
  mask: () => {},
});
const coordinator = releaseRegional.coordinator;
let guard: Awaited<ReturnType<typeof coordinator.acquire>>;
try {
  guard = await coordinator.acquire({ ownerRunId: runId, runnerRef });
} catch (error) {
  try {
    await releaseRegional.close();
  } catch (cleanupError) {
    reportSiteStop('release-cleanup', cleanupError as Error);
  }
  throw error;
}

let regional: Awaited<ReturnType<typeof createCatalogRegionalClient>> | undefined;
let catalog: Awaited<ReturnType<typeof prepareCatalogRefresh>> | undefined;
let releaseCleanupFailure: unknown;

const regionalCatalog = async () => {
  if (!regional)
    regional = await createCatalogRegionalClient({
      manager,
      policy,
      runId,
      codeSha,
      runnerRef,
      guard,
      directory: join(directory, 'regional'),
      requestHash: catalogRegionalRequestHash,
      withLease: (operation: () => Promise<unknown>) => heartbeat.withLease(operation),
      mask: () => {},
    });
  return regional;
};

const renewLease = async () => {
  await renewCurrentSiteLease({
    coordinator,
    getGuard: () => guard,
    runnerRef,
    acceptedRunIds: [runId],
  });
};
let heartbeat = createExclusiveLeaseHeartbeat({ renew: renewLease });
const check = () => heartbeat.check();
const root = process.cwd();

async function command(
  bin: string,
  args: string[],
  cwd = root,
  extra: Record<string, string> = {},
) {
  check();
  await new Promise<void>((done, reject) => {
    const child = spawn(bin, args, {
      cwd,
      env: publicBuildEnvironment(env, extra),
      stdio: 'inherit',
    });
    child.once('error', reject);
    child.once('exit', (code) =>
      code === 0 ? done() : reject(Error(`Local site build/check failed (${code})`)),
    );
  });
  check();
}

async function verifyPublicDelivery({
  action,
  requireCategoryPages = false,
}: { action: string; requireCategoryPages?: boolean }) {
  if (['publish', 'reconcile'].includes(action)) {
    const publicEnv = {
      PATH: env.PATH,
      HOME: env.HOME,
      CI: 'true',
      E2E_SITE_URL: policy.siteOrigin,
      E2E_API_URL: `https://${policy.envId}.service.tcloudbase.com`,
      E2E_SEO_PUBLIC_LIVE: '1',
      E2E_REQUIRE_CATALOG_PAGES: requireCategoryPages ? '1' : '0',
      E2E_BLOG_DELIVERY_MODE: blogServer ? 'server' : 'static',
      E2E_RECORD_ARTIFACTS: '0',
    };
    await new Promise<void>((done, reject) => {
      const child = spawn(
        resolve('node_modules/.bin/playwright'),
        ['test', 'tests/e2e/seo-public-live.spec.ts', '--project=chromium', '--retries=0'],
        { cwd: root, env: publicEnv, stdio: 'inherit' },
      );
      child.once('error', reject);
      child.once('exit', (code) =>
        code === 0 ? done() : reject(Error('Real public browser acceptance failed')),
      );
    });
    if (policy.fault === 'after-upload')
      throw Error('Authorized local fault drill after verified candidate delivery');
  } else {
    if (!(await auditHostingContract(policy.siteOrigin)).passed)
      throw Error('Restored website status/cache check failed');
  }
}

const failedInputs = new Map<string, ReturnType<typeof siteArtifact>>();
async function loadFailedCandidate(run: {
  runId: string;
  state: string;
  accepted?: unknown;
  targetId: string;
  scopeKey: string;
  reconciliation?: { cloud?: { kind?: string } } | null;
  composition: { static: { artifact: { artifactId: string; runId: string } } };
}) {
  const cached = failedInputs.get(run.runId);
  if (cached) return cached;
  if (run.reconciliation?.cloud?.kind === 'stopped-site-html-batch')
    throw Error(
      `Dirty GitHub run ${run.runId} stopped during HTML batch write; recover via native CI before retrying locally`,
    );
  const artifact = run.composition.static.artifact;
  const destination = join(directory, `failed-${failedInputs.size + 1}-${artifact.artifactId}`);
  const source = await retention.download(artifact.artifactId, destination);
  if (!source)
    throw Error(`Retained private archive for dirty run ${run.runId} is absent in CloudBase`);
  const input = siteArtifact({
    directory: destination,
    policy,
    run: source,
    retainedProof: source.retainedProof ?? null,
  });
  assertJournaledSiteCandidate({ run, input, policy, dirtyRunId: run.runId });
  failedInputs.set(run.runId, input);
  return input;
}

const acceptedCache = new Map<string, ReturnType<typeof siteArtifact>>();
async function loadAccepted(run: {
  composition: { static: { artifact: { artifactId: string; runId: string } } };
  accepted: { seals: { static: unknown } };
}) {
  const artifact = run.composition.static.artifact;
  const cached = acceptedCache.get(artifact.artifactId);
  if (cached) {
    assert.deepEqual(cached.acceptedSeal, run.accepted.seals.static);
    return cached;
  }
  const destination = join(directory, `accepted-${artifact.artifactId}`);
  const source = await retention.download(artifact.artifactId, destination);
  if (!source)
    throw Error(`Retained private archive for ${artifact.artifactId} is absent in CloudBase`);
  const input = siteArtifact({
    directory: destination,
    policy,
    run: source,
    acceptedSeal: run.accepted.seals.static,
    retainedProof: source.retainedProof ?? null,
  });
  if (blogServer) assertServerBlogRecoverySource(input);
  acceptedCache.set(artifact.artifactId, input);
  return input;
}

async function archiveLocalPayload(payloadDir: string) {
  const manifestBytes = await readFile(join(payloadDir, 'payload-manifest.json'));
  const payload = JSON.parse(manifestBytes.toString('utf8'));
  const expiresAt = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString();
  const artifactId = localId.releaseToken;
  const runMeta = {
    repository: policy.repository,
    workflowPath: localId.workflowPath,
    event: localId.event,
    ref: localId.ref,
    headSha: codeSha,
    runId: localId.releaseToken,
    artifact: {
      id: artifactId,
      runId: localId.releaseToken,
      expired: false,
      expiresAt,
    },
  };
  const envelope = {
    ...payload,
    artifact: {
      repository: runMeta.repository,
      workflowPath: runMeta.workflowPath,
      runId: runMeta.runId,
      artifactId,
      expiresAt,
      manifestSha256: sha256(manifestBytes),
    },
  };
  check();
  await retention.save({ envelope, run: runMeta, directory: payloadDir });
  check();
  const readbackDir = `${payloadDir}-readback`;
  const readback = await retention.download(artifactId, readbackDir);
  if (!readback?.retainedProof)
    throw Error('Local static artifact could not be read back from private CloudBase archive');
  check();
  return siteArtifact({
    directory: readbackDir,
    policy,
    run: readback,
    retainedProof: readback.retainedProof,
  });
}

try {
  const status = await coordinator.status({ scopeKey: 'site' });
  if (
    status.pendingStep ||
    status.target.currentRunId ||
    (status.target.dirtyRunId && policy.mode !== 'restore' && !catalogConfig)
  )
    throw Error('An earlier delivery requires readback before another publication');
  if (blogServer) await assertServerBlogReady(policy.siteOrigin);
  if (!status.scope.baseline)
    throw Error('An existing accepted site baseline is required for local delivery');

  const baseline = await loadAccepted(
    await coordinator.runStatus(status.scope.baseline.sourceRunId),
  );
  if (policy.mode === 'publish' || programRestore) {
    // Re-verify origin/test inside the acquired lease so concurrent pushes cannot slip in.
    verifyLocalTestSource({ codeSha, requireCleanWorktree: true });
  }

  let pathRead = 0;
  const readPublicProductPaths = async () => {
    const output = join(directory, `public-paths-${++pathRead}.json`);
    await command(
      join(root, 'apps/site/node_modules/.bin/tsx'),
      ['apps/site/scripts/prepare-product-public-paths.ts', output],
      root,
      { SITE_URL: policy.siteOrigin, SEO_CATALOG_API_ORIGIN: policy.siteOrigin },
    );
    const paths = JSON.parse(await readFile(output, 'utf8'));
    assert(
      Array.isArray(paths) &&
        paths.every((p) => typeof p === 'string' && /^\/products\/p-[A-Za-z0-9_-]+\/$/.test(p)),
    );
    return paths;
  };
  const publicProductPaths = await readPublicProductPaths();

  if (policy.mode === 'restore' && !programRestore) {
    const sourceRunId = env.SITE_RESTORE_RUN_ID ?? '';
    if (!/^[A-Za-z0-9:_-]{1,200}$/.test(sourceRunId))
      throw Error('Exact accepted site run required');
    const target = await loadAccepted(await coordinator.runStatus(sourceRunId));
    if (blogArticleCompat) {
      assertRestoredArtifactArticleCompatibility({ artifact: target, compat: blogArticleCompat });
    }
    if (!blogServer) assertSameAcceptedBlog(target, baseline);
    target.ownedPaths = ownedSitePaths(target, baseline);
    const result = await deliverStaticContent(
      {
        coordinator,
        provider,
        guard,
        runId,
        input: target,
        loadAccepted,
        mode: 'restore',
        restoreRunId: sourceRunId,
        publicProductPaths,
        readPublicProductPaths,
        postCheck: verifyPublicDelivery,
        onStop: reportSiteStop,
      },
      { policy, scopeKey: 'site' },
    );
    await writeFile(join(directory, 'result.json'), JSON.stringify(result, null, 2), {
      flag: 'wx',
      mode: 0o600,
    });
    if (result.status !== 'accepted') throw Error(`Local site restore: ${result.status}`);
  } else {
    const productFile = join(directory, 'product-snapshot.json');
    const acceptedProductImagePresentation = () => {
      const value = JSON.parse(
        readObject(baseline.directory, 'compatibility.json').toString(),
      ).productImagePresentation;
      if (value === undefined) return null;
      const snapshot = JSON.parse(
        readObject(baseline.directory, baseline.envelope.snapshotPath).toString(),
      );
      return decodeProductSnapshotImages(value, snapshot);
    };
    const acceptedProductInput = async () => {
      const file = join(directory, 'accepted-product-snapshot.json');
      await writeFile(file, readObject(baseline.directory, 'product-snapshot.json'), {
        flag: 'wx',
      });
      const images = acceptedProductImagePresentation();
      if (images) await writeFile(`${file}.images.json`, JSON.stringify(images), { flag: 'wx' });
      return file;
    };

    if (catalogConfig) {
      if (status.target.dirtyRunId) {
        await recoverStoppedCatalogDelivery({
          coordinator,
          regional: await regionalCatalog(),
          github: {
            api: async () => {
              throw Error(
                'Stopped GitHub HTML batch requires native CI recovery before local publication',
              );
            },
          },
          policy,
          readSteps: async (stoppedRunId: string) => {
            const response = await db
              .collection('siteReleaseSteps')
              .where({ runId: stoppedRunId })
              .limit(1000)
              .get();
            if (response?.code || !Array.isArray(response?.data))
              throw Error('Stopped release steps unreadable');
            return response.data;
          },
          readReceipt: (id: string) => createCatalogSeoStore(db).get('catalogSeoBuilders', id),
          readControl: () =>
            createCatalogSeoStore(db).get(
              'catalogSeoControl',
              catalogSeoControlId(policy.siteOrigin),
            ),
          readTasks: (state: string, cursor: string | null, limit: number) =>
            createCatalogSeoStore(db).list(
              'catalogSeoTasks',
              { siteOrigin: policy.siteOrigin, state },
              cursor,
              limit,
            ),
          loadCandidate: loadFailedCandidate,
          loadEvidence: async (context: { releaseToken?: string; regionalPath: string }) => {
            if (!context.releaseToken)
              throw Error('Stopped local evidence requires local release token');
            const evidencePath = resolve(
              `output/local-site-delivery/${context.releaseToken}/${context.regionalPath}`,
            );
            return JSON.parse(await readFile(evidencePath, 'utf8'));
          },
          verifyQuiescence: async (context: {
            functionName: string;
            releaseToken?: string;
            attempt?: string;
          }) => {
            const names =
              context.releaseToken && context.attempt
                ? [
                    `seo-catalog-region-${context.releaseToken}-${context.attempt}`,
                    `seo-release-region-${context.releaseToken}-${context.attempt}`,
                  ]
                : [context.functionName];
            await assertStoppedFunctionsAbsent(manager.functions, names);
            return {
              ...context,
              functionsAbsent: true,
              oldJobCompleted: true,
              checkedAt: Date.now(),
            };
          },
        });
      }
      catalog = await (await regionalCatalog()).prepare(catalogConfig);
    }
    if (policy.productSource === 'refresh') {
      if (!catalog || !renderer)
        throw Error('Program restore/refresh requires catalog tracking and an approved renderer');
      const heads = catalog.heads.map(
        ({ productId, visible, detailRevision, sequence, semanticHash, changedAt }) => ({
          productId,
          visible,
          detailRevision,
          sequence,
          semanticHash,
          changedAt,
        }),
      );
      const headsFile = join(directory, 'catalog-heads.json');
      await writeFile(headsFile, JSON.stringify(heads), { flag: 'wx' });
      await command(
        join(root, 'apps/site/node_modules/.bin/tsx'),
        [
          'apps/site/scripts/refresh-product-seo.ts',
          await acceptedProductInput(),
          headsFile,
          productFile,
        ],
        root,
        { SITE_URL: policy.siteOrigin, SEO_CATALOG_API_ORIGIN: policy.siteOrigin },
      );
    } else if (policy.productSource === 'accepted') {
      const pathsFile = join(directory, 'reuse-public-paths.json');
      await writeFile(pathsFile, JSON.stringify(await readPublicProductPaths()), { flag: 'wx' });
      await command(
        join(root, 'apps/site/node_modules/.bin/tsx'),
        [
          'apps/site/scripts/reuse-product-seo.ts',
          await acceptedProductInput(),
          pathsFile,
          productFile,
        ],
        root,
        { SITE_URL: policy.siteOrigin },
      );
    } else {
      await command(
        join(root, 'apps/site/node_modules/.bin/tsx'),
        ['apps/site/scripts/prepare-product-seo.ts', productFile],
        root,
        { SITE_URL: policy.siteOrigin, SEO_CATALOG_API_ORIGIN: policy.siteOrigin },
      );
      if (catalogConfig && catalog) {
        const after = await (await regionalCatalog()).prepare(catalogConfig);
        const versioned = versionFreshCatalogBuildSnapshot({
          config: catalogConfig,
          source: 'fresh',
          snapshot: await readFile(productFile),
          before: catalog,
          after,
        });
        await writeFile(productFile, versioned);
        catalog = after;
      }
    }

    const products = JSON.parse(await readFile(productFile, 'utf8'));
    const offeredHints = await readProductSnapshotImages(productFile, products);
    const productImagePresentation = programRestore
      ? galleryOnlyProductSnapshotImages(products, offeredHints)
      : offeredHints;
    const previousImages = acceptedProductImagePresentation();
    if (previousImages)
      assertRetainedProductImageWidths(previousImages, products, productImagePresentation, {
        galleryOnly: programRestore,
      });
    if (programRestore)
      await writeFile(`${productFile}.images.json`, JSON.stringify(productImagePresentation));
    assert(Array.isArray(products.products));
    const snapshotPaths = products.products.map((p: { product: { _id: string } }) =>
      productPath(p.product._id),
    );

    const buildRoot = renderer?.root ?? root;
    if (renderer) {
      await command(
        'pnpm',
        [
          'install',
          '--frozen-lockfile',
          '--ignore-scripts',
          '--filter',
          '@vibelingan-channel/site...',
        ],
        buildRoot,
      );
    }
    const dist = join(buildRoot, 'apps/site/.astro/local-site-delivery/site');
    await command(
      join(buildRoot, 'apps/site/node_modules/.bin/astro'),
      ['build', '--outDir', dist],
      join(buildRoot, 'apps/site'),
      {
        SEO_CATALOG_SNAPSHOT: productFile,
        CHANNEL_BUILD_SHA: renderer?.proof.codeSha ?? codeSha,
        BLOG_SERVER_ENABLED: blogServer ? '1' : '0',
        ...(blogArticleCompat
          ? { PUBLIC_ARTICLE_CONTENT_VERSION: String(blogArticleCompat.builtAdminUiVersion) }
          : {}),
        PUBLIC_BLOG_WORKSPACE: '0',
      },
    );
    let files = filesFromSiteBuild(dist);
    if (blogArticleCompat) assertIsolatedV1SiteBuild(files, blogArticleCompat);
    files = retainSiteAssets(files, baseline);
    assertPublicSiteDeliveryFiles(files, env.PUBLIC_AI_API_BASE_URL);

    const payloadDir = join(directory, 'candidate');
    createSitePayload({
      directory: payloadDir,
      blogDelivery: blogServer ? 'server' : 'static',
      policy,
      configuration: await provider.readConfiguration(),
      codeSha,
      releaseId: runId,
      ...(renderer ? { renderer: renderer.proof } : {}),
      ...(catalog && catalogConfig
        ? {
            catalog: createCatalogAcceptanceProof({
              config: catalogConfig,
              capture: catalog,
              snapshot: Buffer.from(JSON.stringify(products)),
            }),
          }
        : {}),
      files,
      snapshot: products,
      productImagePresentation,
      objectProofs: baseline.staticManifest.entries.flatMap((e: SiteObjectEntry) =>
        e.objectVersion ? [{ ...e, ...e.objectVersion }] : [],
      ),
    });

    const candidate = await archiveLocalPayload(payloadDir);
    candidate.ownedPaths = ownedSitePaths(candidate, baseline);
    check();
    verifyLocalTestSource({ codeSha, requireCleanWorktree: true });
    assert.deepEqual(
      (await readPublicProductPaths()).sort(),
      snapshotPaths.sort(),
      'Public inventory changed during the build; no candidate upload started',
    );

    const pathIds = new Map<string, string>();
    for (const item of products.products)
      pathIds.set(`${productPath(item.product._id).slice(1)}index.html`, item.product._id);
    for (const head of catalog?.heads ?? [])
      pathIds.set(`${productPath(head.productId).slice(1)}index.html`, head.productId);

    const failedCandidates = [];
    let dirty = (await coordinator.status({ scopeKey: 'site' })).target.dirtyRunId;
    const seen = new Set<string>();
    while (dirty) {
      if (seen.has(dirty) || seen.size >= 16) throw Error('Invalid recovery history');
      seen.add(dirty);
      const run = await coordinator.runStatus(dirty);
      const input = await loadFailedCandidate(run);
      failedCandidates.push({ run, input });
      dirty = run.failedRunId;
    }
    if (failedCandidates.length && !catalog)
      throw Error('Current-data recovery requires catalog version coordination');

    const checkedCatalog = catalog;
    const result = await deliverStaticContent(
      {
        ...(failedCandidates.length ? { mode: 'reconcile', failedCandidates } : {}),
        ...(checkedCatalog
          ? {
              wrapAdapters: (api: Record<string, unknown>) =>
                guardCatalogHostingAdapters(api, checkedCatalog.delivery, pathIds),
              beforeAcceptance: () => checkedCatalog.delivery.check(),
              allowRecovery: async () => false,
            }
          : {}),
        coordinator,
        provider,
        guard,
        runId,
        input: candidate,
        loadAccepted,
        publicProductPaths,
        readPublicProductPaths,
        postCheck: (event: { action: string }) =>
          verifyPublicDelivery({
            ...event,
            requireCategoryPages: files.has('catalog-pages/manifest.json'),
          }),
        onStop: reportSiteStop,
      },
      { policy, scopeKey: 'site' },
    );
    if (catalog && result.status === 'retry-current-data')
      await catalog.delivery.retryKnownFailure();
    if (result.status === 'accepted') {
      const finishCatalog = catalog
        ? async () => {
            if (!catalog) throw Error('Catalog acceptance context changed');
            await finishCatalogAcceptance({ catalog, files });
          }
        : null;
      if (renderer && catalog) {
        const acceptedRun = await coordinator.runStatus(runId);
        candidate.acceptedSeal = acceptedRun.accepted.seals.static;
        await heartbeat.stop();
        heartbeat.check();
        await completeCatalogRegistration({
          coordinator,
          store: createCatalogSeoStore(db),
          runId,
          input: candidate,
          owner: { ownerRunId: runId, runnerRef },
          register: async ({
            checkpoint,
            guard: registrationGuard,
          }: {
            checkpoint: () => Promise<unknown>;
            guard: typeof guard;
          }) => {
            guard = registrationGuard;
            heartbeat = createExclusiveLeaseHeartbeat({ renew: checkpoint });
            regional?.setGuard(registrationGuard);
            try {
              return await activateCatalogRenderer({
                db,
                proof: renderer.proof,
                runId,
                executorSha: codeSha,
                executorRef: 'test',
                finishCatalog: async () => {
                  if (!catalog) throw Error('Catalog acceptance context changed');
                  await finishCatalogAcceptance({
                    catalog,
                    files,
                    checkpoint: () => heartbeat.checkpoint(),
                  });
                },
                writeActive: async (data: object) => {
                  if (!catalog || !renderer) throw Error('Catalog registration context changed');
                  await activateAcceptedCatalogRegistration({
                    regional: await regionalCatalog(),
                    input: candidate,
                    renderer: renderer.proof,
                    executorRef: 'test',
                    expectedWrites: catalog.writes,
                    data,
                  });
                },
              });
            } finally {
              await heartbeat.stop();
              heartbeat.check();
            }
          },
        });
      } else if (renderer) {
        await activateCatalogRenderer({
          db,
          proof: renderer.proof,
          runId,
          executorSha: codeSha,
          executorRef: 'test',
          finishCatalog,
        });
      } else {
        await finishCatalog?.();
      }
    }
    await writeFile(
      join(directory, 'result.json'),
      JSON.stringify(
        {
          ...result,
          source: 'local_manual',
          runId,
          artifactId: localId.releaseToken,
          codeSha,
          previousBaselineRunId: baseline.envelope.releaseId,
          products: publicProductPaths.length,
          productSnapshotSha256: sha256(await readFile(productFile)),
          productSource: policy.productSource,
          renderer: renderer?.proof ?? null,
          blogArticleCompat,
          programRestore,
        },
        null,
        2,
      ),
      { flag: 'wx', mode: 0o600 },
    );
    if (result.status !== 'accepted') throw Error(`Local site publication: ${result.status}`);
  }
} catch (error) {
  await heartbeat.stop();
  if (
    !regional?.unconfirmed &&
    !releaseRegional.unconfirmed &&
    Reflect.get(Object(error), 'code') !== 'RELEASE_REGIONAL_UNCONFIRMED' &&
    Reflect.get(Object(error), 'code') !== 'CATALOG_REGIONAL_UNCONFIRMED'
  )
    try {
      await coordinator.release(guard);
    } catch {}
  throw error;
} finally {
  try {
    await heartbeat.stop();
    await regional?.close();
  } finally {
    try {
      await releaseRegional.close();
    } catch (error) {
      reportSiteStop('release-cleanup', error as Error);
      releaseCleanupFailure = error;
    }
  }
}

if (releaseCleanupFailure) throw releaseCleanupFailure;
