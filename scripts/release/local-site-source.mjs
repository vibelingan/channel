import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { SITE_DELIVERY_POLICY } from './site-policy.mjs';

export const LOCAL_SITE_WORKFLOW_PATH = 'local/scripts/run-local-site-delivery.ts';
export const LOCAL_SITE_EVENT = 'local_manual';
export const LOCAL_SITE_TRUSTED_REF = 'refs/heads/test';
export const GITHUB_WORKFLOW_PATH_RE = /^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/;
export const GITHUB_NUMERIC_ID_RE = /^[1-9][0-9]*$/;
export const LOCAL_ARTIFACT_ID_RE = /^local-([0-9]{14})-([a-f0-9]{8})$/;
export const GITHUB_SITE_RUN_ID_RE = /^site-([1-9][0-9]*)-([1-9][0-9]*)$/;
export const LOCAL_SITE_RUN_ID_RE = /^site-local-([0-9]{14})-([a-f0-9]{8})-([1-9][0-9]*)$/;
export const LOCAL_RUNNER_REF_RE =
  /^local:vibelingan\/channel:([0-9]{14})-([a-f0-9]{8}):attempt-([1-9][0-9]*)$/;
export const GITHUB_RUNNER_REF_RE =
  /^github:vibelingan\/channel:([1-9][0-9]{7,19}):attempt-([1-9][0-9]*)$/;

export function isLocalArtifactId(value) {
  return typeof value === 'string' && LOCAL_ARTIFACT_ID_RE.test(value);
}

export function isAcceptedArtifactId(value) {
  return (
    typeof value === 'string' && (GITHUB_NUMERIC_ID_RE.test(value) || isLocalArtifactId(value))
  );
}

export function isAcceptedSiteRunId(value) {
  return (
    typeof value === 'string' &&
    (GITHUB_SITE_RUN_ID_RE.test(value) || LOCAL_SITE_RUN_ID_RE.test(value))
  );
}

export function isAcceptedArtifactRef(artifact, repository) {
  if (!artifact || typeof artifact !== 'object') return false;
  if (artifact.repository !== repository) return false;
  if (GITHUB_WORKFLOW_PATH_RE.test(artifact.workflowPath ?? ''))
    return (
      GITHUB_NUMERIC_ID_RE.test(artifact.runId ?? '') &&
      GITHUB_NUMERIC_ID_RE.test(artifact.artifactId ?? '')
    );
  if (artifact.workflowPath === LOCAL_SITE_WORKFLOW_PATH)
    return (
      LOCAL_ARTIFACT_ID_RE.test(artifact.runId ?? '') &&
      LOCAL_ARTIFACT_ID_RE.test(artifact.artifactId ?? '')
    );
  return false;
}

export function parseSiteRunnerIdentity(runnerRef, ownerRunId) {
  const gh = GITHUB_RUNNER_REF_RE.exec(runnerRef ?? '');
  if (gh) {
    const [, runNumber, attempt] = gh;
    if (
      new RegExp(`^(?:site|readback|site-archive|reconcile)-${runNumber}-${attempt}$`).test(
        ownerRunId ?? '',
      )
    )
      return { kind: 'github', operatorId: `${runNumber}-${attempt}`, runNumber, attempt };
    return null;
  }
  const local = LOCAL_RUNNER_REF_RE.exec(runnerRef ?? '');
  if (local) {
    const [, stamp, nonce, attempt] = local;
    const operatorId = `local-${stamp}-${nonce}-${attempt}`;
    if (new RegExp(`^(?:site|readback|reconcile)-${operatorId}$`).test(ownerRunId ?? ''))
      return { kind: 'local', operatorId, runNumber: `local-${stamp}-${nonce}`, attempt };
    return null;
  }
  return null;
}

export function createLocalSiteIdentity({
  now = Date.now(),
  nonce = randomBytes(4).toString('hex'),
} = {}) {
  if (!Number.isFinite(now)) throw Error('Invalid local release timestamp');
  if (!/^[a-f0-9]{8}$/.test(nonce)) throw Error('Invalid local release nonce');
  const d = new Date(now);
  const pad = (n, width = 2) => String(n).padStart(width, '0');
  const stamp = [
    d.getUTCFullYear(),
    pad(d.getUTCMonth() + 1),
    pad(d.getUTCDate()),
    pad(d.getUTCHours()),
    pad(d.getUTCMinutes()),
    pad(d.getUTCSeconds()),
  ].join('');
  const releaseToken = `local-${stamp}-${nonce}`;
  return Object.freeze({
    stamp,
    nonce,
    attempt: '1',
    releaseToken,
    runId: `site-${releaseToken}-1`,
    runnerRef: `local:${SITE_DELIVERY_POLICY.repository}:${stamp}-${nonce}:attempt-1`,
    workflowPath: LOCAL_SITE_WORKFLOW_PATH,
    event: LOCAL_SITE_EVENT,
    ref: LOCAL_SITE_TRUSTED_REF,
  });
}

