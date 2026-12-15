import { fetchFully } from '../smoke-http.mjs';
import { verifyReleaseArtifact } from './artifact.mjs';
import {
  assertHostingBatchMembers,
  hostingBatchHash,
  mapHostingBounded,
} from './hosting-batches.mjs';
import { verifyStoppedHostingObject } from './hosting-readback.mjs';
import { identity, isHash } from './input.mjs';
import { normalizePolicy } from './ledger.mjs';
import {
  LOCAL_SITE_EVENT,
  LOCAL_SITE_RUN_ID_RE,
  LOCAL_SITE_TRUSTED_REF,
  LOCAL_SITE_WORKFLOW_PATH,
} from './local-site-source.mjs';

const unproven = 'LOCAL_SITE_STOPPED_RECONCILE_UNPROVEN';
const changed = 'LOCAL_SITE_STOPPED_RECONCILE_CHANGED';
const needsReadback = 'LOCAL_SITE_STOPPED_RECONCILE_NEEDS_READBACK';
const fail = (code = unproven) => {
  throw Object.assign(Error(code), { code });
};

/**
 * Reconcile a stopped local formal-site owner whose lease has expired.
 *
 * - Never uploads, deletes, or activates website content.
 * - Requires the lease to be expired (`now >= lease.expiresAt`) and temporary regional helper
 *   functions (`seo-catalog-region-local-...` and `seo-release-region-local-...`) to be absent.
 * - When an unresolved write step exists, verifies the retained private COS candidate and reads
 *   the live public URLs across three cache modes before releasing the lease and marking the run FAILED.
 */
