/**
 * The AI CloudRun deploy plan: what gets uploaded, how each service is
 * configured, and how a deploy decides that it worked.
 *
 * Every mistake here is invisible until a live deploy: a worker left reachable
 * from the internet, a setting removed from the manifest that stays on the
 * service anyway, a knowledge-base proof that does not match what the worker
 * checks it against, or "deployed" read off the previous deployment. Each is
 * pinned here instead.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  STAGING_EXCLUDES,
  bffReady,
  cloudRunDeployArgs,
  cloudRunNetworkApiArgs,
  cloudRunNetworkUpdateArgs,
  deployContextFromEnv,
  deployProgress,
  deployedConfigProblems,
  evidenceProblems,
  existingDeploymentSettled,
  parseToolOutput,
  publicUrl,
  redactValues,
  withVpcInventory,
  workerStartupVerdict,
} from './ai-cloudrun-deploy-plan.mjs';
import { buildCloudRunServiceDefs } from './cloudrun-service-manifest.mjs';

function settings(overrides = {}) {
  return {
    TCB_ENV_ID: 'env-fixture',
    APP_ENV: 'test',
    AI_VPC_ID: 'vpc-fixture1',
    AI_CLOUDRUN_SUBNET_ID: 'subnet-fixture1',
    CORS_ALLOWED_ORIGINS: 'https://site.example',
    DATABASE_URL: 'postgres://app:db-password-fixture@10.0.0.3:5432/ai',
    KB_API_KEY: 'kb-key-fixture-0123456789',
    AI_IP_HASH_SECRET: 'hash-secret-fixture-0123456789',
    AI_ENGINE_ID: 'anythingllm',
    AI_ENGINE_VERSION: '1.9.0',
    AI_ENGINE_PROVENANCE_KIND: 'git',
    AI_ENGINE_GIT_COMMIT: 'a'.repeat(40),
    AI_ENGINE_GIT_REPOSITORY: 'https://git.example/kb.git',
    AI_ENGINE_CONFIG_DIGEST: 'b'.repeat(64),
    AI_TRUST_PROXY: 'true',
    AI_PROFILE_ID: 'channel-public-v1',
    AI_WORKER_LEASE_SECONDS: '90',
    AI_MAX_STREAM_DURATION_MS: '55000',
    AI_MAX_OUTPUT_TOKENS: '4096',
    AI_MAX_TOOL_CALLS: '0',
    KB_BASE_URL: 'https://kb.example',
    KB_WORKSPACE_SLUG: 'channel',
    KB_WORKSPACE_ID: '7',
    AI_KNOWLEDGE_CREDENTIAL_ID: 'cred-fixture',
    KB_CITATIONS_VERIFIED: 'true',
    KB_CREDENTIAL_ROTATION: '3',
    AI_CORPUS_GENERATION: '1789438268931',
    AI_KB_EVIDENCE_JSON: '{"schema":"channel.ai.kb-evidence/2"}',
    AI_APPROVED_SOURCE_PREFIX: 'channelkb',
    AI_SITE_ORIGIN: 'https://site.example',
    ...overrides,
  };
}

/** A proof shaped exactly like the one scripts/probe-anythingllm.mjs writes. */
function evidence(overrides = {}) {
  return {
    schema: 'channel.ai.kb-evidence/2',
    recordedAt: new Date().toISOString(),
    credentialId: 'cred-fixture',
    workspaceSlug: 'channel',
    workspaceId: 7,
    rotationCounter: 3,
    corpusGeneration: '1789438268931',
    positiveControl: {
      retrieved: true,
      resultCount: 4,
      approvedSourceCount: 2,
      citationsObserved: 2,
    },
    generationControl: {
      sync: { ok: true, citationCount: 2 },
      stream: { ok: true, citationCount: 1 },
    },
    toolSurface: { inspected: true, enabledCount: 0, verdict: 'none' },
    transport: { https: true, insecureOverride: false },
    ...overrides,
  };
}

