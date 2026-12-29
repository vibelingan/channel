/**
 * Deploy the AI assistant's CloudRun services (ai-bff and ai-worker) from the
 * current commit, then prove they answer.
 *
 * CloudRun builds both images itself. This uploads a clean copy of the commit
 * with the service's Dockerfile at its root, and CloudRun runs that Dockerfile;
 * nothing here builds or pushes an image.
 *
 * .github/workflows/deploy-ai-cloudrun.yml runs it with every setting and a
 * knowledge-base proof recorded minutes earlier (AI_KB_EVIDENCE_FILE). In order:
 *   1. check every setting and the proof, before anything in the cloud changes
 *   2. for document storage, deploy and check the private worker first
 *   3. read each service's configuration back and compare it with the manifest
 *   4. wait until the BFF reports ready, which checks the selected database
 *   5. ask the assistant one real question through the BFF; the answer only
 *      arrives if the worker reached both the selected database and the knowledge base
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import {
  GITHUB_SECRETS,
  STAGING_EXCLUDES,
  approvedChatModelEndpoint,
  assertServiceMutationAllowed,
  bffReady,
  cloudRunDeployArgs,
  cloudRunNetworkApiArgs,
  cloudRunNetworkUpdateArgs,
  deployContextFromEnv,
  deployProgress,
  deployedConfigProblems,
  evidenceProblems,
  existingDeploymentSettled,
  networkBindingProblems,
  parseToolOutput,
  publicUrl,
  redactValues,
  requireSetting,
  selectedStoreBackend,
  withVpcInventory,
  workerStartupVerdict,
  workerWakeOrigin,
} from './ai-cloudrun-deploy-plan.mjs';
import { buildCloudRunServiceDefs } from './cloudrun-service-manifest.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const stagingRoot = join(root, '.cloudbase-artifacts', 'cloudrun');
// Pinned: CloudBase MCP 2.34.3 is the first version whose deploy can replace a
// service's settings outright and attach a VPC when it creates a service.
const mcpConfig = 'config/mcporter.infra.json';
const mcporterPackage = 'mcporter@0.13.13';

const DEPLOY_TIMEOUT_MS = 40 * 60 * 1000;
const POLL_INTERVAL_MS = 20_000;
const READY_TIMEOUT_MS = 5 * 60 * 1000;
const SMOKE_ATTEMPTS = 3;
// Includes source upload and the MCP server's 45-second registration wait.
// mcporter otherwise times out at 60 seconds, before execFileSync's deadline.
// The upload from a GitHub runner took 35 seconds on 2026-11-06 and 150 to 230
// on 2026-11-11, then passed four minutes twice the same day; a deploy call is
// made once (a repeat queues a second deploy), so it has to be allowed to finish.
const MCP_CALL_TIMEOUT_MS = 540_000;
// The process running the call outlives it, so the call's own error is the one reported.
const MCP_PROCESS_TIMEOUT_MS = 600_000;

// Do not read or forward an obsolete DSN when the document store was selected.
const usingDocuments = process.env.AI_STORE_BACKEND?.trim() === 'docstore';
if (usingDocuments) Reflect.deleteProperty(process.env, 'DATABASE_URL');
const secretValues = [...GITHUB_SECRETS]
  .filter((name) => !usingDocuments || name !== 'DATABASE_URL')
  .map((name) => process.env[name]);
const safe = (text) => redactValues(text, secretValues);
const log = (message) => console.log(safe(message));

/**
 * Call one CloudBase MCP tool in a fresh process. Keep-alive is off so no
 * daemon carries state between calls: the environment id and credentials come
 * from this process's environment every time, and the tool's working directory
 * is the repository, which is where it requires the staged copies to be.
 */
