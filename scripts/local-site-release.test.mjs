import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  configuration,
  errorHtml,
  httpFixture,
  objectResponse,
} from './release-hosting-fixtures.mjs';
import { memoryStore } from './release-state-fixtures.mjs';
import {
  assertIsolatedV1SiteBuild,
  assertRendererArticleCompatibility,
  assertRestoredArtifactArticleCompatibility,
  resolveBlogArticleCompatibility,
} from './release/blog-article-compat.mjs';
import { activateCatalogRenderer } from './release/catalog-activation.mjs';
import { recoverStoppedCatalogDelivery } from './release/catalog-stopped-recovery.mjs';
import {
  hostingBatchBeforeHash,
  hostingBatchHash,
  hostingRemovalHash,
} from './release/hosting-batches.mjs';
import { sha256 } from './release/input.mjs';
import { normalizePolicy, validateComposition } from './release/ledger.mjs';
import {
  LOCAL_SITE_EVENT,
  LOCAL_SITE_TRUSTED_REF,
  LOCAL_SITE_WORKFLOW_PATH,
  assertLocalSiteDeliveryInvocation,
  createLocalSiteIdentity,
  verifyLocalTestSource,
} from './release/local-site-source.mjs';
import { recoverStoppedLocalSiteDelivery } from './release/local-stopped-recovery.mjs';
import { validateReleaseRegionalConfig } from './release/regional-coordinator.mjs';
import { ownedSitePaths, retainSiteAssets } from './release/site-files.mjs';
import { createSiteGithubSource } from './release/site-github-source.mjs';
import { createSitePayload, siteArtifact } from './release/site-payload.mjs';
import { SITE_DELIVERY_POLICY } from './release/site-policy.mjs';
import { createSiteRetention } from './release/site-retention.mjs';
import { createReleaseCoordinator } from './release/state.mjs';
import { deliverStaticContent } from './release/static-delivery.mjs';

const { require: tsxRequire } = createRequire(
  new URL('../apps/site/package.json', import.meta.url),
)('tsx/cjs/api');
const { idleCatalogSeoControl } = tsxRequire(
  '../packages/db/src/catalog-seo-control.ts',
  import.meta.url,
);

const policy = SITE_DELIVERY_POLICY;
const OLD_SHA = 'f83e0c2e980d4f6d6f6bc57c79635591629c8487';
const LOCAL_SHA = 'ef6b23ebc747c782aff47c939e6402bc3e5b63e1';
const NEXT_CI_SHA = '1111111111111111111111111111111111111111';

function siteFileMap(overrides = {}) {
  const base = {
    'index.html': '<html><body>home</body></html>',
    'errors/not-found.html': errorHtml,
    'robots.txt': `User-agent: *\nSitemap: ${policy.siteOrigin}/sitemap-index.xml\n`,
    'sitemap-index.xml': `<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>${policy.siteOrigin}/sitemap-0.xml</loc></sitemap><sitemap><loc>${policy.siteOrigin}/blog/sitemap.xml</loc></sitemap></sitemapindex>`,
    'sitemap-0.xml': `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${policy.siteOrigin}/</loc></url></urlset>`,
    ...overrides,
  };
  return new Map(Object.entries(base).map(([k, v]) => [k, Buffer.from(v)]));
}

