import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { fetchFully } from '../../scripts/smoke-http.mjs';
import { categoryReceiptSchema, publicationReceiptSchema } from './publication-contract.mjs';
const siteOrigin = 'https://supplychainsai.com';
const apiOrigin =
  'https://diversity-123-d9grnqfux221323bb-1443560658.ap-shanghai.app.tcloudbase.com';
const root = '/api/integrations/v1/article-drafts';
const receiptSchema = z
  .object({
    operationId: z.string().regex(/^article-import-[a-f0-9]{64}$/),
    articleId: z.string().regex(/^article-[a-f0-9]{64}$/),
    state: z.literal('ready'),
    importedRevision: z.literal(1),
    createdAt: z.string().datetime(),
    editUrl: z.string(),
    operationUrl: z.string(),
    replayed: z.boolean(),
  })
  .strict();
export class BlogToolError extends Error {
  constructor(message, status, detail = {}) {
    super(message);
    this.name = 'BlogToolError';
    this.status = status;
    /** The website's own error code and message, when its reply carried them. */
    this.code = detail.code;
    this.serverMessage = detail.serverMessage;
  }
}
function safeServerMessage(value) {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 240 &&
    [...value].every((ch) => {
      const code = ch.charCodeAt(0);
      return code >= 0x20 && code <= 0x7e;
    })
    ? value
    : undefined;
}
/** The `{ ok: false, error: { code, message } }` reply of the website, or nothing if it is not one. */
function failureDetail(body) {
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
    const error = value?.ok === false ? value.error : null;
    return typeof error?.code === 'string' && typeof error?.message === 'string'
      ? { code: error.code, serverMessage: error.message }
      : {};
  } catch {
    return {};
  }
}
export function formatBlogToolFailure(error) {
  const isToolError = error instanceof BlogToolError;
  const serverMessage = isToolError ? safeServerMessage(error.serverMessage) : undefined;
  return {
    ok: false,
    state: 'operation-unconfirmed',
    ...(isToolError && error.receipt ? error.receipt : {}),
    ...(isToolError && error.status !== undefined ? { status: error.status } : {}),
    ...(isToolError && typeof error.code === 'string' && /^[A-Z0-9_]{1,48}$/.test(error.code)
      ? { code: error.code }
      : {}),
    ...(serverMessage ? { serverMessage } : {}),
    message: isToolError ? error.message : '网站操作尚未确认，请保留原任务检查连接或凭证维护记录。',
  };
}
export function readBlogToolConfig(env) {
  if (
    env.CHANNEL_BLOG_API_ORIGIN !== apiOrigin ||
    env.CHANNEL_BLOG_SITE_ORIGIN !== siteOrigin ||
    !/^([A-Za-z0-9][A-Za-z0-9_-]{0,47})\.[a-f0-9]{64}$/.test(env.CHANNEL_BLOG_CREDENTIAL ?? '') ||
    !/^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/.test(env.CHANNEL_BLOG_INTEGRATION_ID ?? '')
  )
    throw new BlogToolError('网站草稿工具配置不完整，尚未连接。');
  if (
    Boolean(env.CHANNEL_BLOG_TASK_ID) !== Boolean(env.CHANNEL_BLOG_DRAFT_KEY) ||
    (env.CHANNEL_BLOG_DRAFT_KEY && !/^[A-Za-z0-9:_-]{1,128}$/.test(env.CHANNEL_BLOG_DRAFT_KEY)) ||
    (env.CHANNEL_BLOG_TASK_ID && env.CHANNEL_BLOG_TASK_ID.length > 200)
  )
    throw new BlogToolError('本地内容任务绑定不完整。');
  return Object.freeze({
    apiOrigin,
    siteOrigin,
    credential: env.CHANNEL_BLOG_CREDENTIAL,
    integrationId: env.CHANNEL_BLOG_INTEGRATION_ID,
    ...(env.CHANNEL_BLOG_TASK_ID
      ? { taskId: env.CHANNEL_BLOG_TASK_ID, draftKey: env.CHANNEL_BLOG_DRAFT_KEY }
      : {}),
  });
}
function transient(error) {
  const code = error?.cause?.code ?? error?.code;
  return (
    [
      'ECONNRESET',
      'ECONNREFUSED',
      'EAI_AGAIN',
      'ENETUNREACH',
      'ETIMEDOUT',
      'UND_ERR_CONNECT_TIMEOUT',
      'UND_ERR_HEADERS_TIMEOUT',
      'UND_ERR_BODY_TIMEOUT',
      'UND_ERR_SOCKET',
    ].includes(code) ||
    ['AbortError', 'TimeoutError'].includes(error?.name) ||
    / timed out after [0-9]+ms$/.test(error?.message ?? '')
  );
}
export function createBlogToolClient(config, { request = fetchFully, pause = delay } = {}) {
  const trusted = readBlogToolConfig({
    CHANNEL_BLOG_API_ORIGIN: config.apiOrigin,
    CHANNEL_BLOG_SITE_ORIGIN: config.siteOrigin,
    CHANNEL_BLOG_CREDENTIAL: config.credential,
    CHANNEL_BLOG_INTEGRATION_ID: config.integrationId,
    CHANNEL_BLOG_TASK_ID: config.taskId,
    CHANNEL_BLOG_DRAFT_KEY: config.draftKey,
  });
  async function call(method, path, input, expectedOperation, publication = false) {
    let response;
    const body = input === undefined ? undefined : Buffer.from(JSON.stringify(input));
    if (body && body.length > 256 * 1024) throw new BlogToolError('文章内容超过接口大小限制。');
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        response = await request(method, new URL(path, trusted.apiOrigin).href, {
          timeoutMs: 15000,
          maxBytes: 32768,
          redirect: 'error',
          headers: {
            authorization: `Bearer ${trusted.credential}`,
            ...(body ? { 'content-type': 'application/json' } : {}),
          },
          ...(body ? { body } : {}),
        });
      } catch (error) {
        if (!transient(error))
          throw new BlogToolError('回复读取失败，尚未确认保存结果。请检查连接，保留原请求号。');
        response = null;
      }
      if (response && ![502, 503, 504].includes(response.status)) break;
      if (attempt < 2) await pause(250 * (attempt + 1));
    }
    if (!response) throw new BlogToolError('保存结果尚未确认。请保留同一个请求号和正文后再重试。');
    if (![200, 201].includes(response.status)) {
      const detail = failureDetail(response.body);
      if (response.status === 401 || response.status === 403)
        throw new BlogToolError(
          `网站拒绝了草稿工具的身份凭证或权限（HTTP ${response.status}）。请保留原文档编号，由发布机维护者检查连接和授权。`,
          response.status,
          { code: detail.code },
        );
      const code =
        typeof detail.code === 'string' && /^[A-Z0-9_]{1,48}$/.test(detail.code)
          ? ` ${detail.code}`
          : '';
      const serverMessage = safeServerMessage(detail.serverMessage);
      const explanation = serverMessage
        ? `网站说明：${serverMessage}`
        : '请检查凭证、内容或额度，不要换请求号重试。';
      throw new BlogToolError(
        `网站拒绝了草稿请求（HTTP ${response.status}${code}）。${explanation}`,
        response.status,
        detail,
      );
    }
    try {
      const envelope = z
        .object({
          ok: z.literal(true),
          data:
            publication === 'category'
              ? categoryReceiptSchema
              : publication
                ? publicationReceiptSchema
                : receiptSchema,
        })
        .strict()
        .parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(response.body)));
      const r = envelope.data;
      if (publication === 'category') {
        // An imported article keeps its derived identity; a URL target keeps its URL.
        if (
          response.status !== 200 ||
          ('operationId' in input.target
            ? r.articleId !== input.target.operationId.replace('article-import-', 'article-')
            : r.slug !== input.target.slug) ||
          r.intent !== input.intent
        )
          throw Error('Category response identity differs');
        return r;
      }
      if (
        r.operationId !== expectedOperation ||
        r.articleId !== expectedOperation.replace('article-import-', 'article-') ||
        (publication
          ? response.status !== 200
          : r.editUrl !== `${trusted.siteOrigin}/admin/?section=articles&article=${r.articleId}` ||
            r.operationUrl !== `${root}/${r.operationId}` ||
            (method === 'GET'
              ? response.status !== 200
              : response.status === (r.replayed ? 201 : 200)))
      )
        throw Error('Draft response identity differs');
      return r;
    } catch {
      throw new BlogToolError('网站回复与本次草稿不符，尚不能提供编辑链接。');
    }
  }
  function checkedOperation(operationId) {
    if (!/^article-import-[a-f0-9]{64}$/.test(operationId ?? ''))
      throw new BlogToolError('文章操作号无效。');
    if (trusted.draftKey) throw new BlogToolError('隔离草稿连接没有发布能力。');
    return operationId;
  }
  return {
    getPublication: (operationId) =>
      call(
        'GET',
        `${root}/${checkedOperation(operationId)}/publication`,
        undefined,
        operationId,
        true,
      ),
    changePublication: (operationId, input) =>
      call(
        'POST',
        `${root}/${checkedOperation(operationId)}/publication`,
        input,
        operationId,
        true,
      ),
    /** Sets one of the seven categories on an imported article or on a published URL. */
    setCategory: (input) => {
      if (trusted.draftKey) throw new BlogToolError('隔离草稿连接没有改分类能力。');
      const target = input?.target ?? {};
      if (
        'operationId' in target
          ? !/^article-import-[a-f0-9]{64}$/.test(target.operationId ?? '')
          : !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(target.slug ?? '')
      )
        throw new BlogToolError('文章编号或网址无效。');
      return call('POST', `${root}/category`, input, null, 'category');
    },
    syncSource: (operationId, input) =>
      call('POST', `${root}/${checkedOperation(operationId)}/source`, input, operationId, true),
    createDraft: async (input) => {
      if (
        trusted.taskId &&
        (input?.externalTaskId !== trusted.taskId || input?.idempotencyKey !== trusted.draftKey)
      )
        throw new BlogToolError('这次内容任务的编号已固定，不能另换编号重复创建。');
      if (
        !input ||
        typeof input !== 'object' ||
        !/^[A-Za-z0-9:_-]{1,128}$/.test(input.idempotencyKey ?? '')
      )
        throw new BlogToolError('请为同一篇生成结果提供稳定的请求号。');
      const digest = createHash('sha256')
        .update(JSON.stringify(['supplychainsai.com', trusted.integrationId, input.idempotencyKey]))
        .digest('hex');
      return call('POST', root, input, `article-import-${digest}`);
    },
    getImport: async (operationId) => {
      if (!/^article-import-[a-f0-9]{64}$/.test(operationId ?? ''))
        throw new BlogToolError('草稿操作号无效。');
      if (trusted.draftKey) {
        const digest = createHash('sha256')
          .update(JSON.stringify(['supplychainsai.com', trusted.integrationId, trusted.draftKey]))
          .digest('hex');
        if (operationId !== `article-import-${digest}`)
          throw new BlogToolError('只能查询本次隔离内容任务。');
      }
      return call('GET', `${root}/${operationId}`, undefined, operationId);
    },
  };
}