function callTool(tool, args, { attempts = 3 } = {}) {
  let failure = '';
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const output = execFileSync(
        'npx',
        [
          '--yes',
          mcporterPackage,
          '--config',
          mcpConfig,
          '--root',
          root,
          'call',
          `cloudbase.${tool}`,
          '--args',
          JSON.stringify(args),
          '--timeout',
          String(MCP_CALL_TIMEOUT_MS),
          '--output',
          'json',
        ],
        {
          cwd: root,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: MCP_PROCESS_TIMEOUT_MS,
          maxBuffer: 64 * 1024 * 1024,
          env: {
            ...process.env,
            MCPORTER_DISABLE_KEEPALIVE: 'cloudbase',
            CLOUDBASE_ENV_ID: requireSetting(process.env, 'TCB_ENV_ID'),
          },
        },
      );
      const result = parseToolOutput(output);
      if (result.success !== false && !result.error) return result;
      const rejected = safe(JSON.stringify({ error: result.error, message: result.message })).slice(
        0,
        1500,
      );
      failure = usingDocuments
        ? `provider rejected the request (${rejected.slice(0, 500)})`
        : rejected;
    } catch (error) {
      // Never error.message: it embeds the full command line, settings included.
      const detail = safe(
        `exit ${error.status ?? error.signal ?? 'unknown'}: ${error.stdout ?? ''}${error.stderr ?? ''}`,
      ).slice(0, 1500);
      failure = usingDocuments ? `provider command failed (${detail.slice(0, 600)})` : detail;
    }
  }
  throw new Error(safe(`cloudbase.${tool} ${args.action ?? ''} failed: ${failure}`));
}

function serviceDetail(name) {
  return callTool('queryCloudRun', { action: 'detail', detailServerName: name }).data;
}

/** The id of the deployment a service is on now, or null for a service that does not exist yet. */
async function currentDeployId(name) {
  const services =
    callTool('queryCloudRun', { action: 'list', pageSize: 100 }).data?.services ?? [];
  if (!services.some((service) => service.ServerName === name)) return null;
  const deadline = Date.now() + DEPLOY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const detail = serviceDetail(name);
    if (existingDeploymentSettled(detail)) return detail?.latestDeploy?.DeployId ?? null;
    log(
      `${name}: waiting for existing cloud task (${detail?.latestDeploy?.Status ?? 'unknown'}) before uploading`,
    );
    await delay(POLL_INTERVAL_MS);
  }
  throw new Error(`${name}: existing cloud task has not settled; no duplicate deploy submitted`);
}

/**
 * A clean copy of one commit for one service: tracked files only, so nothing
 * uncommitted, ignored or secret can be uploaded, with the service's Dockerfile
 * at the root because that is the file CloudRun builds.
 */
function stageService(def, commit) {
  const dir = join(stagingRoot, def.name);
  const tarball = `${dir}.tar`;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['archive', '--format=tar', '-o', tarball, commit], { cwd: root });
  execFileSync('tar', ['-xf', tarball, '-C', dir]);
  rmSync(tarball, { force: true });
  for (const path of STAGING_EXCLUDES) rmSync(join(dir, path), { recursive: true, force: true });
  copyFileSync(join(dir, def.dockerfile), join(dir, 'Dockerfile'));
  return dir;
}

function loadEvidenceJson(env) {
  const file = env.AI_KB_EVIDENCE_FILE?.trim();
  const raw = file ? readFileSync(file, 'utf8') : requireSetting(env, 'AI_KB_EVIDENCE_JSON');
  const evidence = JSON.parse(raw);
  const problems = evidenceProblems(evidence, env);
  if (problems.length > 0) {
    throw new Error(`The knowledge-base proof cannot be shipped: ${problems.join('; ')}`);
  }
  return JSON.stringify(evidence);
}

function printProcessLog(name, { emit = !usingDocuments } = {}) {
  try {
    const lines = callTool('queryCloudRun', { action: 'getProcessLog', detailServerName: name })
      .data?.processLogs;
    if (emit) log(`${name} deploy log:\n${(lines ?? []).slice(-80).join('\n')}`);
    return lines ?? [];
  } catch (error) {
    log(`${name} deploy log unavailable: ${error.message}`);
    return [];
  }
}

