/**
 * Local development API server.
 *
 * Mirrors the production CloudBase admin function but runs against a file-backed
 * database so you can develop, edit data, and reproduce the remote behaviour
 * entirely offline. Same request protocol as the cloud function:
 *   POST /api/admin  ->  { action, data, token }
 */
import { renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setAdapter } from '@vibelingan-channel/db';
import { createCatalogPreparationAuthority } from '@vibelingan-channel/db/catalog-preparation-authority';
import {
  createCatalogSeoPageReader,
  readCatalogSeoPageOrigin,
} from '@vibelingan-channel/db/catalog-seo-pages';
import { readCatalogSeoRecordingConfig } from '@vibelingan-channel/db/catalog-seo-requests';
import { handleAdminRequest } from '@vibelingan-channel/fn-admin/handler';
import type { AdminConfig, AdminRequest } from '@vibelingan-channel/fn-admin/handler';
import { errorStatus } from '@vibelingan-channel/fn-admin/http-adapter';
import { runCatalogPreparationCall } from '@vibelingan-channel/fn-alibaba-catalog-sync/catalog-preparation';
import {
  type AlibabaSyncFunctionConfig,
  handleAlibabaSyncRequest,
  handleOAuthCallbackRequest,
} from '@vibelingan-channel/fn-alibaba-catalog-sync/handler';
import { getCatalogImage } from '@vibelingan-channel/fn-public-api/handler';
import type { PublicApiConfig, PublicCatalog } from '@vibelingan-channel/fn-public-api/handler';
import { handlePublicApiEvent } from '@vibelingan-channel/fn-public-api/http-adapter';
import { setMediaStorage } from '@vibelingan-channel/media-storage';
import { LocalDiskMediaStorage } from '@vibelingan-channel/media-storage/local-disk';
import { optionalEnv } from '@vibelingan-channel/shared';
import { releaseInfo } from '@vibelingan-channel/shared/release';
import express from 'express';
import { ArticleUploadTestTransport } from './article-upload-test-transport.ts';
import { createLocalCatalogPreparationInvoker } from './catalog-preparation-invoker.ts';
import { registerCatalogRoutes } from './catalog-routes.ts';
import { JsonFileAdapter } from './json-adapter.ts';
import { seed } from './seed.ts';

const PORT = Number(optionalEnv('PORT', '3002'));
const DB_FILE = resolve(process.cwd(), optionalEnv('LOCAL_DB_FILE', './data/db.local.json'));
const MEDIA_DIR = resolve(process.cwd(), optionalEnv('LOCAL_MEDIA_DIR', './data/media'));
const READY_FILE = optionalEnv('LOCAL_READY_FILE');
const READY_TOKEN = optionalEnv('LOCAL_READY_TOKEN');
const TCB_ENV = optionalEnv('TCB_ENV', '');
const ARTICLE_TEST_RELEASES = optionalEnv('LOCAL_ARTICLE_RELEASE_TESTS') === '1';
if (ARTICLE_TEST_RELEASES && (TCB_ENV || !READY_FILE || !READY_TOKEN))
  throw new Error('Article publication tests require an owned local server without CloudBase.');
const ARTICLE_TEST_UPLOADS = optionalEnv('LOCAL_ARTICLE_MEDIA_TEST_UPLOADS') === '1';
if (ARTICLE_TEST_UPLOADS && (TCB_ENV || !READY_FILE || !READY_TOKEN))
  throw new Error(
    'Article upload test transport needs an owned local test server without CloudBase.',
  );
let articleUploadOrigin = '';
const testStorage = ARTICLE_TEST_UPLOADS
  ? new ArticleUploadTestTransport(MEDIA_DIR, () => articleUploadOrigin)
  : null;

