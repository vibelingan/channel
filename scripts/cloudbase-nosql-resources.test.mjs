import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  REQUIRED_NOSQL_RESOURCES,
  ensureNoSqlResourceSet,
  ensureNoSqlResourceSetConcurrently,
  ensureNoSqlResources,
} from './cloudbase-nosql-resources.mjs';

const deploySource = readFileSync(new URL('./deploy-cloudbase-test.mjs', import.meta.url), 'utf8');
const smokeSource = readFileSync(new URL('./smoke-cloudbase-deploy.mjs', import.meta.url), 'utf8');
const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const mcporterConfig = JSON.parse(
  readFileSync(new URL('../config/mcporter.json', import.meta.url), 'utf8'),
);
const deploymentDesign = readFileSync(
  new URL('../docs/CLOUDBASE_DEPLOYMENT_DESIGN.md', import.meta.url),
  'utf8',
);
const deploymentExecution = readFileSync(
  new URL('../docs/CLOUDBASE_DEPLOYMENT_EXECUTION.md', import.meta.url),
  'utf8',
);
const cicdDesign = readFileSync(new URL('../docs/CICD_DESIGN.md', import.meta.url), 'utf8');
const cicdProductionPlan = readFileSync(
  new URL('../docs/CICD_PRODUCTION_PLAN.md', import.meta.url),
  'utf8',
);
const phase8TestPlan = readFileSync(
  new URL('../docs/oem-phase-1-5/PHASE8_TEST_PLAN.md', import.meta.url),
  'utf8',
);
const phase8Mius = readFileSync(
  new URL('../docs/oem-phase-1-5/PHASE8_MIUS.md', import.meta.url),
  'utf8',
);
const phase8Architecture = readFileSync(
  new URL('../docs/oem-phase-1-5/PHASE8_ARCHITECTURE.md', import.meta.url),
  'utf8',
);
const oemRefreshDesign = readFileSync(
  new URL('../docs/oem-refresh/DESIGN.md', import.meta.url),
  'utf8',
);
const oemExecution = readFileSync(
  new URL('../docs/oem-phase-1-5/EXECUTION.md', import.meta.url),
  'utf8',
);

function listedIndex(index) {
  return {
    Name: index.IndexName,
    Unique: index.MgoKeySchema.MgoIsUnique,
    Keys: index.MgoKeySchema.MgoIndexKeys,
  };
}

test('visible read-only import pages have private resources even with the worker disabled', () => {
  const expected = [
    ['catalogImportJobs', [[{ Name: 'startedAt', Direction: '-1' }]]],
    [
      'catalogImportItems',
      [
        [
          { Name: 'jobId', Direction: '1' },
          { Name: 'parentSku', Direction: '1' },
        ],
      ],
    ],
  ];
  for (const [name, keys] of expected) {
    const resource = REQUIRED_NOSQL_RESOURCES.find((r) => r.collectionName === name);
    assert.ok(resource, `${name} must exist before the read-only Admin page is served`);
    assert.equal(resource.permission, 'ADMINONLY');
    assert.deepEqual(
      resource.indexes.map((i) => i.MgoKeySchema.MgoIndexKeys),
      keys,
    );
    assert.ok(resource.indexes.every((i) => !i.MgoKeySchema.MgoIsUnique));
  }
});

test('deployed authenticated smoke checks the read-only import collections', () => {
  assert.match(smokeSource, /\['catalogImportJobs', 'catalogImportItems'\]/);
  assert.match(smokeSource, /Read-only import collection.*failed its readiness check/);
});

test('source image binding is provisioned privately before gallery import or approval', () => {
  const resource = REQUIRED_NOSQL_RESOURCES.find((r) => r.collectionName === 'catalogSourceLinks');
  assert.ok(
    resource,
    'media import and approval cannot depend on the Excel worker creating this collection',
  );
  assert.equal(resource.permission, 'ADMINONLY');
  assert.deepEqual(resource.indexes, []); // deterministic media-link IDs provide the lookup
});