function printBuildFailureDiagnostics(name, detail) {
  try {
    printManageTask(name);
  } catch (error) {
    log(`${name} manage task unavailable: ${error.message}`);
  }
  const buildId = detail?.latestDeploy?.BuildId;
  if (typeof buildId === 'number' && buildId > 0) {
    try {
      const res = callTool('queryCloudRun', {
        action: 'getDeployLog',
        detailServerName: name,
        buildId,
      });
      const text = res?.data?.buildLog ?? res?.data?.logs ?? res?.data?.log ?? res?.message ?? '';
      const lines = Array.isArray(text) ? text : String(text).split('\n');
      if (lines.filter(Boolean).length > 0) {
        log(`${name} build log (buildId=${buildId}):\n${lines.slice(-80).join('\n')}`);
      }
    } catch (error) {
      log(`${name} build log unavailable: ${error.message}`);
    }
  }
}

function printManageTask(name, taskId = 0) {
  const raw = callTool('callCloudApi', {
    service: 'tcbr',
    action: 'DescribeServerManageTask',
    version: '2022-02-17',
    params: { EnvId: requireSetting(process.env, 'TCB_ENV_ID'), ServerName: name, TaskId: taskId },
  });
  const result = raw.Response ?? raw;
  const task = result.Task;
  log(
    JSON.stringify({
      service: name,
      managementTask: {
        exists: result.IsExist,
        id: task?.Id,
        status: task?.Status,
        failReason: task?.FailReason,
        version: task?.VersionName,
        steps: task?.Steps?.map(({ Name, Status, FailReason }) => ({ Name, Status, FailReason })),
      },
    }),
  );
  return task;
}

function printRuntimeSignals(name) {
  try {
    const result = callTool('queryLogs', {
      action: 'searchLogs',
      service: 'tcbr',
      queryString: `"${name}"`,
      startTime: new Date(Date.now() - 12 * 60 * 60 * 1000)
        .toISOString()
        .slice(0, 19)
        .replace('T', ' '),
      limit: 30,
      sort: 'desc',
    });
    // Never print raw application logs: they may contain visitor messages.
    const signals = [
      ...new Set(
        JSON.stringify(result).match(
          /\b(database_unavailable|database_idle_connection_lost|knowledge_base_unreachable|ECONNREFUSED|ETIMEDOUT|ECONNRESET|ENOTFOUND|EHOSTUNREACH|28P01|3D000|42501|57P01|startup_failed)\b/g,
        ) ?? [],
      ),
    ];
    log(
      JSON.stringify({
        service: name,
        runtimeLogSignals: signals,
        resultKeys: Object.keys(result.data ?? {}),
      }),
    );
  } catch (error) {
    log(`${name}: runtime log query unavailable: ${error.message}`);
  }
}

function printDatabaseNetwork(env) {
  const database = new URL(requireSetting(env, 'DATABASE_URL'));
  const region = requireSetting(env, 'TCB_REGION');
  const result = callTool('callCloudApi', {
    service: 'postgres',
    action: 'DescribeDBInstances',
    version: '2017-03-12',
    region,
    params: { Limit: 20, Offset: 0 },
  });
  const instances = (result.Response ?? result).DBInstanceSet ?? [];
  const selected = instances.filter((instance) => instance.VpcId === env.AI_VPC_ID);
  log(
    JSON.stringify({
      databaseNetwork: selected.map((instance) => ({
        id: instance.DBInstanceId,
        status: instance.DBInstanceStatus,
        vpcId: instance.VpcId,
        subnetId: instance.SubnetId,
        networks: instance.DBInstanceNetInfo?.map((network) => ({
          type: network.NetType,
          status: network.Status,
          port: network.Port,
          configuredAddressMatches: [network.Ip, network.Address].includes(database.hostname),
          configuredPortMatches: Number(database.port || '5432') === Number(network.Port),
        })),
      })),
    }),
  );
  const sg = env.AI_POSTGRES_SECURITY_GROUP_ID;
  if (sg) {
    const policies = callTool('callCloudApi', {
      service: 'vpc',
      action: 'DescribeSecurityGroupPolicies',
      version: '2017-03-12',
      region,
      params: { SecurityGroupId: sg },
    });
    const ingress = (policies.Response ?? policies).SecurityGroupPolicySet?.Ingress ?? [];
    log(
      JSON.stringify({
        databaseSecurityGroup: sg,
        ingress: ingress.map(({ Protocol, Port, CidrBlock, SecurityGroupId, Action }) => ({
          Protocol,
          Port,
          CidrBlock,
          SecurityGroupId,
          Action,
        })),
      }),
    );
  }
}

