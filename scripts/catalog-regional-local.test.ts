import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { catalogSeoControlId } from '../packages/db/src/catalog-seo-control.ts';
import {
  CatalogRegionalRequestSchema,
  catalogRegionalReceiptId,
  catalogRegionalRequestHash,
  createCatalogRegionalHandler,
} from '../packages/db/src/catalog-seo-regional.ts';
import { identity } from './release/input.mjs';
import { normalizePolicy } from './release/ledger.mjs';
import { createLocalSiteIdentity } from './release/local-site-source.mjs';
import { SITE_DELIVERY_POLICY as policy } from './release/site-policy.mjs';

const OLD_SHA = 'f83e0c2e980d4f6d6f6bc57c79635591629c8487';
const LOCAL_SHA = 'ef6b23ebc747c782aff47c939e6402bc3e5b63e1';
const NEXT_SHA = '1111111111111111111111111111111111111111';
const sha = (v: string) => createHash('sha256').update(v).digest('hex');

test('catalog regional worker accepts local site release activation and subsequent native CI transition', async () => {
  const targetId = normalizePolicy(policy).targetId;
  const now = Date.UTC(2026, 11, 15, 1, 0, 0);
  const expiresAt = new Date(Date.UTC(2027, 2, 15, 1, 0, 0)).toISOString();
  const localId = createLocalSiteIdentity({ now, nonce: 'cafe1234' });
  const token = 'a'.repeat(64);
  const tokenDigest = sha(token);

  const localArtifact = {
    repository: policy.repository,
    workflowPath: localId.workflowPath,
    runId: localId.releaseToken,
    artifactId: localId.releaseToken,
    manifestSha256: 'b'.repeat(64),
    expiresAt,
  };
  const localSeal = { schemaVersion: 1, activationId: 'act-local-1', releaseId: localId.runId };
  const renderer = {
    codeSha: LOCAL_SHA,
    manifestSha256: 'c'.repeat(64),
    archiveSha256: 'd'.repeat(64),
    archiveFileId: `cloud://${policy.envId}.${policy.archiveBucket}/seo-recovery/objects/${'d'.repeat(64)}.bin`,
    inputSchema: 1 as const,
  };
  const rows = new Map<string, Record<string, unknown>>();
  const key = (col: string, id: string) => `${col}/${id}`;
  const runDocId = (runId: string) => sha(JSON.stringify({ runId, targetId }));

  rows.set(key('siteReleaseTargets', targetId), {
    _id: targetId,
    schemaVersion: 1,
    targetId,
    target: { envId: policy.envId, siteOrigin: policy.siteOrigin },
    currentRunId: null,
    dirtyRunId: null,
    unresolvedOperation: null,
    lease: {
      ownerRunId: localId.runId,
      runnerRef: localId.runnerRef,
      fence: 245,
      acquiredVersion: 16421,
      expiresAt: now + 120_000,
    },
  });
  rows.set(key('siteReleaseScopes', `${targetId}-site`), {
    _id: `${targetId}-site`,
    schemaVersion: 1,
    targetId,
    scopeKey: 'site',
    scope: { kind: 'site' },
    active: { activationId: 'act-local-1', sourceRunId: localId.runId },
    baseline: { activationId: 'act-local-1', sourceRunId: localId.runId },
  });
  rows.set(key('siteReleaseRuns', runDocId('site-46622677824-1')), {
    _id: runDocId('site-46622677824-1'),
    state: 'SUCCEEDED',
    runId: 'site-46622677824-1',
    targetId,
    scopeKey: 'site',
    baseScopeVersion: 112,
    accepted: { sourceRunId: 'site-46622677824-1', activationId: 'act-old' },
  });
  rows.set(key('siteReleaseRuns', runDocId(localId.runId)), {
    _id: runDocId(localId.runId),
    state: 'SUCCEEDED',
    runId: localId.runId,
    targetId,
    scopeKey: 'site',
    baseScopeVersion: 113,
    composition: { static: { artifact: localArtifact } },
    accepted: {
      sourceRunId: localId.runId,
      activationId: 'act-local-1',
      seals: { static: localSeal },
    },
  });
  rows.set(key('catalogSeoBuilders', 'active'), {
    _id: 'active',
    codeSha: OLD_SHA,
    manifestSha256: 'e'.repeat(64),
    executorSha: OLD_SHA,
    executorRef: 'feat/seo-foundation',
    acceptedRunId: 'site-46622677824-1',
    catalogTracked: true,
  });
  rows.set(key('catalogSeoBuilders', LOCAL_SHA), {
    _id: LOCAL_SHA,
    schemaVersion: 1,
    codeSha: LOCAL_SHA,
    manifestSha256: renderer.manifestSha256,
    archiveSha256: renderer.archiveSha256,
    archiveObject: { fileID: renderer.archiveFileId },
    inputSchema: 1,
  });
  rows.set(key('catalogSeoControl', catalogSeoControlId(policy.siteOrigin)), {
    _id: catalogSeoControlId(policy.siteOrigin),
    schemaVersion: 1,
    siteOrigin: policy.siteOrigin,
    state: 'idle',
    owner: null,
    until: null,
    writes: 0,
    fence: 1860,
    products: [],
    families: [],
    discovery: false,
    updatedAt: new Date(now).toISOString(),
  });

  const store = {
    get: async (col: string, id: string) => {
      const value = rows.get(key(col, id));
      return value ? structuredClone(value) : null;
    },
    list: async () => [],
    transaction: async <T>(
      fn: (tx: {
        get: typeof store.get;
        set: (c: string, r: Record<string, unknown>) => Promise<void>;
      }) => Promise<T>,
    ) =>
      fn({
        get: store.get,
        set: async (col, row) => {
          rows.set(key(col, String(row._id)), structuredClone(row));
        },
      }),
  };

  // Reject cross-forged workflowPath + local artifactId.
  assert.throws(() =>
    CatalogRegionalRequestSchema.parse({
      schemaVersion: 1,
      token,
      runId: localId.runId,
      targetId,
      siteOrigin: policy.siteOrigin,
      executorCodeSha: LOCAL_SHA,
      requestId: 'req-forged',
      guard: { targetId, ownerRunId: localId.runId, fence: 245, acquiredVersion: 16421 },
      action: 'registration.activate',
      input: {
        artifact: { ...localArtifact, workflowPath: '.github/workflows/deploy-test.yml' },
        acceptedSeal: localSeal,
        renderer,
        executorRef: 'test',
        expectedWrites: 0,
      },
    }),
  );

  // Activate local release in catalogSeoBuilders/active.
  const localHandler = createCatalogRegionalHandler(
    {
      envId: policy.envId,
      runId: localId.runId,
      targetId,
      siteOrigin: policy.siteOrigin,
      codeSha: LOCAL_SHA,
      tokenDigest,
      runnerRef: localId.runnerRef,
    },
    { createStore: () => store as never, createDelivery: () => ({}) as never, now: () => now },
  );
  const res1 = await localHandler({
    schemaVersion: 1,
    token,
    runId: localId.runId,
    targetId,
    siteOrigin: policy.siteOrigin,
    executorCodeSha: LOCAL_SHA,
    requestId: 'req-local-1',
    guard: { targetId, ownerRunId: localId.runId, fence: 245, acquiredVersion: 16421 },
    action: 'registration.activate',
    input: {
      artifact: localArtifact,
      acceptedSeal: localSeal,
      renderer,
      executorRef: 'test',
      expectedWrites: 0,
    },
  });
  assert.equal(res1.ok, true);
  assert.equal(rows.get(key('catalogSeoBuilders', 'active'))?.acceptedRunId, localId.runId);

  // Next native GitHub Actions CI run transitions cleanly from the local active builder.
  const nextRunId = 'site-50000000000-1';
  const nextRunnerRef = 'github:vibelingan/channel:50000000000:attempt-1';
  const nextArtifact = {
    repository: policy.repository,
    workflowPath: '.github/workflows/deploy-test.yml',
    runId: '50000000000',
    artifactId: '16000000001',
    manifestSha256: 'f'.repeat(64),
    expiresAt,
  };
  const nextSeal = { schemaVersion: 1, activationId: 'act-ci-2', releaseId: nextRunId };
  const nextRenderer = { ...renderer, codeSha: NEXT_SHA };
  rows.set(key('siteReleaseTargets', targetId), {
    ...rows.get(key('siteReleaseTargets', targetId)),
    lease: {
      ownerRunId: nextRunId,
      runnerRef: nextRunnerRef,
      fence: 246,
      acquiredVersion: 16422,
      expiresAt: now + 120_000,
    },
  });
  rows.set(key('siteReleaseScopes', `${targetId}-site`), {
    ...rows.get(key('siteReleaseScopes', `${targetId}-site`)),
    active: { activationId: 'act-ci-2', sourceRunId: nextRunId },
    baseline: { activationId: 'act-ci-2', sourceRunId: nextRunId },
  });
  rows.set(key('siteReleaseRuns', runDocId(nextRunId)), {
    _id: runDocId(nextRunId),
    state: 'SUCCEEDED',
    runId: nextRunId,
    targetId,
    scopeKey: 'site',
    baseScopeVersion: 114,
    composition: { static: { artifact: nextArtifact } },
    accepted: { sourceRunId: nextRunId, activationId: 'act-ci-2', seals: { static: nextSeal } },
  });
  rows.set(key('catalogSeoBuilders', NEXT_SHA), {
    _id: NEXT_SHA,
    schemaVersion: 1,
    codeSha: NEXT_SHA,
    manifestSha256: nextRenderer.manifestSha256,
    archiveSha256: nextRenderer.archiveSha256,
    archiveObject: { fileID: nextRenderer.archiveFileId },
    inputSchema: 1,
  });

  const ciHandler = createCatalogRegionalHandler(
    {
      envId: policy.envId,
      runId: nextRunId,
      targetId,
      siteOrigin: policy.siteOrigin,
      codeSha: NEXT_SHA,
      tokenDigest,
      runnerRef: nextRunnerRef,
    },
    { createStore: () => store as never, createDelivery: () => ({}) as never, now: () => now },
  );
  const res2 = await ciHandler({
    schemaVersion: 1,
    token,
    runId: nextRunId,
    targetId,
    siteOrigin: policy.siteOrigin,
    executorCodeSha: NEXT_SHA,
    requestId: 'req-ci-2',
    guard: { targetId, ownerRunId: nextRunId, fence: 246, acquiredVersion: 16422 },
    action: 'registration.activate',
    input: {
      artifact: nextArtifact,
      acceptedSeal: nextSeal,
      renderer: nextRenderer,
      executorRef: 'test',
      expectedWrites: 0,
    },
  });
  assert.equal(res2.ok, true);
  assert.equal(rows.get(key('catalogSeoBuilders', 'active'))?.acceptedRunId, nextRunId);
});