/** What `queryCloudRun detail` reports for a service deployed exactly as planned. */
function deployedConfig(def, overrides = {}) {
  return {
    InternalAccess: 'open',
    VpcConf: {
      VpcId: def.vpc.vpcId,
      SubnetId: def.vpc.subnetId,
      VpcCIDR: def.vpc.vpcCIDR,
      SubnetCIDR: def.vpc.subnetCIDR,
    },
    OpenAccessTypes: def.publicAccess ? ['PUBLIC'] : ['VPC'],
    // detail masks every value but keeps the keys.
    EnvParams: JSON.stringify(
      Object.fromEntries(Object.keys(def.envVariables).map((key) => [key, '***'])),
    ),
    Port: def.containerPort,
    MinNum: def.minNum,
    MaxNum: def.maxNum,
    PublicNetConf: { PublicNetStatus: 'ENABLE' },
    ...overrides,
  };
}

const [bff, worker] = buildCloudRunServiceDefs(deployContextFromEnv(settings())).map((def) => ({
  ...def,
  vpc: { ...def.vpc, vpcCIDR: '10.20.0.0/16', subnetCIDR: '10.20.1.0/24' },
}));

test('network binding includes real CIDRs and rejects mismatched inventory', () => {
  const vpcs = { VpcSet: [{ VpcId: 'vpc-fixture1', CidrBlock: '10.20.0.0/16' }] };
  const subnets = {
    SubnetSet: [{ VpcId: 'vpc-fixture1', SubnetId: 'subnet-fixture1', CidrBlock: '10.20.1.0/24' }],
  };
  const def = withVpcInventory(bff, vpcs, subnets);
  const update = cloudRunNetworkUpdateArgs(def);
  assert.deepEqual(update, {
    action: 'updateConfig',
    serverName: 'ai-bff',
    serverConfig: {
      InternalAccess: 'open',
      VpcConf: {
        VpcId: 'vpc-fixture1',
        SubnetId: 'subnet-fixture1',
        VpcCIDR: '10.20.0.0/16',
        SubnetCIDR: '10.20.1.0/24',
      },
    },
  });
  assert.throws(
    () =>
      withVpcInventory(bff, vpcs, { SubnetSet: [{ ...subnets.SubnetSet[0], VpcId: 'vpc-other' }] }),
    /does not belong/,
  );
  assert.throws(
    () => withVpcInventory(bff, vpcs, { SubnetSet: [{ ...subnets.SubnetSet[0], CidrBlock: '' }] }),
    /CIDR/,
  );
  assert.throws(() => withVpcInventory(bff, { VpcSet: [] }, subnets), /not found/);
  assert.throws(
    () =>
      cloudRunNetworkUpdateArgs({
        ...bff,
        vpc: { vpcId: 'vpc-fixture1', subnetId: 'subnet-fixture1' },
      }),
    /CIDR/,
  );
});

test('raw cloud API carries both CIDRs without replacing credentials or public ingress', () => {
  const args = cloudRunNetworkApiArgs(bff, 'env-fixture');
  assert.equal(args.service, 'tcbr');
  assert.equal(args.action, 'SubmitServerConfigChangeDiff');
  assert.equal(args.version, '2022-02-17');
  assert.equal(args.params.EnvId, 'env-fixture');
  assert.equal(args.params.ServerName, 'ai-bff');
  assert.deepEqual(args.params.Items, [
    { Key: 'InternalAccess', Value: 'open' },
    {
      Key: 'VpcConf',
      VpcConf: {
        VpcId: 'vpc-fixture1',
        SubnetId: 'subnet-fixture1',
        VpcCIDR: '10.20.0.0/16',
        SubnetCIDR: '10.20.1.0/24',
      },
    },
  ]);
  assert.throws(() => cloudRunNetworkApiArgs(bff, ''), /environment/);
});

