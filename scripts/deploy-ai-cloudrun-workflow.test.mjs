/**
 * The AI CloudRun deploy workflow must deploy only a commit whose tests passed,
 * give the deploy every setting it reads, and give each secret only to the
 * steps that use it.
 *
 * Each of these fails silently otherwise. A deploy that does not wait for tests
 * ships a failing commit whenever someone tags one. A setting added to the
 * manifest but not to the workflow is found by a live deploy stopping on
 * "Missing <setting>", after the probe already ran against the production
 * knowledge base.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { parse as parseYaml } from 'yaml';
import {
  GITHUB_SECRETS,
  deployContextFromEnv,
  requireSetting,
  workerWakeOrigin,
} from './ai-cloudrun-deploy-plan.mjs';
import { ENGINE_IDS, buildCloudRunServiceDefs } from './cloudrun-service-manifest.mjs';

const readWorkflow = (file) =>
  parseYaml(readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), 'utf8'));
const workflow = readWorkflow('deploy-ai-cloudrun.yml');
const verify = workflow.jobs?.verify;
const deploy = workflow.jobs?.deploy;

test('management-task diagnostics run outside main without capturing its local env variable', () => {
  const script = readFileSync(new URL('./deploy-ai-cloudrun.mjs', import.meta.url), 'utf8');
  const helper = script.slice(
    script.indexOf('function printManageTask('),
    script.indexOf('async function waitForDeploys('),
  );
  const calls = [];
  runInNewContext(`${helper}\nprintManageTask('ai-bff');`, {
    process: { env: { TCB_ENV_ID: 'env-fixture' } },
    requireSetting,
    callTool(name, args) {
      calls.push(JSON.parse(JSON.stringify({ name, args })));
      return { IsExist: false };
    },
    log() {},
  });
  assert.equal(calls[0].name, 'callCloudApi');
  assert.deepEqual(calls[0].args.params, { EnvId: 'env-fixture', ServerName: 'ai-bff', TaskId: 0 });
});

test('database and runtime diagnostics are read-only and never print credentials or visitor text', () => {
  const script = readFileSync(new URL('./deploy-ai-cloudrun.mjs', import.meta.url), 'utf8');
  const helpers = script.slice(
    script.indexOf('function printManageTask('),
    script.indexOf('async function waitForDeploys('),
  );
  const output = [];
  const actions = [];
  runInNewContext(`${helpers}\nprintDatabaseNetwork(process.env); printRuntimeSignals('ai-bff');`, {
    URL,
    requireSetting,
    process: {
      env: {
        DATABASE_URL: 'postgres://private-user:private-password@10.0.0.4:5432/ai',
        TCB_REGION: 'ap-shanghai',
        AI_VPC_ID: 'vpc-fixture',
        AI_POSTGRES_SECURITY_GROUP_ID: 'sg-fixture',
      },
    },
    callTool(name, args) {
      actions.push(args.action);
      if (name === 'queryLogs')
        return { data: { results: ['private visitor message: database_unavailable 28P01'] } };
      if (args.action === 'DescribeSecurityGroupPolicies')
        return { SecurityGroupPolicySet: { Ingress: [] } };
      return {
        DBInstanceSet: [
          {
            DBInstanceId: 'postgres-fixture',
            VpcId: 'vpc-fixture',
            DBInstanceNetInfo: [{ Ip: '10.0.0.4', Port: 5432, NetType: '1' }],
          },
        ],
      };
    },
    log(value) {
      output.push(value);
    },
  });
  assert.deepEqual(actions, ['DescribeDBInstances', 'DescribeSecurityGroupPolicies', 'searchLogs']);
  const joined = output.join('\n');
  for (const secret of ['private-user', 'private-password', 'private visitor message'])
    assert.ok(!joined.includes(secret));
  assert.match(joined, /"configuredAddressMatches":true/);
  assert.match(joined, /database_unavailable/);
  assert.match(joined, /28P01/);
});

test('the infrastructure MCP can access staged builds from the repository root', () => {
  const configPath = fileURLToPath(new URL('../config/mcporter.infra.json', import.meta.url));
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  // mcporter 0.13.13 resolves stdio cwd relative to the CONFIG directory.
  // --root controls discovery, not the spawned server's filesystem boundary.
  const serverCwd = resolve(dirname(configPath), config.mcpServers.cloudbase.cwd ?? '.');
  assert.equal(serverCwd, resolve(dirname(configPath), '..'));
});

test('the MCP upload deadline is explicit and shorter than its enclosing process deadline', () => {
  const script = readFileSync(new URL('./deploy-ai-cloudrun.mjs', import.meta.url), 'utf8');
  assert.match(script, /'--timeout',\s*String\(MCP_CALL_TIMEOUT_MS\)/);
  const constant = (name) =>
    Number(script.match(new RegExp(`const ${name} = ([\\d_]+)`))?.[1].replaceAll('_', ''));
  const timeout = constant('MCP_CALL_TIMEOUT_MS');
  const processDeadline = constant('MCP_PROCESS_TIMEOUT_MS');
  assert.match(script, /timeout: MCP_PROCESS_TIMEOUT_MS,/);
  // Long enough for a slow source upload, and reported by the call itself, not by a killed process.
  assert.ok(timeout >= 480_000 && timeout + 30_000 <= processDeadline);
  // Two services, one call each: both still fit inside the deploy job with room for the builds.
  assert.ok(2 * processDeadline <= 25 * 60 * 1000);
});

test('inspection tags query existing services without uploading or probing the KB', () => {
  assert.match(deploy.env.AI_CLOUDRUN_INSPECT_ONLY, /ai-cloudrun-deploy-inspect-/);
  assert.equal(
    stepRunning(deploy, 'node scripts/probe-anythingllm.mjs').if,
    "env.AI_CLOUDRUN_INSPECT_ONLY != '1' && env.AI_ENGINE_ID == 'anythingllm'",
  );
  const script = readFileSync(new URL('./deploy-ai-cloudrun.mjs', import.meta.url), 'utf8');
  const inspect = script
    .split("if (env.AI_CLOUDRUN_INSPECT_ONLY === '1') {")[1]
    ?.split('const ctx =')[0];
  assert.ok(inspect?.includes('serviceDetail(name)'));
  assert.ok(inspect?.includes('printManageTask(name)'));
  assert.ok(inspect?.includes('return;'));
  assert.ok(!inspect?.includes("callTool('manageCloudRun'"));
});

test('network repair tags update existing services without staging or uploading source', () => {
  assert.match(deploy.env.AI_CLOUDRUN_NETWORK_ONLY, /ai-cloudrun-deploy-network-/);
  const script = readFileSync(new URL('./deploy-ai-cloudrun.mjs', import.meta.url), 'utf8');
  const repair = script
    .split("if (env.AI_CLOUDRUN_NETWORK_ONLY === '1') {")[1]
    ?.split('} else {')[0];
  assert.ok(repair?.includes("callTool('callCloudApi', cloudRunNetworkApiArgs(def, ctx.envId)"));
  assert.ok(repair?.includes('network-only mode requires an existing deployment'));
  assert.ok(repair?.includes('await waitForNetworkUpdates(deployments)'));
  assert.ok(!repair?.includes('stageService('));
  assert.ok(!repair?.includes('cloudRunDeployArgs('));
  assert.ok(!repair?.includes("callTool('manageCloudRun'"));
});

/**
 * The one step in a job whose command is exactly this. Exact, not a prefix:
 * `pnpm test` must not be satisfied by a step that runs `pnpm test:ai`.
 */
