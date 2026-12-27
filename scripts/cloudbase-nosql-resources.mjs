export const REQUIRED_NOSQL_RESOURCES = [
  { collectionName: 'webVitalsDaily', permission: 'ADMINONLY', indexes: [] },
  { collectionName: 'searchInsights', permission: 'ADMINONLY', indexes: [] },
  // The read-only Admin import menu is deployed even when the optional Excel
  // worker is disabled. Missing collections must not turn an empty list into 500.
  {
    collectionName: 'catalogImportJobs',
    permission: 'ADMINONLY',
    indexes: [index('catalog_import_started', [['startedAt', '-1']])],
  },
  {
    collectionName: 'catalogImportItems',
    permission: 'ADMINONLY',
    indexes: [
      index('catalog_import_job_sku', [
        ['jobId', '1'],
        ['parentSku', '1'],
      ]),
    ],
  },
  // API gallery import and detail approval both resolve source URL -> owned
  // image IDs here. Provision independently of the optional Excel worker.
  {
    collectionName: 'catalogSourceLinks',
    permission: 'ADMINONLY',
    indexes: [],
  },
  {
    collectionName: 'catalogDetailApprovals',
    permission: 'ADMINONLY',
    indexes: [],
  },
  {
    collectionName: 'catalogPreparationJobs',
    permission: 'ADMINONLY',
    indexes: [],
  },
  {
    collectionName: 'catalogImageObservations',
    permission: 'ADMINONLY',
    indexes: [
      index('catalog_preparation_image_hold', [
        ['kind', '1'],
        ['imageId', '1'],
        ['_id', '1'],
      ]),
    ],
  },
  {
    collectionName: 'catalogDetailVariants',
    permission: 'ADMINONLY',
    indexes: [
      index('approved_variant_id', [
        ['productId', '1'],
        ['catalogDetailRevision', '1'],
        ['_id', '1'],
      ]),
      index('approved_variant_page', [
        ['productId', '1'],
        ['catalogDetailRevision', '1'],
        ['catalogDetailPosition', '1'],
        ['_id', '1'],
      ]),
    ],
  },
  // Public catalog reads attach variants even when no importer has run. An
  // absent collection is a database error, not an empty variant list.
  {
    collectionName: 'productVariants',
    permission: 'ADMINONLY',
    indexes: [
      index('variant_product_id', [
        ['productId', '1'],
        ['_id', '1'],
      ]),
      index('variant_product_position', [
        ['productId', '1'],
        ['position', '1'],
      ]),
      index('variant_product_position_id', [
        ['productId', '1'],
        ['position', '1'],
        ['_id', '1'],
      ]),
    ],
  },
  {
    collectionName: 'catalogQuoteRequests',
    permission: 'ADMINONLY',
    indexes: [
      index('inquiry_attention', [
        ['attentionRank', '1'],
        ['createdAt', '-1'],
        ['_id', '1'],
      ]),
      index('inquiry_status', [
        ['status', '1'],
        ['createdAt', '-1'],
        ['_id', '1'],
      ]),
    ],
  },
  {
    collectionName: 'catalogInquiryLimits',
    permission: 'ADMINONLY',
    indexes: [],
  },
  {
    collectionName: 'passwordResets',
    permission: 'ADMINONLY',
    indexes: [
      index('password_reset_expires_at', [['expiresAt', '1']]),
      index('password_reset_token_hash', [['tokenHash', '1']], true),
    ],
  },
  {
    collectionName: 'rateLimitHits',
    permission: 'ADMINONLY',
    indexes: [
      index('rate_limit_created_at', [['createdAt', '1']]),
      index('rate_limit_scope_created_at', [
        ['scope', '1'],
        ['createdAt', '1'],
      ]),
      index('rate_limit_scope_source_created_at', [
        ['scope', '1'],
        ['sourceHash', '1'],
        ['createdAt', '1'],
      ]),
    ],
  },
  // Catalog product identity uniqueness is function-only coordination state
  // and never client-readable.
  {
    collectionName: 'catalogProductIdentities',
    permission: 'ADMINONLY',
    indexes: [],
  },
  {
    collectionName: 'catalogTaxonomies',
    permission: 'ADMINONLY',
    indexes: [],
  },
  {
    collectionName: 'catalogTaxonomyProbe',
    permission: 'ADMINONLY',
    indexes: [],
  },
  // Website 2.0 content collections. Registered for the admin, but nothing
  // created them in the deployed database, so listing them (and the image
  // reference scan behind abandonUpload, which visits every collection with
  // `imageIds`) failed with a server error (found 2026-10-09).
  { collectionName: 'successStories', permission: 'ADMINONLY', indexes: [] },
  { collectionName: 'teardownReports', permission: 'ADMINONLY', indexes: [] },
  { collectionName: 'blueOceanProducts', permission: 'ADMINONLY', indexes: [] },
  // Existing canonical catalog collection. Declared here so the pending-review
  // queue's default All/family ordering cannot depend on an operator-created
  // console index. The collection is already function-only (ADMINONLY).
  {
    collectionName: 'products',
    permission: 'ADMINONLY',
    indexes: [
      index('product_family_id', [
        ['productFamily', '1'],
        ['_id', '1'],
      ]),
      index('product_alibaba_review_queue', [
        ['alibabaReviewPending', '-1'],
        ['createdAt', '-1'],
      ]),
      index('product_family_alibaba_review_queue', [
        ['productFamily', '1'],
        ['alibabaReviewPending', '-1'],
        ['createdAt', '-1'],
      ]),
      index('product_family_public_page', [
        ['productFamily', '1'],
        ['published', '1'],
        ['archived', '1'],
        ['_id', '1'],
      ]),
    ],
  },
  // Alibaba linked catalog sync (docs/alibaba-linked-catalog-sync/, MIU 3).
  // All ADMINONLY: every read/write goes through the functions, never the
  // client SDK. Deterministic document ids (sourceKey/offerKey/connectionId)
  // provide uniqueness without extra unique indexes.
  {
    collectionName: 'alibabaConnections',
    permission: 'ADMINONLY',
    indexes: [],
  },
  {
    collectionName: 'alibabaOAuthStates',
    permission: 'ADMINONLY',
    indexes: [index('alibaba_oauth_state_expires_at', [['expiresAt', '1']])],
  },
  {
    // Durable secret-free attempt trail (7-day retention) — outlives the
    // 10-minute state TTL so a failed Connect is still diagnosable later.
    collectionName: 'alibabaOAuthAttempts',
    permission: 'ADMINONLY',
    indexes: [index('alibaba_oauth_attempt_started', [['startedAt', '-1']])],
  },
  {
    collectionName: 'alibabaSyncLeases',
    permission: 'ADMINONLY',
    indexes: [],
  },
  {
    collectionName: 'alibabaSyncCheckpoints',
    permission: 'ADMINONLY',
    indexes: [],
  },
  {
    collectionName: 'alibabaSourcePayloads',
    permission: 'ADMINONLY',
    indexes: [
      index('alibaba_payload_response_sha256', [['responseSha256', '1']]),
      index('alibaba_payload_run', [['runId', '1']]),
    ],
  },
  {
    collectionName: 'alibabaSourceProducts',
    permission: 'ADMINONLY',
    indexes: [
      index('alibaba_source_connection_active', [
        ['connectionId', '1'],
        ['active', '1'],
      ]),
      index('alibaba_source_last_seen_run', [['lastSeenRunId', '1']]),
    ],
  },
  {
    collectionName: 'alibabaProductLinks',
    permission: 'ADMINONLY',
    indexes: [index('alibaba_link_product', [['productId', '1']])],
  },
  {
    collectionName: 'alibabaSupplierOffers',
    permission: 'ADMINONLY',
    indexes: [
      index('alibaba_offer_source_key', [['sourceKey', '1']]),
      index('alibaba_offer_connection_active', [
        ['connectionId', '1'],
        ['active', '1'],
      ]),
    ],
  },
  {
    collectionName: 'alibabaSyncRuns',
    permission: 'ADMINONLY',
    indexes: [
      index('alibaba_run_connection_started', [
        ['connectionId', '1'],
        ['startedAt', '-1'],
      ]),
      index('alibaba_run_status', [['status', '1']]),
    ],
  },
  {
    collectionName: 'alibabaCategoryMappings',
    permission: 'ADMINONLY',
    indexes: [index('alibaba_category_mapping_source', [['alibabaCategoryId', '1']], true)],
  },
  // Shared category contract used by Alibaba API and workbook adapters. This
  // must be provisioned before draft materialization: an empty collection is
  // a valid "unmapped" state, while a missing collection is an infrastructure
  // error in CloudBase.
  {
    collectionName: 'sourceCategoryMappings',
    permission: 'ADMINONLY',
    indexes: [
      index(
        'source_category_mapping_identity',
        [
          ['provider', '1'],
          ['sourceTaxonomy', '1'],
          ['sourceCategoryId', '1'],
        ],
        true,
      ),
    ],
  },
  // Provider-neutral current view emitted by API and workbook adapters. Raw
  // evidence and canonical products live elsewhere; no browser writes.
  {
    collectionName: 'catalogSourceObservations',
    permission: 'ADMINONLY',
    indexes: [
      index('catalog_observation_provider_active', [
        ['provider', '1'],
        ['active', '1'],
      ]),
      index('catalog_observation_external_product', [
        ['provider', '1'],
        ['externalProductId', '1'],
      ]),
    ],
  },
  // Short-lived, server-owned proof that the complete ordered raw dataset
  // passed dry-run before any derived observation write is admitted.
  {
    collectionName: 'alibabaRawReplayManifests',
    permission: 'ADMINONLY',
    indexes: [],
  },
];

