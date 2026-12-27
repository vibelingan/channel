import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { kbDraftRequest, kbImportOperation, kbSourceHash } from './kb-draft.mjs';
const exec = promisify(execFile);
async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'channel-blog-formal-bundle-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'credential.json');
  const program = join(dir, 'invoke.mjs');
  await copyFile(resolve('output/hermes-blog-bundle/channel-blog-invoke.mjs'), program);
  const secret = 'f'.repeat(64);
  const credential = `test.${secret}`;
  await writeFile(
    file,
    JSON.stringify({
      CHANNEL_BLOG_API_ORIGIN:
        'https://diversity-123-d9grnqfux221323bb-1443560658.ap-shanghai.app.tcloudbase.com',
      CHANNEL_BLOG_SITE_ORIGIN: 'https://supplychainsai.com',
      CHANNEL_BLOG_INTEGRATION_ID: 'formal-connection',
      CHANNEL_BLOG_KB_WORKSPACE: '2',
      CHANNEL_BLOG_CREDENTIAL: credential,
      CHANNEL_BLOG_MAINTENANCE: {
        expiresAt: new Date(Date.now() + 90 * 86400000).toISOString(),
        rotateAfter: new Date(Date.now() + 30 * 86400000).toISOString(),
        configRevision: 1,
      },
    }),
    { mode: 0o600 },
  );
  return { dir, file, program, secret };
}
test('formal publisher bundle performs a private maintenance check on the actual runtime without source or dependencies', async (t) => {
  const { dir, file, program, secret } = await setup(t);
  const result = await exec(process.execPath, [program, '--credential', file, '--maintain'], {
    cwd: dir,
    timeout: 10000,
  });
  assert.equal(JSON.parse(result.stdout).ok, true);
  assert(!result.stdout.includes(secret));
  assert.equal(result.stderr, '');
  const locked = await exec(
    'python3',
    [
      resolve('tools/hermes-blog/locked-invoke.py'),
      '--node',
      process.execPath,
      '--bundle',
      program,
      '--credential',
      file,
      '--maintain',
    ],
    { cwd: dir, timeout: 10000 },
  );
  assert.equal(JSON.parse(locked.stdout).ok, true);
  assert(!locked.stdout.includes(secret));
});

test('standalone private entry resolves a changed KB source and keeps the legacy probe read only', async (t) => {
  const { dir, file, program } = await setup(t);
  const stub = join(dir, 'offline.mjs');
  const binding = {
    siteId: 'supplychainsai.com',
    integrationId: 'formal-connection',
    workspaceId: '2',
  };
  const source = {
    documentId: 42,
    workspaceId: '2',
    article: {
      title: 'A revised document',
      slug: 'sample-guide',
      authorName: 'Editor',
      format: 'markdown',
      intent: 'quality',
      body: 'Original introduction.\n\n## Notes\n\nUpdated details.',
    },
  };
  const operationId = kbImportOperation(binding, 42, '2');
  const articleId = operationId.replace('article-import-', 'article-');
  const root = '/api/integrations/v1/article-drafts';
  const path = `${root}/${operationId}`;
  const receipt = {
    operationId,
    articleId,
    state: 'ready',
    importedRevision: 1,
    createdAt: new Date().toISOString(),
    editUrl: `https://supplychainsai.com/admin/?section=articles&article=${articleId}`,
    operationUrl: path,
    replayed: true,
  };
  const before = {
    operationId,
    articleId,
    state: 'ready',
    revision: 1,
    contentHash: 'b'.repeat(64),
    sourceHash: 'a'.repeat(64),
    publicUrl: null,
    publishedRevision: null,
    publishedContentHash: null,
    publishedModifiedAt: null,
    canPublish: true,
    replayed: false,
    releaseId: null,
  };
  const after = {
    ...before,
    revision: 2,
    sourceHash: kbSourceHash(kbDraftRequest(binding, source)),
  };
  // No network: the copied bundle gets only the permitted response sequence, with every call recorded.
  const run = async (input, steps) => {
    await writeFile(
      stub,
      `const steps = ${JSON.stringify(steps)};
      globalThis.fetch = async (url, options) => {
        const call = [options.method, new URL(url).pathname];
        console.error(JSON.stringify(call));
        const [status, data] = steps.shift();
        return Response.json(status === 200 ? {ok:true, data} : {ok:false, error:data}, {status});
      };`,
    );
    const result = spawnSync(process.execPath, ['--import', stub, program, '--credential', file], {
      cwd: dir,
      input: JSON.stringify(input),
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return {
      receipt: JSON.parse(result.stdout),
      calls: result.stderr
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
    };
  };
  const lookup = await run({ documentId: 42, workspaceId: '2', checkImportOnly: true }, [
    [200, receipt],
  ]);
  assert.deepEqual(lookup.calls, [['GET', path]]);
  const saved = await run(source, [
    [
      409,
      { code: 'CONFLICT', message: 'This draft request was already used for different content.' },
    ],
    [200, before],
    [200, after],
    [200, receipt],
  ]);
  assert.deepEqual(saved.calls, [
    ['POST', root],
    ['GET', `${path}/publication`],
    ['POST', `${path}/source`],
    ['GET', path],
  ]);
  assert.equal(saved.receipt.revision, 2);
  assert.equal(saved.receipt.editUrl, receipt.editUrl);
  assert.equal(saved.receipt.sourceSynced, true);
});