test('staged approvals are private and immutable snapshot paging has a declared deployment index', () => {
  const job = REQUIRED_NOSQL_RESOURCES.find((r) => r.collectionName === 'catalogDetailApprovals');
  const variants = REQUIRED_NOSQL_RESOURCES.find(
    (r) => r.collectionName === 'catalogDetailVariants',
  );
  assert.equal(job?.permission, 'ADMINONLY');
  assert.equal(variants?.permission, 'ADMINONLY');
  assert.deepEqual(
    variants?.indexes.map((index) => index.MgoKeySchema.MgoIndexKeys),
    [
      [
        { Name: 'productId', Direction: '1' },
        { Name: 'catalogDetailRevision', Direction: '1' },
        { Name: '_id', Direction: '1' },
      ],
      [
        { Name: 'productId', Direction: '1' },
        { Name: 'catalogDetailRevision', Direction: '1' },
        { Name: 'catalogDetailPosition', Direction: '1' },
        { Name: '_id', Direction: '1' },
      ],
    ],
  );
});

test('legacy product reads require the private variants collection even before an import runs', () => {
  const resource = REQUIRED_NOSQL_RESOURCES.find((r) => r.collectionName === 'productVariants');
  assert.ok(resource, 'attachVariants queries this collection for every non-empty product page');
  assert.equal(resource.permission, 'ADMINONLY');
  assert.deepEqual(
    resource.indexes.map((i) => i.MgoKeySchema.MgoIndexKeys),
    [
      [
        { Name: 'productId', Direction: '1' },
        { Name: '_id', Direction: '1' },
      ],
      [
        { Name: 'productId', Direction: '1' },
        { Name: 'position', Direction: '1' },
      ],
      [
        { Name: 'productId', Direction: '1' },
        { Name: 'position', Direction: '1' },
        { Name: '_id', Direction: '1' },
      ],
    ],
  );
});

test('stable public variant sorting adds its index without replacing the existing index', () => {
  const resource = REQUIRED_NOSQL_RESOURCES.find((r) => r.collectionName === 'productVariants');
  assert.ok(resource);
  const previous = resource.indexes.find((i) => i.IndexName === 'variant_product_position');
  assert.ok(previous);
  const added = resource.indexes.find((i) => i.IndexName === 'variant_product_position_id');
  assert.ok(added, 'the position/_id query must have its own declared index');
  assert.deepEqual(added.MgoKeySchema, {
    MgoIsUnique: false,
    MgoIndexKeys: [
      { Name: 'productId', Direction: '1' },
      { Name: 'position', Direction: '1' },
      { Name: '_id', Direction: '1' },
    ],
  });
  const writes = [];
  const indexes = [listedIndex(previous)];
  ensureNoSqlResourceSet(
    (name, input) => {
      if (input.action === 'checkCollection') return { success: true, exists: true };
      if (input.action === 'listIndexes') return { success: true, indexes };
      if (input.action === 'getResourcePermission') return { success: true, aclTag: 'ADMINONLY' };
      writes.push({ name, input });
      if (input.action === 'updateCollection')
        indexes.push(...input.updateOptions.CreateIndexes.map(listedIndex));
      return { success: true };
    },
    [resource],
    () => {},
  );
  assert.deepEqual(writes, [
    {
      name: 'cloudbase.writeNoSqlDatabaseStructure',
      input: {
        action: 'updateCollection',
        collectionName: 'productVariants',
        updateOptions: {
          CreateIndexes: [
            resource.indexes.find((i) => i.IndexName === 'variant_product_id'),
            added,
          ],
        },
      },
    },
  ]);
});