function stepRunning(job, command) {
  const matches = job.steps.filter((step) => step.run?.trim() === command);
  assert.equal(matches.length, 1, `expected exactly one step running ${command}`);
  return matches[0];
}

/** Every setting the deploy reads, for both kinds of engine provenance. */
function settingsTheDeployReads() {
  const names = new Set(['TENCENTCLOUD_SECRETID', 'TENCENTCLOUD_SECRETKEY']);
  for (const engine of ENGINE_IDS) {
    for (const kind of ['git', 'oci']) {
      const values = {
        AI_VPC_ID: 'vpc-a',
        AI_CLOUDRUN_SUBNET_ID: 'subnet-a',
        AI_ENGINE_ID: engine,
        AI_WORKER_CONCURRENCY: '4',
        AI_DOCSTORE_MODEL_PROFILE: '',
        AI_ENGINE_PROVENANCE_KIND: kind,
        AI_INQUIRY_ENABLED: '1',
        AI_INQUIRY_AUTH_MODE: 'scf-cam',
      };
      const recording = new Proxy(
        {},
        {
          get(_, name) {
            names.add(name);
            return values[name] ?? 'value';
          },
        },
      );
      buildCloudRunServiceDefs(deployContextFromEnv(recording));
    }
  }
  // The deploy writes this itself, from the file the probe step records.
  names.delete('AI_KB_EVIDENCE_JSON');
  return names;
}