test('the BFF is deployed public, the worker private, and both join the database VPC', () => {
  const bffArgs = cloudRunDeployArgs(bff, '/stage/ai-bff');
  const workerArgs = cloudRunDeployArgs(worker, '/stage/ai-worker');
  assert.deepEqual(bffArgs.serverConfig.OpenAccessTypes, ['PUBLIC']);
  // VPC-only: reachable from inside the private network, never from the internet.
  assert.deepEqual(workerArgs.serverConfig.OpenAccessTypes, ['VPC']);
  for (const args of [bffArgs, workerArgs]) {
    assert.equal(args.serverConfig.InternalAccess, 'open');
    assert.deepEqual(args.serverConfig.VpcConf, {
      VpcId: 'vpc-fixture1',
      SubnetId: 'subnet-fixture1',
      VpcCIDR: '10.20.0.0/16',
      SubnetCIDR: '10.20.1.0/24',
    });
  }
});

test('a filled VPC with the private network switch still closed is not ready', () => {
  const problems = deployedConfigProblems(bff, deployedConfig(bff, { InternalAccess: 'close' }));
  assert.ok(problems.some((problem) => problem.includes('InternalAccess')));
});

test('a deploy replaces the whole environment, so no removed or hand-added setting lingers', () => {
  const args = cloudRunDeployArgs(bff, '/stage/ai-bff');
  assert.equal(args.envParamsReplaceAll, true);
  assert.deepEqual(JSON.parse(args.serverConfig.EnvParams), bff.envVariables);
});

test('CloudRun builds a container from the staged copy, sized as the manifest says', () => {
  const args = cloudRunDeployArgs(worker, '/stage/ai-worker');
  assert.equal(args.action, 'deploy');
  assert.equal(args.serverName, 'ai-worker');
  assert.equal(args.serverType, 'container');
  assert.equal(args.targetPath, '/stage/ai-worker');
  // The staged copy carries the service's Dockerfile at its root.
  assert.equal(args.serverConfig.Dockerfile, 'Dockerfile');
  assert.equal(args.serverConfig.Port, worker.containerPort);
  const { Cpu, Mem, MinNum, MaxNum } = args.serverConfig;
  assert.deepEqual(
    [Cpu, Mem, MinNum, MaxNum],
    [worker.cpu, worker.mem, worker.minNum, worker.maxNum],
  );
  assert.throws(() => cloudRunDeployArgs(worker, 'stage/ai-worker'), /absolute/);
});

test('a missing setting says whether it is a GitHub secret or a GitHub variable', () => {
  assert.throws(
    () => buildCloudRunServiceDefs(deployContextFromEnv(settings({ DATABASE_URL: undefined }))),
    /DATABASE_URL.*GitHub secret/,
  );
  assert.throws(
    () => buildCloudRunServiceDefs(deployContextFromEnv(settings({ AI_PROFILE_ID: ' ' }))),
    /AI_PROFILE_ID.*GitHub variable/,
  );
  assert.throws(() => deployContextFromEnv(settings({ AI_VPC_ID: undefined })), /AI_VPC_ID/);
  assert.throws(
    () => deployContextFromEnv(settings({ CORS_ALLOWED_ORIGINS: '' })),
    /CORS_ALLOWED_ORIGINS/,
  );
});

test('the knowledge-base proof must match what the worker will check it against', () => {
  // The worker refuses to start on a mismatch. Checking here turns a worker
  // that silently never starts into a failed deploy that says why.
  assert.deepEqual(evidenceProblems(evidence(), settings()), []);
  const problems = (overrides) => evidenceProblems(evidence(overrides), settings()).join('\n');
  assert.match(problems({ credentialId: 'another-key' }), /credential/);
  assert.match(problems({ workspaceId: 8 }), /workspace id/);
  assert.match(problems({ corpusGeneration: '1' }), /corpus generation/);
  assert.match(problems({ rotationCounter: 4 }), /rotation/);
});