test('inquiry records and durable caps are private; queue indexes match adapter sort', () => {
  const requests = REQUIRED_NOSQL_RESOURCES.find(
    (r) => r.collectionName === 'catalogQuoteRequests',
  );
  const limits = REQUIRED_NOSQL_RESOURCES.find((r) => r.collectionName === 'catalogInquiryLimits');
  assert.equal(requests?.permission, 'ADMINONLY');
  assert.equal(limits?.permission, 'ADMINONLY');
  assert.deepEqual(
    requests?.indexes.map((i) => i.MgoKeySchema.MgoIndexKeys),
    [
      [
        { Name: 'attentionRank', Direction: '1' },
        { Name: 'createdAt', Direction: '-1' },
        { Name: '_id', Direction: '1' },
      ],
      [
        { Name: 'status', Direction: '1' },
        { Name: 'createdAt', Direction: '-1' },
        { Name: '_id', Direction: '1' },
      ],
    ],
  );
});

test('rateLimitHits declares every index used by the public endpoint limiter', () => {
  const resource = REQUIRED_NOSQL_RESOURCES.find(
    (candidate) => candidate.collectionName === 'rateLimitHits',
  );

  assert.ok(resource, 'rateLimitHits must be provisioned before public functions deploy');
  assert.equal(resource.permission, 'ADMINONLY');
  assert.deepEqual(
    resource.indexes.map((index) =>
      index.MgoKeySchema.MgoIndexKeys.map(({ Name, Direction }) => `${Name}:${Direction}`),
    ),
    [['createdAt:1'], ['scope:1', 'createdAt:1'], ['scope:1', 'sourceHash:1', 'createdAt:1']],
  );
});

test('passwordResets declares its expiry and unique token lookup indexes', () => {
  const resource = REQUIRED_NOSQL_RESOURCES.find(
    (candidate) => candidate.collectionName === 'passwordResets',
  );

  assert.ok(resource, 'passwordResets must be provisioned before public functions deploy');
  assert.equal(resource.permission, 'ADMINONLY');
  assert.deepEqual(
    resource.indexes.map((index) => ({
      name: index.IndexName,
      unique: index.MgoKeySchema.MgoIsUnique,
      keys: index.MgoKeySchema.MgoIndexKeys,
    })),
    [
      {
        name: 'password_reset_expires_at',
        unique: false,
        keys: [{ Name: 'expiresAt', Direction: '1' }],
      },
      {
        name: 'password_reset_token_hash',
        unique: true,
        keys: [{ Name: 'tokenHash', Direction: '1' }],
      },
    ],
  );
});

test('catalog identity coordination collections are function-only resources', () => {
  const resource = REQUIRED_NOSQL_RESOURCES.find(
    (candidate) => candidate.collectionName === 'catalogProductIdentities',
  );
  assert.ok(resource, 'catalogProductIdentities must be provisioned before admin deploy');
  assert.equal(resource.permission, 'ADMINONLY');
  assert.deepEqual(resource.indexes, []);
});

test('taxonomy registry and planned probe collections remain function-only resources', () => {
  for (const collectionName of ['catalogTaxonomies', 'catalogTaxonomyProbe']) {
    const resource = REQUIRED_NOSQL_RESOURCES.find(
      (candidate) => candidate.collectionName === collectionName,
    );
    assert.ok(resource, `${collectionName} must be provisioned before catalog deploy`);
    assert.equal(resource.permission, 'ADMINONLY');
    assert.deepEqual(resource.indexes, []);
  }
});

test('products declares review queues and the public family pagination index', () => {
  const resource = REQUIRED_NOSQL_RESOURCES.find(
    (candidate) => candidate.collectionName === 'products',
  );
  assert.ok(resource);
  assert.equal(resource.permission, 'ADMINONLY');
  assert.equal(resource.indexes.length, 4);
  assert.deepEqual(
    resource.indexes.map((candidate) => candidate.IndexName),
    [
      'product_family_id',
      'product_alibaba_review_queue',
      'product_family_alibaba_review_queue',
      'product_family_public_page',
    ],
  );
  assert.ok(resource.indexes.every((candidate) => candidate.MgoKeySchema.MgoIsUnique === false));
  assert.deepEqual(
    resource.indexes.map((candidate) =>
      candidate.MgoKeySchema.MgoIndexKeys.map(({ Name, Direction }) => `${Name}:${Direction}`),
    ),
    [
      ['productFamily:1', '_id:1'],
      ['alibabaReviewPending:-1', 'createdAt:-1'],
      ['productFamily:1', 'alibabaReviewPending:-1', 'createdAt:-1'],
      ['productFamily:1', 'published:1', 'archived:1', '_id:1'],
    ],
  );
});