test('nothing is deployed until the commit has passed lint, typecheck and every test', () => {
  assert.deepEqual([deploy.needs].flat(), ['verify']);
  for (const command of ['pnpm lint', 'pnpm typecheck', 'pnpm test', 'pnpm test:ai']) {
    stepRunning(verify, command);
  }
  // The AI store, BFF and worker tests need a real database; the job brings one.
  assert.equal(verify.services?.postgres?.image, 'postgres:16');
});

test('fresh AI deployment runners install the browsers before the root tests', () => {
  const browsers = stepRunning(verify, 'pnpm exec playwright install --with-deps chromium webkit');
  const tests = stepRunning(verify, 'pnpm test');
  assert.equal(browsers.if, undefined, 'root tests always include browser component tests');
  assert.ok(verify.steps.indexOf(browsers) < verify.steps.indexOf(tests));
});

test('the deploy step is given every setting the deploy reads, from the right store', () => {
  const deployStep = stepRunning(deploy, 'pnpm deploy:ai:cloudrun');
  const given = { ...deploy.env, ...deployStep.env };
  assert.equal(
    given.DATABASE_URL,
    "${{ steps.storage.outputs.backend == 'postgres' && secrets.DATABASE_URL || '' }}",
  );
  assert.equal(
    given.AI_DOCSTORE_GLM_API_KEY,
    "${{ steps.storage.outputs.backend == 'docstore' && vars.AI_DOCSTORE_MODEL_PROFILE == 'glm-5.3-cn-verified' && secrets.AI_DOCSTORE_GLM_API_KEY || '' }}",
  );
  assert.equal(
    given.AI_MODEL_API_KEY,
    "${{ vars.AI_DOCSTORE_MODEL_PROFILE == '' && secrets.AI_MODEL_API_KEY || '' }}",
  );
  for (const name of settingsTheDeployReads()) {
    if (name === 'DATABASE_URL' || name === 'AI_MODEL_API_KEY') continue;
    assert.ok(given[name], `the workflow does not pass ${name} to the deploy`);
    const store = GITHUB_SECRETS.has(name) ? 'secrets' : 'vars';
    assert.match(
      String(given[name]),
      new RegExp(`^\\$\\{\\{ ${store}\\.${name}\\b`),
      `${name} must come from ${store}.${name}`,
    );
  }
});