test('a proof older than an hour is refused, so every deploy ships a fresh one', () => {
  // The worker accepts a proof for 30 days from when it was recorded. A deploy
  // that shipped an old one would leave the service fewer days before a
  // restarted instance refuses to start.
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  assert.match(
    evidenceProblems(evidence({ recordedAt: twoHoursAgo }), settings()).join('\n'),
    /older than/,
  );
});

test('only folders the Docker build already ignores are left out of the upload', () => {
  // Leaving them out saves uploading ~50 MB of site media and docs. That is only
  // safe because the image never contained them; this keeps it that way.
  const rules = readFileSync(new URL('../.dockerignore', import.meta.url), 'utf8')
    .split('\n')
    .map((line) => line.trim());
  assert.ok(STAGING_EXCLUDES.length > 0);
  for (const path of STAGING_EXCLUDES) {
    assert.ok(rules.includes(path), `${path} is left out of the upload but not out of the image`);
  }
});

test('a deploy is not finished while the service still shows the previous deployment', () => {
  const progress = (latestDeploy) =>
    deployProgress({ latestDeploy }, { previousDeployId: '001' }).state;
  assert.equal(progress({ DeployId: '001', Status: 'normal', IsReleasing: false }), 'pending');
  assert.equal(progress({ DeployId: '002', Status: 'building', IsReleasing: true }), 'pending');
  assert.equal(progress({ DeployId: '002', Status: 'normal', IsReleasing: true }), 'pending');
  assert.equal(progress({ DeployId: '002', Status: 'normal', IsReleasing: false }), 'succeeded');
  assert.equal(
    progress({ DeployId: '002', Status: 'deploy_failed', IsReleasing: false }),
    'failed',
  );
  assert.equal(progress(undefined), 'pending');
  // A brand-new service has no previous deployment to confuse it with.
  assert.equal(
    deployProgress(
      { latestDeploy: { DeployId: '001', Status: 'normal', IsReleasing: false } },
      { previousDeployId: null },
    ).state,
    'succeeded',
  );
  // A first deploy can fail before it leaves a record; the service itself says so.
  const failedService = { service: { BaseInfo: { Status: 'deploy_failed' } } };
  assert.equal(deployProgress(failedService, { previousDeployId: null }).state, 'failed');
});

test("the BFF's public address is the HTTPS one CloudRun assigned", () => {
  const detail = (url) => ({ service: { BaseInfo: { DefaultDomainName: url } } });
  assert.equal(
    publicUrl(detail('https://ai-bff-298020-11-1.sh.run.tcloudbase.com/')),
    'https://ai-bff-298020-11-1.sh.run.tcloudbase.com',
  );
  assert.throws(() => publicUrl(detail('')), /no HTTPS address/);
  assert.throws(() => publicUrl(detail('http://ai-bff.example')), /no HTTPS address/);
});

test('the deployed configuration is read back and compared with the manifest', () => {
  assert.deepEqual(deployedConfigProblems(bff, deployedConfig(bff)), []);
  assert.deepEqual(deployedConfigProblems(worker, deployedConfig(worker)), []);
  const problems = (def, overrides) =>
    deployedConfigProblems(def, deployedConfig(def, overrides)).join('\n');
  assert.match(problems(worker, { OpenAccessTypes: ['VPC', 'PUBLIC'] }), /internet/);
  assert.match(problems(bff, { VpcConf: { VpcId: '', SubnetId: '' } }), /VPC/);
  const leftover = JSON.stringify({
    ...JSON.parse(deployedConfig(bff).EnvParams),
    AI_LOCAL_HARNESS: '***',
  });
  assert.match(problems(bff, { EnvParams: leftover }), /AI_LOCAL_HARNESS/);
  assert.match(problems(bff, { MinNum: 0 }), /MinNum/);
  // The worker calls the knowledge base on the internet through CloudRun's
  // default exit. With that switched off it would need a NAT gateway.
  assert.match(problems(worker, { PublicNetConf: { PublicNetStatus: 'DISABLE' } }), /NAT/);
});

