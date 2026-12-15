import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DefaultArtifactClient } from '@actions/artifact';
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
import { prepareArticleBuild } from '../packages/articles/src/build.ts';
import { articleReleaseBuildInput } from '../packages/articles/src/release-build.ts';
import type { ClaimedArticleRelease } from '../packages/articles/src/release-store.ts';
import { writeBlogArticleAssets } from '../packages/db/src/article-build-assets.ts';
import { readAcceptedArticles } from '../packages/db/src/article-release-source.ts';
import { createCloudBaseArticleReleaseWorker } from '../packages/db/src/article-repository.ts';
import { createCatalogSeoStore } from '../packages/db/src/catalog-seo-cloud.ts';
import { catalogSeoControlId } from '../packages/db/src/catalog-seo-control.ts';
import { catalogRegionalRequestHash } from '../packages/db/src/catalog-seo-regional.ts';
import { readCatalogSeoRecordingConfig } from '../packages/db/src/catalog-seo-requests.ts';
import { assertBlogConfigurationCheckpoint } from './blog/hosting-checkpoint.mjs';
import { readFunctionRuntimeState } from './blog/runtime-health.mjs';
import { assertBlogDeliveryOwnership, assertServerBlogReady } from './blog/server-route-health.mjs';
import { checkBlogSiteBaseline, readBlogSiteBaseline } from './blog/site-baseline.mjs';
import { blogWorkerSdk } from './blog/worker-source.ts';
import { createCatalogAcceptanceProof, finishCatalogAcceptance } from './catalog-acceptance.ts';
import {
  assertCatalogBuildInputCurrent,
  assertPrebuiltCatalogMode,
  versionFreshCatalogBuildSnapshot,
} from './catalog-build-input.ts';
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
import { loadCatalogPreparationEvidence } from './release/catalog-preparation-evidence.mjs';
import { recoverCatalogPreparation } from './release/catalog-preparation-recovery.mjs';
import { completeCatalogRegistration } from './release/catalog-registration.mjs';
import { createRendererSource } from './release/catalog-renderer-source.mjs';
import { unpackCatalogRenderer } from './release/catalog-renderer.mjs';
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
import { createGithubReadClient } from './release/github-read.mjs';
import { captureManagerHostingBackup } from './release/hosting-backup-reader.mjs';
import { identity, sha256 } from './release/input.mjs';
import { readObject } from './release/input.mjs';
import {
  createExclusiveLeaseHeartbeat,
  renewCurrentSiteLease,
} from './release/lease-heartbeat.mjs';
import { createPrivateArchive } from './release/private-archive.mjs';
import { publicBuildEnvironment, serverBlogBuild } from './release/public-build-env.mjs';
import { releaseRegionalDiagnostic } from './release/regional-coordinator.mjs';
import { assertOwnedArticleDrill } from './release/site-acceptance-scope.mjs';
import { readBuiltSite } from './release/site-build-record.mjs';
import {
  assertPublicSiteDeliveryFiles,
  assertSameAcceptedBlog,
  assertServerBlogRecoverySource,
  filesFromHostingBackup,
  filesFromSiteBuild,
  ownedSitePaths,
  retainSiteAssets,
} from './release/site-files.mjs';
import { createSiteGithubSource } from './release/site-github-source.mjs';
import { createSitePayload, siteArtifact } from './release/site-payload.mjs';
import { assertSiteDeliveryInvocation } from './release/site-policy.mjs';
import { createSiteRetention } from './release/site-retention.mjs';
import { deliverStaticContent } from './release/static-delivery.mjs';
function reportSiteStop(phase: string, error: Error) {
  console.error(
    JSON.stringify({
      event: 'site-delivery-stopped',
      phase,
      ...releaseRegionalDiagnostic(error),
      message: error.message,
    }),
  );
}
interface SiteObjectEntry {
  path: string;
  bytes: number;
  sha256: string;
  objectVersion?: { etag: string; lastModified: string };
}
const env = process.env;
const policy = assertSiteDeliveryInvocation(env);
assertPrebuiltCatalogMode(env);
const blogServer = serverBlogBuild(env);
if (blogServer && env.SITE_ARTICLE_TASK_ID)
  throw Error('Server Blog does not use a static article build task');
const codeSha = env.GITHUB_SHA ?? '';
if (!env.TENCENTCLOUD_SECRETID || !env.TENCENTCLOUD_SECRETKEY || !env.GITHUB_TOKEN)
  throw Error('Existing deployment credentials required');