function memoryRetention(t) {
  const rows = new Map();
  const blobs = new Map();
  const db = {
    collection: (name) => ({
      doc: (id) => ({
        get: async () => ({
          data: rows.has(`${name}/${id}`) ? [structuredClone(rows.get(`${name}/${id}`))] : [],
        }),
        set: async (value) => {
          rows.set(`${name}/${id}`, structuredClone(value));
          return { updated: 1 };
        },
      }),
    }),
  };
  const objects = {
    put: async (bytes) => {
      const buf = Buffer.from(bytes);
      const digest = sha256(buf);
      const fileID = `cloud://${policy.envId}.${policy.archiveBucket}/seo-recovery/objects/${digest}.bin`;
      blobs.set(fileID, buf);
      return { fileID, bytes: buf.length, sha256: digest };
    },
    get: async (obj) => {
      const buf = blobs.get(obj.fileID);
      if (!buf)
        throw Object.assign(Error('ARCHIVE_OBJECT_NOT_FOUND'), {
          code: 'ARCHIVE_OBJECT_NOT_FOUND',
        });
      return Buffer.from(buf);
    },
    stat: async (obj) => {
      const buf = blobs.get(obj.fileID);
      if (!buf)
        throw Object.assign(Error('ARCHIVE_OBJECT_NOT_FOUND'), {
          code: 'ARCHIVE_OBJECT_NOT_FOUND',
        });
      return { bytes: buf.length, etag: `"${createHash('md5').update(buf).digest('hex')}"` };
    },
  };
  const events = [];
  const retention = createSiteRetention({
    db,
    objects,
    policy,
    onEvent: (event) => events.push(event),
  });
  const root = mkdtempSync(join(tmpdir(), 'local-site-release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, db, rows, blobs, retention, events };
}

async function hostingHarness(t) {
  const { root, db, rows, retention, events } = memoryRetention(t);
  const config = configuration();
  config.website.CdnDomain = 'supplychainsai.com';
  config.gateway.Domains[0].Domain = 'supplychainsai.com';
  const files = new Map();
  const times = new Map();
  const writes = [];
  let clock = 0;
  const etag = (bytes) => `"${createHash('md5').update(bytes).digest('hex')}"`;
  const stamp = () => new Date(Date.UTC(2026, 11, 15, 0, 0, ++clock)).toISOString();
  const http = await httpFixture(t, (req, res) => {
    let p = new URL(req.url, 'http://localhost').pathname.slice(1);
    if (!p || p.endsWith('/')) p += 'index.html';
    const body = files.get(p) ?? Buffer.from(errorHtml);
    objectResponse(req, res, {
      body,
      status: files.has(p) ? 200 : 404,
      etag: etag(body),
      cache: 'no-store',
      mime: p.endsWith('.xml')
        ? 'application/xml'
        : p.endsWith('.json')
          ? 'application/json'
          : p.endsWith('.js')
            ? 'application/javascript'
            : 'text/html',
    });
  });
  const provider = {
    target: { envId: policy.envId, site: policy.siteOrigin },
    readConfiguration: async () => structuredClone(config),
    readInventory: async () =>
      [...files].map(([path, b]) => ({
        path,
        bytes: b.length,
        etag: etag(b),
        lastModified: times.get(path) ?? stamp(),
      })),
    upload: async (path, bytes) => {
      writes.push(['put', path]);
      files.set(path, Buffer.from(bytes));
      times.set(path, stamp());
      return { terminal: true };
    },
    uploadBatch: async (members) => {
      await Promise.all(members.map(({ path, body }) => provider.upload(path, body)));
      return { terminal: true, files: members.map(({ path }) => ({ path })) };
    },
    remove: async (path) => {
      writes.push(['remove', path]);
      files.delete(path);
      times.delete(path);
      return { terminal: true };
    },
  };
  const store = memoryStore();
  store.envId = policy.envId;
  const coordinator = createReleaseCoordinator({
    store,
    policy,
    clock: () => Date.UTC(2026, 11, 15, 1, 0, 0),
  });
  return {
    root,
    db,
    rows,
    retention,
    events,
    config,
    files,
    times,
    writes,
    http,
    provider,
    coordinator,
  };
}

test('local site invocation guard refuses GitHub Actions, wrong target, static Blog, article tasks and unconfirmed drills', () => {
  const valid = {
    LOCAL_SITE_RELEASE: '1',
    SITE_DELIVERY_CONFIRM: 'FORMAL_SITE_ONLY',
    BLOG_SERVER_ENABLED: '1',
    TCB_ENV_ID: policy.envId,
    CLOUDBASE_REGION: policy.region,
    SITE_URL: policy.siteOrigin,
    SITE_DELIVERY_MODE: 'publish',
    SITE_PRODUCT_SOURCE: 'fresh',
    LOCAL_SITE_SHA: LOCAL_SHA,
    TENCENTCLOUD_SECRETID: 'id-fixture',
    TENCENTCLOUD_SECRETKEY: 'key-fixture',
  };
  const checked = assertLocalSiteDeliveryInvocation(valid);
  assert.equal(checked.workflowPath, LOCAL_SITE_WORKFLOW_PATH);
  assert.equal(checked.event, LOCAL_SITE_EVENT);
  assert.equal(checked.trustedRef, LOCAL_SITE_TRUSTED_REF);

  assert.throws(() => assertLocalSiteDeliveryInvocation({ ...valid, GITHUB_ACTIONS: 'true' }));
  assert.throws(() => assertLocalSiteDeliveryInvocation({ ...valid, LOCAL_SITE_RELEASE: '0' }));
  assert.throws(() => assertLocalSiteDeliveryInvocation({ ...valid, BLOG_SERVER_ENABLED: '0' }));
  assert.throws(() =>
    assertLocalSiteDeliveryInvocation({ ...valid, BLOG_SERVER_ENABLED: undefined }),
  );
  assert.throws(() =>
    assertLocalSiteDeliveryInvocation({ ...valid, SITE_ARTICLE_TASK_ID: 'auto' }),
  );
  assert.throws(() =>
    assertLocalSiteDeliveryInvocation({ ...valid, SITE_DELIVERY_FAULT: 'after-upload' }),
  );
  assert.doesNotThrow(() =>
    assertLocalSiteDeliveryInvocation({
      ...valid,
      SITE_DELIVERY_FAULT: 'after-upload',
      LOCAL_SITE_DRILL_CONFIRM: 'LOCAL_FAULT_DRILL_ONLY',
    }),
  );
  assert.throws(() =>
    assertLocalSiteDeliveryInvocation({ ...valid, SITE_DELIVERY_MODE: 'restore' }),
  );
});

test('verifyLocalTestSource rejects dirty worktree, mismatched HEAD and moved origin/test', () => {
  const okGit = (args) => {
    if (args[0] === 'rev-parse') return `${LOCAL_SHA}\n`;
    if (args[0] === 'status') return '';
    if (args[0] === 'ls-remote') return `${LOCAL_SHA}\trefs/heads/test\n`;
    throw Error(`unexpected git ${args.join(' ')}`);
  };
  assert.equal(verifyLocalTestSource({ codeSha: LOCAL_SHA, git: okGit }).remoteSha, LOCAL_SHA);

  assert.throws(
    () =>
      verifyLocalTestSource({
        codeSha: LOCAL_SHA,
        git: (args) =>
          args[0] === 'status' && args.includes('--untracked-files=no')
            ? ' M apps/site/src/pages/index.astro\n'
            : okGit(args),
      }),
    /Tracked local modifications/,
  );
  assert.throws(
    () =>
      verifyLocalTestSource({
        codeSha: LOCAL_SHA,
        git: (args) =>
          args[0] === 'status' && !args.includes('--untracked-files=no')
            ? '?? apps/site/src/pages/untracked.astro\n'
            : okGit(args),
      }),
    /Untracked or modified files/,
  );
  assert.throws(
    () =>
      verifyLocalTestSource({
        codeSha: LOCAL_SHA,
        git: (args) =>
          args[0] === 'ls-remote' ? `${NEXT_CI_SHA}\trefs/heads/test\n` : okGit(args),
      }),
    /differs from release commit/,
  );
});

test('Blog v1/v2 compatibility check fails closed on errors and isolates site-only builds to v1', async () => {
  const v1Live = async () => ({
    ok: false,
    live: 1,
    message: 'reads article content version 1; this commit writes version 2.',
  });
  await assert.rejects(
    resolveBlogArticleCompatibility({
      siteOrigin: policy.siteOrigin,
      required: 2,
      liveAdminVersion: 1,
      allowSiteOnlyIsolation: false,
      checkLiveBlog: v1Live,
    }),
    /version 1/,
  );

  const isolated = await resolveBlogArticleCompatibility({
    siteOrigin: policy.siteOrigin,
    required: 2,
    liveAdminVersion: 1,
    allowSiteOnlyIsolation: true,
    checkLiveBlog: v1Live,
  });
  assert.equal(isolated.isolated, true);
  assert.equal(isolated.builtAdminUiVersion, 1);
  assert.equal(isolated.liveBlog, 1);
  assert.equal(isolated.liveAdmin, 1);

  await assert.rejects(
    resolveBlogArticleCompatibility({
      siteOrigin: policy.siteOrigin,
      required: 2,
      liveAdminVersion: 1,
      allowSiteOnlyIsolation: true,
      checkLiveBlog: async () => ({ ok: false, message: 'answered 503, not 200' }),
    }),
    /503/,
  );

  const v2Ready = await resolveBlogArticleCompatibility({
    siteOrigin: policy.siteOrigin,
    required: 2,
    liveAdminVersion: 2,
    allowSiteOnlyIsolation: true,
    checkLiveBlog: async () => ({ ok: true, live: 2, message: 'reads version 2' }),
  });
  assert.equal(v2Ready.isolated, false);
  assert.equal(v2Ready.builtAdminUiVersion, 2);

  // When live admin already runs a v2 commit (e.g. ef6b23eb) whose /health predates articleContentVersion,
  // infer version 2 from its release commit rather than accidentally downgrading /admin/ back to v1.
  const inferredV2 = await resolveBlogArticleCompatibility({
    siteOrigin: policy.siteOrigin,
    required: 2,
    liveAdminVersion: null,
    liveAdminReleaseId: LOCAL_SHA,
    allowSiteOnlyIsolation: true,
    checkLiveBlog: async () => ({ ok: true, live: 2, message: 'reads version 2' }),
    readCommitVersion: (sha) => (sha === LOCAL_SHA ? 2 : 1),
  });
  assert.equal(inferredV2.isolated, false);
  assert.equal(inferredV2.builtAdminUiVersion, 2);

  // When live admin runs a v2 commit not present in a shallow local clone, fetch from GitHub API.
  const fetchedV2 = await resolveBlogArticleCompatibility({
    siteOrigin: policy.siteOrigin,
    required: 2,
    liveAdminVersion: null,
    liveAdminReleaseId: LOCAL_SHA,
    githubToken: 'gh-token-fixture',
    allowSiteOnlyIsolation: true,
    checkLiveBlog: async () => ({ ok: true, live: 2, message: 'reads version 2' }),
    readCommitVersion: () => null,
    fetchCommitVersion: async ({ sha }) => (sha === LOCAL_SHA ? 2 : null),
  });
  assert.equal(fetchedV2.isolated, false);
  assert.equal(fetchedV2.builtAdminUiVersion, 2);

  // When live admin version cannot be verified from health, local git, or GitHub API, fail closed instead of guessing v1.
  await assert.rejects(
    resolveBlogArticleCompatibility({
      siteOrigin: policy.siteOrigin,
      required: 2,
      liveAdminVersion: null,
      liveAdminReleaseId: OLD_SHA,
      allowSiteOnlyIsolation: true,
      checkLiveBlog: async () => ({ ok: true, live: 2, message: 'reads version 2' }),
      readCommitVersion: () => null,
    }),
    /could not be confirmed/,
  );

  // When live admin is already v2 while live Blog still reads v1, refuse to ship an incompatible v1 UI.
  await assert.rejects(
    resolveBlogArticleCompatibility({
      siteOrigin: policy.siteOrigin,
      required: 2,
      liveAdminVersion: 2,
      allowSiteOnlyIsolation: true,
      checkLiveBlog: v1Live,
    }),
    /expects article content version 2/,
  );

  assert.throws(
    () =>
      assertIsolatedV1SiteBuild(
        new Map([['_astro/articles.js', Buffer.from('const x = { includeIntent: true };')]]),
        isolated,
      ),
    /leaked v2 article-intent/,
  );
  assert.doesNotThrow(() =>
    assertIsolatedV1SiteBuild(
      new Map([['_astro/articles.js', Buffer.from('const x = { operation: "list" };')]]),
      isolated,
    ),
  );

  // Restored archived renderers must support the live admin article protocol.
  const rendererRoot = mkdtempSync(join(tmpdir(), 'renderer-compat-'));
  try {
    const v1Root = join(rendererRoot, 'v1');
    const v2Root = join(rendererRoot, 'v2');
    mkdirSync(join(v1Root, 'packages/articles/src'), { recursive: true });
    mkdirSync(join(v2Root, 'packages/articles/src'), { recursive: true });
    writeFileSync(
      join(v1Root, 'packages/articles/src/article.ts'),
      'export const ARTICLE_CONTENT_VERSION = 1;\n',
    );
    writeFileSync(
      join(v2Root, 'packages/articles/src/article.ts'),
      'export const ARTICLE_CONTENT_VERSION = 2;\n',
    );

    assert.throws(
      () =>
        assertRendererArticleCompatibility({
          rendererRoot: v1Root,
          rendererSha: OLD_SHA,
          compat: v2Ready,
        }),
      /only supports article content version 1.*incompatible with live admin version 2/,
    );
    assert.doesNotThrow(() =>
      assertRendererArticleCompatibility({
        rendererRoot: v2Root,
        rendererSha: LOCAL_SHA,
        compat: v2Ready,
      }),
    );
    assert.doesNotThrow(() =>
      assertRendererArticleCompatibility({
        rendererRoot: v1Root,
        rendererSha: OLD_SHA,
        compat: isolated,
      }),
    );

    // Restored accepted artifacts must trace ACTIVE /admin/ HTML -> JS bundles (ignoring retained historical _astro chunks).
    const artV1 = join(rendererRoot, 'artifact-v1');
    const artV2 = join(rendererRoot, 'artifact-v2');
    mkdirSync(join(artV1, '_astro'), { recursive: true });
    mkdirSync(join(artV1, 'admin'), { recursive: true });
    mkdirSync(join(artV2, '_astro'), { recursive: true });
    mkdirSync(join(artV2, 'admin'), { recursive: true });
    writeFileSync(
      join(artV1, 'admin/index.html'),
      '<html><body><script type="module" src="/_astro/ArticlesPage.abc.js"></script></body></html>',
    );
    writeFileSync(
      join(artV1, '_astro/ArticlesPage.abc.js'),
      'export const saveDraft = "/api/admin";',
    );
    // Unreferenced retained historical v2 chunk must NOT fool active-admin check!
    writeFileSync(
      join(artV1, '_astro/ArticlesPage.historical-v2.js'),
      'export const saveDraft = { url: "/api/admin", includeIntent: true };',
    );
    writeFileSync(
      join(artV2, 'admin/index.html'),
      '<html><body><script type="module" src="/_astro/AdminEntry.def.js"></script></body></html>',
    );
    writeFileSync(join(artV2, '_astro/AdminEntry.def.js'), 'import "./ArticlesPage.def.js";');
    writeFileSync(
      join(artV2, '_astro/ArticlesPage.def.js'),
      'export const saveDraft = { url: "/api/admin", includeIntent: true };',
    );
    const v1Artifact = {
      directory: artV1,
      envelope: { releaseId: 'site-local-20261215010000-aaaaaaaa-1' },
      staticManifest: {
        entries: [
          { path: 'admin/index.html' },
          { path: '_astro/ArticlesPage.abc.js' },
          { path: '_astro/ArticlesPage.historical-v2.js' },
        ],
      },
    };
    const v2Artifact = {
      directory: artV2,
      envelope: { releaseId: 'site-local-20261215020000-bbbbbbbb-1' },
      staticManifest: {
        entries: [
          { path: 'admin/index.html' },
          { path: '_astro/AdminEntry.def.js' },
          { path: '_astro/ArticlesPage.def.js' },
        ],
      },
    };
    // Even with a retained historical v2 chunk on disk, active v1 admin is rejected for v2 live admin and accepted for v1 live admin.
    assert.throws(
      () => assertRestoredArtifactArticleCompatibility({ artifact: v1Artifact, compat: v2Ready }),
      /built for article content version 1.*incompatible with live admin version 2/,
    );
    assert.doesNotThrow(() =>
      assertRestoredArtifactArticleCompatibility({ artifact: v1Artifact, compat: isolated }),
    );
    assert.throws(
      () => assertRestoredArtifactArticleCompatibility({ artifact: v2Artifact, compat: isolated }),
      /built for article content version 2.*incompatible with live admin version 1/,
    );
    assert.doesNotThrow(() =>
      assertRestoredArtifactArticleCompatibility({ artifact: v2Artifact, compat: v2Ready }),
    );
  } finally {
    rmSync(rendererRoot, { recursive: true, force: true });
  }
});

test('local source rejects un-retained payloads, cross-forged Actions IDs and GitHub API fallback', async (t) => {
  const { root, retention } = memoryRetention(t);
  const localId = createLocalSiteIdentity({
    now: Date.UTC(2026, 11, 15, 1, 2, 3),
    nonce: 'a1b2c3d4',
  });
  assert.equal(
    validateReleaseRegionalConfig({
      envId: policy.envId,
      targetId: normalizePolicy(policy).targetId,
      ownerRunId: localId.runId,
      runnerRef: localId.runnerRef,
      codeSha: LOCAL_SHA,
      tokenDigest: 'a'.repeat(64),
    }),
    'seo-release-region-local-20261215010203-a1b2c3d4-1',
  );

  const payloadDir = join(root, 'payload');
  createSitePayload({
    directory: payloadDir,
    blogDelivery: 'server',
    policy,
    configuration: configuration(),
    codeSha: LOCAL_SHA,
    releaseId: localId.runId,
    files: siteFileMap(),
    snapshot: { siteOrigin: policy.siteOrigin, products: [] },
    now: Date.UTC(2026, 11, 15, 1, 2, 3),
  });
  const expiresAt = new Date(Date.UTC(2027, 2, 15, 1, 2, 3)).toISOString();
  const runMeta = {
    repository: policy.repository,
    workflowPath: localId.workflowPath,
    event: localId.event,
    ref: localId.ref,
    headSha: LOCAL_SHA,
    runId: localId.releaseToken,
    artifact: { id: localId.releaseToken, runId: localId.releaseToken, expired: false, expiresAt },
  };
  // Without retainedSiteProof, a local artifact must be refused.
  assert.throws(
    () =>
      siteArtifact({
        directory: payloadDir,
        policy,
        run: runMeta,
        retainedProof: null,
        now: Date.UTC(2026, 11, 15, 1, 2, 3),
      }),
    /verified private archive readback/,
  );

  // Cross-forged GitHub workflowPath + local artifactId is refused by ledger validation.
  const manifestSha = sha256(readFileSync(join(payloadDir, 'payload-manifest.json')));
  assert.throws(
    () =>
      validateComposition(
        {
          static: {
            releaseId: localId.runId,
            codeSha: LOCAL_SHA,
            contentSha256: 'b'.repeat(64),
            artifact: {
              repository: policy.repository,
              workflowPath: '.github/workflows/deploy-test.yml',
              runId: localId.releaseToken,
              artifactId: localId.releaseToken,
              manifestSha256: manifestSha,
              expiresAt,
            },
          },
        },
        normalizePolicy(policy),
        'site',
        Date.UTC(2026, 11, 15, 1, 2, 3),
      ),
    /INVALID_ARTIFACT_REF/,
  );

  // Local artifact ID absent from retention never falls back to GitHub Artifacts API.
  let githubCalled = false;
  const ghSource = createSiteGithubSource({
    token: 'unused',
    retention,
    request: async () => {
      githubCalled = true;
      throw Error('should not contact GitHub');
    },
  });
  await assert.rejects(
    ghSource.download(localId.releaseToken, join(root, 'missing')),
    /Retained local site artifact is absent/,
  );
  assert.equal(githubCalled, false);
});

test('end-to-end drill: GitHub baseline -> local release -> fault recovery -> next native test CI continuation', async (t) => {
  const h = await hostingHarness(t);
  const now = Date.UTC(2026, 11, 15, 1, 0, 0);
  const expiresAt = new Date(Date.UTC(2027, 2, 15, 1, 0, 0)).toISOString();

  // 1. Seed initial live hosting + accepted GitHub baseline (site-46622677824-1).
  const v1Files = siteFileMap({
    'index.html': '<html><body>v1-home</body></html>',
    '_astro/old.hash.js': 'console.log("old-chunk");',
    'headphones/index.html': '<html><body>with-long-description</body></html>',
    'errors/not-found.html': errorHtml,
  });
  for (const [p, b] of v1Files) {
    h.files.set(p, b);
    h.times.set(p, new Date(now).toISOString());
  }
  const ghDir = join(h.root, 'gh-baseline');
  createSitePayload({
    directory: ghDir,
    blogDelivery: 'server',
    policy,
    configuration: h.config,
    codeSha: OLD_SHA,
    releaseId: 'site-46622677824-1',
    files: v1Files,
    snapshot: { siteOrigin: policy.siteOrigin, products: [] },
    now,
  });
  const ghRun = {
    repository: policy.repository,
    workflowPath: '.github/workflows/seo-static-canary.yml',
    event: 'workflow_dispatch',
    ref: 'refs/heads/feat/seo-foundation',
    headSha: OLD_SHA,
    runId: '46622677824',
    artifact: { id: '15474112134', runId: '46622677824', expired: false, expiresAt },
  };
  const ghInput = siteArtifact({ directory: ghDir, policy, run: ghRun, now });
  await h.retention.save(ghInput);
  ghInput.ownedPaths = ownedSitePaths(ghInput, null);

  const g1 = await h.coordinator.acquire({
    ownerRunId: 'site-46622677824-1',
    runnerRef: 'github:vibelingan/channel:46622677824:attempt-1',
  });
  const adopted = await deliverStaticContent(
    {
      coordinator: h.coordinator,
      provider: h.provider,
      guard: g1,
      runId: 'site-46622677824-1',
      input: ghInput,
      loadAccepted: async () => ghInput,
      mode: 'adopt',
      request: h.http.request,
      postCheck: async () => {},
    },
    { policy, scopeKey: 'site' },
  );
  assert.equal(adopted.status, 'accepted', adopted.reason);

  // 2. Failure-injection & recovery drill BEFORE real local release:
  //    candidate uploads modified headphones HTML, postCheck fails -> controlled rollback restores v1.
  const faultId = createLocalSiteIdentity({ now: now + 1000, nonce: 'deadbeef' });
  const faultFiles = retainSiteAssets(
    siteFileMap({
      'index.html': '<html><body>v1-home</body></html>',
      '_astro/bad.hash.js': 'console.log("bad-chunk");',
      'headphones/index.html': '<html><body>broken-candidate</body></html>',
      'errors/not-found.html': errorHtml,
    }),
    ghInput,
  );
  const faultDir = join(h.root, 'fault-candidate');
  createSitePayload({
    directory: faultDir,
    blogDelivery: 'server',
    policy,
    configuration: h.config,
    codeSha: LOCAL_SHA,
    releaseId: faultId.runId,
    files: faultFiles,
    snapshot: { siteOrigin: policy.siteOrigin, products: [] },
    now: now + 1000,
  });
  const faultManifestSha = sha256(readFileSync(join(faultDir, 'payload-manifest.json')));
  const faultRunMeta = {
    repository: policy.repository,
    workflowPath: faultId.workflowPath,
    event: faultId.event,
    ref: faultId.ref,
    headSha: LOCAL_SHA,
    runId: faultId.releaseToken,
    artifact: { id: faultId.releaseToken, runId: faultId.releaseToken, expired: false, expiresAt },
  };
  await h.retention.save({
    directory: faultDir,
    run: faultRunMeta,
    envelope: {
      ...JSON.parse(readFileSync(join(faultDir, 'payload-manifest.json'), 'utf8')),
      artifact: {
        repository: policy.repository,
        workflowPath: faultId.workflowPath,
        runId: faultId.releaseToken,
        artifactId: faultId.releaseToken,
        expiresAt,
        manifestSha256: faultManifestSha,
      },
    },
  });
  const faultReadbackDir = join(h.root, 'fault-readback');
  const faultReadback = await h.retention.download(faultId.releaseToken, faultReadbackDir);
  const faultCandidate = siteArtifact({
    directory: faultReadbackDir,
    policy,
    run: faultReadback,
    retainedProof: faultReadback.retainedProof,
    now: now + 1000,
  });
  faultCandidate.ownedPaths = ownedSitePaths(faultCandidate, ghInput);

  const loadAccepted = async (run) => {
    const id = run.composition.static.artifact.artifactId;
    const dest = join(h.root, `loaded-${id}-${Math.random().toString(16).slice(2, 8)}`);
    const src = await h.retention.download(id, dest);
    return siteArtifact({
      directory: dest,
      policy,
      run: src,
      acceptedSeal: run.accepted.seals.static,
      retainedProof: src.retainedProof,
      now: now + 2000,
    });
  };

  const gFault = await h.coordinator.acquire({
    ownerRunId: faultId.runId,
    runnerRef: faultId.runnerRef,
  });
  const faultResult = await deliverStaticContent(
    {
      coordinator: h.coordinator,
      provider: h.provider,
      guard: gFault,
      runId: faultId.runId,
      input: faultCandidate,
      loadAccepted,
      request: h.http.request,
      postCheck: async ({ action }) => {
        if (action === 'publish') throw Error('Injected post-upload acceptance failure');
      },
    },
    { policy, scopeKey: 'site' },
  );
  assert.equal(faultResult.status, 'restored');
  assert.equal(
    h.files.get('headphones/index.html').toString(),
    '<html><body>with-long-description</body></html>',
  );

  // 3. Real local release succeeds incrementally, retains old `_astro/` asset, and registers active builder.
  const localId = createLocalSiteIdentity({ now: now + 3000, nonce: 'cafe1234' });
  const v2Files = retainSiteAssets(
    siteFileMap({
      'index.html': '<html><body>v1-home</body></html>',
      '_astro/new.hash.js': 'console.log("new-v1.1-chunk");',
      'headphones/index.html': '<html><body>clean-card-no-description</body></html>',
      'errors/not-found.html': errorHtml,
    }),
    ghInput,
  );
  assert.ok(v2Files.has('_astro/old.hash.js'), 'historical immutable asset must be retained');
  const localDir = join(h.root, 'local-candidate');
  createSitePayload({
    directory: localDir,
    blogDelivery: 'server',
    policy,
    configuration: h.config,
    codeSha: LOCAL_SHA,
    releaseId: localId.runId,
    files: v2Files,
    snapshot: { siteOrigin: policy.siteOrigin, products: [] },
    now: now + 3000,
  });
  const localManifestSha = sha256(readFileSync(join(localDir, 'payload-manifest.json')));
  const localRunMeta = {
    repository: policy.repository,
    workflowPath: localId.workflowPath,
    event: localId.event,
    ref: localId.ref,
    headSha: LOCAL_SHA,
    runId: localId.releaseToken,
    artifact: { id: localId.releaseToken, runId: localId.releaseToken, expired: false, expiresAt },
  };
  await h.retention.save({
    directory: localDir,
    run: localRunMeta,
    envelope: {
      ...JSON.parse(readFileSync(join(localDir, 'payload-manifest.json'), 'utf8')),
      artifact: {
        repository: policy.repository,
        workflowPath: localId.workflowPath,
        runId: localId.releaseToken,
        artifactId: localId.releaseToken,
        expiresAt,
        manifestSha256: localManifestSha,
      },
    },
  });
  const localReadbackDir = join(h.root, 'local-readback');
  const localReadback = await h.retention.download(localId.releaseToken, localReadbackDir);
  const localCandidate = siteArtifact({
    directory: localReadbackDir,
    policy,
    run: localReadback,
    retainedProof: localReadback.retainedProof,
    now: now + 3000,
  });
  localCandidate.ownedPaths = ownedSitePaths(localCandidate, ghInput);

  h.writes.length = 0;
  const gLocal = await h.coordinator.acquire({
    ownerRunId: localId.runId,
    runnerRef: localId.runnerRef,
  });
  const localResult = await deliverStaticContent(
    {
      coordinator: h.coordinator,
      provider: h.provider,
      guard: gLocal,
      runId: localId.runId,
      input: localCandidate,
      loadAccepted,
      request: h.http.request,
      postCheck: async () => {},
    },
    { policy, scopeKey: 'site' },
  );
  assert.equal(localResult.status, 'accepted');
  // Delta upload: unchanged index.html was NOT re-uploaded; changed headphones + new chunk WERE uploaded.
  const uploadedPaths = h.writes.filter(([op]) => op === 'put').map(([, p]) => p);
  assert.ok(uploadedPaths.includes('headphones/index.html'));
  assert.ok(uploadedPaths.includes('_astro/new.hash.js'));
  assert.ok(!uploadedPaths.includes('index.html'));
  assert.ok(h.files.has('_astro/old.hash.js'));

  await activateCatalogRenderer({
    db: h.db,
    proof: { codeSha: LOCAL_SHA, manifestSha256: 'c'.repeat(64) },
    runId: localId.runId,
    executorSha: LOCAL_SHA,
    executorRef: 'test',
  });
  assert.equal(h.rows.get('catalogSeoBuilders/active').acceptedRunId, localId.runId);

  // 4. Next native `test` CI/CD (deploy-test.yml) continuation — zero GitHub artifact network calls!
  let githubHttpCalls = 0;
  const nativeGhSource = createSiteGithubSource({
    token: 'unused',
    retention: h.retention,
    request: async () => {
      githubHttpCalls++;
      throw Error('Native CI must read the local baseline from CloudBase retention, not GitHub');
    },
  });
  const statusAfterLocal = await h.coordinator.status({ scopeKey: 'site' });
  assert.equal(statusAfterLocal.scope.baseline.sourceRunId, localId.runId);
  const localBaselineRun = await h.coordinator.runStatus(
    statusAfterLocal.scope.baseline.sourceRunId,
  );
  const nativeLoadAccepted = async (run) => {
    const id = run.composition.static.artifact.artifactId;
    const dest = join(h.root, `native-loaded-${id}-${Math.random().toString(16).slice(2, 8)}`);
    const src = await nativeGhSource.download(id, dest, {
      acceptedRunId: run.composition.static.artifact.runId,
      currentRunId: '50000000000',
    });
    return siteArtifact({
      directory: dest,
      policy,
      run: src,
      acceptedSeal: run.accepted.seals.static,
      retainedProof: src.retainedProof ?? null,
      now: now + 5000,
    });
  };
  const loadedByNativeCi = await nativeLoadAccepted(localBaselineRun);
  assert.equal(githubHttpCalls, 0);
  assert.equal(loadedByNativeCi.envelope.codeSha, LOCAL_SHA);

  const v3Files = retainSiteAssets(
    siteFileMap({
      'index.html': '<html><body>v3-native-ci-home</body></html>',
      '_astro/ci.hash.js': 'console.log("native-ci-chunk");',
      'headphones/index.html': '<html><body>clean-card-no-description</body></html>',
      'errors/not-found.html': errorHtml,
    }),
    loadedByNativeCi,
  );
  const ciDir = join(h.root, 'native-ci-candidate');
  createSitePayload({
    directory: ciDir,
    blogDelivery: 'server',
    policy,
    configuration: h.config,
    codeSha: NEXT_CI_SHA,
    releaseId: 'site-50000000000-1',
    files: v3Files,
    snapshot: { siteOrigin: policy.siteOrigin, products: [] },
    now: now + 5000,
  });
  const ciRun = {
    repository: policy.repository,
    workflowPath: '.github/workflows/deploy-test.yml',
    event: 'push',
    ref: 'refs/heads/test',
    headSha: NEXT_CI_SHA,
    runId: '50000000000',
    artifact: { id: '16000000001', runId: '50000000000', expired: false, expiresAt },
  };
  const ciInput = siteArtifact({ directory: ciDir, policy, run: ciRun, now: now + 5000 });
  await h.retention.save(ciInput);
  ciInput.ownedPaths = ownedSitePaths(ciInput, loadedByNativeCi);

  const gCi = await h.coordinator.acquire({
    ownerRunId: 'site-50000000000-1',
    runnerRef: 'github:vibelingan/channel:50000000000:attempt-1',
  });
  const ciResult = await deliverStaticContent(
    {
      coordinator: h.coordinator,
      provider: h.provider,
      guard: gCi,
      runId: 'site-50000000000-1',
      input: ciInput,
      loadAccepted: nativeLoadAccepted,
      request: h.http.request,
      postCheck: async () => {},
    },
    { policy, scopeKey: 'site' },
  );
  assert.equal(ciResult.status, 'accepted');
  assert.equal(githubHttpCalls, 0);
  assert.equal(h.files.get('index.html').toString(), '<html><body>v3-native-ci-home</body></html>');
  assert.ok(h.files.has('_astro/old.hash.js'));
  assert.ok(h.files.has('_astro/new.hash.js'));
  assert.ok(h.files.has('_astro/ci.hash.js'));
});

test('ledger rejects local artifacts outside site static scope, and known-failure local dirty runs recover cleanly under catalog tracking', async (t) => {
  const h = await hostingHarness(t);
  const now = Date.UTC(2026, 11, 15, 1, 0, 0);
  const expiresAt = new Date(now + 86_400_000).toISOString();
  const normalized = normalizePolicy(policy);
  const localId = createLocalSiteIdentity({ now, nonce: 'cafe1234' });
  const localPart = {
    releaseId: localId.runId,
    codeSha: LOCAL_SHA,
    contentSha256: 'a'.repeat(64),
    artifact: {
      repository: policy.repository,
      workflowPath: LOCAL_SITE_WORKFLOW_PATH,
      runId: localId.releaseToken,
      artifactId: localId.releaseToken,
      expiresAt,
      manifestSha256: 'b'.repeat(64),
    },
  };
  assert.throws(
    () => validateComposition({ static: localPart }, normalized, 'canary', now),
    /INVALID_ARTIFACT_REF/,
  );
  assert.throws(
    () =>
      validateComposition(
        {
          static: {
            ...localPart,
            artifact: {
              ...localPart.artifact,
              workflowPath: '.github/workflows/deploy-test.yml',
              runId: '1',
              artifactId: '2',
            },
          },
          'function:admin': localPart,
        },
        normalized,
        'site',
        now,
      ),
    /INVALID_ARTIFACT_REF/,
  );

  // Establish initial accepted baseline
  const baseFiles = siteFileMap({ 'index.html': '<html><body>base</body></html>' });
  for (const [path, body] of baseFiles) await h.provider.upload(path, body);
  const baseDir = join(h.root, 'base');
  createSitePayload({
    directory: baseDir,
    blogDelivery: 'server',
    policy,
    configuration: h.config,
    codeSha: OLD_SHA,
    releaseId: 'site-46622677824-1',
    files: baseFiles,
    snapshot: { siteOrigin: policy.siteOrigin, products: [] },
    now,
  });
  const baseRun = {
    repository: policy.repository,
    workflowPath: '.github/workflows/deploy-test.yml',
    event: 'push',
    ref: 'refs/heads/test',
    headSha: OLD_SHA,
    runId: '46622677824',
    artifact: { id: '15474112134', runId: '46622677824', expired: false, expiresAt },
  };
  const baseInput = siteArtifact({ directory: baseDir, policy, run: baseRun, now });
  await h.retention.save(baseInput);
  const g0 = await h.coordinator.acquire({
    ownerRunId: 'site-46622677824-1',
    runnerRef: 'github:vibelingan/channel:46622677824:attempt-1',
  });
  assert.equal(
    (
      await deliverStaticContent(
        {
          coordinator: h.coordinator,
          provider: h.provider,
          guard: g0,
          runId: 'site-46622677824-1',
          input: baseInput,
          mode: 'adopt',
          request: h.http.request,
          postCheck: async () => {},
        },
        { policy, scopeKey: 'site' },
      )
    ).status,
    'accepted',
  );

  const loadRetained = async (run) => {
    const dest = join(h.root, `retained-${run.runId}-${Math.random().toString(16).slice(2)}`);
    const saved = await h.retention.download(run.composition.static.artifact.artifactId, dest);
    return siteArtifact({
      directory: dest,
      policy,
      run: saved,
      ...(run.accepted?.seals?.static ? { acceptedSeal: run.accepted.seals.static } : {}),
      retainedProof: saved.retainedProof,
      now: now + 3000,
    });
  };

  // Faulted local delivery under catalog tracking (allowRecovery: false -> retry-current-data, dirtyRunId set)
  const failedDir = join(h.root, 'failed-local');
  const failedFiles = siteFileMap({ 'index.html': '<html><body>failed-local</body></html>' });
  createSitePayload({
    directory: failedDir,
    blogDelivery: 'server',
    policy,
    configuration: h.config,
    codeSha: LOCAL_SHA,
    releaseId: localId.runId,
    files: failedFiles,
    snapshot: { siteOrigin: policy.siteOrigin, products: [] },
    now: now + 1000,
  });
  const failedManifest = readFileSync(join(failedDir, 'payload-manifest.json'));
  const failedRunMeta = {
    repository: policy.repository,
    workflowPath: LOCAL_SITE_WORKFLOW_PATH,
    event: LOCAL_SITE_EVENT,
    ref: LOCAL_SITE_TRUSTED_REF,
    headSha: LOCAL_SHA,
    runId: localId.releaseToken,
    artifact: { id: localId.releaseToken, runId: localId.releaseToken, expired: false, expiresAt },
  };
  await h.retention.save({
    envelope: {
      ...JSON.parse(failedManifest.toString('utf8')),
      artifact: {
        repository: policy.repository,
        workflowPath: LOCAL_SITE_WORKFLOW_PATH,
        runId: localId.releaseToken,
        artifactId: localId.releaseToken,
        expiresAt,
        manifestSha256: sha256(failedManifest),
      },
    },
    run: failedRunMeta,
    directory: failedDir,
  });
  const failedReadbackDir = join(h.root, 'failed-local-rb');
  const failedSaved = await h.retention.download(localId.releaseToken, failedReadbackDir);
  const failedInput = siteArtifact({
    directory: failedReadbackDir,
    policy,
    run: failedSaved,
    retainedProof: failedSaved.retainedProof,
    now: now + 1000,
  });
  const g1 = await h.coordinator.acquire({
    ownerRunId: localId.runId,
    runnerRef: localId.runnerRef,
  });
  const faultRes = await deliverStaticContent(
    {
      coordinator: h.coordinator,
      provider: h.provider,
      guard: g1,
      runId: localId.runId,
      input: failedInput,
      loadAccepted: loadRetained,
      allowRecovery: async () => false,
      request: h.http.request,
      postCheck: async () => {
        throw Error('Simulated postCheck failure under catalog tracking');
      },
    },
    { policy, scopeKey: 'site' },
  );
  assert.equal(faultRes.status, 'retry-current-data');
  assert.equal((await h.coordinator.status({ scopeKey: 'site' })).target.dirtyRunId, localId.runId);

  // Both a local retry (using assertLocalSiteDeliveryInvocation's local policy) and native CI
  // recognize the known-failure local run instead of deadlocking.
  const localRetryPolicy = assertLocalSiteDeliveryInvocation({
    LOCAL_SITE_RELEASE: '1',
    SITE_DELIVERY_CONFIRM: 'FORMAL_SITE_ONLY',
    BLOG_SERVER_ENABLED: '1',
    TCB_ENV_ID: policy.envId,
    CLOUDBASE_REGION: policy.region,
    SITE_URL: policy.siteOrigin,
    SITE_DELIVERY_MODE: 'publish',
    SITE_PRODUCT_SOURCE: 'fresh',
    LOCAL_SITE_SHA: LOCAL_SHA,
    TENCENTCLOUD_SECRETID: 'id-fixture',
    TENCENTCLOUD_SECRETKEY: 'key-fixture',
  });
  const g2 = await h.coordinator.acquire({
    ownerRunId: 'site-50000000001-1',
    runnerRef: 'github:vibelingan/channel:50000000001:attempt-1',
  });
  const localStoppedCheck = await recoverStoppedCatalogDelivery({
    coordinator: h.coordinator,
    regional: {},
    github: { api: async () => assert.fail('must not call GitHub API for local known failure') },
    policy: localRetryPolicy,
    readSteps: async () => [],
    readReceipt: async () => null,
    loadCandidate: async () => assert.fail('must not load stopped batch candidate'),
    loadEvidence: async () => assert.fail('must not load stopped batch evidence'),
    verifyQuiescence: async () => assert.fail('must not verify quiescence'),
    readControl: async () =>
      idleCatalogSeoControl(policy.siteOrigin, new Date(now + 1500).toISOString()),
    readTasks: async () => [],
    now: () => now + 1500,
  });
  assert.equal(localStoppedCheck.status, 'not-required-known-failure');
  assert.equal(localStoppedCheck.stoppedRunId, localId.runId);
  const stoppedCheck = await recoverStoppedCatalogDelivery({
    coordinator: h.coordinator,
    regional: {},
    github: { api: async () => assert.fail('must not call GitHub API for known failure') },
    policy,
    readSteps: async () => [],
    readReceipt: async () => null,
    loadCandidate: async () => assert.fail('must not load stopped batch candidate'),
    loadEvidence: async () => assert.fail('must not load stopped batch evidence'),
    verifyQuiescence: async () => assert.fail('must not verify quiescence'),
    readControl: async () =>
      idleCatalogSeoControl(policy.siteOrigin, new Date(now + 2000).toISOString()),
    readTasks: async () => [],
    now: () => now + 2000,
  });
  assert.equal(stoppedCheck.status, 'not-required-known-failure');
  assert.equal(stoppedCheck.stoppedRunId, localId.runId);

  // Reconcile the dirty local run with a fresh candidate
  const reconcileDir = join(h.root, 'reconcile-ci');
  const reconcileFiles = siteFileMap({ 'index.html': '<html><body>reconciled-ok</body></html>' });
  createSitePayload({
    directory: reconcileDir,
    blogDelivery: 'server',
    policy,
    configuration: h.config,
    codeSha: NEXT_CI_SHA,
    releaseId: 'site-50000000001-1',
    files: reconcileFiles,
    snapshot: { siteOrigin: policy.siteOrigin, products: [] },
    now: now + 3000,
  });
  const reconcileRunMeta = {
    repository: policy.repository,
    workflowPath: '.github/workflows/deploy-test.yml',
    event: 'push',
    ref: 'refs/heads/test',
    headSha: NEXT_CI_SHA,
    runId: '50000000001',
    artifact: { id: '16000000002', runId: '50000000001', expired: false, expiresAt },
  };
  const reconcileInput = siteArtifact({
    directory: reconcileDir,
    policy,
    run: reconcileRunMeta,
    now: now + 3000,
  });
  const dirtyRun = await h.coordinator.runStatus(localId.runId);
  const loadedFailed = await loadRetained(dirtyRun);
  const reconcileRes = await deliverStaticContent(
    {
      coordinator: h.coordinator,
      provider: h.provider,
      guard: g2,
      runId: 'site-50000000001-1',
      mode: 'reconcile',
      failedCandidates: [{ run: dirtyRun, input: loadedFailed }],
      input: reconcileInput,
      loadAccepted: loadRetained,
      allowRecovery: async () => false,
      request: h.http.request,
      postCheck: async () => {},
    },
    { policy, scopeKey: 'site' },
  );
  assert.equal(reconcileRes.status, 'accepted');
  assert.equal((await h.coordinator.status({ scopeKey: 'site' })).target.dirtyRunId, null);
  assert.equal(h.files.get('index.html').toString(), '<html><body>reconciled-ok</body></html>');
});

test('stopped local delivery owners can be reconciled both before and during an unresolved HTML write', async (t) => {
  const h = await hostingHarness(t);
  let clockMs = Date.UTC(2026, 11, 15, 1, 0, 0);
  const store = memoryStore();
  store.envId = policy.envId;
  const coordinator = createReleaseCoordinator({
    store,
    policy,
    clock: () => clockMs,
  });
  const expiresAt = new Date(clockMs + 86_400_000).toISOString();

  // 1. Establish accepted baseline
  const baseFiles = siteFileMap({ 'index.html': '<html><body>base-live</body></html>' });
  for (const [path, body] of baseFiles) await h.provider.upload(path, body);
  const baseDir = join(h.root, 'stopped-base');
  createSitePayload({
    directory: baseDir,
    blogDelivery: 'server',
    policy,
    configuration: h.config,
    codeSha: OLD_SHA,
    releaseId: 'site-46622677824-1',
    files: baseFiles,
    snapshot: { siteOrigin: policy.siteOrigin, products: [] },
    now: clockMs,
  });
  const baseInput = siteArtifact({
    directory: baseDir,
    policy,
    run: {
      repository: policy.repository,
      workflowPath: '.github/workflows/deploy-test.yml',
      event: 'push',
      ref: 'refs/heads/test',
      headSha: OLD_SHA,
      runId: '46622677824',
      artifact: { id: '15474112134', runId: '46622677824', expired: false, expiresAt },
    },
    now: clockMs,
  });
  await h.retention.save(baseInput);
  const g0 = await coordinator.acquire({
    ownerRunId: 'site-46622677824-1',
    runnerRef: 'github:vibelingan/channel:46622677824:attempt-1',
  });
  assert.equal(
    (
      await deliverStaticContent(
        {
          coordinator,
          provider: h.provider,
          guard: g0,
          runId: 'site-46622677824-1',
          input: baseInput,
          mode: 'adopt',
          request: h.http.request,
          postCheck: async () => {},
        },
        { policy, scopeKey: 'site' },
      )
    ).status,
    'accepted',
  );

  // 2. Stalled local owner with NO unresolved operation (killed during preflight/build)
  const idleLocal = createLocalSiteIdentity({ now: clockMs, nonce: '1111aaaa' });
  await coordinator.acquire({
    ownerRunId: idleLocal.runId,
    runnerRef: idleLocal.runnerRef,
  });
  // Before lease expiry, reconcile must fail closed
  await assert.rejects(
    recoverStoppedLocalSiteDelivery({
      coordinator,
      policy,
      runId: idleLocal.runId,
      loadCandidate: async () => assert.fail('must not load candidate for idle lease'),
      verifyQuiescence: async (ctx) => ({ ...ctx, functionsAbsent: true, checkedAt: clockMs }),
      now: () => clockMs,
    }),
    { code: 'LOCAL_SITE_STOPPED_RECONCILE_UNPROVEN' },
  );
  // Advance past lease expiry
  clockMs += 15 * 60 * 1000;
  const idleRecovered = await recoverStoppedLocalSiteDelivery({
    coordinator,
    policy,
    runId: idleLocal.runId,
    loadCandidate: async () => assert.fail('must not load candidate for idle lease'),
    verifyQuiescence: async (ctx) => ({ ...ctx, functionsAbsent: true, checkedAt: clockMs }),
    now: () => clockMs,
  });
  assert.equal(idleRecovered.status, 'reconciled');
  assert.equal(idleRecovered.kind, 'stopped-local-site-idle');
  assert.equal((await coordinator.status({ scopeKey: 'site' })).target.lease, null);

  // 3. Stalled local owner DURING an unresolved HTML batch write (process killed mid-upload)
  const crashedLocal = createLocalSiteIdentity({ now: clockMs, nonce: '2222bbbb' });
  const crashedDir = join(h.root, 'crashed-local');
  const crashedFiles = siteFileMap({
    'index.html': '<html><body>partial-local-write</body></html>',
  });
  createSitePayload({
    directory: crashedDir,
    blogDelivery: 'server',
    policy,
    configuration: h.config,
    codeSha: LOCAL_SHA,
    releaseId: crashedLocal.runId,
    files: crashedFiles,
    snapshot: { siteOrigin: policy.siteOrigin, products: [] },
    now: clockMs,
  });
  const crashedManifest = readFileSync(join(crashedDir, 'payload-manifest.json'));
  const crashedRunMeta = {
    repository: policy.repository,
    workflowPath: LOCAL_SITE_WORKFLOW_PATH,
    event: LOCAL_SITE_EVENT,
    ref: LOCAL_SITE_TRUSTED_REF,
    headSha: LOCAL_SHA,
    runId: crashedLocal.releaseToken,
    artifact: {
      id: crashedLocal.releaseToken,
      runId: crashedLocal.releaseToken,
      expired: false,
      expiresAt,
    },
  };
  await h.retention.save({
    envelope: {
      ...JSON.parse(crashedManifest.toString('utf8')),
      artifact: {
        repository: policy.repository,
        workflowPath: LOCAL_SITE_WORKFLOW_PATH,
        runId: crashedLocal.releaseToken,
        artifactId: crashedLocal.releaseToken,
        expiresAt,
        manifestSha256: sha256(crashedManifest),
      },
    },
    run: crashedRunMeta,
    directory: crashedDir,
  });
  const crashedRbDir = join(h.root, 'crashed-local-rb');
  const crashedSaved = await h.retention.download(crashedLocal.releaseToken, crashedRbDir);
  const crashedInput = siteArtifact({
    directory: crashedRbDir,
    policy,
    run: crashedSaved,
    retainedProof: crashedSaved.retainedProof,
    now: clockMs,
  });
  crashedInput.ownedPaths = ownedSitePaths(crashedInput, baseInput);
  const gCrash = await coordinator.acquire({
    ownerRunId: crashedLocal.runId,
    runnerRef: crashedLocal.runnerRef,
  });
  // Simulate abrupt crash inside upload/uploadBatch after writing to hosting, leaving lease & pendingStep unresolved
  const crashingProvider = {
    ...h.provider,
    upload: async (path, bytes) => {
      await h.provider.upload(path, bytes);
      throw Error('SIGKILL simulated mid-HTML-upload');
    },
    uploadBatch: async (members) => {
      await h.provider.uploadBatch(members);
      throw Error('SIGKILL simulated mid-HTML-batch');
    },
  };
  const crashRes = await deliverStaticContent(
    {
      coordinator,
      provider: crashingProvider,
      guard: gCrash,
      runId: crashedLocal.runId,
      input: crashedInput,
      loadAccepted: async (run) => ({ ...baseInput, acceptedSeal: run.accepted.seals.static }),
      request: h.http.request,
      postCheck: async () => {},
    },
    { policy, scopeKey: 'site' },
  );
  assert.equal(crashRes.status, 'unknown');
  const stalledStatus = await coordinator.status({ scopeKey: 'site' });
  assert.equal(stalledStatus.target.lease.ownerRunId, crashedLocal.runId);
  assert.ok(stalledStatus.pendingStep);

  // Advance past lease expiry and reconcile via recoverStoppedLocalSiteDelivery
  clockMs += 15 * 60 * 1000;
  const batchRecovered = await recoverStoppedLocalSiteDelivery({
    coordinator,
    policy,
    runId: crashedLocal.runId,
    loadCandidate: async ({ artifact }) => {
      const dir = join(h.root, 'reconcile-cand');
      const saved = await h.retention.download(artifact.artifactId, dir);
      return siteArtifact({
        directory: dir,
        policy,
        run: saved,
        retainedProof: saved.retainedProof,
        now: clockMs,
      });
    },
    verifyQuiescence: async (ctx) => ({ ...ctx, functionsAbsent: true, checkedAt: clockMs }),
    request: h.http.request,
    now: () => clockMs,
  });
  assert.equal(batchRecovered.status, 'reconciled');
  assert.equal(batchRecovered.kind, 'stopped-local-site-html-batch');
  assert.equal(batchRecovered.recoveryRequired, true);
  assert.equal(batchRecovered.verifiedUrls, 1);
  const afterReconcile = await coordinator.status({ scopeKey: 'site' });
  assert.equal(afterReconcile.state, 'recovery-required');
  assert.equal(afterReconcile.target.lease, null);
  assert.equal(afterReconcile.target.dirtyRunId, crashedLocal.runId);

  // 4. Abrupt SIGKILL during non-HTML JS upload batch (step stays in 'intent' state) AND removal batch
  const store2 = memoryStore();
  store2.envId = policy.envId;
  let clock2 = Date.UTC(2026, 11, 15, 3, 0, 0);
  const coord2 = createReleaseCoordinator({ store: store2, policy, clock: () => clock2 });
  const baseFiles2 = siteFileMap({ 'old-page/index.html': '<html><body>old-page</body></html>' });
  for (const [path, body] of baseFiles2) await h.provider.upload(path, body);
  const gBase2 = await coord2.acquire({
    ownerRunId: 'site-46622677824-1',
    runnerRef: 'github:vibelingan/channel:46622677824:attempt-1',
  });
  const baseDir2 = join(h.root, 'stopped-base-2');
  createSitePayload({
    directory: baseDir2,
    blogDelivery: 'server',
    policy,
    configuration: h.config,
    codeSha: OLD_SHA,
    releaseId: 'site-46622677824-1',
    files: baseFiles2,
    snapshot: { siteOrigin: policy.siteOrigin, products: [] },
    now: clock2,
  });
  const baseInput2 = siteArtifact({
    directory: baseDir2,
    policy,
    run: {
      repository: policy.repository,
      workflowPath: '.github/workflows/deploy-test.yml',
      event: 'push',
      ref: 'refs/heads/test',
      headSha: OLD_SHA,
      runId: '46622677824',
      artifact: {
        id: '15474112135',
        runId: '46622677824',
        expired: false,
        expiresAt: new Date(clock2 + 86_400_000).toISOString(),
      },
    },
    now: clock2,
  });
  await deliverStaticContent(
    {
      coordinator: coord2,
      provider: h.provider,
      guard: gBase2,
      runId: 'site-46622677824-1',
      input: baseInput2,
      mode: 'adopt',
      request: h.http.request,
      postCheck: async () => {},
    },
    { policy, scopeKey: 'site' },
  );

  const intentLocal = createLocalSiteIdentity({ now: clock2, nonce: '3333cccc' });
  const intentDir = join(h.root, 'intent-local');
  const assetBytes = Buffer.from('console.log("asset-chunk");');
  const intentFiles = siteFileMap({ '_astro/chunk.js': assetBytes.toString() });
  createSitePayload({
    directory: intentDir,
    blogDelivery: 'server',
    policy,
    configuration: h.config,
    codeSha: LOCAL_SHA,
    releaseId: intentLocal.runId,
    files: intentFiles,
    snapshot: { siteOrigin: policy.siteOrigin, products: [] },
    now: clock2,
  });
  const intentManifest = readFileSync(join(intentDir, 'payload-manifest.json'));
  const intentExp = new Date(clock2 + 86_400_000).toISOString();
  await h.retention.save({
    envelope: {
      ...JSON.parse(intentManifest.toString('utf8')),
      artifact: {
        repository: policy.repository,
        workflowPath: LOCAL_SITE_WORKFLOW_PATH,
        runId: intentLocal.releaseToken,
        artifactId: intentLocal.releaseToken,
        expiresAt: intentExp,
        manifestSha256: sha256(intentManifest),
      },
    },
    run: {
      repository: policy.repository,
      workflowPath: LOCAL_SITE_WORKFLOW_PATH,
      event: LOCAL_SITE_EVENT,
      ref: LOCAL_SITE_TRUSTED_REF,
      headSha: LOCAL_SHA,
      runId: intentLocal.releaseToken,
      artifact: {
        id: intentLocal.releaseToken,
        runId: intentLocal.releaseToken,
        expired: false,
        expiresAt: intentExp,
      },
    },
    directory: intentDir,
  });
  const intentRbDir = join(h.root, 'intent-local-rb');
  const intentSaved = await h.retention.download(intentLocal.releaseToken, intentRbDir);
  const intentInput = siteArtifact({
    directory: intentRbDir,
    policy,
    run: intentSaved,
    retainedProof: intentSaved.retainedProof,
    now: clock2,
  });

  // 4a. Journal an intent-state non-HTML asset upload batch (simulating SIGKILL before recordSubmitted)
  const gIntent = await coord2.acquire({
    ownerRunId: intentLocal.runId,
    runnerRef: intentLocal.runnerRef,
  });
  await coord2.startRun({
    guard: gIntent,
    runId: intentLocal.runId,
    scopeKey: 'site',
    kind: 'publish',
    deliveredComponents: ['static'],
    plan: {
      planSha256: 'a'.repeat(64),
      acceptanceHash: 'b'.repeat(64),
      stepCount: 3,
    },
    composition: {
      static: {
        releaseId: intentLocal.runId,
        codeSha: LOCAL_SHA,
        contentSha256: 'e'.repeat(64),
        artifact: intentInput.envelope.artifact,
      },
    },
  });
  const assetEntry = intentInput.staticManifest.entries.find((e) => e.path === '_astro/chunk.js');
  const assetMembers = [{ ...assetEntry, beforeHash: 'absent' }];
  const assetAfterHash = hostingBatchHash(assetMembers);
  await coord2.beginStep({
    guard: gIntent,
    runId: intentLocal.runId,
    stepId: 'step-asset-intent',
    component: 'static',
    kind: 'write',
    beforeHash: hostingBatchBeforeHash(assetMembers),
    afterHash: assetAfterHash,
    subject: `upload-batch:${assetAfterHash}`,
    verifySubject: `read-batch:${assetAfterHash}`,
    executionId: 'exec-asset-1',
    members: assetMembers,
  });
  assert.equal((await coord2.status({ scopeKey: 'site' })).pendingStep.state, 'intent');
  clock2 += 15 * 60 * 1000;
  const assetRecovered = await recoverStoppedLocalSiteDelivery({
    coordinator: coord2,
    policy,
    runId: intentLocal.runId,
    loadCandidate: async () => intentInput,
    verifyQuiescence: async (ctx) => ({ ...ctx, functionsAbsent: true, checkedAt: clock2 }),
    request: h.http.request,
    now: () => clock2,
  });
  assert.equal(assetRecovered.status, 'reconciled');
  assert.equal(assetRecovered.kind, 'stopped-local-site-asset-batch');
  // Since the file was still 404 (beforeHash: 'absent') and verifiedWrites === 0, dirtyRunId stays clean!
  assert.equal((await coord2.status({ scopeKey: 'site' })).target.dirtyRunId, null);

  // 4b. Journal an intent-state removal batch (simulating SIGKILL mid-delete of old-page/index.html)
  const rmLocal = createLocalSiteIdentity({ now: clock2, nonce: '4444dddd' });
  const rmDir = join(h.root, 'rm-local');
  createSitePayload({
    directory: rmDir,
    blogDelivery: 'server',
    policy,
    configuration: h.config,
    codeSha: LOCAL_SHA,
    releaseId: rmLocal.runId,
    files: siteFileMap(),
    snapshot: { siteOrigin: policy.siteOrigin, products: [] },
    now: clock2,
  });
  const rmManifest = readFileSync(join(rmDir, 'payload-manifest.json'));
  const rmExp = new Date(clock2 + 86_400_000).toISOString();
  await h.retention.save({
    envelope: {
      ...JSON.parse(rmManifest.toString('utf8')),
      artifact: {
        repository: policy.repository,
        workflowPath: LOCAL_SITE_WORKFLOW_PATH,
        runId: rmLocal.releaseToken,
        artifactId: rmLocal.releaseToken,
        expiresAt: rmExp,
        manifestSha256: sha256(rmManifest),
      },
    },
    run: {
      repository: policy.repository,
      workflowPath: LOCAL_SITE_WORKFLOW_PATH,
      event: LOCAL_SITE_EVENT,
      ref: LOCAL_SITE_TRUSTED_REF,
      headSha: LOCAL_SHA,
      runId: rmLocal.releaseToken,
      artifact: {
        id: rmLocal.releaseToken,
        runId: rmLocal.releaseToken,
        expired: false,
        expiresAt: rmExp,
      },
    },
    directory: rmDir,
  });
  const rmRbDir = join(h.root, 'rm-local-rb');
  const rmSaved = await h.retention.download(rmLocal.releaseToken, rmRbDir);
  const rmInput = siteArtifact({
    directory: rmRbDir,
    policy,
    run: rmSaved,
    retainedProof: rmSaved.retainedProof,
    now: clock2,
  });
  const gRm = await coord2.acquire({
    ownerRunId: rmLocal.runId,
    runnerRef: rmLocal.runnerRef,
  });
  await coord2.startRun({
    guard: gRm,
    runId: rmLocal.runId,
    scopeKey: 'site',
    kind: 'publish',
    deliveredComponents: ['static'],
    plan: { planSha256: 'c'.repeat(64), acceptanceHash: 'd'.repeat(64), stepCount: 3 },
    composition: {
      static: {
        releaseId: rmLocal.runId,
        codeSha: LOCAL_SHA,
        contentSha256: 'f'.repeat(64),
        artifact: rmInput.envelope.artifact,
      },
    },
  });
  await h.provider.remove('old-page/index.html');
  const rmMembers = [
    {
      path: 'old-page/index.html',
      beforeHash: sha256(Buffer.from('<html><body>old-page</body></html>')),
    },
  ];
  const rmAfterHash = hostingRemovalHash(['old-page/index.html']);
  await coord2.beginStep({
    guard: gRm,
    runId: rmLocal.runId,
    stepId: 'step-remove-intent',
    component: 'static',
    kind: 'write',
    beforeHash: hostingBatchBeforeHash(rmMembers),
    afterHash: rmAfterHash,
    subject: `remove-batch:${rmAfterHash}`,
    verifySubject: `remove-batch:${rmAfterHash}`,
    executionId: 'exec-rm-1',
    removals: rmMembers,
  });
  clock2 += 15 * 60 * 1000;
  const rmRecovered = await recoverStoppedLocalSiteDelivery({
    coordinator: coord2,
    policy,
    runId: rmLocal.runId,
    loadCandidate: async () => rmInput,
    verifyQuiescence: async (ctx) => ({ ...ctx, functionsAbsent: true, checkedAt: clock2 }),
    request: h.http.request,
    now: () => clock2,
  });
  assert.equal(rmRecovered.status, 'reconciled');
  assert.equal(rmRecovered.kind, 'stopped-local-site-removal-batch');
  assert.equal(rmRecovered.recoveryRequired, true);
  assert.equal((await coord2.status({ scopeKey: 'site' })).target.dirtyRunId, rmLocal.runId);
});