test('raw replay manifests are provisioned as function-only coordination state', () => {
  const resource = REQUIRED_NOSQL_RESOURCES.find(
    (candidate) => candidate.collectionName === 'alibabaRawReplayManifests',
  );
  assert.ok(resource, 'the manifest collection must exist before the Alibaba function deploys');
  assert.equal(resource.permission, 'ADMINONLY');
  assert.deepEqual(resource.indexes, []);
});

test('provider-neutral category mappings are provisioned before catalog adapters run', () => {
  const resource = REQUIRED_NOSQL_RESOURCES.find(
    (candidate) => candidate.collectionName === 'sourceCategoryMappings',
  );
  assert.ok(resource, 'sourceCategoryMappings must exist before Alibaba draft materialization');
  assert.equal(resource.permission, 'ADMINONLY');
  assert.deepEqual(resource.indexes[0]?.MgoKeySchema, {
    MgoIsUnique: true,
    MgoIndexKeys: [
      { Name: 'provider', Direction: '1' },
      { Name: 'sourceTaxonomy', Direction: '1' },
      { Name: 'sourceCategoryId', Direction: '1' },
    ],
  });
});

test('ensureNoSqlResources creates missing resources and verifies the resulting structure', () => {
  const collections = new Set();
  const indexesByCollection = new Map();
  const permissions = new Map();
  const calls = [];

  const callTool = (selector, args) => {
    calls.push({ selector, args });

    if (selector === 'cloudbase.readNoSqlDatabaseStructure') {
      if (args.action === 'checkCollection') {
        return { success: true, exists: collections.has(args.collectionName) };
      }
      if (args.action === 'listIndexes') {
        return {
          success: true,
          indexes: [...(indexesByCollection.get(args.collectionName)?.values() ?? [])].map(
            listedIndex,
          ),
        };
      }
    }

    if (selector === 'cloudbase.writeNoSqlDatabaseStructure') {
      if (args.action === 'createCollection') {
        collections.add(args.collectionName);
        indexesByCollection.set(args.collectionName, new Map());
        return { success: true };
      }
      if (args.action === 'updateCollection') {
        const existingIndexes = indexesByCollection.get(args.collectionName);
        for (const index of args.updateOptions.CreateIndexes) {
          existingIndexes.set(index.IndexName, index);
        }
        return { success: true };
      }
    }

    if (selector === 'cloudbase.queryPermissions') {
      return { success: true, data: { aclTag: permissions.get(args.resourceId) ?? 'PRIVATE' } };
    }

    if (selector === 'cloudbase.managePermissions') {
      permissions.set(args.resourceId, args.permission);
      return { success: true };
    }

    throw new Error(`Unexpected tool call: ${selector} ${JSON.stringify(args)}`);
  };

  const messages = [];
  ensureNoSqlResources(callTool, (message) => messages.push(message));

  assert.equal(REQUIRED_NOSQL_RESOURCES.length, 35);
  assert.equal(
    REQUIRED_NOSQL_RESOURCES.find((r) => r.collectionName === 'webVitalsDaily')?.permission,
    'ADMINONLY',
  );
  assert.equal(
    REQUIRED_NOSQL_RESOURCES.find((r) => r.collectionName === 'searchInsights')?.permission,
    'ADMINONLY',
  );
  assert.equal(collections.size, REQUIRED_NOSQL_RESOURCES.length);
  assert.equal(
    [...indexesByCollection.values()].reduce((total, indexes) => total + indexes.size, 0),
    REQUIRED_NOSQL_RESOURCES.reduce((total, resource) => total + resource.indexes.length, 0),
  );
  assert.equal(permissions.size, REQUIRED_NOSQL_RESOURCES.length);
  assert.ok([...permissions.values()].every((value) => value === 'ADMINONLY'));
  assert.equal(
    calls.filter(
      ({ selector, args }) =>
        selector === 'cloudbase.writeNoSqlDatabaseStructure' && args.action === 'createCollection',
    ).length,
    REQUIRED_NOSQL_RESOURCES.length,
  );
  // updateCollection is only issued for collections that declare indexes.
  assert.equal(
    calls.filter(
      ({ selector, args }) =>
        selector === 'cloudbase.writeNoSqlDatabaseStructure' && args.action === 'updateCollection',
    ).length,
    REQUIRED_NOSQL_RESOURCES.filter((resource) => resource.indexes.length > 0).length,
  );
  assert.equal(
    calls.filter(({ selector }) => selector === 'cloudbase.managePermissions').length,
    REQUIRED_NOSQL_RESOURCES.length,
  );
  // Every provisioned collection is read again after its writes.
  for (const action of ['checkCollection', 'listIndexes'])
    assert.equal(
      calls.filter(({ args }) => args.action === action).length,
      REQUIRED_NOSQL_RESOURCES.length * 2,
    );
  assert.equal(
    calls.filter(({ selector }) => selector === 'cloudbase.queryPermissions').length,
    REQUIRED_NOSQL_RESOURCES.length * 2,
  );
  assert.ok(messages.some((message) => message.includes('rateLimitHits: ready')));
  assert.ok(messages.some((message) => message.includes('passwordResets: ready')));
  assert.ok(messages.some((message) => message.includes('alibabaSupplierOffers: ready')));
  assert.ok(messages.some((message) => message.includes('alibabaRawReplayManifests: ready')));
  assert.ok(messages.some((message) => message.includes('catalogTaxonomies: ready')));
  assert.ok(messages.some((message) => message.includes('catalogTaxonomyProbe: ready')));
});