function index(IndexName, keys, MgoIsUnique = false) {
  return {
    IndexName,
    MgoKeySchema: {
      MgoIsUnique,
      MgoIndexKeys: keys.map(([Name, Direction]) => ({ Name, Direction })),
    },
  };
}

function assertSucceeded(result, label) {
  if (!result || typeof result !== 'object' || result.success === false) {
    const message = result?.message ? `: ${result.message}` : '';
    throw new Error(`${label} failed${message}`);
  }
  return result;
}

function exists(result) {
  return result?.exists === true || result?.data?.exists === true;
}

function permission(result) {
  return result?.data?.aclTag ?? result?.aclTag ?? '';
}

function indexNames(result) {
  const indexes = result?.indexes ?? result?.data?.indexes ?? [];
  return new Map(indexes.map((candidate) => [candidate?.Name, indexSignature(candidate)]));
}

function indexSignature(candidate) {
  const unique = candidate?.Unique ?? candidate?.MgoKeySchema?.MgoIsUnique ?? false;
  const keys = candidate?.Keys ?? candidate?.MgoKeySchema?.MgoIndexKeys ?? [];
  return JSON.stringify({
    unique,
    keys: keys.map(({ Name, Direction }) => ({ Name, Direction: String(Direction) })),
  });
}

export function ensureNoSqlResources(callTool, log = console.log) {
  return ensureNoSqlResourceSet(callTool, REQUIRED_NOSQL_RESOURCES, log);
}