await createSiteGithubSource({ token: env.GITHUB_TOKEN }).requireCI(codeSha, {
  ref: env.GITHUB_REF,
  event: env.GITHUB_EVENT_NAME,
  runId: env.GITHUB_RUN_ID,
  workflowRef: env.GITHUB_WORKFLOW_REF,
});
const adminRuntime = await readFunctionRuntimeState(policy.envId, 'admin');
assertBlogDeliveryOwnership(blogServer, adminRuntime.articleDeliveryMode);
const blogArticleCompat =
  blogServer && env.SITE_DELIVERY_BUILT_INPUT !== '1' && env.SITE_DELIVERY_MODE !== 'initialize'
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
const manager = new CloudBase({
  envId: policy.envId,
  region: policy.region,
  secretId: env.TENCENTCLOUD_SECRETID,
  secretKey: env.TENCENTCLOUD_SECRETKEY,
});
const provider = createCanaryProvider({ manager, policy });
await provider.controlPlane({ execute: true });
const sdk = blogWorkerSdk({
  env: policy.envId,
  region: policy.region,
  secretId: env.TENCENTCLOUD_SECRETID,
  secretKey: env.TENCENTCLOUD_SECRETKEY,
});
const db = sdk.database();
const archiveCos = new COS({
  SecretId: env.TENCENTCLOUD_SECRETID,
  SecretKey: env.TENCENTCLOUD_SECRETKEY,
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
  // One delivery moves ~40 recovery objects; check the bucket once per 10 minutes, not per object.
  policyCacheMs: 10 * 60 * 1000,
  slowLinkBytesPerSecond: 8 * 1024,
});
const retention = createSiteRetention({
  db,
  objects,
  policy,
  onEvent: (event: object) => console.log(JSON.stringify({ event: 'site-retention', ...event })),
});
const github = createSiteGithubSource({ token: env.GITHUB_TOKEN, retention });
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
}
if (env.SITE_PRODUCT_SOURCE === 'refresh' && !catalogConfig)
  throw Error('Enable all product writers before automatic refresh');
if (catalogConfig)
  for (const name of ['admin', 'alibaba-catalog-sync'])
    if (!(await readFunctionRuntimeState(policy.envId, name)).catalogSeoRecording)
      throw Error(`The actual ${name} runtime has not enabled catalog change recording`);
const programRestore = env.SITE_DELIVERY_MODE === 'restore' && Boolean(env.SITE_RENDERER_SHA);
if (programRestore && (!catalogConfig || env.SITE_PRODUCT_SOURCE !== 'refresh'))
  throw Error('Program restoration requires current catalog tracking and refresh inputs');
if (catalogConfig && env.SITE_DELIVERY_MODE === 'restore' && !programRestore)
  throw Error(
    'Historical content restoration is disabled while product recording is enabled; rebuild the approved program with current public data',
  );