// Dev defaults so the server runs with zero configuration.
const config: AdminConfig = {
  enableArticleReleases: ARTICLE_TEST_RELEASES,
  jwtSecret: optionalEnv('JWT_SECRET', 'dev-secret-do-not-use-in-production'),
  loginUrl: optionalEnv('LOGIN_URL', 'http://localhost:4321/login'),
  resetPasswordUrl: optionalEnv('RESET_PASSWORD_URL', 'http://localhost:4321/reset'),
  enableDetailApproval: optionalEnv('CATALOG_DETAIL_APPROVAL_ENABLED') === '1',
  enableInquiries: optionalEnv('CATALOG_RFQ_ENABLED') === '1',
};

const preparationAuthority = createCatalogPreparationAuthority({
  secret: config.jwtSecret,
  environmentId: TCB_ENV || 'local-catalog-preparation',
});
config.preparationAuthority = preparationAuthority;
config.preparationInvoke = createLocalCatalogPreparationInvoker((call) =>
  runCatalogPreparationCall(preparationAuthority, call),
);

const adapter = new JsonFileAdapter(
  DB_FILE,
  config.enableInquiries === true,
  readCatalogSeoRecordingConfig(process.env),
);
config.articleRepository = adapter.articleRepository;
config.acquisition = adapter.acquisition;
setAdapter(adapter);

// The DB stays file-backed locally, but media UPLOADS always mint a real
// CloudBase pre-signed credential (project decision: one upload path
// everywhere). When TCB_ENV is configured, wire the CloudBase media adapter so
// createUploadIntent/completeUpload work locally too; the dynamic import keeps
// wx-server-sdk out of the default (no-CloudBase) dev run. Otherwise fall back to
// local-disk for byte DELIVERY only — uploads then fail loudly.
if (testStorage) {
  setMediaStorage(testStorage);
} else if (TCB_ENV) {
  const { cloudStorageSdk, initCloudBase } = await import('@vibelingan-channel/db/cloudbase');
  const { createCloudBaseMediaStorage } = await import(
    '@vibelingan-channel/media-storage/cloudbase'
  );
  initCloudBase(TCB_ENV);
  setMediaStorage(createCloudBaseMediaStorage(cloudStorageSdk()));
  console.log(
    `[local-server] media storage: CloudBase (TCB_ENV=${TCB_ENV}) — real uploads + delivery`,
  );
} else {
  setMediaStorage(new LocalDiskMediaStorage(MEDIA_DIR));
  console.log('[local-server] media storage: local-disk (delivery only; set TCB_ENV for uploads)');
}

await seed(adapter);

const app = express();
app.use(express.json({ limit: '20mb' }));

// CORS for the Astro dev server (when not using its proxy).
app.use((req, res, next) => {
  if (testStorage && req.path.startsWith('/__local-test/article-uploads/')) {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Methods', 'PUT, OPTIONS');
    res.header(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, Signature, x-cos-security-token, x-cos-meta-fileid, key',
    );
    if (req.method === 'OPTIONS') {
      res.sendStatus(204);
      return;
    }
    next();
    return;
  }
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  next();
});
testStorage?.register(app);
app.options('/api/admin', (_req, res) => res.sendStatus(204));

// Same envelope as the production public-api health (parity with the e2e
// contract), plus local-only diagnostics.
app.get('/api/health', (_req, res) => {
  res.json({ ok: true, data: { ...releaseInfo('public-api'), mode: 'local', db: DB_FILE } });
});

app.post('/api/admin', async (req, res) => {
  const body = req.body as AdminRequest;
  // Parity with the CloudBase HTTP adapter: derive a best-effort client IP so
  // the public-endpoint rate limits (login/recover/submitProject) can key on it.
  const forwarded = String(req.headers['x-forwarded-for'] ?? '')
    .split(',')[0]
    ?.trim();
  const sourceIp = forwarded || req.ip || req.socket.remoteAddress || '';
  const result = await handleAdminRequest(body ?? { action: '' }, config, { sourceIp });
  if (
    body?.action === 'articleDrafts' ||
    body?.action === 'articleMedia' ||
    body?.action === 'articleReleases'
  ) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(errorStatus(result));
  }
  res.json(result);
});