/** Explicit resource sets allow separate preparation without changing the deploy manifest. */
export function ensureNoSqlResourceSet(callTool, resources, log = console.log) {
  for (const resource of resources) {
    const steps = collectionSteps(resource);
    let step = steps.next();
    while (!step.done) step = steps.next(callTool(...step.value));
    log(step.value);
  }
}

/**
 * Collections are independent, so a bounded number are checked at once. After a failure no
 * further collection starts; checks already running finish before the first error is thrown.
 */
export async function ensureNoSqlResourceSetConcurrently(
  callTool,
  resources,
  log = console.log,
  { concurrency = 4 } = {},
) {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 8)
    throw new Error('Invalid NoSQL resource concurrency');
  const names = resources.map((resource) => resource.collectionName);
  if (new Set(names).size !== names.length)
    throw new Error('A collection cannot be provisioned twice at once');
  let next = 0;
  let failed = false;
  let failure;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, resources.length) }, async () => {
      while (!failed && next < resources.length) {
        const steps = collectionSteps(resources[next++]);
        try {
          let step = steps.next();
          while (!step.done) step = steps.next(await callTool(...step.value));
          log(step.value);
        } catch (error) {
          if (!failed) failure = error;
          failed = true;
        }
      }
    }),
  );
  if (failed) throw failure;
}