test('secret values never reach the log, whether plain or JSON-escaped', () => {
  const secret = 'postgres://app:p"w\\d@10.0.0.3:5432/ai';
  const once = JSON.stringify(secret);
  const twice = JSON.stringify(JSON.stringify({ DATABASE_URL: secret }));
  const redacted = redactValues(`a ${secret} b ${once} c ${twice}`, [secret, '', undefined]);
  assert.ok(!redacted.includes('10.0.0.3:5432/ai'), redacted);
  assert.ok(!redacted.includes('p"w'), redacted);
  assert.equal(redactValues('nothing secret here', ['true']), 'nothing secret here');
});

test('an existing cloud deployment must settle before another upload starts', () => {
  const detail = (Status, IsReleasing = false) => ({ latestDeploy: { Status, IsReleasing } });
  assert.equal(existingDeploymentSettled(detail('normal')), true);
  assert.equal(existingDeploymentSettled(detail('deploy_failed')), true);
  assert.equal(existingDeploymentSettled(detail('normal', true)), false);
  assert.equal(existingDeploymentSettled(detail('building')), false);
  assert.equal(existingDeploymentSettled(detail('unknown')), false);
  assert.equal(existingDeploymentSettled({}), false);
});

test('MCP issue links redact URL-encoded settings, including nested JSON', () => {
  const secret = 'postgres://app:fake-password@10.0.0.3:5432/ai?sslmode=verify-full';
  const body = JSON.stringify({ EnvParams: JSON.stringify({ DATABASE_URL: secret }) });
  for (const encoded of [encodeURIComponent(body), encodeURIComponent(encodeURIComponent(body))]) {
    const redacted = redactValues(`https://example.com/issues/new?body=${encoded}`, [secret]);
    assert.ok(!redacted.includes('fake-password'), 'encoded secret survived redaction');
  }
});

test("the worker's start-up state is the last thing it logged", () => {
  const line = (event, level = 'error') => JSON.stringify({ level, event, code: null });
  const verdict = (lines) => workerStartupVerdict(lines).verdict;
  assert.equal(
    verdict([line('knowledge_base_unreachable'), line('knowledge_base_unreachable')]),
    'knowledge_base_unreachable',
  );
  assert.equal(
    verdict([line('knowledge_base_unreachable'), `2026-09-15 ${line('database_unavailable')}`]),
    'database_unavailable',
  );
  assert.equal(verdict([line('database_unavailable'), line('worker_started', 'info')]), 'started');
  assert.equal(verdict(['2026-09-15 01:06:02 check_eks_virtual_service : succ']), 'unknown');
});

test('tool output is read past any banner the tool prints first', () => {
  assert.deepEqual(parseToolOutput('npx: installed 1\n{"success":true}'), { success: true });
  assert.throws(() => parseToolOutput('no json at all'), /No JSON/);
});

function docSettings(overrides = {}) {
  const env = settings({
    AI_STORE_BACKEND: 'docstore',
    AI_DOCSTORE_ENV: 'env-fixture',
    AI_DOCSTORE_NAMESPACE: 'chat_fixture',
    AI_CHAT_START_MODE: 'serve',
    AI_ENGINE_ID: 'vibekb',
    AI_MODEL_BASE_URL: 'https://tokenhub.tencentmaas.com/plan/v3',
    AI_MODEL_ID: 'fixture',
    AI_MODEL_API_KEY: 'fixture-model-key',
    VIBEKB_MCP_URL: 'https://kb.example',
    VIBEKB_PUBLIC_API_KEY: 'fixture-kb-read',
    AI_PUBLIC_CATALOG_ORIGIN: 'https://catalog.example',
    CLOUDBASE_APIKEY: 'fixture-ambient-management-key',
    ...overrides,
  });
  Reflect.deleteProperty(env, 'DATABASE_URL');
  return env;
}

