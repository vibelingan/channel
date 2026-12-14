import { createHash } from 'node:crypto';
import { z } from 'zod';
import { fetchFully } from '../../scripts/smoke-http.mjs';
import { BlogToolError } from './client.mjs';
import { articleCategory, categoryNames } from './input.mjs';
import { kbDraftRequest, kbImportOperation, kbSourceHash } from './kb-draft.mjs';
import { publicationApproval } from './publication-contract.mjs';

const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export async function verifyPublicArticle(receipt, title, request = fetchFully) {
  try {
    if (receipt.state !== 'published' || !receipt.publicUrl)
      throw new BlogToolError('本次请求没有得到当前公开文章，未重新发布旧版本。');
    const response = await request('GET', receipt.publicUrl, {
      timeoutMs: 20000,
      maxBytes: 2 * 1024 * 1024,
      redirect: 'error',
      headers: { 'cache-control': 'no-cache' },
    });
    const html = new TextDecoder('utf-8', { fatal: true }).decode(response.body);
    const canonical = [...html.matchAll(/<link\b[^>]*>/gi)].find(([tag]) =>
      /\brel=["']canonical["']/i.test(tag),
    )?.[0];
    if (
      response.status !== 200 ||
      !canonical ||
      (!canonical.includes(`href="${receipt.publicUrl}"`) &&
        !canonical.includes(`href='${receipt.publicUrl}'`))
    )
      throw new BlogToolError(
        '发布已提交，但公开网址的实际页面尚未确认。保留原任务查询，不另建文章。',
      );
    const nodes = [
      ...html.matchAll(
        /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi,
      ),
    ].flatMap((match) => {
      const value = JSON.parse(match[1]);
      return Array.isArray(value) ? value : (value['@graph'] ?? [value]);
    });
    if (
      !nodes.some(
        (node) =>
          [node['@type']].flat().includes('Article') &&
          node.headline === title &&
          node.dateModified === receipt.publishedModifiedAt,
      )
    )
      throw new BlogToolError('网站保存了发布结果，公开页版本尚未对应。保留原任务，不重复创建。');
    return { ...receipt, publicVerified: true };
  } catch (error) {
    const failure = new BlogToolError(
      '发布已提交，但公开页面尚未确认；保留同一文章和原任务查询，不另建文。',
    );
    failure.receipt = { ...receipt, publicVerified: false };
    throw failure;
  }
}

/** Transfers the exact selected KB source; it never writes or rewrites article prose. */
export async function publishKbDocument(
  client,
  binding,
  source,
  approvalInput,
  { request = fetchFully } = {},
) {
  const approval = publicationApproval.parse(approvalInput);
  const operation = approval.decision === 'withdraw-now' ? 'withdraw' : 'publish';
  const original = kbDraftRequest(binding, source);
  const operationId = kbImportOperation(binding, source.documentId, source.workspaceId);
  let current;
  try {
    current = await client.getPublication(operationId);
  } catch (error) {
    if (error.status !== 404 || operation !== 'publish') throw error;
    await client.createDraft(original);
    current = await client.getPublication(operationId);
  }
  const sourceHash = kbSourceHash(original);
  if (current.sourceHash !== sourceHash) {
    if (operation === 'withdraw')
      throw new BlogToolError('知识库已变更，不能用不同稿件撤回当前文章，请核对指定版本。');
    if (!current.canPublish)
      throw new BlogToolError('后台已经有人修改这篇文章，保留人工修改，旧来源未覆盖。');
    current = await client.syncSource(operationId, {
      requestId: `source-sync:${hash([source.documentId, approval.messageRef, sourceHash])}`,
      expectedRevision: current.revision,
      expectedContentHash: current.contentHash,
      expectedSourceHash: current.sourceHash,
      source: original,
    });
  }
  if (
    !current.canPublish &&
    !(current.state === 'published' && current.publishedContentHash === current.contentHash)
  )
    throw new BlogToolError('后台已经有人修改这篇文章，尚未发布人工未确认的版本。');
  if (
    operation === 'publish' &&
    current.state === 'published' &&
    current.publishedContentHash === current.contentHash
  )
    return {
      ...(await verifyPublicArticle(current, source.article.title, request)),
      replayed: true,
      alreadyPublished: true,
    };
  if (operation === 'withdraw' && current.state !== 'published')
    return { ...current, replayed: true };
  const result = await client.changePublication(operationId, {
    operation,
    requestId: `${operation}:${hash([source.documentId, approval.messageRef])}`,
    expectedRevision: current.revision,
    expectedContentHash: current.contentHash,
    expectedSourceHash: sourceHash,
    approval,
  });
  if (operation === 'withdraw') return result;
  if (result.publishedContentHash !== current.contentHash)
    throw new BlogToolError('当前公开版本与本次指定成稿不同；没有覆盖后来变更。请核对原任务。');
  return verifyPublicArticle(result, source.article.title, request);
}

const categoryInput = z
  .object({
    documentId: z.number().int().positive().safe().optional(),
    workspaceId: z.string().optional(),
    slug: z
      .string()
      .max(120)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
      .optional(),
    intent: articleCategory,
    approval: z
      .object({
        messageRef: z.string().trim().min(1).max(200),
        instruction: z.string().trim().min(1).max(1000),
      })
      .strict(),
  })
  .strict()
  .refine((x) => (x.documentId === undefined) !== (x.slug === undefined))
  .refine((x) => (x.documentId === undefined) === (x.workspaceId === undefined));
function categoryMessage(receipt) {
  const name = `「${categoryNames[receipt.intent]}」`;
  if (receipt.replayed) {
    // Replays carry the saved receipt. Later edits may already have changed the public article.
    const result = {
      published: `已将分类改为${name}并发布`,
      unchanged: `分类已是${name}，没有改动`,
      'saved-to-draft': `已将${name}存入草稿，没有发布`,
      'release-in-progress': `已将${name}存入草稿，当时另有一次发布尚未确认`,
    }[receipt.outcome];
    return `上次处理这条指令时，${result}。本次没有重复操作，也没有重新查询当前分类。`;
  }
  if (receipt.outcome === 'published') return `已改为${name}并更新公开文章，访客现在可见。`;
  if (receipt.outcome === 'unchanged')
    return receipt.state !== 'published' || receipt.visibleNow
      ? `这篇文章已经是${name}，没有改动。`
      : `草稿已经是${name}，没有改动；访客在下次发布后看到。`;
  if (receipt.outcome === 'release-in-progress')
    return `已改为${name}并存入草稿。这篇文章另有一次发布正在进行或待核查，这次没有重新发布；那次处理完后再发布，访客才会看到新分类。`;
  if (receipt.state === 'published')
    return `已改为${name}并存入草稿。这篇文章还有未发布的修改，分类在下次发布后显示。`;
  if (receipt.state === 'withdrawn') return `已改为${name}并存入草稿。文章已撤回，没有重新公开。`;
  return `已改为${name}并存入草稿。文章尚未公开，发布后显示。`;
}

/** The website answered from before the category route existed: its router, not the service. */
function missingCategoryRoute(error) {
  return (
    error.status === 404 &&
    !(error.code === 'NOT_FOUND' && error.serverMessage !== 'Route not found.')
  );
}

/** Changes only the category. The website decides whether visitors see it now. */
export async function setArticleCategory(client, binding, value) {
  const input = categoryInput.parse(value);
  const target =
    input.documentId === undefined
      ? { slug: input.slug }
      : { operationId: kbImportOperation(binding, input.documentId, input.workspaceId) };
  try {
    const receipt = await client.setCategory({
      // Retries of the same instruction keep the same request; a different category is a new one.
      requestId: `category:${hash([target, input.intent, input.approval.messageRef])}`,
      target,
      intent: input.intent,
      approval: input.approval,
    });
    return { ...receipt, message: categoryMessage(receipt) };
  } catch (error) {
    if (!(error instanceof BlogToolError) || error.status === undefined) throw error;
    const name = `「${categoryNames[input.intent]}」`;
    // Mapped by the website's error code: only refusals before any save say "未做改动".
    if (missingCategoryRoute(error))
      throw new BlogToolError(
        '网站还没有更新到支持改分类的版本，未做改动。请等网站更新后再试，或在后台设置分类。',
        404,
      );
    if (error.status === 404)
      throw new BlogToolError(
        input.documentId === undefined
          ? '这个网址没有发布过文章。从未公开的草稿请在后台设置分类，或提供它的知识库文档编号。'
          : '这篇知识库文档还没有存入网站，先保存网站草稿再改分类。',
        404,
      );
    if (error.code === 'SAVED_NOT_PUBLISHED')
      throw new BlogToolError(
        `已改为${name}并存入草稿，但公开文章没有更新，访客暂时看不到新分类。请在后台检查这篇文章后再发布。`,
        error.status,
      );
    if (error.code === 'RATE_LIMITED')
      throw new BlogToolError('改分类次数已达上限，这次未做改动。请稍后用同一指令重试。', 429);
    if (error.code === 'INVALID_REQUEST')
      throw new BlogToolError('分类只能是七个分类之一，未做改动。', 400);
    if (error.code === 'CONFLICT')
      throw new BlogToolError('这条指令已经用于另一次改分类，未做改动。请核对原指令。', 409);
    if (error.status >= 500)
      throw new BlogToolError(
        `改为${name}的结果尚未确认：分类可能已存入草稿，公开文章是否更新还不确定。请用同一指令重试，不会重复改动。`,
        error.status,
      );
    throw error;
  }
}