// ---------------------------------------------------------------------------
// Alibaba catalog sync (docs/alibaba-linked-catalog-sync, MIU 13): mirrors the
// production function's routes so the connect flow, run controls, and linking
// are exercisable against local dev. Feature env is optional — unconfigured
// local runs surface the not_configured state exactly like production.
// ---------------------------------------------------------------------------
const alibabaConfig: AlibabaSyncFunctionConfig = {
  jwtSecret: config.jwtSecret,
  siteUrl: optionalEnv('SITE_URL', 'http://localhost:4321'),
  ...(optionalEnv('ALI_APP_KEY') ? { appKey: optionalEnv('ALI_APP_KEY') as string } : {}),
  ...(optionalEnv('ALI_APP_SECRET') ? { appSecret: optionalEnv('ALI_APP_SECRET') as string } : {}),
  ...(optionalEnv('ALI_OAUTH_CALLBACK_URL')
    ? { callbackUrl: optionalEnv('ALI_OAUTH_CALLBACK_URL') as string }
    : {}),
  ...(optionalEnv('ALI_TOKEN_ENCRYPTION_KEY_V1')
    ? { tokenKeyHex: optionalEnv('ALI_TOKEN_ENCRYPTION_KEY_V1') as string }
    : {}),
  ...(optionalEnv('WECOM_WEBHOOK_URL')
    ? { wecomWebhookUrl: optionalEnv('WECOM_WEBHOOK_URL') as string }
    : {}),
};

app.options('/api/alibaba-catalog-sync', (_req, res) => res.sendStatus(204));
app.post('/api/alibaba-catalog-sync', async (req, res) => {
  const forwarded = String(req.headers['x-forwarded-for'] ?? '')
    .split(',')[0]
    ?.trim();
  const sourceIp = forwarded || req.ip || req.socket.remoteAddress || '';
  const result = await handleAlibabaSyncRequest(
    (req.body ?? { action: '' }) as Record<string, unknown>,
    alibabaConfig,
    { sourceIp },
  );
  res.json(result);
});
app.get('/api/alibaba-catalog-sync/health', (_req, res) => {
  res.json({ ok: true, data: { ...releaseInfo('alibaba-catalog-sync'), mode: 'local' } });
});
app.get('/api/alibaba-catalog-sync/oauth/callback', async (req, res) => {
  const forwarded = String(req.headers['x-forwarded-for'] ?? '')
    .split(',')[0]
    ?.trim();
  const redirect = await handleOAuthCallbackRequest(
    {
      ...(typeof req.query.code === 'string' ? { code: req.query.code } : {}),
      ...(typeof req.query.state === 'string' ? { state: req.query.state } : {}),
    },
    alibabaConfig,
    { sourceIp: forwarded || req.ip || req.socket.remoteAddress || '' },
  );
  res.redirect(302, redirect.location);
});

// ---------------------------------------------------------------------------
// Public, read-only catalog endpoints (no auth). These mirror what a public
// CloudBase function will later expose for the storefront. A single helper
// serves any catalog-style collection (products, overstock, …).
// ---------------------------------------------------------------------------

// PUBLIC image delivery — delegates to the SAME logic as production
// (`getCatalogImage`): provider/refCount/status gating, the legacy catalog-scan
// fallback, the placeholder special-case, and fail-closed behavior, all driven by
// the wired `mediaStorage()` adapter. Sharing the helper keeps local dev from
// masking the production public gate (no parity to drift). Admin previews of
// unpublished images use the authed `getImagePreview` action, not this route.
// Every header the handler sets (Content-Type allowlist, nosniff, caching) is
// forwarded verbatim so local delivery matches production byte-for-byte.
app.get('/api/images/:id', async (req, res) => {
  const result = await getCatalogImage(req.params.id);
  if (result.ok && 'body' in result) {
    for (const [name, value] of Object.entries(result.headers)) {
      res.setHeader(name, value);
    }
    res.send(Buffer.from(result.body, 'base64'));
    return;
  }
  res.status(404).end();
});

