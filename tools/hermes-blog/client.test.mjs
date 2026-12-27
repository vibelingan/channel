import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createBlogToolClient, formatBlogToolFailure, readBlogToolConfig } from './client.mjs';
const config = {
  apiOrigin: 'https://diversity-123-d9grnqfux221323bb-1443560658.ap-shanghai.app.tcloudbase.com',
  siteOrigin: 'https://supplychainsai.com',
  credential: `key.${'f'.repeat(64)}`,
  integrationId: 'hermes-local',
};
const input = {
  idempotencyKey: 'task-1',
  externalTaskId: 'task-1',
  format: 'markdown',
  title: 'Draft',
  body: 'Text',
};
const digest = createHash('sha256')
  .update(JSON.stringify(['supplychainsai.com', config.integrationId, input.idempotencyKey]))
  .digest('hex');
const receipt = {
  operationId: `article-import-${digest}`,
  articleId: `article-${digest}`,
  state: 'ready',
  importedRevision: 1,
  createdAt: '2026-10-26T00:00:00.000Z',
  editUrl: `${config.siteOrigin}/admin/?section=articles&article=article-${digest}`,
  operationUrl: `/api/integrations/v1/article-drafts/article-import-${digest}`,
  replayed: false,
};
const success = (data = receipt) => ({
  status: 201,
  body: Buffer.from(JSON.stringify({ ok: true, data })),
});
test('a transient failure retries the identical body and key, without redirects or caller-selected destinations', async () => {
  const calls = [];
  const client = createBlogToolClient(config, {
    pause: async () => {},
    request: async (...args) => {
      calls.push(args);
      return calls.length === 1 ? { status: 503, body: Buffer.from('{}') } : success();
    },
  });
  assert.equal((await client.createDraft(input)).articleId, receipt.articleId);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(calls[0][2].redirect, 'error');
  assert(!calls[0][1].includes(config.credential));
  assert.throws(() => createBlogToolClient({ ...config, apiOrigin: 'https://evil.example' }));
  assert.throws(() => readBlogToolConfig({}));
});
test('invalid replies never become editable draft links; permanent failures are not retried', async () => {
  for (const data of [
    { ...receipt, editUrl: 'https://evil.example/admin' },
    { ...receipt, operationId: `article-import-${'a'.repeat(64)}` },
    { ...receipt, articleId: `article-${'b'.repeat(64)}` },
  ])
    await assert.rejects(
      createBlogToolClient(config, { request: async () => success(data) }).createDraft(input),
      /尚不能提供编辑链接/,
    );
  let count = 0;
  await assert.rejects(
    createBlogToolClient(config, {
      request: async () => {
        count++;
        return { status: 409, body: Buffer.from('{}') };
      },
    }).createDraft(input),
    /HTTP 409/,
  );
  assert.equal(count, 1);
});
test('an isolated content task cannot create a second draft by changing its key', async () => {
  let count = 0;
  const client = createBlogToolClient(
    { ...config, taskId: input.externalTaskId, draftKey: input.idempotencyKey },
    {
      request: async () => {
        count++;
        return success();
      },
    },
  );
  await assert.rejects(client.createDraft({ ...input, idempotencyKey: 'new-key' }), /编号已固定/);
  assert.equal(count, 0);
  assert.equal((await client.createDraft(input)).articleId, receipt.articleId);
});
test('website error codes and bounded explanations survive into BlogToolError and structured failure output', async () => {
  const serverMessage =
    'Choose one of the seven categories (intent) for a new article; nothing was saved.';
  let captured;
  await assert.rejects(
    createBlogToolClient(config, {
      request: async () => ({
        status: 400,
        body: Buffer.from(
          JSON.stringify({
            ok: false,
            error: { code: 'INVALID_REQUEST', message: serverMessage },
          }),
        ),
      }),
    }).createDraft(input),
    (error) => {
      captured = error;
      return true;
    },
  );
  assert.equal(captured.status, 400);
  assert.equal(captured.code, 'INVALID_REQUEST');
  assert.equal(captured.serverMessage, serverMessage);
  assert.match(captured.message, /HTTP 400 INVALID_REQUEST/);
  assert(captured.message.includes(serverMessage));
  assert.deepEqual(formatBlogToolFailure(captured), {
    ok: false,
    state: 'operation-unconfirmed',
    status: 400,
    code: 'INVALID_REQUEST',
    serverMessage,
    message: captured.message,
  });

  // Control characters or oversized text are never echoed into the operator message.
  for (const raw of ['bad\nline', 'bad\u009bline', 'x'.repeat(241)]) {
    let unsafe;
    await assert.rejects(
      createBlogToolClient(config, {
        request: async () => ({
          status: 400,
          body: Buffer.from(
            JSON.stringify({
              ok: false,
              error: { code: 'bad-code', message: raw },
            }),
          ),
        }),
      }).createDraft(input),
      (error) => {
        unsafe = error;
        return true;
      },
    );
    assert(!unsafe.message.includes(raw));
    assert.doesNotMatch(unsafe.message, /bad-code/);
    assert.equal(formatBlogToolFailure(unsafe).code, undefined);
    assert.equal(formatBlogToolFailure(unsafe).serverMessage, undefined);
  }
  assert.deepEqual(formatBlogToolFailure(new Error('private path /secret')), {
    ok: false,
    state: 'operation-unconfirmed',
    message: '网站操作尚未确认，请保留原任务检查连接或凭证维护记录。',
  });
});

test('401 and 403 identify the access problem without retrying or reflecting private text', async () => {
  for (const status of [401, 403]) {
    let calls = 0;
    const client = createBlogToolClient(config, {
      request: async () => {
        calls++;
        return {
          status,
          body: Buffer.from(
            JSON.stringify({
              ok: false,
              error: { code: 'UNAUTHORIZED', message: config.credential },
            }),
          ),
        };
      },
    });
    await assert.rejects(client.createDraft(input), (error) => {
      const result = formatBlogToolFailure(error);
      assert.equal(result.status, status);
      assert.equal(result.code, 'UNAUTHORIZED');
      assert.match(result.message, /身份凭证或权限/);
      assert(!JSON.stringify(result).includes(config.credential));
      return true;
    });
    assert.equal(calls, 1);
  }
});