test('ensureNoSqlResources is idempotent when the collection and indexes exist', () => {
  const calls = [];
  const callTool = (selector, args) => {
    calls.push({ selector, args });
    if (selector === 'cloudbase.readNoSqlDatabaseStructure') {
      if (args.action === 'checkCollection') return { success: true, exists: true };
      if (args.action === 'listIndexes') {
        const resource = REQUIRED_NOSQL_RESOURCES.find(
          (candidate) => candidate.collectionName === args.collectionName,
        );
        return {
          success: true,
          indexes: resource.indexes.map(listedIndex),
        };
      }
    }
    if (selector === 'cloudbase.queryPermissions') {
      return { success: true, data: { aclTag: 'ADMINONLY' } };
    }
    throw new Error(`Unexpected write call: ${selector} ${JSON.stringify(args)}`);
  };

  ensureNoSqlResources(callTool, () => {});

  assert.equal(
    calls.some(({ selector }) => selector === 'cloudbase.writeNoSqlDatabaseStructure'),
    false,
  );
  // With no write, the first collection, index and permission reads are the proof.
  assert.equal(calls.length, REQUIRED_NOSQL_RESOURCES.length * 3);
  assert.equal(
    calls.some(({ args }) => args.action === 'checkIndex'),
    false,
    'CloudBase checkIndex returns false negatives for indexes listed by listIndexes',
  );
});