// Content-Type values the OEM file download may reflect. Same defense-in-depth
// as the public image route: even though these bytes are served as an
// `attachment` (never rendered inline) and `mimeType` is now readOnly, we still
// gate the reflected type to a server allowlist and send `nosniff` so a corrupt
// or legacy `text/html` row can never influence how a browser treats the bytes.
const DOWNLOAD_MIME_TYPES: ReadonlySet<string> = new Set([
  'application/pdf',
  'application/zip',
  'application/x-zip-compressed',
  'application/x-rar-compressed',
  'application/vnd.rar',
  'image/png',
  'image/jpeg',
  'image/webp',
  'application/octet-stream',
]);

// Download file bytes stored (base64) in the `files` collection. Sent as an
// attachment with the original filename so admins can save OEM drawings.
app.get('/api/files/:id', async (req, res) => {
  const doc = await adapter.get('files', req.params.id);
  if (!doc || typeof doc.data !== 'string') {
    res.status(404).end();
    return;
  }
  const name = String(doc.name ?? 'file').replace(/["\r\n]/g, '');
  const declared = typeof doc.mimeType === 'string' ? doc.mimeType.trim().toLowerCase() : '';
  res.setHeader(
    'Content-Type',
    DOWNLOAD_MIME_TYPES.has(declared) ? declared : 'application/octet-stream',
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  res.send(Buffer.from(doc.data, 'base64'));
});

// Catalog routes delegate to the SAME handler as production (`listCatalog` /
// `getCatalogItem`) for the same parity reason as the image route above — in
// particular the public field allowlist and the server-side role-gated VIP
// tier (verified from the Bearer token) must not drift between the two.
const catalogPageOrigin = readCatalogSeoPageOrigin(process.env);
const catalogConfig = {
  ...(catalogPageOrigin
    ? {
        catalogPages: createCatalogSeoPageReader(catalogPageOrigin, async (ids) =>
          adapter.readCatalogSeoPageRows(ids),
        ),
      }
    : {}),
  jwtSecret: config.jwtSecret,
  enableInquiries: config.enableInquiries === true,
  enableCatalogDetail: config.enableDetailApproval === true,
  corsAllowedOrigins: optionalEnv(
    'LOCAL_SITE_ORIGINS',
    'http://localhost:4321,http://127.0.0.1:4321,http://127.0.0.1:4328',
  ).split(','),
};

function registerCatalog(collection: PublicCatalog, basePath: string): void {
  registerCatalogRoutes(app, collection, basePath, catalogConfig);
}

registerCatalog('products', '/api/products');
registerCatalog('overstock', '/api/overstock');

app.get('/api/catalog-taxonomy', async (req, res) => {
  const response = await handlePublicApiEvent(
    { httpMethod: req.method, path: req.originalUrl, headers: req.headers },
    catalogConfig,
  );
  for (const [name, value] of Object.entries(response.headers)) {
    res.setHeader(name, value);
  }
  res.status(response.statusCode).send(response.body);
});

const server = app.listen(PORT, '127.0.0.1', () => {
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : PORT;
  articleUploadOrigin = `http://127.0.0.1:${port}`;
  if (READY_FILE) {
    const temporaryReadyFile = `${READY_FILE}.${process.pid}.tmp`;
    writeFileSync(
      temporaryReadyFile,
      JSON.stringify({ pid: process.pid, port, db: DB_FILE, token: READY_TOKEN }),
      'utf8',
    );
    renameSync(temporaryReadyFile, READY_FILE);
  }
  console.log('');
  console.log('  channel local API server');
  console.log(`  ➜  http://localhost:${port}/api/admin`);
  console.log(`  ➜  db file: ${DB_FILE}`);
  console.log('  ➜  seeded admin login: admin@channel.local / admin');
  console.log('');
});