test('secrets are handed only to the steps that use them', () => {
  // The test job runs every test in the repository, so it gets no secrets and
  // no access to the environment that holds them.
  assert.equal(verify.environment, undefined, 'the test job can reach the test environment');
  assert.ok(!JSON.stringify(verify).includes('secrets.'), 'the test job is given a secret');
  assert.ok(!JSON.stringify(deploy.env).includes('secrets.'), 'job-wide settings carry a secret');

  const probe = stepRunning(deploy, 'node scripts/probe-anythingllm.mjs');
  const deployStep = stepRunning(deploy, 'pnpm deploy:ai:cloudrun');
  const probeSecrets = Object.values(probe.env ?? {}).filter((value) =>
    String(value).includes('secrets.'),
  );
  assert.equal(probeSecrets.length, 1, 'the probe needs the knowledge-base key and nothing else');
  assert.match(probeSecrets[0], /secrets\.KB_API_KEY\b/);
  for (const step of deploy.steps) {
    if (step === probe || step === deployStep) continue;
    assert.ok(!JSON.stringify(step).includes('secrets.'), `${step.name} is given a secret`);
  }
});

test('the knowledge base is proven before the services change, and the proof reaches the deploy', () => {
  const probe = stepRunning(deploy, 'node scripts/probe-anythingllm.mjs');
  const deployStep = stepRunning(deploy, 'pnpm deploy:ai:cloudrun');
  assert.ok(deploy.steps.indexOf(probe) < deploy.steps.indexOf(deployStep));
  assert.ok(probe.env?.AI_KB_EVIDENCE_FILE, 'the probe is not asked to record its proof');
  assert.equal(deployStep.env?.AI_KB_EVIDENCE_FILE, probe.env.AI_KB_EVIDENCE_FILE);
});

test('it deploys only on purpose, and one CloudBase change at a time', () => {
  assert.equal(deploy.environment, 'test');
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  // A deploy starts from a deploy tag or by hand, never from an ordinary push.
  assert.deepEqual(Object.keys(workflow.on).sort(), ['push', 'workflow_dispatch']);
  assert.deepEqual(workflow.on.push, { tags: ['ai-cloudrun-deploy-*'] });
  // Deploy Test changes the same CloudBase environment; the two must queue.
  assert.equal(workflow.concurrency.group, readWorkflow('deploy-test.yml').concurrency.group);
  assert.equal(workflow.concurrency['cancel-in-progress'], false);
});

const plan = workflow.jobs.plan;
const guard = deploy.steps.find((step) => step.id === 'storage');
const dispatch = workflow.on.workflow_dispatch.inputs;

test('Shanghai selection is manual and never bypasses the protected deploy or its tests', () => {
  assert.deepEqual(dispatch.storage.options, ['docstore-plan', 'docstore-serve', 'postgres']);
  assert.equal(dispatch.storage.type, 'choice');
  assert.equal(dispatch.storage.required, true);
  assert.equal(dispatch.storage.default, 'docstore-plan');
  assert.equal(dispatch.collection.type, 'string');
  assert.equal(plan.environment, 'test');
  assert.equal(
    plan.if,
    "${{ github.event_name == 'workflow_dispatch' && inputs.storage == 'docstore-plan' && github.ref_type == 'branch' }}",
  );
  for (const job of [verify, deploy]) {
    assert.equal(
      job.if.replace(/\s+/g, ' '),
      "${{ !startsWith(github.ref_name, 'ai-cloudrun-deploy-inspect-identity-') && (github.event_name == 'push' || (github.event_name == 'workflow_dispatch' && (inputs.storage == 'postgres' || inputs.storage == 'docstore-serve'))) }}",
    );
  }
  const publish = stepRunning(deploy, 'pnpm deploy:ai:cloudrun');
  assert.ok(
    deploy.steps.indexOf(guard) <
      deploy.steps.indexOf(stepRunning(deploy, 'node scripts/probe-anythingllm.mjs')),
  );
  assert.equal(guard.env.CHOICE, '${{ inputs.storage }}');
  assert.equal(guard.env.REQUESTED, '${{ inputs.collection }}');
  assert.equal(guard.env.AI_DOCSTORE_NAMESPACE, '${{ vars.AI_DOCSTORE_NAMESPACE }}');
  assert.equal(publish.env.AI_STORE_BACKEND, '${{ steps.storage.outputs.backend }}');
  for (const [key, source] of Object.entries({
    AI_DOCSTORE_ENV: 'vars.TCB_ENV_ID',
    AI_DOCSTORE_NAMESPACE: 'vars.AI_DOCSTORE_NAMESPACE',
    AI_CHAT_START_MODE: "'serve'",
    AI_DOCSTORE_APIKEY: 'secrets.AI_DOCSTORE_APIKEY',
  })) {
    assert.equal(
      publish.env[key],
      `\${{ steps.storage.outputs.backend == 'docstore' && ${source} || '' }}`,
    );
  }
  assert.ok(!('CLOUDBASE_APIKEY' in publish.env));
});