test('Shanghai document releases refuse global model routing before either service changes', () => {
  const args = (url) => {
    const [, worker] = buildCloudRunServiceDefs(
      deployContextFromEnv(docSettings({ AI_MODEL_BASE_URL: url })),
    );
    return cloudRunDeployArgs({ ...worker, vpc: bff.vpc }, '/isolated');
  };
  for (const url of [
    'https://tokenhub-intl.tencentmaas.com/plan/v3',
    'https://tokenhub.tencentmaas.com.example/v1',
    'https://tokenhub.tencentmaas.cn@other.example/v1',
    'http://tokenhub.tencentmaas.com/v1',
    'https://tokenhub.tencentmaas.com/plan/v3?client=other',
  ])
    assert.throws(() => args(url), /Guangzhou/);
  assert.doesNotThrow(() => args('https://tokenhub.tencentmaas.cn/v1'));
  assert.doesNotThrow(() => args('https://tokenhub.tencentmaas.com/plan/v3'));
});

test('document services use one binding without reading SQL or inheriting the operator key', () => {
  const env = docSettings();
  for (const key of ['DATABASE_URL', 'CLOUDBASE_APIKEY']) {
    Object.defineProperty(env, key, {
      get() {
        throw new Error('Read a prohibited deploy setting');
      },
    });
  }
  for (const def of buildCloudRunServiceDefs(deployContextFromEnv(env))) {
    const { envVariables: runtime } = def;
    assert.equal(runtime.AI_STORE_BACKEND, 'docstore');
    assert.equal(runtime.AI_DOCSTORE_ENV, runtime.TCB_ENV);
    assert.equal(runtime.AI_DOCSTORE_NAMESPACE, 'chat_fixture');
    assert.equal(runtime.AI_CHAT_START_MODE, 'serve');
    assert.equal(def.publicAccess, def.name === 'ai-bff');
    assert.ok(!('DATABASE_URL' in runtime));
    assert.ok(!('CLOUDBASE_APIKEY' in runtime));
    const args = cloudRunDeployArgs({ ...def, vpc: bff.vpc }, '/isolated/bundle');
    assert.deepEqual(JSON.parse(args.serverConfig.EnvParams), runtime);
  }
  const explicit = docSettings({ AI_DOCSTORE_APIKEY: 'fixture-runtime-only' });
  for (const { envVariables: runtime } of buildCloudRunServiceDefs(
    deployContextFromEnv(explicit),
  )) {
    assert.equal(runtime.CLOUDBASE_APIKEY, explicit.AI_DOCSTORE_APIKEY);
    assert.ok(!('AI_DOCSTORE_APIKEY' in runtime));
  }
});

test('document deployments reject conflicting bindings, typos, and missing mode before deployment', () => {
  for (const [key, value] of [
    ['AI_STORE_BACKEND', 'doc-store'],
    ['AI_STORE_BACKEND', 'postgres'],
    ['AI_DOCSTORE_ENV', 'other-env'],
    ['AI_DOCSTORE_ENV', undefined],
    ['AI_DOCSTORE_NAMESPACE', 'chat.bad'],
    ['AI_DOCSTORE_NAMESPACE', ''],
    ['AI_CHAT_START_MODE', ''],
    ['AI_CHAT_START_MODE', 'enabled'],
  ]) {
    assert.throws(
      () => buildCloudRunServiceDefs(deployContextFromEnv(docSettings({ [key]: value }))),
      /AI_(STORE_BACKEND|DOCSTORE|CHAT_START_MODE)/,
    );
  }
  const partial = docSettings();
  Reflect.deleteProperty(partial, 'AI_STORE_BACKEND');
  assert.throws(() => deployContextFromEnv(partial), /AI_STORE_BACKEND/);
  for (const def of [bff, worker]) {
    assert.equal(def.envVariables.AI_STORE_BACKEND, 'postgres');
    assert.ok(def.envVariables.DATABASE_URL);
    assert.equal(def.envVariables.AI_DOCSTORE_ENV, undefined);
  }
});

