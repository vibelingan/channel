import { createHash } from 'node:crypto';
import { z } from 'zod';
import { BlogToolError } from './client.mjs';
import { kbDraftRequest, kbImportOperation, kbSourceHash } from './kb-draft.mjs';

const lookup = z
  .object({
    documentId: z.number().int().positive().safe(),
    workspaceId: z.string(),
    checkImportOnly: z.literal(true),
  })
  .strict();

/** Only the publisher derives website identities, including the read-only legacy repair check. */
export async function saveKbDocument(client, binding, source) {
  if (source?.checkImportOnly === true) {
    const { documentId, workspaceId } = lookup.parse(source);
    return client.getImport(kbImportOperation(binding, documentId, workspaceId));
  }
  const input = kbDraftRequest(binding, source);
  let created;
  try {
    created = await client.createDraft(input);
  } catch (error) {
    if (
      error instanceof BlogToolError &&
      error.status === 400 &&
      error.code === 'INVALID_REQUEST' &&
      error.serverMessage?.startsWith('Choose one of the seven categories')
    )
      throw new BlogToolError(
        '新草稿需要从七个分类中选一个。请保留原文档编号，补上分类再提交。',
        400,
        error,
      );
    // import-store also returns 409 for an occupied draft ID. Never turn that into a write.
    if (
      !(
        error instanceof BlogToolError &&
        error.status === 409 &&
        error.code === 'CONFLICT' &&
        error.serverMessage === 'This draft request was already used for different content.'
      )
    )
      throw error;
    return syncRevision(client, binding, source, input);
  }
  const confirmed = await client.getImport(created.operationId);
  return { ...confirmed, replayed: created.replayed };
}

async function syncRevision(client, binding, source, input) {
  const operationId = kbImportOperation(binding, source.documentId, source.workspaceId);
  const current = await client.getPublication(operationId);
  const sourceHash = kbSourceHash(input);
  if (current.sourceHash === sourceHash) return client.getImport(operationId);
  if (!current.canPublish)
    throw new BlogToolError('网站后台已有人改稿，已保留人工修改。请先核对同一篇草稿。', 409);
  if (input.slug === `vibekb-${source.documentId}`)
    throw new BlogToolError(
      '原稿使用自动生成的网址名。为保留网站草稿原有的作者和网址，请在后台核对并修改这篇草稿，不要另建。',
      409,
    );

  const requestId = `draft-sync:${createHash('sha256')
    .update(JSON.stringify([operationId, current.revision, current.sourceHash, sourceHash]))
    .digest('hex')}`;
  const updated = await client.syncSource(operationId, {
    requestId,
    expectedRevision: current.revision,
    expectedContentHash: current.contentHash,
    expectedSourceHash: current.sourceHash,
    source: input,
  });
  if (updated.sourceHash !== sourceHash || !updated.canPublish)
    throw new BlogToolError('网站草稿在同步期间发生变化，请核对同一篇草稿。', 409);
  const confirmed = await client.getImport(operationId);
  return {
    ...confirmed,
    revision: updated.revision,
    sourceSynced: true,
    replayed: updated.replayed,
  };
}
