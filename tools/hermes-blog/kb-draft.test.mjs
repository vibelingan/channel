import assert from 'node:assert/strict';
import test from 'node:test';
import { BlogToolError } from './client.mjs';
import { saveKbDocument } from './draft.mjs';
import { kbDraftRequest, kbImportOperation } from './kb-draft.mjs';
const binding = {
  siteId: 'supplychainsai.com',
  integrationId: 'hermes-client',
  workspaceId: 'customer-one',
};
const source = {
  documentId: 42,
  workspaceId: 'customer-one',
  article: {
    title: 'A useful article',
    format: 'markdown',
    body: '## Before ordering\n\nConfirm your requirements.',
  },
};
test('one KB document keeps its website request identity across replay, process restart and later edits', () => {
  const first = kbDraftRequest(binding, source);
  assert.deepEqual(kbDraftRequest(binding, structuredClone(source)), first);
  const edited = kbDraftRequest(binding, {
    ...source,
    article: { ...source.article, title: 'Edited' },
  });
  assert.equal(edited.idempotencyKey, first.idempotencyKey);
  assert.equal(edited.externalTaskId, first.externalTaskId);
  assert.notEqual(edited.title, first.title);
  assert.notEqual(
    kbDraftRequest(binding, { ...source, documentId: 43 }).idempotencyKey,
    first.idempotencyKey,
  );
});
test('workspace and site binding cannot come from a model or another customer document', () => {
  for (const input of [
    { ...source, workspaceId: 'other' },
    { ...source, documentId: 0 },
    { ...source, documentId: '42' },
    { ...source, publish: true },
    { ...source, article: { ...source.article, idempotencyKey: 'override' } },
  ])
    assert.throws(() => kbDraftRequest(binding, input));
  assert.throws(() => kbDraftRequest({ ...binding, siteId: 'other.example' }, source));
});

test('the unimported check only reads the fixed receipt and rejects untrusted fields', async () => {
  const seen = [];
  const client = { getImport: (id) => seen.push(id) };
  const check = { documentId: 42, workspaceId: binding.workspaceId, checkImportOnly: true };
  await saveKbDocument(client, binding, check);
  for (const extra of [{ workspaceId: 'other' }, { article: source.article }, { publish: true }])
    await assert.rejects(saveKbDocument(client, binding, { ...check, ...extra }));
  assert.deepEqual(seen, [kbImportOperation(binding, 42, binding.workspaceId)]);
});

test('unknown outcomes, unrelated conflicts and authorization failures never turn into a source update', async () => {
  for (const error of [
    new BlogToolError('no response'),
    new BlogToolError('invalid article', 400),
    new BlogToolError('unauthorized', 401),
    new BlogToolError('forbidden', 403),
    new BlogToolError('unknown conflict', 409),
    new BlogToolError('occupied', 409, {
      code: 'CONFLICT',
      serverMessage: 'The draft identity is already occupied.',
    }),
    new BlogToolError('limit', 429),
    new BlogToolError('unavailable', 503),
  ]) {
    const client = {
      createDraft: async () => {
        throw error;
      },
      getPublication: () => assert.fail('must not attempt to resolve this error by syncing'),
    };
    await assert.rejects(saveKbDocument(client, binding, source), (e) => e === error);
  }
});

test('only a creation conflict, never a failed read-back, can start a source sync', async () => {
  const conflict = new BlogToolError('conflict', 409, {
    code: 'CONFLICT',
    serverMessage: 'This draft request was already used for different content.',
  });
  let reads = 0;
  const client = {
    createDraft: async () => ({ operationId: kbImportOperation(binding, 42, binding.workspaceId) }),
    getImport: async () => {
      throw conflict;
    },
    getPublication: () => {
      reads++;
    },
  };
  await assert.rejects(saveKbDocument(client, binding, source), (error) => error === conflict);
  await assert.rejects(
    saveKbDocument({ ...client, createDraft: async () => undefined }, binding, source),
  );
  assert.equal(reads, 0);
});