export function assertLocalSiteDeliveryInvocation(env) {
  const p = SITE_DELIVERY_POLICY;
  const mode = env.SITE_DELIVERY_MODE;
  const productSource = env.SITE_PRODUCT_SOURCE ?? 'fresh';
  const fault = env.SITE_DELIVERY_FAULT ?? 'none';
  if (
    env.GITHUB_ACTIONS === 'true' ||
    env.LOCAL_SITE_RELEASE !== '1' ||
    env.SITE_DELIVERY_CONFIRM !== 'FORMAL_SITE_ONLY' ||
    env.BLOG_SERVER_ENABLED !== '1' ||
    env.TCB_ENV_ID !== p.envId ||
    env.CLOUDBASE_REGION !== p.region ||
    env.SITE_URL !== p.siteOrigin ||
    !['publish', 'restore'].includes(mode ?? '') ||
    !['fresh', 'accepted', 'refresh'].includes(productSource) ||
    !['none', 'after-upload'].includes(fault) ||
    (fault !== 'none' && env.LOCAL_SITE_DRILL_CONFIRM !== 'LOCAL_FAULT_DRILL_ONLY') ||
    env.SITE_ARTICLE_TASK_ID ||
    !/^[a-f0-9]{40}$/.test(env.LOCAL_SITE_SHA ?? '') ||
    (env.SITE_RENDERER_SHA && !/^[a-f0-9]{40}$/.test(env.SITE_RENDERER_SHA)) ||
    !env.TENCENTCLOUD_SECRETID ||
    !env.TENCENTCLOUD_SECRETKEY
  )
    throw Error('Untrusted local formal site invocation');
  if (mode === 'restore' && !env.SITE_RENDERER_SHA && !env.SITE_RESTORE_RUN_ID)
    throw Error(
      'Local site restoration requires an approved renderer SHA or exact accepted run ID',
    );
  return Object.freeze({
    ...p,
    trustedRef: LOCAL_SITE_TRUSTED_REF,
    workflowPath: LOCAL_SITE_WORKFLOW_PATH,
    event: LOCAL_SITE_EVENT,
    codeSha: env.LOCAL_SITE_SHA,
    mode,
    productSource,
    fault,
  });
}

export function verifyLocalTestSource({
  codeSha,
  requireCleanWorktree = true,
  remote = 'origin',
  branch = 'test',
  git = (args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }),
}) {
  if (!/^[a-f0-9]{40}$/.test(codeSha ?? '')) throw Error('Exact local release commit SHA required');
  const head = git(['rev-parse', 'HEAD']).trim();
  if (head !== codeSha)
    throw Error(`Local HEAD (${head}) does not match requested release commit (${codeSha})`);
  if (requireCleanWorktree) {
    const trackedStatus = git(['status', '--porcelain', '--untracked-files=no']).trim();
    if (trackedStatus)
      throw Error('Tracked local modifications exist; commit and merge to test before releasing');
    const sourceStatus = git([
      'status',
      '--porcelain',
      '--',
      'apps/site',
      'packages',
      'scripts',
    ]).trim();
    if (sourceStatus)
      throw Error('Untracked or modified files exist under apps/site, packages, or scripts');
  }
  const ref = `refs/heads/${branch}`;
  const raw = git(['ls-remote', '--heads', remote, ref]).trim();
  const lines = raw ? raw.split(/\r?\n/).filter(Boolean) : [];
  if (lines.length !== 1) throw Error(`Could not resolve exact ${remote}/${branch} ref`);
  const [remoteSha, remoteRef] = lines[0].split(/\s+/);
  if (remoteRef !== ref || remoteSha !== codeSha)
    throw Error(
      `Remote ${remote}/${branch} (${remoteSha ?? 'missing'}) differs from release commit (${codeSha}); aborting before write`,
    );
  return Object.freeze({ head, remoteSha, ref });
}