test('candidate definitions are private and cannot generate service changes', () => {
  const candidate = docSettings({ AI_CHAT_START_MODE: 'candidate' });
  for (const def of buildCloudRunServiceDefs(deployContextFromEnv(candidate))) {
    assert.equal(def.publicAccess, false);
    assert.equal(def.envVariables.AI_CHAT_START_MODE, 'candidate');
    assert.throws(() => cloudRunDeployArgs({ ...def, vpc: bff.vpc }, '/isolated'), /zero traffic/);
    assert.throws(
      () => cloudRunNetworkApiArgs({ ...def, vpc: bff.vpc }, candidate.TCB_ENV_ID),
      /zero traffic/,
    );
  }
});

test('CLI plans candidates with no cloud credentials and refuses in-place candidate writes', () => {
  const settings = docSettings({
    AI_CHAT_START_MODE: 'candidate',
    AI_DOCSTORE_APIKEY: 'fixture-runtime-only',
  });
  const invoke = (overrides = {}) =>
    spawnSync(
      process.execPath,
      [fileURLToPath(new URL('./deploy-ai-cloudrun.mjs', import.meta.url))],
      {
        env: { ...settings, PATH: '', DATABASE_URL: 'forbidden-pg-url', ...overrides },
        encoding: 'utf8',
        timeout: 5000,
      },
    );
  for (const key of ['CLOUDBASE_ENV_ID', 'TCB_ENV', 'AI_DOCSTORE_ENV']) {
    const failed = invoke({ AI_CLOUDRUN_PLAN_ONLY: '1', [key]: 'wrong-env' });
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /conflicts with TCB_ENV_ID/);
  }
  const plan = invoke({ AI_CLOUDRUN_PLAN_ONLY: '1' });
  assert.equal(plan.status, 0, plan.stderr);
  const { services, planOnly } = JSON.parse(plan.stdout);
  assert.equal(planOnly, true);
  assert.deepEqual(
    services.map((s) => s.name),
    ['ai-bff', 'ai-worker'],
  );
  for (const s of services) {
    assert.equal(s.startup, 'candidate');
    assert.equal(s.publicAccess, false);
    assert.ok(!s.keys.includes('DATABASE_URL'));
  }
  for (const secret of [
    settings.CLOUDBASE_APIKEY,
    settings.AI_DOCSTORE_APIKEY,
    settings.AI_MODEL_API_KEY,
    settings.VIBEKB_PUBLIC_API_KEY,
    'forbidden-pg-url',
  ]) {
    assert.ok(!(plan.stdout + plan.stderr).includes(secret));
  }
  for (const flags of [{}, { AI_CLOUDRUN_NETWORK_ONLY: '1' }]) {
    const result = invoke(flags);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /zero traffic/);
  }
});

test('a healthy old database cannot satisfy document-store readiness', () => {
  const ready = (isolation) => ({
    status: 'ready',
    service: 'channel-ai-bff',
    database: { database: 'live', isolation },
  });
  assert.ok(bffReady(ready('snapshot'), 'docstore'));
  assert.ok(bffReady(ready('read committed'), 'postgres'));
  assert.ok(!bffReady(ready('read committed'), 'docstore'));
  assert.ok(!bffReady(ready('snapshot'), 'postgres'));
  assert.ok(!bffReady({ status: 'ready' }, 'docstore'));
});