/**
 * Yields each tool request as [selector, args] and receives its result. The first reads
 * prove an unchanged collection ready; the structure is read again only after a write.
 */
function* collectionSteps({ collectionName, indexes, permission: requiredPermission }) {
  let changed = false;
  const collection = assertSucceeded(
    yield ['cloudbase.readNoSqlDatabaseStructure', { action: 'checkCollection', collectionName }],
    `${collectionName}: check collection`,
  );

  if (!exists(collection)) {
    assertSucceeded(
      yield [
        'cloudbase.writeNoSqlDatabaseStructure',
        { action: 'createCollection', collectionName },
      ],
      `${collectionName}: create collection`,
    );
    changed = true;
  }

  const currentIndexes = assertSucceeded(
    yield ['cloudbase.readNoSqlDatabaseStructure', { action: 'listIndexes', collectionName }],
    `${collectionName}: list indexes`,
  );
  const existingIndexNames = indexNames(currentIndexes);
  const missingIndexes = [];
  for (const requiredIndex of indexes) {
    const actualSignature = existingIndexNames.get(requiredIndex.IndexName);
    if (actualSignature === undefined) {
      missingIndexes.push(requiredIndex);
      continue;
    }
    const expectedSignature = indexSignature(requiredIndex);
    if (actualSignature !== expectedSignature) {
      throw new Error(
        `${collectionName}: index ${requiredIndex.IndexName} definition drift; expected ${expectedSignature}, got ${actualSignature}. Refusing to replace an existing index automatically.`,
      );
    }
  }

  if (missingIndexes.length > 0) {
    assertSucceeded(
      yield [
        'cloudbase.writeNoSqlDatabaseStructure',
        {
          action: 'updateCollection',
          collectionName,
          updateOptions: { CreateIndexes: missingIndexes },
        },
      ],
      `${collectionName}: create indexes`,
    );
    changed = true;
  }

  const permissionRequest = [
    'cloudbase.queryPermissions',
    {
      action: 'getResourcePermission',
      resourceType: 'noSqlDatabase',
      resourceId: collectionName,
    },
  ];
  const currentPermission = assertSucceeded(
    yield permissionRequest,
    `${collectionName}: query permission`,
  );
  if (permission(currentPermission) !== requiredPermission) {
    assertSucceeded(
      yield [
        'cloudbase.managePermissions',
        {
          action: 'updateResourcePermission',
          resourceType: 'noSqlDatabase',
          resourceId: collectionName,
          permission: requiredPermission,
        },
      ],
      `${collectionName}: set ${requiredPermission} permission`,
    );
    changed = true;
  }

  if (changed) {
    const verifiedCollection = assertSucceeded(
      yield ['cloudbase.readNoSqlDatabaseStructure', { action: 'checkCollection', collectionName }],
      `${collectionName}: verify collection`,
    );
    if (!exists(verifiedCollection)) {
      throw new Error(`${collectionName}: collection is still missing after provisioning`);
    }

    const verifiedIndexes = assertSucceeded(
      yield ['cloudbase.readNoSqlDatabaseStructure', { action: 'listIndexes', collectionName }],
      `${collectionName}: verify indexes`,
    );
    const verifiedIndexNames = indexNames(verifiedIndexes);
    for (const requiredIndex of indexes) {
      if (verifiedIndexNames.get(requiredIndex.IndexName) !== indexSignature(requiredIndex)) {
        throw new Error(
          `${collectionName}: index ${requiredIndex.IndexName} still has the wrong definition after provisioning`,
        );
      }
    }

    const verifiedPermission = assertSucceeded(
      yield permissionRequest,
      `${collectionName}: verify permission`,
    );
    if (permission(verifiedPermission) !== requiredPermission) {
      throw new Error(
        `${collectionName}: expected ${requiredPermission} permission after provisioning`,
      );
    }
  }

  return `${collectionName}: ready (${indexes.length} indexes, ${requiredPermission})`;
}