async function waitForDeploys(deployments) {
  const deadline = Date.now() + DEPLOY_TIMEOUT_MS;
  const pending = new Set(deployments);
  while (pending.size > 0) {
    if (Date.now() > deadline) {
      const names = [...pending].map((deployment) => deployment.def.name).join(', ');
      for (const deployment of pending) printProcessLog(deployment.def.name);
      throw new Error(`Timed out after ${DEPLOY_TIMEOUT_MS / 60_000} minutes waiting for ${names}`);
    }
    await delay(POLL_INTERVAL_MS);
    for (const deployment of pending) {
      let detail;
      try {
        detail = serviceDetail(deployment.def.name);
      } catch (error) {
        // A service being created can briefly fail to describe itself. The
        // deadline above still ends a wait that never recovers.
        log(`${deployment.def.name}: status unavailable for now (${error.message})`);
        continue;
      }
      const progress = deployProgress(detail, deployment);
      if (progress.status !== deployment.lastStatus) {
        log(
          `${deployment.def.name}: ${progress.status || 'waiting for the deployment to register'}`,
        );
        deployment.lastStatus = progress.status;
      }
      if (progress.state === 'failed') {
        printProcessLog(deployment.def.name, { emit: true });
        printBuildFailureDiagnostics(deployment.def.name, detail);
        throw new Error(`${deployment.def.name} failed to deploy (status ${progress.status})`);
      }
      if (progress.state === 'succeeded') {
        deployment.detail = detail;
        pending.delete(deployment);
        log(`${deployment.def.name}: deployed as ${progress.deployId}`);
      }
    }
  }
}

async function waitForReady(url, backend, requireWake) {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  let last = 'no response yet';
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10_000) });
      const body = await response.json().catch(() => ({}));
      if (response.ok && bffReady(body, backend, requireWake)) return;
      if (requireWake && bffReady(body, backend)) {
        last = 'private worker did not acknowledge the signed probe';
      } else last = `HTTP ${response.status} ${body.status ?? ''}`.trim();
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    log(`BFF not ready yet (${last})`);
    await delay(10_000);
  }
  if (backend === 'docstore') {
    throw new Error(
      'The BFF did not confirm the live document store and configured worker link. Check the collection, indexes, identity, startup mode and private worker access.',
    );
  }
  throw new Error(
    `The BFF never became ready (${last}). It reports "starting" while it cannot reach PostgreSQL: check DATABASE_URL, and that the database security group admits the CloudRun subnet.`,
  );
}

async function waitForNetworkUpdates(deployments) {
  const deadline = Date.now() + 10 * 60 * 1000;
  for (const deployment of deployments) {
    while (Date.now() < deadline) {
      const detail = serviceDetail(deployment.def.name);
      const problems = deployedConfigProblems(deployment.def, detail?.service?.ServerConfig);
      if (problems.length === 0 && existingDeploymentSettled(detail)) {
        deployment.detail = detail;
        log(`${deployment.def.name}: full VPC binding verified`);
        break;
      }
      log(`${deployment.def.name}: waiting for network update (${problems.join('; ')})`);
      await delay(POLL_INTERVAL_MS);
    }
    if (!deployment.detail)
      throw new Error(`${deployment.def.name}: network update did not become effective`);
  }
}