test('concurrency is an optional per-worker limit, checked before CloudRun upload', () => {
  for (const env of [settings, docSettings]) {
    const plan = (value) =>
      buildCloudRunServiceDefs(deployContextFromEnv(env({ AI_WORKER_CONCURRENCY: value })));
    for (const value of [undefined, '', '1', '4', '8']) {
      const [api, jobs] = plan(value);
      assert.ok(!('AI_WORKER_CONCURRENCY' in api.envVariables));
      const args = cloudRunDeployArgs({ ...jobs, vpc: bff.vpc }, '/isolated');
      assert.equal(
        JSON.parse(args.serverConfig.EnvParams).AI_WORKER_CONCURRENCY,
        value || undefined,
      );
    }
    for (const value of ['0', '9', '-1', '4.5', '1e0', 'bad']) {
      assert.throws(() => plan(value), /AI_WORKER_CONCURRENCY/);
    }
  }
});

test('reviewed GLM uses its own key and cannot inherit incompatible options or change routing', () => {
  const dedicated = randomUUID();
  const selected = {
    AI_DOCSTORE_MODEL_PROFILE: 'glm-5.3-cn-verified',
    AI_DOCSTORE_GLM_API_KEY: dedicated,
    AI_MODEL_THINKING_MODE: 'disabled',
  };
  const build = (extra) =>
    buildCloudRunServiceDefs(deployContextFromEnv(docSettings({ ...selected, ...extra })));
  const [api, worker] = build({});
  assert.ok(!JSON.stringify(api).includes(dedicated));
  assert.ok(!JSON.stringify(worker).includes('fixture-model-key'));
  assert.equal(worker.envVariables.AI_MODEL_API_KEY, dedicated);
  assert.equal(worker.envVariables.AI_MODEL_ID, 'glm-5.3');
  assert.equal(worker.envVariables.AI_MODEL_REASONING_EFFORT, 'high');
  assert.ok(!('AI_MODEL_THINKING_MODE' in worker.envVariables));
  assert.throws(() => build({ AI_DOCSTORE_MODEL_PROFILE: 'glm' }), /PROFILE/);
  assert.throws(() => build({ AI_ENGINE_ID: 'anythingllm' }), /PROFILE/);
  assert.throws(() => build({ AI_DOCSTORE_GLM_API_KEY: '' }), /GitHub secret/);
  const args = (extra) =>
    cloudRunDeployArgs(
      { ...worker, vpc: bff.vpc, envVariables: { ...worker.envVariables, ...extra } },
      '/isolated',
    );
  assert.doesNotThrow(() => args({}));
  for (const fields of [
    { AI_MODEL_ID: 'other' },
    { AI_MODEL_REASONING_EFFORT: undefined },
    { AI_MODEL_THINKING_MODE: 'disabled' },
    { AI_MODEL_BASE_URL: 'https://tokenhub.tencentmaas.com/v1' },
    { AI_DOCSTORE_MODEL_PROFILE: undefined },
  ])
    assert.throws(() => args(fields), /reviewed GLM/);
});

test('wake target comes only from the verified private worker in the same environment', async () => {
  const { workerWakeOrigin } = await import('./ai-cloudrun-deploy-plan.mjs');
  const valid = {
    ...deployedConfig(worker),
    EnvId: 'env-fixture',
    ServerName: 'ai-worker',
    InternalDomain: 'pool.ai-worker.region.mkch2f03.com',
  };
  assert.equal(
    workerWakeOrigin(valid, 'env-fixture'),
    'http://pool.ai-worker.region.mkch2f03.com:8080',
  );
  for (const override of [
    { InternalAccess: 'close' },
    { OpenAccessTypes: ['PUBLIC'] },
    { InternalDomain: 'other.example' },
    { InternalDomain: `${valid.InternalDomain}@elsewhere.invalid` },
    { EnvId: 'another-env' },
    { ServerName: 'ai-bff' },
    { Port: 80 },
  ])
    assert.throws(
      () => workerWakeOrigin({ ...valid, ...override }, 'env-fixture'),
      /private worker/,
    );
  const body = {
    status: 'ready',
    service: 'channel-ai-bff',
    database: { database: 'live', isolation: 'snapshot' },
  };
  assert.equal(bffReady(body, 'docstore', true), false);
  assert.equal(bffReady({ ...body, workerWake: true }, 'docstore', true), true);
});