test('ensureNoSqlResources fails safely on a same-name index with the wrong definition', () => {
  const indexesByCollection = new Map(
    REQUIRED_NOSQL_RESOURCES.map((resource) => [
      resource.collectionName,
      new Map(resource.indexes.map((index) => [index.IndexName, index])),
    ]),
  );
  indexesByCollection.get('rateLimitHits').set('rate_limit_scope_created_at', {
    IndexName: 'rate_limit_scope_created_at',
    MgoKeySchema: {
      MgoIsUnique: false,
      MgoIndexKeys: [
        { Name: 'createdAt', Direction: '1' },
        { Name: 'scope', Direction: '1' },
      ],
    },
  });
  const writes = [];

  const callTool = (selector, args) => {
    if (selector === 'cloudbase.readNoSqlDatabaseStructure') {
      if (args.action === 'checkCollection') return { success: true, exists: true };
      if (args.action === 'listIndexes') {
        return {
          success: true,
          indexes: [...indexesByCollection.get(args.collectionName).values()].map(listedIndex),
        };
      }
    }
    if (selector === 'cloudbase.writeNoSqlDatabaseStructure') {
      writes.push(args);
      return { success: true };
    }
    if (selector === 'cloudbase.queryPermissions') {
      return { success: true, data: { aclTag: 'ADMINONLY' } };
    }
    throw new Error(`Unexpected tool call: ${selector} ${JSON.stringify(args)}`);
  };

  assert.throws(
    () => ensureNoSqlResources(callTool, () => {}),
    /rateLimitHits: index rate_limit_scope_created_at definition drift.*Refusing to replace an existing index automatically/,
  );
  assert.deepEqual(writes, []);
});

function readyTool(resources, { delayMs = 5, fail } = {}) {
  const state = { inFlight: 0, peak: 0, calls: [] };
  state.call = async (selector, args) => {
    state.calls.push({ selector, args });
    state.inFlight++;
    state.peak = Math.max(state.peak, state.inFlight);
    try {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (fail?.(selector, args)) return { success: false, message: 'provider rejected' };
      if (args.action === 'checkCollection') return { success: true, exists: true };
      if (args.action === 'listIndexes')
        return {
          success: true,
          indexes: resources
            .find((r) => r.collectionName === args.collectionName)
            .indexes.map(listedIndex),
        };
      if (selector === 'cloudbase.queryPermissions')
        return { success: true, data: { aclTag: 'ADMINONLY' } };
      throw new Error(`Unexpected write call: ${selector} ${JSON.stringify(args)}`);
    } finally {
      state.inFlight--;
    }
  };
  return state;
}

test('concurrent provisioning checks every collection with the same reads, never above its bound', async () => {
  const tool = readyTool(REQUIRED_NOSQL_RESOURCES);
  const messages = [];
  await ensureNoSqlResourceSetConcurrently(tool.call, REQUIRED_NOSQL_RESOURCES, (message) =>
    messages.push(message),
  );
  assert.equal(tool.peak, 4);
  assert.deepEqual(
    messages.sort(),
    REQUIRED_NOSQL_RESOURCES.map(
      (r) => `${r.collectionName}: ready (${r.indexes.length} indexes, ${r.permission})`,
    ).sort(),
  );
  const sequential = [];
  ensureNoSqlResourceSet(
    (selector, args) => {
      sequential.push({ selector, args });
      return args.action === 'checkCollection'
        ? { success: true, exists: true }
        : args.action === 'listIndexes'
          ? {
              success: true,
              indexes: REQUIRED_NOSQL_RESOURCES.find(
                (r) => r.collectionName === args.collectionName,
              ).indexes.map(listedIndex),
            }
          : { success: true, data: { aclTag: 'ADMINONLY' } };
    },
    REQUIRED_NOSQL_RESOURCES,
    () => {},
  );
  const key = ({ selector, args }) => `${selector} ${JSON.stringify(args)}`;
  assert.deepEqual(tool.calls.map(key).sort(), sequential.map(key).sort());
});

test('a failed concurrent check starts no further collection and still reports the first error', async () => {
  const failing = REQUIRED_NOSQL_RESOURCES[5].collectionName;
  const tool = readyTool(REQUIRED_NOSQL_RESOURCES, {
    fail: (selector, args) =>
      selector === 'cloudbase.queryPermissions' && args.resourceId === failing,
  });
  await assert.rejects(
    ensureNoSqlResourceSetConcurrently(tool.call, REQUIRED_NOSQL_RESOURCES, () => {}),
    new RegExp(`${failing}: query permission failed: provider rejected`),
  );
  assert.equal(tool.inFlight, 0, 'checks already running finish before the error is thrown');
  const started = new Set(tool.calls.map(({ args }) => args.collectionName ?? args.resourceId));
  assert.ok(started.size < REQUIRED_NOSQL_RESOURCES.length);
});