export async function recoverStoppedLocalSiteDelivery({
  coordinator,
  policy,
  runId,
  loadCandidate,
  verifyQuiescence,
  request = fetchFully,
  now = Date.now,
}) {
  let reconciling = false;
  let stage = 'starting';
  try {
    const targetId = normalizePolicy(policy).targetId;
    const match = LOCAL_SITE_RUN_ID_RE.exec(runId ?? '');
    if (
      !match ||
      policy.repository !== 'vibelingan/channel' ||
      coordinator.targetId !== targetId ||
      typeof loadCandidate !== 'function' ||
      typeof verifyQuiescence !== 'function'
    )
      fail();

    const [, stamp, nonce, attempt] = match;
    const releaseToken = `local-${stamp}-${nonce}`;
    const expectedRunnerRef = `local:${policy.repository}:${stamp}-${nonce}:attempt-${attempt}`;
    const catalogFn = `seo-catalog-region-${releaseToken}-${attempt}`;
    const releaseFn = `seo-release-region-${releaseToken}-${attempt}`;

    const status = await coordinator.status({ scopeKey: 'site' });
    const lease = status.target?.lease;
    const currentNow = now();
    if (
      !Number.isSafeInteger(currentNow) ||
      status.targetId !== targetId ||
      !lease ||
      currentNow < lease.expiresAt ||
      lease.ownerRunId !== runId ||
      lease.runnerRef !== expectedRunnerRef ||
      status.scope?.scopeKey !== 'site'
    )
      fail();

    const run = status.target.currentRunId === runId ? await coordinator.runStatus(runId) : null;
    if (status.target.currentRunId !== null && status.target.currentRunId !== runId) fail();
    if (run && (run.state !== 'RUNNING' || run.accepted || run.runId !== runId)) fail();

    const step = status.pendingStep;
    const unresolved = status.target.unresolvedOperation;
    if ((step === null) !== (unresolved === null)) fail();

    const context = Object.freeze({
      runId,
      targetId,
      runnerRef: expectedRunnerRef,
      releaseToken,
      attempt,
      pendingOperationId: step?.operationId ?? null,
      functionNames: [catalogFn, releaseFn],
      functionName: catalogFn,
    });

    if (!step) {
      stage = 'quiescence-before';
      await quiet(verifyQuiescence, context, now);
      stage = 'recheck';
      const current = await coordinator.status({ scopeKey: 'site' });
      const currentRun = run ? await coordinator.runStatus(runId) : null;
      if (
        current.target.version !== status.target.version ||
        identity(current.target) !== identity(status.target) ||
        identity(current.scope) !== identity(status.scope) ||
        current.pendingStep !== null ||
        (run && identity(currentRun) !== identity(run))
      )
        fail(changed);
      const checkedAt = now();
      if (checkedAt < lease.expiresAt) fail();
      stage = 'reconcile';
      reconciling = true;
      await coordinator.reconcile({
        expectedVersion: status.target.version,
        expectedFence: lease.fence,
        proof: {
          runnerRef: expectedRunnerRef,
          checkedAt,
          job: {
            status: 'completed',
            evidenceRef: `local:${stamp}-${nonce}:attempt-${attempt}:operator-confirmed-stopped`,
          },
          cloud: {
            status: 'quiescent',
            kind: 'stopped-local-site-idle',
            operationId: null,
            observedHash: null,
            evidenceRef: `local:no-unresolved-operation:absent:${catalogFn}`,
          },
        },
      });
      stage = 'result-readback';
      const released = await coordinator.status({ scopeKey: 'site' });
      if (
        released.target.lease !== null ||
        released.target.currentRunId !== null ||
        released.target.unresolvedOperation !== null ||
        released.pendingStep !== null ||
        identity(released.scope) !== identity(status.scope)
      )
        fail(needsReadback);
      return {
        status: 'reconciled',
        kind: 'stopped-local-site-idle',
        runId,
        observedHash: null,
        verifiedUrls: 0,
        websiteWrites: 0,
        businessWrites: 0,
        recoveryRequired: released.target.dirtyRunId !== null,
      };
    }

    if (
      !run ||
      !['publish', 'reconcile'].includes(run.kind) ||
      run.ownerRunId !== lease.ownerRunId ||
      run.fence !== lease.fence ||
      run.acquiredVersion !== lease.acquiredVersion ||
      Object.keys(run.composition).join(',') !== 'static' ||
      run.deliveredComponents?.join(',') !== 'static' ||
      step.targetId !== targetId ||
      step.runId !== runId ||
      step.fence !== run.fence ||
      step.component !== 'static' ||
      !['submitted', 'unknown'].includes(step.state) ||
      !isHash(step.intentHash) ||
      step.planSha256 !== run.plan.planSha256 ||
      unresolved.runId !== runId ||
      unresolved.stepId !== step.stepId ||
      unresolved.operationId !== step.operationId
    )
      fail();

    stage = 'candidate';
    const input = await loadCandidate({ run, artifact: run.composition.static.artifact });
    const candidate = verifyReleaseArtifact({ ...input, now: now() });
    if (
      input.acceptedSeal ||
      candidate.mode !== 'candidate' ||
      identity(candidate.envelope.artifact) !== identity(run.composition.static.artifact) ||
      candidate.envelope.codeSha !== run.composition.static.codeSha ||
      candidate.envelope.releaseId !== run.composition.static.releaseId ||
      candidate.envelope.releaseId !== runId ||
      candidate.envelope.target.envId !== policy.envId ||
      candidate.envelope.target.siteOrigin !== policy.siteOrigin ||
      candidate.envelope.scope.kind !== 'site' ||
      candidate.envelope.functions.length ||
      input.policy.repository !== policy.repository ||
      input.policy.workflowPath !== LOCAL_SITE_WORKFLOW_PATH ||
      input.policy.event !== LOCAL_SITE_EVENT ||
      input.policy.ref !== LOCAL_SITE_TRUSTED_REF ||
      input.run.runId !== releaseToken
    )
      fail();

    const entries = new Map(candidate.staticManifest.entries.map((entry) => [entry.path, entry]));
    const isHtmlBatch =
      step.kind === 'write' &&
      !step.removals &&
      Array.isArray(step.members) &&
      step.members.length > 0 &&
      step.members.every((entry) => entry.path.endsWith('.html'));

    if (isHtmlBatch) {
      assertHostingBatchMembers(step.members);
      for (const member of step.members) {
        const entry = entries.get(member.path);
        if (!entry || entry.bytes !== member.bytes || entry.sha256 !== member.sha256) fail();
      }
    } else if (step.kind === 'write' && typeof step.path === 'string') {
      const entry = entries.get(step.path);
      if (!entry) fail();
    } else {
      fail();
    }

    stage = 'quiescence-before';
    await quiet(verifyQuiescence, context, now);

    stage = 'http-readback';
    let observedHash;
    let verifiedUrls = 0;
    if (isHtmlBatch) {
      const observed = await mapHostingBounded(step.members, 4, (entry) =>
        verifyStoppedHostingObject({
          target: { envId: policy.envId, site: policy.siteOrigin },
          entry,
          request,
        }),
      );
      verifiedUrls = observed.length;
      observedHash = hostingBatchHash(
        step.members.map((member, index) => ({
          path: member.path,
          bytes: observed[index].bytes,
          sha256: observed[index].sha256,
        })),
      );
    } else {
      const entry = entries.get(step.path);
      const observed = await verifyStoppedHostingObject({
        target: { envId: policy.envId, site: policy.siteOrigin },
        entry: {
          path: step.path,
          bytes: entry.bytes,
          sha256: entry.sha256,
          beforeHash: step.beforeHash,
        },
        request,
      });
      verifiedUrls = 1;
      observedHash = observed.sha256;
    }

    stage = 'quiescence-after';
    await quiet(verifyQuiescence, context, now);

    stage = 'recheck';
    const current = await coordinator.status({ scopeKey: 'site' });
    const currentRun = await coordinator.runStatus(runId);
    if (
      current.target.version !== status.target.version ||
      identity(current.target) !== identity(status.target) ||
      identity(current.scope) !== identity(status.scope) ||
      identity(current.pendingStep) !== identity(step) ||
      identity(currentRun) !== identity(run)
    )
      fail(changed);
    const checkedAt = now();
    if (checkedAt < lease.expiresAt) fail();

    const kind = isHtmlBatch ? 'stopped-local-site-html-batch' : 'stopped-local-site-step';
    stage = 'reconcile';
    reconciling = true;
    await coordinator.reconcile({
      expectedVersion: status.target.version,
      expectedFence: lease.fence,
      proof: {
        runnerRef: expectedRunnerRef,
        checkedAt,
        job: {
          status: 'completed',
          evidenceRef: `local:${stamp}-${nonce}:attempt-${attempt}:operator-confirmed-stopped:source-${run.composition.static.codeSha}`,
        },
        cloud: {
          status: 'quiescent',
          kind,
          operationId: step.operationId,
          observedHash,
          evidenceRef: `candidate:${candidate.envelope.artifact.artifactId}:${isHtmlBatch ? 'batch' : 'object'}:${observedHash}:three-cache-modes:absent:${catalogFn}`,
        },
      },
    });

    stage = 'result-readback';
    const released = await coordinator.status({ scopeKey: 'site' });
    const failedRun = await coordinator.runStatus(runId);
    if (
      released.target.lease !== null ||
      released.target.currentRunId !== null ||
      released.target.unresolvedOperation !== null ||
      released.pendingStep !== null ||
      identity(released.scope) !== identity(status.scope) ||
      failedRun.state !== 'FAILED' ||
      failedRun.accepted ||
      failedRun.verifiedSteps !== run.verifiedSteps ||
      failedRun.verifiedWrites !== run.verifiedWrites
    )
      fail(needsReadback);
    return {
      status: 'reconciled',
      kind,
      runId,
      observedHash,
      verifiedUrls,
      websiteWrites: 0,
      businessWrites: 0,
      recoveryRequired: released.target.dirtyRunId !== null,
    };
  } catch (error) {
    const code = [unproven, changed, needsReadback].includes(error?.code)
      ? error.code
      : reconciling
        ? needsReadback
        : unproven;
    const diagnostic = { code, reconcileStage: stage };
    if (
      typeof error?.code === 'string' &&
      error.code !== code &&
      /^[A-Za-z][A-Za-z0-9_.-]{0,99}$/.test(error.code)
    )
      diagnostic.underlyingCode = error.code;
    throw Object.assign(Error(code), diagnostic);
  }
}

async function quiet(verifyQuiescence, context, now) {
  const result = await verifyQuiescence(context);
  if (
    !result ||
    result.functionsAbsent !== true ||
    !Number.isSafeInteger(result.checkedAt) ||
    result.checkedAt > now() ||
    now() - result.checkedAt > 30_000
  )
    fail();
}
