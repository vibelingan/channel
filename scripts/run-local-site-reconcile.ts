import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import CloudBase from '@cloudbase/manager-node';
import COS from 'cos-nodejs-sdk-v5';
import { blogWorkerSdk } from './blog/worker-source.ts';
import { createReleaseRegionalClient } from './release-regional-client.mjs';
import { assertStoppedFunctionsAbsent } from './release/catalog-stopped-evidence.mjs';
import {
  PARALLEL_ARCHIVE_COS_OPTIONS,
  createCosArchiveTransfer,
} from './release/cos-archive-transfer.mjs';
import {
  LOCAL_SITE_RUN_ID_RE,
  createLocalSiteIdentity,
  verifyLocalTestSource,
} from './release/local-site-source.mjs';
import { recoverStoppedLocalSiteDelivery } from './release/local-stopped-recovery.mjs';
import { createPrivateArchive } from './release/private-archive.mjs';
import { siteArtifact } from './release/site-payload.mjs';
import { SITE_DELIVERY_POLICY as policy } from './release/site-policy.mjs';
import { createSiteRetention } from './release/site-retention.mjs';

export function assertLocalSiteReconcileInvocation(env: Record<string, string | undefined>) {
  if (
    env.GITHUB_ACTIONS === 'true' ||
    env.LOCAL_SITE_RELEASE !== '1' ||
    env.SITE_RECONCILE_CONFIRM !== 'STOPPED_LOCAL_OWNER_ONLY' ||
    env.TCB_ENV_ID !== policy.envId ||
    env.CLOUDBASE_REGION !== policy.region ||
    env.SITE_URL !== policy.siteOrigin ||
    !LOCAL_SITE_RUN_ID_RE.test(env.SITE_RECONCILE_RUN_ID ?? '') ||
    !/^[a-f0-9]{40}$/.test(env.LOCAL_SITE_SHA ?? '') ||
    !env.TENCENTCLOUD_SECRETID ||
    !env.TENCENTCLOUD_SECRETKEY
  )
    throw Error('Explicit local stopped-owner reconciliation invocation required');
  return Object.freeze({
    ...policy,
    codeSha: env.LOCAL_SITE_SHA as string,
    stoppedRunId: env.SITE_RECONCILE_RUN_ID as string,
  });
}

export async function runLocalSiteReconcile(env: Record<string, string | undefined> = process.env) {
  const checked = assertLocalSiteReconcileInvocation(env);
  verifyLocalTestSource({ codeSha: checked.codeSha, requireCleanWorktree: true });

  const localId = createLocalSiteIdentity();
  const output = resolve(`output/local-site-reconcile/${localId.releaseToken}`);
  await mkdir(output, { recursive: true });

  const manager = new CloudBase({
    envId: policy.envId,
    region: policy.region,
    secretId: env.TENCENTCLOUD_SECRETID as string,
    secretKey: env.TENCENTCLOUD_SECRETKEY as string,
    ...(env.TENCENTCLOUD_SESSIONTOKEN ? { token: env.TENCENTCLOUD_SESSIONTOKEN } : {}),
  });
  const sdk = blogWorkerSdk({
    env: policy.envId,
    region: policy.region,
    secretId: env.TENCENTCLOUD_SECRETID as string,
    secretKey: env.TENCENTCLOUD_SECRETKEY as string,
    ...(env.TENCENTCLOUD_SESSIONTOKEN ? { sessionToken: env.TENCENTCLOUD_SESSIONTOKEN } : {}),
  });
  const db = sdk.database();
  const archiveCos = new COS({
    SecretId: env.TENCENTCLOUD_SECRETID as string,
    SecretKey: env.TENCENTCLOUD_SECRETKEY as string,
    ...(env.TENCENTCLOUD_SESSIONTOKEN ? { SecurityToken: env.TENCENTCLOUD_SESSIONTOKEN } : {}),
    ...PARALLEL_ARCHIVE_COS_OPTIONS,
  });
  const retention = createSiteRetention({
    db,
    objects: createPrivateArchive({
      ...createCosArchiveTransfer({ cos: archiveCos, policy }),
      sdk,
      manager,
      policy,
      readLifecycle: (params: COS.GetBucketLifecycleParams) =>
        archiveCos.getBucketLifecycle(params),
    }),
    policy,
  });

  const regional = await createReleaseRegionalClient({
    manager,
    policy,
    ownerRunId: `reconcile-${localId.releaseToken}-1`,
    runnerRef: localId.runnerRef,
    codeSha: checked.codeSha,
    directory: resolve(output, 'release-regional'),
  });

  let record: Record<string, unknown> = {
    status: 'preflight',
    runId: checked.stoppedRunId,
    executorSha: checked.codeSha,
    websiteWrites: 0,
    businessWrites: 0,
  };
  const save = () =>
    writeFile(resolve(output, 'result.json'), JSON.stringify(record, null, 2), { mode: 0o600 });

  try {
    await save();
    const result = await recoverStoppedLocalSiteDelivery({
      coordinator: regional.coordinator,
      policy,
      runId: checked.stoppedRunId,
      loadCandidate: async ({ artifact }: { artifact: { artifactId: string; runId: string } }) => {
        const dir = resolve(output, 'original-candidate');
        const metadata = await retention.download(artifact.artifactId, dir);
        if (!metadata?.retainedProof)
          throw Error(`Retained local artifact ${artifact.artifactId} is absent in CloudBase`);
        return siteArtifact({
          directory: dir,
          policy,
          run: metadata,
          retainedProof: metadata.retainedProof,
        });
      },
      verifyQuiescence: async (context: { functionNames: string[] }) => {
        await assertStoppedFunctionsAbsent(manager.functions, context.functionNames);
        return { ...context, functionsAbsent: true, checkedAt: Date.now() };
      },
    });
    record = { ...record, ...result };
    await save();
    console.log('Stopped local site delivery reconciled; no website or business data was changed.');
    return record;
  } catch (error) {
    record = {
      ...record,
      status: 'failed',
      code: (error as { code?: string }).code ?? 'LOCAL_SITE_STOPPED_RECONCILE_UNPROVEN',
      reconcileStage: (error as { reconcileStage?: string }).reconcileStage ?? null,
    };
    await save().catch(() => {});
    throw error;
  } finally {
    await regional.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runLocalSiteReconcile();
}