test('concurrent provisioning refuses a duplicated collection or an unbounded concurrency', async () => {
  const tool = readyTool(REQUIRED_NOSQL_RESOURCES);
  const [first] = REQUIRED_NOSQL_RESOURCES;
  await assert.rejects(ensureNoSqlResourceSetConcurrently(tool.call, [first, first], () => {}));
  for (const concurrency of [0, 9, 1.5, '4'])
    await assert.rejects(
      ensureNoSqlResourceSetConcurrently(tool.call, [first], () => {}, { concurrency }),
    );
  assert.equal(tool.calls.length, 0);
});

test('deploy provisions NoSQL resources before functions and smoke crosses the limiter', () => {
  const provisionAt = deploySource.indexOf(
    'await ensureNoSqlResourceSetConcurrently(callToolAsync, [\n  ...REQUIRED_NOSQL_RESOURCES,\n  ...ARTICLE_NOSQL_RESOURCES,\n]);',
  );
  const setEnvAt = deploySource.indexOf(
    "callTool('cloudbase.auth', { action: 'set_env', envId });",
  );
  const functionDeployAt = deploySource.indexOf('for (const def of functionDefs)');
  assert.ok(provisionAt >= 0, 'deploy must provision required and article NoSQL resources');
  assert.ok(setEnvAt >= 0 && setEnvAt < provisionAt, 'set_env must finish before checks start');
  assert.ok(provisionAt < functionDeployAt, 'NoSQL resources must exist before function deploy');

  assert.match(smokeSource, /drawingFileId: '__deployment_smoke_partial_upload__'/);
  assert.match(smokeSource, /assertApiError\([^)]*'VALIDATION_ERROR'/s);
  assert.match(smokeSource, /token: '__deployment_smoke_invalid_reset_token__'/);
  assert.match(smokeSource, /assertApiError\([^)]*'BAD_REQUEST'/s);
  assert.match(smokeSource, /expectHttp\('GET', `\$\{siteUrl\}\/headphones`, 200\)/);
  assert.doesNotMatch(smokeSource, /assert\.ok\(true, '\/headphones restored'\)/);
  assert.equal(
    mcporterConfig.mcpServers.cloudbase.args[0],
    '@cloudbase/cloudbase-mcp@2.24.1',
    'deploy-time MCP contracts must be pinned to the reviewed version',
  );
  assert.equal(
    packageJson.scripts['test:deploy-smoke'],
    'node --experimental-strip-types --test scripts/*.test.mjs',
    'the root deploy-smoke test command must include every script contract test, ' +
      'and load the TypeScript policy module the eval tests import on Node 22',
  );
});