// Exercise the actual workflow shell before any probe or upload, without credentials.
function selectStorage(step, overrides = {}) {
  const directory = mkdtempSync(resolve(tmpdir(), 'chat-workflow-'));
  const output = resolve(directory, 'output');
  try {
    const result = spawnSync('/bin/bash', ['-euo', 'pipefail', '-c', step.run], {
      encoding: 'utf8',
      timeout: 5000,
      env: {
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        GITHUB_REF_TYPE: 'branch',
        GITHUB_OUTPUT: output,
        CHOICE: 'docstore-serve',
        REQUESTED: 'chat_fixture',
        AI_DOCSTORE_NAMESPACE: 'chat_fixture',
        TCB_ENV_ID: 'env-fixture',
        TCB_REGION: 'ap-shanghai',
        AI_ENGINE_ID: 'vibekb',
        AI_CLOUDRUN_INSPECT_ONLY: '0',
        AI_CLOUDRUN_NETWORK_ONLY: '0',
        ...overrides,
      },
    });
    if (result.error) throw result.error;
    const selected = step === guard && result.status === 0 ? readFileSync(output, 'utf8') : '';
    return { status: result.status, selected };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('the actual selection step keeps existing tags on PG and requires the exact authorized collection', () => {
  for (const legacy of [
    { CHOICE: 'postgres', REQUESTED: '' },
    { GITHUB_EVENT_NAME: 'push', GITHUB_REF_TYPE: 'tag', CHOICE: '', REQUESTED: '' },
  ]) {
    assert.notEqual(selectStorage(guard, legacy).status, 0);
    assert.equal(
      selectStorage(guard, { ...legacy, AI_DOCSTORE_NAMESPACE: '' }).selected,
      'backend=postgres\n',
    );
  }
  assert.equal(selectStorage(guard).selected, 'backend=docstore\n');
  for (const mismatch of [
    { CHOICE: 'docstore-plan' },
    { CHOICE: 'postgres' },
    { CHOICE: '' },
    { AI_CLOUDRUN_NETWORK_ONLY: '1' },
    { AI_CLOUDRUN_INSPECT_ONLY: '1' },
  ]) {
    assert.notEqual(selectStorage(guard, mismatch).status, 0);
  }
  const planGuard = plan.steps.find((step) => step.shell === 'bash');
  assert.equal(planGuard.env.REQUESTED, '${{ inputs.collection }}');
  for (const step of [planGuard, guard]) {
    assert.equal(selectStorage(step).status, 0);
    for (const mismatch of [
      { GITHUB_REF_TYPE: 'tag' },
      { TCB_REGION: 'other' },
      { TCB_ENV_ID: '' },
      { AI_ENGINE_ID: 'anythingllm' },
      { REQUESTED: '' },
      { AI_DOCSTORE_NAMESPACE: '' },
      { REQUESTED: 'different' },
      { AI_DOCSTORE_NAMESPACE: 'chat_verify_aa', REQUESTED: 'chat_verify_aa' },
      { AI_DOCSTORE_NAMESPACE: 'chat_restore_aa', REQUESTED: 'chat_restore_aa' },
      { AI_DOCSTORE_NAMESPACE: 'products', REQUESTED: 'products' },
      { AI_DOCSTORE_NAMESPACE: 'bad\nvalue', REQUESTED: 'bad\nvalue' },
    ])
      assert.notEqual(selectStorage(step, mismatch).status, 0);
  }
});

test('plan uses the real offline planner with presence flags only, no cloud access or database service', () => {
  const command = 'node scripts/deploy-ai-cloudrun.mjs --plan-only';
  const preview = stepRunning(plan, command);
  assert.equal(plan.services, undefined);
  assert.equal(plan.needs, undefined);
  for (const job of [plan, deploy]) {
    assert.equal(job.env.AI_WORKER_CONCURRENCY, '${{ vars.AI_WORKER_CONCURRENCY }}');
  }
  assert.equal(plan.env.AI_STORE_BACKEND, 'docstore');
  assert.equal(plan.env.AI_DOCSTORE_ENV, '${{ vars.TCB_ENV_ID }}');
  assert.equal(plan.env.AI_DOCSTORE_NAMESPACE, '${{ vars.AI_DOCSTORE_NAMESPACE }}');
  assert.equal(plan.env.AI_CHAT_START_MODE, 'serve');
  assert.equal(plan.env.AI_CLOUDRUN_PLAN_ONLY, '1');
  assert.ok(!JSON.stringify(plan).includes('DATABASE_URL'));
  assert.ok(!JSON.stringify(plan).includes('TENCENTCLOUD_SECRET'));
  assert.equal(plan.steps.filter((step) => step.run).length, 2);
  for (const step of plan.steps)
    if (step !== preview) assert.ok(!JSON.stringify(step).includes('secrets.'));
  const env = {};
  for (const [name, value] of Object.entries(plan.env)) {
    if (name in deploy.env) assert.equal(value, deploy.env[name]);
    assert.ok(!value.includes('secrets.'));
    env[name] = value.startsWith('${{') ? 'fixture' : value;
  }
  for (const [name, expression] of Object.entries(preview.env)) {
    assert.equal(expression, `\${{ secrets.${name} != '' && 'configured' || '' }}`);
    env[name] = 'configured';
  }
  Object.assign(env, {
    TCB_ENV_ID: 'env-fixture',
    AI_DOCSTORE_ENV: 'env-fixture',
    AI_DOCSTORE_NAMESPACE: 'chat_fixture',
    AI_WORKER_CONCURRENCY: '4',
    AI_DOCSTORE_MODEL_PROFILE: '',
    AI_VPC_ID: 'vpc-fixture',
    AI_CLOUDRUN_SUBNET_ID: 'subnet-fixture',
    AI_ENGINE_ID: 'vibekb',
    AI_ENGINE_PROVENANCE_KIND: 'git',
    AI_INQUIRY_ENABLED: '1',
    AI_INQUIRY_AUTH_MODE: 'scf-cam',
  });
  const run = (extra) =>
    spawnSync(
      process.execPath,
      [fileURLToPath(new URL('./deploy-ai-cloudrun.mjs', import.meta.url)), '--plan-only'],
      {
        env: { ...env, ...extra, PATH: '' },
        encoding: 'utf8',
        timeout: 5000,
      },
    );
  const result = run({});
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.planOnly, true);
  assert.equal(payload.services.find((s) => s.name === 'ai-worker').workerConcurrency, 4);
  assert.notEqual(run({ AI_WORKER_CONCURRENCY: '9' }).status, 0);
  const selected = {
    AI_DOCSTORE_MODEL_PROFILE: 'glm-5.3-cn-verified',
    AI_MODEL_API_KEY: '',
    AI_MODEL_THINKING_MODE: 'disabled',
  };
  const glm = run(selected);
  assert.equal(glm.status, 0, glm.stderr);
  assert.equal(JSON.parse(glm.stdout).services[1].modelEndpointApproved, true);
  assert.ok(!glm.stdout.includes('alayanew'));
  assert.notEqual(
    run({ ...selected, AI_DOCSTORE_GLM_API_KEY: '', AI_MODEL_API_KEY: env.AI_MODEL_API_KEY })
      .status,
    0,
  );
  const globalPlan = run({ AI_MODEL_BASE_URL: 'https://tokenhub-intl.tencentmaas.com/plan/v3' });
  assert.equal(globalPlan.status, 0);
  assert.equal(
    JSON.parse(globalPlan.stdout).services.find((s) => s.name === 'ai-worker')
      .modelEndpointApproved,
    false,
  );
  assert.ok(!globalPlan.stdout.includes('tokenhub-intl'));
  assert.deepEqual(
    payload.services.map((s) => s.name),
    ['ai-bff', 'ai-worker'],
  );
  for (const service of payload.services) {
    assert.equal(service.backend, 'docstore');
    assert.equal(service.collection, 'chat_fixture');
    assert.ok(!service.keys.includes('DATABASE_URL'));
  }
  assert.notEqual(run({ AI_MODEL_API_KEY: '' }).status, 0);
  assert.equal(run({ AI_DOCSTORE_APIKEY: '' }).status, 0);
});

test('a failed or undelivered document worker leaves the public entrypoint untouched', async () => {
  const script = readFileSync(new URL('./deploy-ai-cloudrun.mjs', import.meta.url), 'utf8');
  const steps = script.slice(
    script.indexOf('  const deployments = [];'),
    script.indexOf('  const bff = deployments.find'),
  );
  for (const fault of [
    'build',
    'stale',
    'partial',
    'failed-repair',
    'config',
    'startup',
    'wake-target',
    null,
  ]) {
    const defs = [
      { name: 'ai-bff', publicAccess: true, envVariables: {} },
      {
        name: 'ai-worker',
        publicAccess: false,
        envVariables: { CLOUDBASE_APIKEY: crypto.randomUUID() },
      },
    ];
    const history = [];
    const check = runInNewContext(`(async () => { ${steps} })()`, {
      defs,
      workerWakeOrigin,
      backend: 'docstore',
      usingDocuments: true,
      ctx: { envId: 'test' },
      env: {},
      commit: 'fixture',
      stagingRoot: 'fixture',
      rmSync() {},
      log() {},
      currentDeployId: async () => '018',
      stageService: ({ name }) => name,
      cloudRunDeployArgs: ({ name, envVariables }) => {
        if (name === 'ai-bff')
          assert.equal(
            envVariables.AI_WORKER_INTERNAL_ORIGIN,
            'http://pool.ai-worker.region.mkch2f03.com:8080',
          );
        return name;
      },
      cloudRunNetworkApiArgs: ({ name }) => name,
      callTool(method, name) {
        history.push(`${method}:${name}`);
        return {};
      },
      async waitForDeploys(batch) {
        if (fault === 'build') throw new Error('build');
        for (const item of batch) {
          item.detail = {
            latestDeploy: { Status: 'normal', DeployId: '019', IsReleasing: false },
            service: {
              ServerConfig: {
                EnvId: 'test',
                ServerName: item.def.name,
                Port: 8080,
                InternalAccess: 'open',
                OpenAccessTypes: item.def.publicAccess ? ['PUBLIC'] : ['VPC'],
                InternalDomain: fault === 'wake-target' ? '' : 'pool.ai-worker.region.mkch2f03.com',
              },
              OnlineVersionInfos: [
                {
                  VersionName: item.def.name + (fault === 'stale' ? '-018' : '-019'),
                  FlowRatio: fault === 'partial' ? '40' : '100',
                },
              ],
            },
          };
        }
      },
      networkBindingProblems: () => (fault === 'failed-repair' ? ['network'] : []),
      async waitForNetworkUpdates(batch) {
        if (batch.length) throw new Error('repair');
      },
      deployedConfigProblems(def) {
        history.push(`verified:${def.name}`);
        return fault === 'config' ? ['config mismatch'] : [];
      },
      printProcessLog: () => [],
      workerStartupVerdict: () => ({
        verdict: fault === 'startup' ? 'database_unavailable' : 'unknown',
      }),
    });
    if (fault) {
      if (fault === 'wake-target') await assert.rejects(check, /invalid private worker address/);
      else await assert.rejects(check);
      assert.deepEqual(
        history.filter((item) => item.startsWith('manageCloudRun:')),
        ['manageCloudRun:ai-worker'],
        fault,
      );
    } else {
      await check;
      assert.deepEqual(history, [
        'manageCloudRun:ai-worker',
        'verified:ai-worker',
        'manageCloudRun:ai-bff',
        'verified:ai-bff',
      ]);
    }
  }
});

test('a document smoke timeout never submits a second billable question', async () => {
  const source = readFileSync(new URL('./deploy-ai-cloudrun.mjs', import.meta.url), 'utf8');
  const smoke = source.slice(
    source.indexOf('async function smokeRoundTrip('),
    source.indexOf('function summarize('),
  );
  let calls = 0;
  await assert.rejects(
    runInNewContext(`${smoke}\nsmokeRoundTrip('https://example.invalid','docstore')`, {
      process: { execPath: 'node', env: {} },
      join: () => 'smoke',
      root: '.',
      SMOKE_ATTEMPTS: 3,
      log() {},
      delay: async () => {},
      execFileSync() {
        calls++;
        throw new Error('timeout');
      },
    }),
    /post-deploy question/,
  );
  assert.equal(calls, 1);
});

test('the smoke checks a live database, keeps writes on the original host and requires an answer', async () => {
  const smoke = readFileSync(new URL('./smoke-ai-bff.mjs', import.meta.url), 'utf8');
  async function run(text, database) {
    const requests = [];
    await runInNewContext(`(async () => { ${smoke} })()`, {
      process: {
        argv: ['node', 'smoke', 'https://example.invalid'],
        env: { AI_STORE_BACKEND: 'docstore' },
      },
      AbortController,
      AbortSignal,
      setTimeout,
      clearTimeout,
      TextDecoder,
      crypto: globalThis.crypto,
      console: { log() {} },
      async fetch(url, options) {
        requests.push(options.redirect);
        const service = 'channel-ai-bff';
        if (url.endsWith('/healthz')) return Response.json({ service, status: 'live' });
        if (url.endsWith('/readyz'))
          return Response.json({
            service,
            status: 'ready',
            database: { database, isolation: 'snapshot' },
          });
        if (url.endsWith('/conversations'))
          return Response.json({ conversationId: 'test', credential: 'fixture' }, { status: 201 });
        if (url.endsWith('/messages')) return new Response('', { status: 202 });
        assert.ok(url.endsWith('/events'));
        return new Response(`data: ${JSON.stringify({ type: 'final', text })}\n\n`);
      },
    });
    return requests;
  }
  await assert.rejects(run('  ', 'live'), /empty answer/);
  await assert.rejects(run('Yes', 'unavailable'), /readiness contract/);
  assert.deepEqual(await run('Yes', 'live'), Array(5).fill('error'));
});

test('publishing document storage runs the isolated storage and entrypoint tests before deployment', () => {
  const step = verify.steps.find(({ run }) =>
    run?.includes('bash scripts/chat-store-tests/run.sh'),
  );
  assert.equal(step?.if, "inputs.storage == 'docstore-serve'");
  assert.match(
    step.run,
    /--filter @vibelingan-channel\/ai-bff .*--filter @vibelingan-channel\/ai-worker build\s+bash scripts\/chat-store-tests\/run.sh/,
  );
  assert.ok(!step.env, 'the isolated tests must not inherit database credentials');
});
