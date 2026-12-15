import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import CloudBase from '@cloudbase/manager-node';
import COS from 'cos-nodejs-sdk-v5';
import { ARTICLE_CONTENT_VERSION } from '../packages/articles/src/article.ts';
import { readFunctionRuntimeState } from './blog/runtime-health.mjs';
import { blogWorkerSdk } from './blog/worker-source.ts';
import { resolveBlogArticleCompatibility } from './release/blog-article-compat.mjs';
import { createRendererSource } from './release/catalog-renderer-source.mjs';
import { RENDERER_RUNTIME, packCatalogRenderer } from './release/catalog-renderer.mjs';
import { ARCHIVE_COS_OPTIONS, createCosArchiveTransfer } from './release/cos-archive-transfer.mjs';
import { sha256 } from './release/input.mjs';
import { createLocalSiteIdentity, verifyLocalTestSource } from './release/local-site-source.mjs';
import { createPrivateArchive } from './release/private-archive.mjs';
import { serverBlogBuild } from './release/public-build-env.mjs';
import { SITE_DELIVERY_POLICY as policy } from './release/site-policy.mjs';

const env = process.env;
if (
  env.GITHUB_ACTIONS === 'true' ||
  env.LOCAL_SITE_RELEASE !== '1' ||
  env.SITE_DELIVERY_CONFIRM !== 'FORMAL_SITE_ONLY' ||
  env.TCB_ENV_ID !== policy.envId ||
  !env.TENCENTCLOUD_SECRETID ||
  !env.TENCENTCLOUD_SECRETKEY ||
  !/^[a-f0-9]{40}$/.test(env.LOCAL_SITE_SHA ?? '')
)
  throw Error('Approved local renderer archive invocation required');

if (process.versions.node !== RENDERER_RUNTIME.node)
  throw Error(
    `Local renderer archive requires Node ${RENDERER_RUNTIME.node}; found ${process.versions.node}`,
  );

const codeSha = env.LOCAL_SITE_SHA as string;
verifyLocalTestSource({ codeSha, requireCleanWorktree: true });

if (serverBlogBuild(env)) {
  const adminRuntime = await readFunctionRuntimeState(policy.envId, 'admin');
  const compat = await resolveBlogArticleCompatibility({
    siteOrigin: policy.siteOrigin,
    required: ARTICLE_CONTENT_VERSION,
    liveAdminVersion: adminRuntime.articleContentVersion,
    liveAdminReleaseId: adminRuntime.releaseId,
    repository: policy.repository,
    githubToken: env.GITHUB_TOKEN ?? null,
    allowSiteOnlyIsolation: true,
  });
  console.log(JSON.stringify({ event: 'blog-article-compatibility', ...compat }));
}

const localId = createLocalSiteIdentity();
const directory = resolve(`output/local-catalog-renderer/${localId.releaseToken}`);
await mkdir(resolve('output/local-catalog-renderer'), { recursive: true });
const manifest = packCatalogRenderer({ codeSha, directory });

const config = {
  env: policy.envId,
  region: policy.region,
  secretId: env.TENCENTCLOUD_SECRETID,
  secretKey: env.TENCENTCLOUD_SECRETKEY,
  ...(env.TENCENTCLOUD_SESSIONTOKEN ? { token: env.TENCENTCLOUD_SESSIONTOKEN } : {}),
};
const sdk = blogWorkerSdk({
  env: policy.envId,
  region: policy.region,
  secretId: env.TENCENTCLOUD_SECRETID,
  secretKey: env.TENCENTCLOUD_SECRETKEY,
  ...(env.TENCENTCLOUD_SESSIONTOKEN ? { sessionToken: env.TENCENTCLOUD_SESSIONTOKEN } : {}),
});
const manager = new CloudBase({ ...config, envId: policy.envId });
const db = sdk.database();
const archiveCos = new COS({
  SecretId: env.TENCENTCLOUD_SECRETID,
  SecretKey: env.TENCENTCLOUD_SECRETKEY,
  ...(env.TENCENTCLOUD_SESSIONTOKEN ? { SecurityToken: env.TENCENTCLOUD_SESSIONTOKEN } : {}),
  ...ARCHIVE_COS_OPTIONS,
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
  onTransfer: (event: unknown) =>
    console.log(JSON.stringify({ event: 'private-archive-transfer', ...(event as object) })),
});

const source = createRendererSource({ objects });
const row = db.collection('catalogSeoBuilders').doc(codeSha);
const before = await row.get();
const existing = Array.isArray(before.data) ? before.data[0] : before.data;
const manifestBytes = Buffer.from(JSON.stringify(manifest));
const manifestSha256 = sha256(manifestBytes);
let approved = existing;
if (existing) {
  if (
    existing.codeSha !== codeSha ||
    existing.manifestSha256 !== manifestSha256 ||
    existing.archiveSha256 !== manifest.archive.sha256
  )
    throw Error('An existing renderer approval differs; no replacement allowed');
  await source.download(existing);
} else {
  const manifestObject = await objects.put(manifestBytes);
  const archiveObject = await objects.put(await readFile(resolve(directory, 'renderer.tar.gz')));
  approved = {
    schemaVersion: 1,
    codeSha,
    manifestSha256,
    archiveSha256: manifest.archive.sha256,
    manifestObject,
    archiveObject,
    sourceRunId: localId.releaseToken,
    runtime: manifest.runtime,
    inputSchema: 1,
  };
  await source.download(approved);
  await row.set(approved);
}
const after = await row.get();
const verified = Array.isArray(after.data) ? after.data[0] : after.data;
if (
  !verified ||
  verified.manifestSha256 !== manifestSha256 ||
  verified.archiveSha256 !== manifest.archive.sha256 ||
  verified.archiveObject?.fileID !== approved.archiveObject.fileID
)
  throw Error('Renderer approval write needs readback');
await writeFile(
  resolve(directory, 'receipt.json'),
  JSON.stringify(
    {
      ...approved,
      localSource: true,
      downloadedAndVerified: true,
      websiteWrites: 0,
    },
    null,
    2,
  ),
  { flag: 'wx', mode: 0o600 },
);
console.log(
  `Renderer ${codeSha} privately archived from local verified test commit (${localId.releaseToken}) and read back. Website unchanged.`,
);