async function smokeRoundTrip(url, backend) {
  // A timed-out stream can still have an accepted, billable job. Relaunching
  // the smoke creates a new conversation and a new idempotency key.
  const attempts = backend === 'docstore' ? 1 : SMOKE_ATTEMPTS;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      execFileSync(process.execPath, [join(root, 'scripts/smoke-ai-bff.mjs'), url], {
        cwd: root,
        stdio: 'inherit',
        timeout: 3 * 60 * 1000,
        // Only what the smoke needs. It has no use for the deploy's secrets.
        env: {
          PATH: process.env.PATH,
          AI_STORE_BACKEND: backend,
          AI_SMOKE_STREAM_TIMEOUT_MS: '90000',
        },
      });
      return;
    } catch {
      if (attempt === attempts) break;
      log(
        `Round trip attempt ${attempt} failed; the worker may still be starting. Retrying in 30s.`,
      );
      await delay(30_000);
    }
  }
  throw new Error(
    'The BFF reached the configured database, but the post-deploy question did not pass. ' +
      'Check the error category above: an answer rejected by the publication policy does not ' +
      'mean the worker stopped processing. If the stream timed out, also inspect worker startup ' +
      'and database/knowledge connectivity before retrying the deployment.',
  );
}

function summarize(lines) {
  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (summaryFile) appendFileSync(summaryFile, `${lines.join('\n')}\n`);
}