test('deployment docs match restored routes and post-baseline resource contracts', () => {
  assert.match(deploymentExecution, /`\/headphones` renders and `\/overstock` returns `404`/);
  assert.doesNotMatch(
    deploymentExecution,
    /Retired storefront routes `\/headphones` and `\/overstock` are pruned/,
  );
  assert.doesNotMatch(deploymentExecution, /`\/headphones` and `\/overstock` return `404`/);
  assert.doesNotMatch(deploymentExecution, /Confirm `\/headphones` and `\/overstock` return `404`/);
  assert.match(cicdDesign, /Active site pages[^\n]*`\/headphones`[^\n]*return `200`/);
  assert.match(cicdDesign, /Retired storefront route `\/overstock` returns `404`/);
  assert.doesNotMatch(cicdDesign, /Retired storefront routes `\/headphones` and `\/overstock`/);
  assert.match(deploymentDesign, /PD-1 \(superseded 2026-07-27\)/);
  assert.match(cicdProductionPlan, /PD-1 \(superseded 2026-07-27\)/);
  assert.match(cicdProductionPlan, /`\/headphones` → `200`; `\/overstock` → `404`/);
  assert.doesNotMatch(deploySource, /retired \/headphones and \/overstock storefronts/);
  assert.match(phase8TestPlan, /Status: completed; route contract superseded 2026-07-27/);
  assert.match(phase8TestPlan, /`\/headphones` returns HTTP 200; `\/overstock` remains HTTP 404/);
  assert.doesNotMatch(phase8TestPlan, /Both hidden paths remain HTTP 404/);
  assert.match(phase8Mius, /Status: completed and delivered; route contract superseded 2026-07-27/);
  assert.match(phase8Architecture, /Route contract superseded 2026-07-27/);
  assert.match(oemRefreshDesign, /Route contract superseded 2026-07-27/);
  assert.match(oemExecution, /Route contract superseded 2026-07-27/);

  for (const contract of [
    '`passwordResets`',
    '`rateLimitHits`',
    '`passwordResets.expiresAt`',
    '`passwordResets.tokenHash` (unique)',
    '`rateLimitHits.createdAt`',
    '`rateLimitHits.scope + rateLimitHits.createdAt`',
    '`rateLimitHits.scope + rateLimitHits.sourceHash + rateLimitHits.createdAt`',
    '`ADMINONLY`',
    '`scripts/cloudbase-nosql-resources.mjs`',
  ]) {
    assert.ok(deploymentDesign.includes(contract), `deployment design keeps ${contract}`);
  }
});

test('every registered collection exists in the deployed database', async () => {
  // Created before this deploy step existed (verified in production
  // 2026-10-09); every newer collection must be provisioned here, or listing it
  // and scanning it for image references fails with a server error.
  const createdBeforeProvisioning = new Set([
    'users',
    'oemProjects',
    'overstock',
    'images',
    'files',
  ]);
  const { COLLECTIONS } = await import('../packages/shared/src/collections.ts');
  const provisioned = new Set(REQUIRED_NOSQL_RESOURCES.map((r) => r.collectionName));
  const missing = COLLECTIONS.map((definition) => definition.name).filter(
    (name) => !provisioned.has(name) && !createdBeforeProvisioning.has(name),
  );
  assert.deepEqual(missing, []);
});

test('durable preparation jobs are provisioned privately before any worker can write', () => {
  const resource = REQUIRED_NOSQL_RESOURCES.find(
    (entry) => entry.collectionName === 'catalogPreparationJobs',
  );
  assert.ok(resource, 'a CloudBase document write cannot create its missing collection');
  assert.equal(resource.permission, 'ADMINONLY');
  assert.deepEqual(resource.indexes, []);
  const source = readFileSync(
    new URL('../packages/db/src/catalog-preparation-jobs.ts', import.meta.url),
    'utf8',
  );
  assert.match(source, /CATALOG_PREPARATION_JOBS = 'catalogPreparationJobs'/);
  // Background workers remain disabled until explicitly configured; provisioning is independent.
  assert.match(
    deploySource,
    /ensureNoSqlResourceSetConcurrently\(callToolAsync, \[\s*\.\.\.REQUIRED_NOSQL_RESOURCES,/,
  );
});

test('image observations are private coordination state provisioned with the preparation jobs', () => {
  const resource = REQUIRED_NOSQL_RESOURCES.find(
    (entry) => entry.collectionName === 'catalogImageObservations',
  );
  assert.ok(resource);
  assert.equal(resource.permission, 'ADMINONLY');
  assert.equal(resource.indexes.length, 1);
  assert.equal(resource.indexes[0].IndexName, 'catalog_preparation_image_hold');
  assert.deepEqual(resource.indexes[0].MgoKeySchema.MgoIndexKeys, [
    { Name: 'kind', Direction: '1' },
    { Name: 'imageId', Direction: '1' },
    { Name: '_id', Direction: '1' },
  ]);
  assert.equal(resource.indexes[0].MgoKeySchema.MgoIsUnique, false);
});