if (
  env.SITE_PRODUCT_SOURCE === 'refresh' &&
  !programRestore &&
  env.SITE_CATALOG_BOOTSTRAP !== '1'
) {
  let pending = false;
  for (const collection of ['catalogSeoRequests', 'catalogSeoTasks']) {
    const result = await db
      .collection(collection)
      .where({ siteOrigin: policy.siteOrigin, state: 'pending' })
      .limit(1)
      .get();
    if (!Array.isArray(result.data)) throw Error('Catalog pending queue could not be read');
    pending ||= result.data.length > 0;
  }
  if (!pending) {
    console.log('No pending product changes. No website writes or build.');
    process.exit(0);
  }
}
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
if (env.SITE_RENDERER_SHA || env.SITE_PRODUCT_SOURCE === 'refresh') {
  const active = await db.collection('catalogSeoBuilders').doc('active').get();
  const activeRow = Array.isArray(active.data) ? active.data[0] : active.data;
  const rendererSha = env.SITE_RENDERER_SHA || activeRow?.codeSha;
  if (!/^[a-f0-9]{40}$/.test(rendererSha ?? ''))
    throw Error('An approved renderer SHA is required');
  const result = await db.collection('catalogSeoBuilders').doc(rendererSha).get();
  const approved = Array.isArray(result.data) ? result.data[0] : result.data;
  if (!approved || approved.codeSha !== rendererSha) throw Error('Renderer approval is absent');
  const source = await createRendererSource({ objects }).download(approved);
  const archiveFile = resolve('output/renderer-download.tar.gz');
  await mkdir(resolve('output'), { recursive: true });
  await writeFile(archiveFile, source.archive, { flag: 'wx', mode: 0o600 });
  const rendererRoot = resolve('output/approved-renderer');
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
let catalog: Awaited<ReturnType<typeof prepareCatalogRefresh>> | undefined;
const worker = createCloudBaseArticleReleaseWorker(db);
const automatic = env.SITE_ARTICLE_TASK_ID === 'auto';
let requestedTaskId = env.SITE_ARTICLE_TASK_ID ?? '';
if (env.SITE_DELIVERY_MODE === 'publish' && requestedTaskId === 'auto') {
  const uncertain = await db
    .collection('articleReleaseTasks')
    .where({ state: 'UNKNOWN' })
    .limit(1)
    .get();
  if (!Array.isArray(uncertain.data) || uncertain.data.length)
    throw Error('An earlier article publication requires readback');
  const queued = await db
    .collection('articleReleaseTasks')
    .where({ state: 'QUEUED' })
    .orderBy('createdAt', 'asc')
    .orderBy('_id', 'asc')
    .limit(1)
    .get();
  if (!Array.isArray(queued.data)) throw Error('Article queue read failed');
  requestedTaskId = queued.data[0]?._id ?? '';
  if (!requestedTaskId) {
    console.log('No queued articles. No site build, deployment lease or cloud writes.');
    process.exit(0);
  }
}
if (requestedTaskId && !/^release-[a-f0-9]{64}$/.test(requestedTaskId))
  throw Error('Invalid article task id');
const directory = resolve('output/site-delivery');
await mkdir(directory, { recursive: true });
const runId = `site-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`;
const releaseRegional = await createReleaseRegionalClient({
  manager,
  policy,
  ownerRunId: runId,
  runnerRef: `github:${policy.repository}:${env.GITHUB_RUN_ID}:attempt-${env.GITHUB_RUN_ATTEMPT}`,
  codeSha,
  directory: join(directory, 'release-regional'),
});
const coordinator = releaseRegional.coordinator;
let guard: Awaited<ReturnType<typeof coordinator.acquire>>;
try {
  if (catalogConfig) {
    const recoveryGithub = createGithubReadClient({ policy, token: env.GITHUB_TOKEN });
    const recovered = await recoverCatalogPreparation({
      coordinator,
      github: recoveryGithub,
      policy,
      functions: manager.functions,
      manager,
      onCleanup: (supplementalRecovery: Record<string, unknown>) =>
        writeFile(
          join(directory, 'preparation-cleanup.json'),
          JSON.stringify(supplementalRecovery, null, 2),
          { mode: 0o600 },
        ),
      readPreparationRun: (priorRunId: string) =>
        createCatalogSeoStore(db).get(
          'siteReleaseRuns',
          identity({ targetId: coordinator.targetId, runId: priorRunId }),
        ),
      loadEvidence: (input: {
        run: Record<string, unknown>;
        artifactName: string;
        regionalPath: string;
      }) =>
        loadCatalogPreparationEvidence({
          ...input,
          github: recoveryGithub,
          artifacts: new DefaultArtifactClient(),
          token: env.GITHUB_TOKEN,
          directory: join(
            directory,
            'preparation-evidence',
            input.regionalPath === 'release-regional/result.json' ? 'release' : 'catalog',
          ),
        }),
    });
    await writeFile(
      join(directory, 'preparation-check.json'),
      JSON.stringify(
        {
          state: recovered.state,
          baselineRunId: recovered.scope?.baseline?.sourceRunId ?? null,
          reconciliation: recovered.target?.lastReconciliation ?? null,
          websiteWrites: 0,
          businessWrites: 0,
        },
        null,
        2,
      ),
      { flag: 'wx', mode: 0o600 },
    );
  }
  guard = await coordinator.acquire({
    ownerRunId: runId,
    runnerRef: `github:${policy.repository}:${env.GITHUB_RUN_ID}:attempt-${env.GITHUB_RUN_ATTEMPT}`,
  });
} catch (error) {
  try {
    await releaseRegional.close();
  } catch (cleanupError) {
    reportSiteStop('release-cleanup', cleanupError as Error);
  }
  throw error;
}
let regional: Awaited<ReturnType<typeof createCatalogRegionalClient>> | undefined;
const failedInputs = new Map<string, Awaited<ReturnType<typeof github.downloadFailed>>>();
const failedInput = async (run: Awaited<ReturnType<typeof coordinator.runStatus>>) => {
  let input = failedInputs.get(run.runId);
  if (!input) {
    input = await github.downloadFailed(
      run,
      join(directory, `current-data-failed-${failedInputs.size + 1}`),
      run.runId,
    );
    failedInputs.set(run.runId, input);
  }
  return input;
};
const regionalCatalog = async () => {
  if (!regional)
    regional = await createCatalogRegionalClient({
      manager,
      policy,
      runId,
      codeSha,
      runnerRef: `github:${policy.repository}:${env.GITHUB_RUN_ID}:attempt-${env.GITHUB_RUN_ATTEMPT}`,
      guard,
      directory: join(directory, 'regional'),
      requestHash: catalogRegionalRequestHash,
      withLease: (operation: () => Promise<unknown>) => heartbeat.withLease(operation),
    });
  return regional;
};
let claim: ClaimedArticleRelease | undefined;
let deploying = false;
let releaseCleanupFailure: unknown;
const renewLease = async () => {
  await renewCurrentSiteLease({
    coordinator,
    getGuard: () => guard,
    runnerRef: `github:${policy.repository}:${env.GITHUB_RUN_ID}:attempt-${env.GITHUB_RUN_ATTEMPT}`,
    acceptedRunIds: [runId, `${runId}-baseline`],
  });
  if (claim) await worker.renew(claim.guard);
};
let heartbeat = createExclusiveLeaseHeartbeat({ renew: renewLease });
const check = () => heartbeat.check();
async function command(
  bin: string,
  args: string[],
  cwd = process.cwd(),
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
      code === 0 ? done() : reject(Error(`Site build/check failed (${code})`)),
    );
  });
  check();
}
async function verifyPublicDelivery({
  action,
  requireCategoryPages = false,
}: { action: string; requireCategoryPages?: boolean }) {
  if (['publish', 'initialize', 'reconcile'].includes(action)) {
    const publicEnv = {
      PATH: env.PATH,
      HOME: env.HOME,
      CI: 'true',
      GITHUB_ACTIONS: 'true',
      E2E_SITE_URL: policy.siteOrigin,
      E2E_API_URL: `https://${policy.envId}.service.tcloudbase.com`,
      E2E_SEO_PUBLIC_LIVE: '1',
      E2E_REQUIRE_CATALOG_PAGES: requireCategoryPages ? '1' : '0',
      E2E_BLOG_DELIVERY_MODE: blogServer ? 'server' : 'static',
      E2E_RECORD_ARTIFACTS: '0',
      ...(claim
        ? {
            E2E_EXPECT_ARTICLE_PATH: `/blog/${claim.task.slug}/`,
            E2E_EXPECT_ARTICLE_STATUS: claim.task.operation === 'withdraw' ? '404' : '200',
            E2E_EXPECT_ARTICLE_TITLE: claim.candidate?.content.title ?? '',
          }
        : {}),
    };
    await new Promise<void>((done, reject) => {
      const child = spawn(
        resolve('node_modules/.bin/playwright'),
        ['test', 'tests/e2e/seo-public-live.spec.ts', '--project=chromium', '--retries=0'],
        { cwd: process.cwd(), env: publicEnv, stdio: 'inherit' },
      );
      child.once('error', reject);
      child.once('exit', (code) =>
        code === 0 ? done() : reject(Error('Real public browser acceptance failed')),
      );
    });
    if (env.SITE_DELIVERY_FAULT === 'after-upload')
      throw Error('Authorized acceptance drill after verified candidate delivery');
  } else {
    if (!(await auditHostingContract(policy.siteOrigin)).passed)
      throw Error('Restored website status/cache check failed');
  }
}
const root = process.cwd();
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
  const source = await github.download(artifact.artifactId, destination, {
    acceptedRunId: artifact.runId,
    currentRunId: env.GITHUB_RUN_ID,
  });
  const input = siteArtifact({
    directory: destination,
    policy,
    run: source,
    acceptedSeal: run.accepted.seals.static,
    retainedProof: source.retainedProof ?? null,
  });
  if (blogServer) assertServerBlogRecoverySource(input);
  await retention.save(input);
  acceptedCache.set(artifact.artifactId, input);
  return input;
}
async function archivePayload(payload: string, prefix: string) {
  const files: string[] = [];
  async function walk(path: string) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const file = join(path, entry.name);
      if (entry.isDirectory()) await walk(file);
      else if (entry.isFile()) files.push(file);
      else throw Error('Non-file archive member');
    }
  }
  await walk(payload);
  check();
  const artifact = await new DefaultArtifactClient().uploadArtifact(
    `${prefix}-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`,
    files,
    payload,
    { retentionDays: 90 },
  );
  if (!artifact.id || !artifact.digest) throw Error('Static artifact was not durably archived');
  const destination = `${payload}-download`;
  const run = await github.download(String(artifact.id), destination, {
    currentRunId: env.GITHUB_RUN_ID,
  });
  check();
  const input = siteArtifact({
    directory: destination,
    policy,
    run,
    retainedProof: run.retainedProof ?? null,
  });
  await retention.save(input);
  return input;
}
try {
  const status = await coordinator.status({ scopeKey: 'site' });
  if (
    status.pendingStep ||
    status.target.currentRunId ||
    (status.target.dirtyRunId && env.SITE_DELIVERY_MODE !== 'restore' && !catalogConfig)
  )
    throw Error('An earlier delivery requires readback before another publication');
  if (blogServer) await assertServerBlogReady(policy.siteOrigin);
  let baseline = status.scope.baseline
    ? await loadAccepted(await coordinator.runStatus(status.scope.baseline.sourceRunId))
    : null;
  if (env.SITE_DELIVERY_MODE === 'initialize' && (!blogServer || !baseline))
    throw Error('A server Blog and an existing accepted website are required before checkpointing');
  if (automatic && baseline?.envelope.codeSha !== codeSha)
    throw Error('The content executor must match the currently accepted website code');
  const productFile = join(directory, 'product-snapshot.json');
  const acceptedProductImagePresentation = () => {
    if (!baseline) return null;
    const value = JSON.parse(
      readObject(baseline.directory, 'compatibility.json').toString(),
    ).productImagePresentation;
    if (value === undefined) return null;
    const snapshot = JSON.parse(
      readObject(baseline.directory, baseline.envelope.snapshotPath).toString(),
    );
    return decodeProductSnapshotImages(value, snapshot);
  };
  // Work on a copy: the verified recovery package must remain byte-for-byte intact.
  const acceptedProductInput = async () => {
    if (!baseline) throw Error('Accepted site input is required');
    const file = join(directory, 'accepted-product-snapshot.json');
    await writeFile(file, readObject(baseline.directory, 'product-snapshot.json'), { flag: 'wx' });
    const images = acceptedProductImagePresentation();
    if (images) await writeFile(`${file}.images.json`, JSON.stringify(images), { flag: 'wx' });
    return file;
  };
  const built =
    env.SITE_DELIVERY_BUILT_INPUT === '1'
      ? readBuiltSite({
          codeSha,
          dist: 'apps/site/dist',
          productFile: 'output/seo-release/product-snapshot.json',
          productSourceFile: 'output/seo-release/product-source.json',
          blogFile: 'output/seo-release/blog/snapshot.json',
          blogDelivery: blogServer ? 'server' : 'static',
          recordFile: 'output/seo-release/build-record.json',
        })
      : null;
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
  if (!baseline) {
    if (env.SITE_DELIVERY_MODE === 'restore') throw Error('No accepted site version exists');
    check();
    const backupPath = join(directory, 'before');
    const backup = await captureManagerHostingBackup({
      provider,
      target: provider.target,
      output: backupPath,
    });
    const beforeInventory = JSON.parse(
      await readFile(join(backupPath, 'inventory-before.json'), 'utf8'),
    );
    const objectProofs = backup.entries.map((e) => ({
      ...e,
      ...beforeInventory.entries.find((p: { path: string }) => p.path === e.path),
    }));
    const payload = join(directory, 'baseline');
    createSitePayload({
      directory: payload,
      policy,
      configuration: backup.configuration,
      codeSha,
      releaseId: `${runId}-baseline`,
      objectProofs,
      files: filesFromHostingBackup(backup, join(backupPath, 'files')),
      snapshot: {
        siteOrigin: policy.siteOrigin,
        purpose: 'legacy-public-inventory',
        capture: 'existing-site-before-first-release',
      },
    });
    const input = await archivePayload(payload, 'site-baseline');
    input.ownedPaths = ownedSitePaths(input, null);
    const adopted = await deliverStaticContent(
      {
        coordinator,
        provider,
        guard,
        runId: `${runId}-baseline`,
        input,
        loadAccepted,
        mode: 'adopt',
        publicProductPaths,
        readPublicProductPaths,
        postCheck: verifyPublicDelivery,
        onStop: reportSiteStop,
      },
      { policy, scopeKey: 'site' },
    );
    if (adopted.status !== 'accepted')
      throw Error('Current site could not be accepted without writes');
    // Drain the old renewal before acquiring the next fence.
    await heartbeat.stop();
    heartbeat.check();
    const next = await coordinator.acquire({
      ownerRunId: runId,
      runnerRef: `github:${policy.repository}:${env.GITHUB_RUN_ID}:attempt-${env.GITHUB_RUN_ATTEMPT}`,
    });
    guard = next;
    heartbeat = createExclusiveLeaseHeartbeat({ renew: renewLease });
    regional?.setGuard(guard);
    const accepted = await coordinator.status({ scopeKey: 'site' });
    baseline = await loadAccepted(await coordinator.runStatus(accepted.scope.baseline.sourceRunId));
  }
  if (env.SITE_DELIVERY_MODE === 'initialize') {
    if (!blogServer || !baseline)
      throw Error('An existing accepted site and ready server Blog are required');
    const observed = await readBlogSiteBaseline();
    const configuration = await provider.readConfiguration();
    assertBlogConfigurationCheckpoint(
      baseline.staticManifest.configuration,
      configuration,
      policy.siteOrigin,
      { allowHttpsUpgrade: true },
    );
    const payload = join(directory, 'checkpoint');
    createSitePayload({
      directory: payload,
      blogDelivery: baseline.staticManifest.blog?.delivery ?? 'static',
      policy,
      configuration,
      codeSha,
      releaseId: `${runId}-checkpoint`,
      files: new Map(
        baseline.staticManifest.entries.map((entry: SiteObjectEntry) => [
          entry.path,
          readObject(baseline.directory, entry.path),
        ]),
      ),
      snapshot: JSON.parse(
        readObject(baseline.directory, baseline.envelope.snapshotPath).toString(),
      ),
      productImagePresentation: acceptedProductImagePresentation(),
      objectProofs: baseline.staticManifest.entries.flatMap((entry: SiteObjectEntry) =>
        entry.objectVersion ? [{ ...entry, ...entry.objectVersion }] : [],
      ),
    });
    const checkpoint = await archivePayload(payload, 'site-baseline');
    checkpoint.ownedPaths = ownedSitePaths(checkpoint, baseline);
    const result = await deliverStaticContent(
      {
        coordinator,
        provider,
        guard,
        runId,
        input: checkpoint,
        loadAccepted,
        requireUnchangedFiles: true,
        publicProductPaths,
        readPublicProductPaths,
        postCheck: async () => {
          await checkBlogSiteBaseline(observed);
          await assertServerBlogReady(policy.siteOrigin);
          if (!(await auditHostingContract(policy.siteOrigin)).passed)
            throw Error('Unchanged site status/cache check failed');
        },
        onStop: reportSiteStop,
      },
      { policy, scopeKey: 'site' },
    );
    await writeFile(
      join(directory, 'result.json'),
      JSON.stringify(
        {
          ...result,
          operation: 'unchanged-site-checkpoint',
          copiedFrom: baseline.envelope.releaseId,
          websiteWrites: 0,
        },
        null,
        2,
      ),
      { flag: 'wx' },
    );
    if (result.status !== 'accepted') throw Error(`Site checkpoint: ${result.status}`);
  } else if (env.SITE_DELIVERY_MODE === 'restore' && !programRestore) {
    const sourceRunId = env.SITE_RESTORE_RUN_ID ?? '';
    if (!/^[A-Za-z0-9:_-]{1,200}$/.test(sourceRunId))
      throw Error('Exact accepted site run required');
    const target = await loadAccepted(await coordinator.runStatus(sourceRunId));
    if (blogArticleCompat) {
      assertRestoredArtifactArticleCompatibility({ artifact: target, compat: blogArticleCompat });
    }
    if (!blogServer) assertSameAcceptedBlog(target, baseline);
    const failedCandidates = [];
    let failedRunId = status.target.dirtyRunId;
    const seenFailures = new Set();
    while (failedRunId) {
      if (seenFailures.has(failedRunId) || failedCandidates.length >= 16)
        throw Error('Invalid or excessive recovery chain');
      seenFailures.add(failedRunId);
      const run = await coordinator.runStatus(failedRunId);
      const input = await github.downloadFailed(
        run,
        join(directory, `failed-candidate-${failedCandidates.length}`),
        failedRunId,
      );
      failedCandidates.push({ run, input });
      failedRunId = run.failedRunId;
    }
    target.ownedPaths = [
      ...new Set([
        ...ownedSitePaths(target, baseline),
        ...failedCandidates.flatMap((c) => ownedSitePaths(c.input, baseline)),
      ]),
    ];
    const result = await deliverStaticContent(
      {
        coordinator,
        provider,
        guard,
        runId,
        input: target,
        failedCandidates: failedCandidates.length ? failedCandidates : null,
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
    });
    if (result.status !== 'accepted') throw Error(`Site restore: ${result.status}`);
  } else {
    const uncertain = await db
      .collection('articleReleaseTasks')
      .where({ state: 'UNKNOWN' })
      .limit(1)
      .get();
    if (!Array.isArray(uncertain.data) || uncertain.data.length)
      throw Error('An article publication requires technical readback first');
    if (env.SITE_DELIVERY_FAULT === 'after-upload') {
      const rows = await db
        .collection('articleReleaseTasks')
        .where({ _id: requestedTaskId })
        .limit(1)
        .get();
      assert(Array.isArray(rows.data) && rows.data.length === 1, 'Exact owned drill task required');
      const task = rows.data[0];
      assert(
        typeof task.articleId === 'string' && /^[A-Za-z0-9:_-]{1,128}$/.test(task.articleId),
        'Invalid drill article identity',
      );
      const drafts = await db
        .collection('articleDrafts')
        .where({ _id: task.articleId })
        .limit(1)
        .get();
      assert(
        Array.isArray(drafts.data) && drafts.data.length === 1,
        'Exact owned drill draft required',
      );
      assertOwnedArticleDrill({ taskId: requestedTaskId, task, draft: drafts.data[0].draft });
    }
    if (requestedTaskId) claim = await worker.claim(requestedTaskId, runId);
    if (catalogConfig) {
      const recovery = await recoverStoppedCatalogDelivery({
        coordinator,
        regional: await regionalCatalog(),
        github: createGithubReadClient({ policy, token: env.GITHUB_TOKEN }),
        policy,
        readSteps: async (stoppedRunId: string) => {
          const result = await db
            .collection('siteReleaseSteps')
            .where({ runId: stoppedRunId, kind: 'write' })
            .limit(1000)
            .get();
          if (!Array.isArray(result.data)) throw Error('Stopped release steps were not read');
          return result.data;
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
        loadCandidate: failedInput,
        loadEvidence: (context: { githubRun: Record<string, unknown>; artifactName: string }) =>
          loadCatalogPreparationEvidence({
            github: createGithubReadClient({ policy, token: env.GITHUB_TOKEN }),
            artifacts: new DefaultArtifactClient(),
            token: env.GITHUB_TOKEN,
            directory: join(directory, 'stopped-catalog-evidence'),
            run: context.githubRun,
            artifactName: context.artifactName,
            regionalPath: 'regional/result.json',
          }),
        verifyQuiescence: async (context: {
          githubRunId: string;
          attempt: string;
          [key: string]: unknown;
        }) => {
          await assertStoppedFunctionsAbsent(manager.functions, [
            `seo-catalog-region-${context.githubRunId}-${context.attempt}`,
            `seo-release-region-${context.githubRunId}-${context.attempt}`,
          ]);
          return {
            ...context,
            functionsAbsent: true,
            oldJobCompleted: true,
            checkedAt: Date.now(),
          };
        },
        onProgress: (progress: Record<string, unknown>) =>
          writeFile(
            join(directory, 'stopped-catalog-recovery.json'),
            JSON.stringify(progress, null, 2),
            { mode: 0o600 },
          ),
      });
      await writeFile(
        join(directory, 'stopped-catalog-recovery.json'),
        JSON.stringify(recovery, null, 2),
        { mode: 0o600 },
      );
    }
    if (env.SITE_CATALOG_BOOTSTRAP === '1') {
      if (!catalogConfig || !baseline || !renderer)
        throw Error(
          'Catalog bootstrap requires checked writers, an accepted public snapshot and an archived program',
        );
      const snapshot = JSON.parse(
        readObject(baseline.directory, 'product-snapshot.json').toString(),
      );
      if (!Array.isArray(snapshot.products))
        throw Error('Accept an initial full product snapshot before enabling change tracking');
      const ids = [
        ...publicProductPaths.map((path) => {
          const match = /^\/products\/p-([A-Za-z0-9_-]{1,200})\/$/.exec(path);
          if (!match) throw Error('Invalid public product path');
          return match[1];
        }),
        ...snapshot.products.map((item: { product: { _id: string } }) => item.product._id),
      ];
      const result = await (await regionalCatalog()).seed(ids, catalogConfig);
      console.log(
        JSON.stringify({ operation: 'seed-existing-product-pages', ...result, businessWrites: 0 }),
      );
    }
    if (catalogConfig) catalog = await (await regionalCatalog()).prepare(catalogConfig);
    if (built && catalogConfig && catalog) {
      const captured = JSON.parse(await readFile('output/seo-release/product-source.json', 'utf8'));
      assert(captured.source === env.SITE_PRODUCT_SOURCE, 'Product source changed after capture');
      assert(captured.source === 'fresh' || captured.source === 'accepted');
      assertCatalogBuildInputCurrent({
        config: catalogConfig,
        source: captured.source,
        snapshot: await readFile('output/seo-release/product-snapshot.json'),
        proof: captured.catalog,
        current: catalog,
      });
    }
    if (env.SITE_PRODUCT_SOURCE === 'refresh' || env.SITE_CATALOG_BOOTSTRAP === '1') {
      if (!catalog || !baseline)
        throw Error('A current accepted snapshot and checked requests are required');
      if (!renderer) throw Error('Content refresh requires an approved archived renderer');
      const previousProgram = JSON.parse(
        readObject(baseline.directory, 'compatibility.json').toString(),
      ).renderer?.codeSha;
      if (
        !programRestore &&
        env.SITE_CATALOG_BOOTSTRAP !== '1' &&
        previousProgram &&
        previousProgram !== renderer.proof.codeSha
      )
        throw Error('Automatic content refresh cannot switch the accepted renderer program');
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
    } else if (built) {
      await writeFile(productFile, await readFile('output/seo-release/product-snapshot.json'), {
        flag: 'wx',
      });
      try {
        await writeFile(
          `${productFile}.images.json`,
          await readFile('output/seo-release/product-snapshot.json.images.json'),
          { flag: 'wx' },
        );
      } catch (error) {
        if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'))
          throw error;
      }
    } else if (env.SITE_PRODUCT_SOURCE === 'accepted') {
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
    const accepted = blogServer ? [] : await readAcceptedArticles(db);
    let files: Map<string, Buffer>;
    if (built) {
      if (!blogServer) {
        const exported = JSON.parse(
          await readFile('output/seo-release/blog/snapshot.json', 'utf8'),
        );
        const articles = accepted;
        assert.deepEqual(
          exported,
          {
            schemaVersion: 1,
            purpose: 'public',
            siteOrigin: policy.siteOrigin,
            total: articles.length,
            articles,
          },
          'Accepted articles changed after the normal site build',
        );
      }
      files = built;
    } else {
      let blogFile = '';
      if (!blogServer) {
        const blogDir = join(directory, 'blog');
        await mkdir(blogDir);
        const input = claim ? articleReleaseBuildInput(claim, accepted, policy.siteOrigin) : null;
        const articles =
          claim && input ? prepareArticleBuild(input.release, claim.task.id) : accepted;
        const assertFileId = (id: string) => {
          if (!id.startsWith(`cloud://${policy.envId}.`) || !id.includes('/articles/'))
            throw Error('Foreign Blog media');
        };
        await writeBlogArticleAssets({ db, sdk, articles, directory: blogDir, assertFileId });
        blogFile = join(blogDir, claim ? 'release.json' : 'snapshot.json');
        await writeFile(
          blogFile,
          JSON.stringify(
            input ?? {
              schemaVersion: 1,
              purpose: 'public',
              siteOrigin: policy.siteOrigin,
              total: articles.length,
              articles,
            },
          ),
          { flag: 'wx' },
        );
      }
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
      const dist = join(buildRoot, 'apps/site/.astro/formal-site-delivery/site');
      await command(
        join(buildRoot, 'apps/site/node_modules/.bin/astro'),
        ['build', '--outDir', dist],
        join(buildRoot, 'apps/site'),
        {
          SEO_CATALOG_SNAPSHOT: productFile,
          ...(renderer ? { CHANNEL_BUILD_SHA: renderer.proof.codeSha } : {}),
          SEO_BLOG_SNAPSHOT: claim ? '' : blogFile,
          SEO_BLOG_RELEASE_INPUT: claim ? blogFile : '',
          SEO_BLOG_TASK_ID: claim?.task.id ?? '',
          BLOG_SERVER_ENABLED: blogServer ? '1' : '0',
          ...(blogArticleCompat
            ? { PUBLIC_ARTICLE_CONTENT_VERSION: String(blogArticleCompat.builtAdminUiVersion) }
            : {}),
          // The articles-only workspace is for local development, never the deployed admin.
          PUBLIC_BLOG_WORKSPACE: '0',
        },
      );
      files = filesFromSiteBuild(dist);
      if (blogArticleCompat) assertIsolatedV1SiteBuild(files, blogArticleCompat);
    }
    files = retainSiteAssets(files, baseline);
    assertPublicSiteDeliveryFiles(files, env.PUBLIC_AI_API_BASE_URL);
    const payload = join(directory, 'candidate');
    createSitePayload({
      directory: payload,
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
    const candidate = await archivePayload(payload, 'site-payload');
    candidate.ownedPaths = ownedSitePaths(candidate, baseline);
    check();
    assert.deepEqual(
      (await readPublicProductPaths()).sort(),
      snapshotPaths.sort(),
      'Public inventory changed during the build; no candidate upload started',
    );
    if (claim) {
      await worker.markDeploying(claim.guard);
      deploying = true;
    }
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
      const input = await failedInput(run);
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
              // A historical snapshot would undo public content; retry a current-data candidate instead.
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
          owner: {
            ownerRunId: runId,
            runnerRef: `github:${policy.repository}:${env.GITHUB_RUN_ID}:attempt-${env.GITHUB_RUN_ATTEMPT}`,
          },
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
                executorRef: env.GITHUB_REF?.slice(11),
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
                    executorRef: env.GITHUB_REF?.slice(11),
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
      } else if (renderer)
        await activateCatalogRenderer({
          db,
          proof: renderer.proof,
          runId,
          executorSha: codeSha,
          executorRef: env.GITHUB_REF?.slice(11),
          finishCatalog,
        });
      else await finishCatalog?.();
    }
    if (claim) {
      if (result.status === 'accepted' && result.receipt)
        await worker.complete(claim.guard, result.receipt);
      else if (result.status === 'restored' && result.receipt)
        await worker.restored(claim.guard, result.receipt);
      else if (result.status === 'not-written') await worker.notWritten(claim.guard);
      else await worker.markUnknown(claim.guard);
    }
    await writeFile(
      join(directory, 'result.json'),
      JSON.stringify(
        {
          ...result,
          articleTaskId: claim?.task.id ?? null,
          products: publicProductPaths.length,
          productSource: env.SITE_PRODUCT_SOURCE ?? 'fresh',
          renderer: renderer?.proof ?? null,
          programRestore,
        },
        null,
        2,
      ),
      { flag: 'wx' },
    );
    if (result.status !== 'accepted') throw Error(`Site publication: ${result.status}`);
  }
} catch (error) {
  await heartbeat.stop();
  if (claim) {
    try {
      if (deploying) await worker.markUnknown(claim.guard);
      else await worker.failBuild(claim.guard);
    } catch {}
  }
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