async function main() {
  const env = { ...process.env };
  const backend = selectedStoreBackend(env);
  const planOnly = env.AI_CLOUDRUN_PLAN_ONLY === '1' || process.argv.includes('--plan-only');
  if (process.argv.slice(2).some((arg) => arg !== '--plan-only'))
    throw new Error('Unsupported deploy argument');
  if (env.AI_CLOUDRUN_PLAN_ONLY !== undefined && !['0', '1'].includes(env.AI_CLOUDRUN_PLAN_ONLY)) {
    throw new Error('Invalid AI_CLOUDRUN_PLAN_ONLY');
  }
  if (planOnly && (env.AI_CLOUDRUN_INSPECT_ONLY === '1' || env.AI_CLOUDRUN_NETWORK_ONLY === '1')) {
    throw new Error('Plan only cannot be combined with other actions');
  }
  if (backend === 'docstore') {
    const target = requireSetting(env, 'TCB_ENV_ID');
    for (const name of ['CLOUDBASE_ENV_ID', 'TCB_ENV', 'AI_DOCSTORE_ENV']) {
      const selected = env[name]?.trim();
      if (selected && selected !== target) throw new Error(`${name} conflicts with TCB_ENV_ID`);
    }
  }
  if (env.CI === 'true' && !planOnly) {
    requireSetting(env, 'TENCENTCLOUD_SECRETID');
    requireSetting(env, 'TENCENTCLOUD_SECRETKEY');
  }
  if (env.AI_CLOUDRUN_INSPECT_ONLY === '1') {
    for (const name of ['ai-bff', 'ai-worker']) {
      const detail = serviceDetail(name);
      const service = detail?.service;
      const config = service?.ServerConfig;
      log(
        JSON.stringify({
          name,
          serviceKeys: Object.keys(service ?? {}),
          configKeys: Object.keys(config ?? {}),
          defaultDomain: service?.BaseInfo?.DefaultDomainName,
          status: service?.BaseInfo?.Status,
          latestDeploy: {
            id: detail?.latestDeploy?.DeployId,
            status: detail?.latestDeploy?.Status,
            isReleasing: detail?.latestDeploy?.IsReleasing,
            buildId: detail?.latestDeploy?.BuildId,
            runId: detail?.latestDeploy?.RunId,
          },
          vpc: config?.VpcConf ?? null,
          internalAccess: config?.InternalAccess,
          access: config?.OpenAccessTypes,
          publicNet: config?.PublicNetConf,
          port: config?.Port,
        }),
      );
      if (name === 'ai-bff') {
        const url = publicUrl(detail);
        for (const path of ['/api/ai/healthz', '/api/ai/readyz']) {
          // A hanging probe is itself the finding; it must not stop the logs
          // and database checks below from being read.
          try {
            const response = await fetch(`${url}${path}`, { signal: AbortSignal.timeout(15_000) });
            const payload = await response.json();
            const body = usingDocuments
              ? { status: payload?.status, isolation: payload?.database?.isolation }
              : payload;
            log(JSON.stringify({ url: `${url}${path}`, httpStatus: response.status, body }));
          } catch (error) {
            log(JSON.stringify({ url: `${url}${path}`, failed: error?.name ?? 'error' }));
          }
        }
      }
      printProcessLog(name);
      const task = printManageTask(name);
      if (task?.VersionName) {
        const raw = callTool('callCloudApi', {
          service: 'tcbr',
          action: 'DescribeVersionDetail',
          version: '2022-02-17',
          params: { EnvId: env.TCB_ENV_ID, ServerName: name, VersionName: task.VersionName },
        });
        const version = raw.Response ?? raw;
        log(
          JSON.stringify({
            service: name,
            version: task.VersionName,
            versionStatus: version.Status,
            versionVpc: version.VpcConf,
          }),
        );
      }
      printRuntimeSignals(name);
    }
    if (backend === 'postgres') printDatabaseNetwork(env);
    return;
  }
  // Only the AnythingLLM path ships a recorded proof of its workspace; the
  // vibekb worker checks each document's workspace and public tag as it reads.
  if (env.AI_ENGINE_ID?.trim() === 'anythingllm') env.AI_KB_EVIDENCE_JSON = loadEvidenceJson(env);
  // Builds every service definition, so a missing setting stops the deploy
  // here, before either service has changed.
  const ctx = deployContextFromEnv(env);
  const baseDefs = buildCloudRunServiceDefs(ctx);
  if (planOnly) {
    const services = baseDefs.map(({ name, publicAccess, envVariables }) => ({
      modelEndpointApproved: approvedChatModelEndpoint({ name, envVariables }),
      name,
      publicAccess,
      backend,
      startup: envVariables.AI_CHAT_START_MODE ?? 'serve',
      environment: envVariables.TCB_ENV,
      collection: envVariables.AI_DOCSTORE_NAMESPACE,
      workerConcurrency:
        name === 'ai-worker' ? Number(envVariables.AI_WORKER_CONCURRENCY ?? 1) : undefined,
      keys: Object.keys(envVariables).sort(),
    }));
    log(JSON.stringify({ planOnly: true, services }));
    return;
  }
  for (const def of baseDefs) assertServiceMutationAllowed(def);
  const region = requireSetting(env, 'TCB_REGION');
  const vpcs = callTool('callCloudApi', {
    service: 'vpc',
    action: 'DescribeVpcs',
    version: '2017-03-12',
    region,
    params: { VpcIds: [env.AI_VPC_ID] },
  });
  const subnets = callTool('callCloudApi', {
    service: 'vpc',
    action: 'DescribeSubnets',
    version: '2017-03-12',
    region,
    params: { SubnetIds: [env.AI_CLOUDRUN_SUBNET_ID] },
  });
  const defs = baseDefs.map((def) => withVpcInventory(def, vpcs, subnets));
  log(
    `Resolved network: ${JSON.stringify(cloudRunNetworkUpdateArgs(defs[0]).serverConfig.VpcConf)}`,
  );
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  log(`Deploying ${defs.map((def) => def.name).join(' and ')} from ${commit} to ${ctx.envId}`);

  const deployments = [];
  function verifyBatch(batch) {
    for (const { def, detail } of batch) {
      const problems = deployedConfigProblems(def, detail?.service?.ServerConfig);
      if (problems.length > 0) {
        throw new Error(
          `${def.name} is not configured as the manifest says:\n- ${problems.join('\n- ')}`,
        );
      }

      if (usingDocuments) {
        // A successful build can still leave visitors on the previous revision.
        const latest = detail?.latestDeploy;
        const online = detail?.service?.OnlineVersionInfos;
        if (
          !latest?.DeployId ||
          latest.Status !== 'normal' ||
          latest.IsReleasing === true ||
          !Array.isArray(online) ||
          !online.some(
            (version) =>
              version.VersionName === `${def.name}-${latest.DeployId}` &&
              Number(version.FlowRatio) === 100,
          )
        )
          throw new Error(`${def.name}: the new version does not have all traffic`);
      }
      if (!def.publicAccess) {
        // Best effort: CloudRun's deploy log sometimes carries the container's own
        // start-up lines, and when it does they name the problem exactly.
        const { verdict } = workerStartupVerdict(printProcessLog(def.name));
        if (verdict === 'knowledge_base_unreachable' || verdict === 'database_unavailable') {
          throw new Error(
            `ai-worker is running but has not started work: ${verdict}. ${
              verdict === 'knowledge_base_unreachable'
                ? 'It cannot reach the knowledge base from CloudRun.'
                : 'It cannot reach the configured database from CloudRun.'
            }`,
          );
        }
      }
    }
  }

  if (env.AI_CLOUDRUN_NETWORK_ONLY === '1') {
    for (const def of defs) {
      const previousDeployId = await currentDeployId(def.name);
      if (!previousDeployId)
        throw new Error(`${def.name}: network-only mode requires an existing deployment`);
      const updated = callTool('callCloudApi', cloudRunNetworkApiArgs(def, ctx.envId), {
        attempts: 1,
      });
      log(
        `${def.name}: raw network update submitted (task ${updated.TaskId ?? updated.Response?.TaskId ?? 'synchronous'})`,
      );
      deployments.push({ def, previousDeployId, detail: undefined });
    }
    await waitForNetworkUpdates(deployments);
    verifyBatch(deployments);
  } else {
    // The public API starts taking questions immediately. Do not switch it to
    // a new collection while the private worker is building or needs repairs.
    const groups = usingDocuments
      ? [defs.filter((def) => !def.publicAccess), defs.filter((def) => def.publicAccess)]
      : [defs];
    try {
      for (const group of groups) {
        const batch = [];
        for (const def of group) {
          const previousDeployId = await currentDeployId(def.name);
          const targetPath = stageService(def, commit);
          // One attempt only: repeating a deploy that did start queues a second one.
          const started = callTool('manageCloudRun', cloudRunDeployArgs(def, targetPath), {
            attempts: 1,
          });
          log(
            `${def.name}: ${previousDeployId ? 'update' : 'first deploy'} started. ${usingDocuments ? '' : (started.message ?? '')}`,
          );
          batch.push({ def, previousDeployId, lastStatus: undefined, detail: undefined });
        }
        await waitForDeploys(batch);

        // manageCloudRun 2.34.3 drops CIDRs at its schema boundary.
        // Repair the actual network binding and then re-read the service.
        const repairs = batch.filter(
          ({ def, detail }) =>
            networkBindingProblems(def, detail?.service?.ServerConfig).length > 0,
        );
        for (const deployment of repairs) {
          await currentDeployId(deployment.def.name);
          callTool('callCloudApi', cloudRunNetworkApiArgs(deployment.def, ctx.envId), {
            attempts: 1,
          });
          deployment.detail = undefined;
        }
        await waitForNetworkUpdates(repairs);
        verifyBatch(batch);
        if (
          usingDocuments &&
          batch[0]?.def.name === 'ai-worker' &&
          batch[0].def.envVariables.CLOUDBASE_APIKEY
        ) {
          const bff = defs.find((def) => def.name === 'ai-bff');
          bff.envVariables.AI_WORKER_INTERNAL_ORIGIN = workerWakeOrigin(
            batch[0].detail.service.ServerConfig,
            ctx.envId,
          );
        }
        deployments.push(...batch);
      }
    } finally {
      rmSync(stagingRoot, { recursive: true, force: true });
    }
  }
  log('Both services are configured as the manifest says.');

  const bff = deployments.find(({ def }) => def.publicAccess);
  const url = publicUrl(bff.detail);
  log(`AI BFF address: ${url}`);
  const requireWake = Boolean(bff.def.envVariables.AI_WORKER_INTERNAL_ORIGIN);
  await waitForReady(`${url}${bff.def.readyPath}`, backend, requireWake);
  if (requireWake) log('Private worker acknowledged a signed BFF probe.');
  log('The BFF confirmed the selected database.');

  await smokeRoundTrip(url, backend);
  summarize([
    '### AI CloudRun deploy',
    `- Commit: \`${commit}\``,
    `- AI BFF: ${url}`,
    '- ai-worker: private (VPC only)',
    '- Round trip through BFF, worker and knowledge base: passed',
  ]);
  log(`Deployed and verified. AI BFF: ${url}`);
}

main().catch((error) => {
  console.error(safe(error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