test('catalog regional recovery clears a stopped local upload with begin-only receipt (endRequestId: null) while refusing begin-only for GitHub runs', async () => {
  const targetId = normalizePolicy(policy).targetId;
  const now = Date.UTC(2026, 11, 15, 2, 0, 0);
  const expiresAt = new Date(Date.UTC(2027, 2, 15, 1, 0, 0)).toISOString();
  const stoppedLocal = createLocalSiteIdentity({ now: now - 30 * 60_000, nonce: 'dead1234' });
  const retryRunId = 'site-50000000099-1';
  const retryRunnerRef = 'github:vibelingan/channel:50000000099:attempt-1';
  const token = 'b'.repeat(64);
  const tokenDigest = sha(token);

  const productId = 'prod-alpha-1';
  const productPath = `products/p-${productId}/index.html`;
  const beforeHash = '1'.repeat(64);
  const afterFileHash = '2'.repeat(64);
  const members = [{ path: productPath, bytes: 1200, sha256: afterFileHash, beforeHash }];
  const batchBeforeHash = identity(
    members.map(({ path, beforeHash: b }) => ({ path, beforeHash: b })),
  );
  const batchAfterHash = identity(
    members.map(({ path, bytes, sha256: s }) => ({ path, bytes, sha256: s })),
  );
  const planSha256 = '3'.repeat(64);
  const operationId = 'op-local-1';
  const stepId = 'step-001';
  const beginRequestId = 'req-begin-local-1';
  const ticketOwner = `${stoppedLocal.runId}:ticket-1`;
  const controlUntil = new Date(now - 60_000).toISOString();
  const ticket = {
    owner: ticketOwner,
    fence: 1861,
    products: [productId],
  };

  const rows = new Map<string, Record<string, unknown>>();
  const key = (col: string, id: string) => `${col}/${id}`;
  const runDocId = (runId: string) => identity({ targetId, runId });
  const stepDocId = (runId: string, sid: string) => identity({ targetId, runId, stepId: sid });

  const localArtifact = {
    repository: policy.repository,
    workflowPath: stoppedLocal.workflowPath,
    runId: stoppedLocal.releaseToken,
    artifactId: stoppedLocal.releaseToken,
    manifestSha256: '4'.repeat(64),
    expiresAt,
  };
  const reconciliation = {
    runnerRef: stoppedLocal.runnerRef,
    checkedAt: now - 10_000,
    job: {
      status: 'completed',
      evidenceRef: `local:${stoppedLocal.stamp}-${stoppedLocal.nonce}:attempt-1:operator-confirmed-stopped:source-${LOCAL_SHA}`,
    },
    cloud: {
      status: 'quiescent',
      kind: 'stopped-local-site-html-batch',
      operationId,
      observedHash: batchAfterHash,
      evidenceRef: `candidate:${stoppedLocal.releaseToken}:batch:${batchAfterHash}:three-cache-modes:absent:seo-catalog-region-${stoppedLocal.releaseToken}-1`,
    },
  };
  const stepBase = {
    schemaVersion: 1,
    targetId,
    runId: stoppedLocal.runId,
    stepId,
    operationId,
    component: 'static',
    kind: 'write',
    beforeHash: batchBeforeHash,
    afterHash: batchAfterHash,
    subject: `upload-batch:${batchAfterHash}`,
    verifySubject: `read-batch:${batchAfterHash}`,
    executionId: 'exec-1',
    planSha256,
    sequence: 0,
    fence: 245,
    members,
  };
  const intentHash = identity(stepBase);

  rows.set(key('siteReleaseTargets', targetId), {
    _id: targetId,
    schemaVersion: 1,
    targetId,
    target: { envId: policy.envId, siteOrigin: policy.siteOrigin },
    currentRunId: null,
    dirtyRunId: stoppedLocal.runId,
    unresolvedOperation: null,
    lease: {
      ownerRunId: retryRunId,
      runnerRef: retryRunnerRef,
      fence: 246,
      acquiredVersion: 16430,
      expiresAt: now + 120_000,
    },
  });
  rows.set(key('siteReleaseScopes', `${targetId}-site`), {
    _id: `${targetId}-site`,
    schemaVersion: 1,
    targetId,
    scopeKey: 'site',
    scope: { kind: 'site' },
    version: 113,
    active: { activationId: 'act-prev', sourceRunId: 'site-46622677824-1' },
    baseline: { activationId: 'act-prev', sourceRunId: 'site-46622677824-1' },
  });
  rows.set(key('siteReleaseRuns', runDocId(stoppedLocal.runId)), {
    _id: runDocId(stoppedLocal.runId),
    schemaVersion: 1,
    targetId,
    runId: stoppedLocal.runId,
    ownerRunId: stoppedLocal.runId,
    scopeKey: 'site',
    state: 'FAILED',
    kind: 'publish',
    accepted: null,
    fence: 245,
    acquiredVersion: 16421,
    baseScopeVersion: 113,
    verifiedSteps: 0,
    verifiedWrites: 0,
    deliveredComponents: ['static'],
    plan: { planSha256, stepCount: 2 },
    composition: { static: { codeSha: LOCAL_SHA, artifact: localArtifact } },
    reconciliation,
  });
  rows.set(key('siteReleaseSteps', stepDocId(stoppedLocal.runId, stepId)), {
    _id: stepDocId(stoppedLocal.runId, stepId),
    ...stepBase,
    intentHash,
    state: 'reconciled',
    resolution: reconciliation,
  });

  const beginRequest = {
    schemaVersion: 1,
    token,
    runId: stoppedLocal.runId,
    targetId,
    siteOrigin: policy.siteOrigin,
    executorCodeSha: LOCAL_SHA,
    requestId: beginRequestId,
    guard: { targetId, ownerRunId: stoppedLocal.runId, fence: 245, acquiredVersion: 16421 },
    action: 'delivery.begin',
    input: { expectedWrites: 1, products: [productId], discovery: false },
  };
  const beginReceiptId = catalogRegionalReceiptId(stoppedLocal.runId, beginRequestId);
  rows.set(key('catalogSeoBuilders', beginReceiptId), {
    _id: beginReceiptId,
    schemaVersion: 1,
    purpose: 'catalog-seo-regional-receipt',
    runId: stoppedLocal.runId,
    requestId: beginRequestId,
    action: 'delivery.begin',
    inputHash: catalogRegionalRequestHash(beginRequest),
    result: { ticket, expectedHeads: [] },
    completedAt: new Date(now - 20 * 60_000).toISOString(),
  });
  rows.set(key('catalogSeoControl', catalogSeoControlId(policy.siteOrigin)), {
    _id: catalogSeoControlId(policy.siteOrigin),
    schemaVersion: 1,
    siteOrigin: policy.siteOrigin,
    state: 'writing',
    owner: ticketOwner,
    until: controlUntil,
    writes: 1,
    fence: 1861,
    products: [productId],
    families: ['headphones', 'ai-gadgets', 'toys', 'misc'],
    discovery: false,
    updatedAt: new Date(now - 20 * 60_000).toISOString(),
  });

  const store = {
    get: async (col: string, id: string) => structuredClone(rows.get(key(col, id)) ?? null),
    list: async () => [],
    set: async (col: string, doc: Record<string, unknown>) => {
      rows.set(key(col, String(doc._id)), structuredClone(doc));
    },
    transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(store),
  };
  const handler = createCatalogRegionalHandler(
    {
      envId: policy.envId,
      runId: retryRunId,
      targetId,
      siteOrigin: policy.siteOrigin,
      codeSha: NEXT_SHA,
      tokenDigest,
      runnerRef: retryRunnerRef,
    },
    { createStore: () => store as never, createDelivery: () => ({}) as never, now: () => now },
  );

  // Step through leased -> writing -> needs-readback -> control with endRequestId: null
  let cursorState: 'leased' | 'writing' | 'needs-readback' | 'control' = 'leased';
  let seq = 0;
  for (;;) {
    const res = await handler({
      schemaVersion: 1,
      token,
      runId: retryRunId,
      targetId,
      siteOrigin: policy.siteOrigin,
      executorCodeSha: NEXT_SHA,
      requestId: `req-recover-${++seq}`,
      guard: { targetId, ownerRunId: retryRunId, fence: 246, acquiredVersion: 16430 },
      action: 'recovery.clear',
      input: {
        stoppedRunId: stoppedLocal.runId,
        stepId,
        beginRequestId,
        endRequestId: null,
        originalWrites: 1,
        state: cursorState,
        cursor: null,
      },
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    // Verify operation.get receipt readback & replay succeed while control is still in expired writing state
    if (seq === 1) {
      const lookup = await handler({
        schemaVersion: 1,
        token,
        runId: retryRunId,
        targetId,
        siteOrigin: policy.siteOrigin,
        executorCodeSha: NEXT_SHA,
        requestId: 'req-lookup-recover-1',
        guard: { targetId, ownerRunId: retryRunId, fence: 246, acquiredVersion: 16430 },
        action: 'operation.get',
        input: {
          requestId: 'req-recover-1',
          inputHash: catalogRegionalRequestHash({
            schemaVersion: 1,
            token,
            runId: retryRunId,
            targetId,
            siteOrigin: policy.siteOrigin,
            executorCodeSha: NEXT_SHA,
            requestId: 'req-recover-1',
            guard: { targetId, ownerRunId: retryRunId, fence: 246, acquiredVersion: 16430 },
            action: 'recovery.clear',
            input: {
              stoppedRunId: stoppedLocal.runId,
              stepId,
              beginRequestId,
              endRequestId: null,
              originalWrites: 1,
              state: 'leased',
              cursor: null,
            },
          }),
        },
      });
      assert.equal(lookup.ok, true, JSON.stringify(lookup));
      assert.equal((lookup.result as { state: string }).state, 'completed');
    }
    const result = res.result as {
      done: boolean;
      controlReleased: boolean;
      next: { state: typeof cursorState } | null;
    };
    if (result.done) {
      assert.equal(result.controlReleased, true);
      break;
    }
    assert.ok(result.next);
    cursorState = result.next.state;
  }
  const controlAfter = rows.get(key('catalogSeoControl', catalogSeoControlId(policy.siteOrigin)));
  assert.equal(controlAfter?.state, 'idle');
  assert.equal(controlAfter?.owner, null);
});

test('catalog regional recovery clears a stopped local discovery removal batch (discovery: true, endRequestId: null)', async () => {
  const targetId = normalizePolicy(policy).targetId;
  const now = Date.UTC(2026, 11, 15, 3, 0, 0);
  const expiresAt = new Date(Date.UTC(2027, 2, 15, 1, 0, 0)).toISOString();
  const stoppedLocal = createLocalSiteIdentity({ now: now - 30 * 60_000, nonce: 'face5678' });
  const retryRunId = 'site-50000000100-1';
  const retryRunnerRef = 'github:vibelingan/channel:50000000100:attempt-1';
  const token = 'c'.repeat(64);
  const tokenDigest = sha(token);

  const removedPath = 'obsolete-category/index.html';
  const beforeHash = '5'.repeat(64);
  const removals = [{ path: removedPath, beforeHash }];
  const batchBeforeHash = identity(removals);
  const batchAfterHash = identity([{ path: removedPath, state: 'absent' }]);
  const observedHash = identity([{ path: removedPath, sha256: 'absent' }]);
  const planSha256 = '6'.repeat(64);
  const operationId = 'op-local-rm-1';
  const stepId = 'step-rm-001';
  const beginRequestId = 'req-begin-local-rm-1';
  const ticketOwner = `${stoppedLocal.runId}:ticket-rm-1`;
  const controlUntil = new Date(now - 60_000).toISOString();
  const ticket = { owner: ticketOwner, fence: 1901, products: [] };

  const rows = new Map<string, Record<string, unknown>>();
  const key = (col: string, id: string) => `${col}/${id}`;
  const runDocId = (runId: string) => identity({ targetId, runId });
  const stepDocId = (runId: string, sid: string) => identity({ targetId, runId, stepId: sid });

  const localArtifact = {
    repository: policy.repository,
    workflowPath: stoppedLocal.workflowPath,
    runId: stoppedLocal.releaseToken,
    artifactId: stoppedLocal.releaseToken,
    manifestSha256: '7'.repeat(64),
    expiresAt,
  };
  const reconciliation = {
    runnerRef: stoppedLocal.runnerRef,
    checkedAt: now - 10_000,
    job: {
      status: 'completed',
      evidenceRef: `local:${stoppedLocal.stamp}-${stoppedLocal.nonce}:attempt-1:operator-confirmed-stopped:source-${LOCAL_SHA}`,
    },
    cloud: {
      status: 'quiescent',
      kind: 'stopped-local-site-removal-batch',
      operationId,
      observedHash,
      evidenceRef: `candidate:${stoppedLocal.releaseToken}:removal-batch:${observedHash}:three-cache-modes:absent:seo-catalog-region-${stoppedLocal.releaseToken}-1`,
    },
  };
  const stepBase = {
    schemaVersion: 1,
    targetId,
    runId: stoppedLocal.runId,
    stepId,
    operationId,
    component: 'static',
    kind: 'write',
    beforeHash: batchBeforeHash,
    afterHash: batchAfterHash,
    subject: `remove-batch:${batchAfterHash}`,
    verifySubject: `remove-batch:${batchAfterHash}`,
    executionId: 'exec-rm-1',
    planSha256,
    sequence: 0,
    fence: 247,
    removals,
  };
  const intentHash = identity(stepBase);

  rows.set(key('siteReleaseTargets', targetId), {
    _id: targetId,
    schemaVersion: 1,
    targetId,
    target: { envId: policy.envId, siteOrigin: policy.siteOrigin },
    currentRunId: null,
    dirtyRunId: stoppedLocal.runId,
    unresolvedOperation: null,
    lease: {
      ownerRunId: retryRunId,
      runnerRef: retryRunnerRef,
      fence: 248,
      acquiredVersion: 16440,
      expiresAt: now + 120_000,
    },
  });
  rows.set(key('siteReleaseScopes', `${targetId}-site`), {
    _id: `${targetId}-site`,
    schemaVersion: 1,
    targetId,
    scopeKey: 'site',
    scope: { kind: 'site' },
    version: 114,
    active: { activationId: 'act-prev', sourceRunId: 'site-46622677824-1' },
    baseline: { activationId: 'act-prev', sourceRunId: 'site-46622677824-1' },
  });
  rows.set(key('siteReleaseRuns', runDocId(stoppedLocal.runId)), {
    _id: runDocId(stoppedLocal.runId),
    schemaVersion: 1,
    targetId,
    runId: stoppedLocal.runId,
    ownerRunId: stoppedLocal.runId,
    scopeKey: 'site',
    state: 'FAILED',
    kind: 'publish',
    accepted: null,
    fence: 247,
    acquiredVersion: 16431,
    baseScopeVersion: 114,
    verifiedSteps: 0,
    verifiedWrites: 0,
    deliveredComponents: ['static'],
    plan: { planSha256, stepCount: 2 },
    composition: { static: { codeSha: LOCAL_SHA, artifact: localArtifact } },
    reconciliation,
  });
  rows.set(key('siteReleaseSteps', stepDocId(stoppedLocal.runId, stepId)), {
    _id: stepDocId(stoppedLocal.runId, stepId),
    ...stepBase,
    intentHash,
    state: 'reconciled',
    resolution: reconciliation,
  });

  const beginRequest = {
    schemaVersion: 1,
    token,
    runId: stoppedLocal.runId,
    targetId,
    siteOrigin: policy.siteOrigin,
    executorCodeSha: LOCAL_SHA,
    requestId: beginRequestId,
    guard: { targetId, ownerRunId: stoppedLocal.runId, fence: 247, acquiredVersion: 16431 },
    action: 'delivery.begin',
    input: { expectedWrites: 1, products: [], discovery: true },
  };
  const beginReceiptId = catalogRegionalReceiptId(stoppedLocal.runId, beginRequestId);
  rows.set(key('catalogSeoBuilders', beginReceiptId), {
    _id: beginReceiptId,
    schemaVersion: 1,
    purpose: 'catalog-seo-regional-receipt',
    runId: stoppedLocal.runId,
    requestId: beginRequestId,
    action: 'delivery.begin',
    inputHash: catalogRegionalRequestHash(beginRequest),
    result: { ticket, expectedHeads: [] },
    completedAt: new Date(now - 20 * 60_000).toISOString(),
  });
  rows.set(key('catalogSeoControl', catalogSeoControlId(policy.siteOrigin)), {
    _id: catalogSeoControlId(policy.siteOrigin),
    schemaVersion: 1,
    siteOrigin: policy.siteOrigin,
    state: 'writing',
    owner: ticketOwner,
    until: controlUntil,
    writes: 1,
    fence: 1901,
    products: [],
    families: ['headphones', 'ai-gadgets', 'toys', 'misc'],
    discovery: true,
    updatedAt: new Date(now - 20 * 60_000).toISOString(),
  });

  const store = {
    get: async (col: string, id: string) => structuredClone(rows.get(key(col, id)) ?? null),
    list: async () => [],
    set: async (col: string, doc: Record<string, unknown>) => {
      rows.set(key(col, String(doc._id)), structuredClone(doc));
    },
    transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(store),
  };
  const handler = createCatalogRegionalHandler(
    {
      envId: policy.envId,
      runId: retryRunId,
      targetId,
      siteOrigin: policy.siteOrigin,
      codeSha: NEXT_SHA,
      tokenDigest,
      runnerRef: retryRunnerRef,
    },
    { createStore: () => store as never, createDelivery: () => ({}) as never, now: () => now },
  );

  let cursorState: 'leased' | 'writing' | 'needs-readback' | 'control' = 'leased';
  let seq = 0;
  for (;;) {
    const res = await handler({
      schemaVersion: 1,
      token,
      runId: retryRunId,
      targetId,
      siteOrigin: policy.siteOrigin,
      executorCodeSha: NEXT_SHA,
      requestId: `req-rm-recover-${++seq}`,
      guard: { targetId, ownerRunId: retryRunId, fence: 248, acquiredVersion: 16440 },
      action: 'recovery.clear',
      input: {
        stoppedRunId: stoppedLocal.runId,
        stepId,
        beginRequestId,
        endRequestId: null,
        originalWrites: 1,
        state: cursorState,
        cursor: null,
      },
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    const result = res.result as {
      done: boolean;
      controlReleased: boolean;
      next: { state: typeof cursorState } | null;
    };
    if (result.done) {
      assert.equal(result.controlReleased, true);
      break;
    }
    assert.ok(result.next);
    cursorState = result.next.state;
  }
  const controlAfter = rows.get(key('catalogSeoControl', catalogSeoControlId(policy.siteOrigin)));
  assert.equal(controlAfter?.state, 'idle');
  assert.equal(controlAfter?.discovery, false);
});
