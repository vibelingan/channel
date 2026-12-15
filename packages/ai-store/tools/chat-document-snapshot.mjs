// Offline maintenance API. No credential discovery or default targets.
// Run under tsx, with explicitly initialized Node SDK clients and an independent 32-byte key.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { digest, scopeKey } from '../src/docstore-dao.ts';
const magic = Buffer.from('CHDOC6-v1\n');
const fields = ['_id', 'kind', 'position', 'schema', 'scope', 'stream', 'updated', 'value'];
const kinds = new Set([
  'binding',
  'credential',
  'budget',
  'control',
  'turn',
  'run',
  'job',
  'events',
  'audit',
  'handle',
]);
const maxRows = 50000;
const maxBytes = 64 * 1024 * 1024;
const pageSize = 50;
const chunk = 8;
const hash = (data) => createHash('sha256').update(data).digest('hex');
const check = (ok, reason) => {
  if (!ok) throw Error(reason);
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const byID = (a, b) => (a._id === b._id ? 0 : a._id < b._id ? -1 : 1);
const id = (binding, kind, key) => digest(scopeKey(binding), kind, key);
function location(binding) {
  const { environment, namespace } = binding ?? {};
  check(
    typeof environment === 'string' &&
      /^[a-z0-9][a-z0-9-]{1,63}$/.test(environment) &&
      typeof namespace === 'string' &&
      /^[a-z][a-z0-9_]{1,31}$/.test(namespace),
    'invalid_binding',
  );
  return { environment, namespace };
}
function client(db, b) {
  check(
    db?.config && (db.config.envName ?? db.config.env) === b.environment,
    'unverified_environment',
  );
  return db.collection(b.namespace);
}
function normalize(row, b) {
  check(
    row && typeof row === 'object' && same(Object.keys(row).sort(), fields),
    'unsupported_document',
  );
  check(
    typeof row._id === 'string' &&
      /^[a-f0-9]{32}$/.test(row._id) &&
      row.scope === scopeKey(b) &&
      row.schema === 6 &&
      kinds.has(row.kind),
    'bad_document_identity',
  );
  check(
    Number.isSafeInteger(row.updated) &&
      Number.isSafeInteger(row.position) &&
      typeof row.stream === 'string' &&
      row.stream.length <= 256 &&
      typeof row.value === 'string' &&
      Buffer.byteLength(row.value) <= 256 * 1024,
    'bad_document_fields',
  );
  try {
    JSON.parse(row.value);
  } catch {
    throw Error('bad_document_value');
  }
  return Object.fromEntries(fields.map((k) => [k, row[k]]));
}
async function scan(db, b) {
  const c = client(db, b);
  const rows = [];
  let last;
  let bytes = 0;
  for (;;) {
    const q = last ? c.where({ _id: db.command.gt(last) }) : c;
    const res = await q.orderBy('_id', 'asc').limit(pageSize).get();
    check(
      res && !res.code && Array.isArray(res.data) && res.data.length <= pageSize,
      'scan_failed',
    );
    if (!res.data.length) return rows;
    for (const raw of res.data) {
      const row = normalize(raw, b);
      check(last === undefined || row._id > last, 'scan_out_of_order');
      bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
      check(rows.length < maxRows && bytes <= maxBytes, 'snapshot_limit');
      rows.push(row);
      last = row._id;
    }
  }
}
function validate(rows, b) {
  const marker = rows.filter((r) => r.kind === 'binding');
  check(
    marker.length === 1 &&
      marker[0]._id === id(b, 'binding', 'v6') &&
      marker[0].stream === 'binding' &&
      marker[0].position === 1,
    'missing_binding',
  );
  const m = JSON.parse(marker[0].value);
  check(
    m?.schema === 6 &&
      m.environment === b.environment &&
      m.namespace === b.namespace &&
      typeof m.nonce === 'string' &&
      m.nonce.length > 0,
    'binding_mismatch',
  );
  // A running worker may still own a valid external action. Drain it before transferring.
  for (const row of rows)
    if (row.kind === 'job') check(JSON.parse(row.value)?.status !== 'processing', 'in_flight_job');
}
const encode = (rows) => rows.map((r) => `${JSON.stringify(r)}\n`).join('');
function seal(body, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(magic);
  const enc = Buffer.concat([cipher.update(body), cipher.final()]);
  return Buffer.concat([magic, iv, cipher.getAuthTag(), enc]);
}
function open(snapshot, key, b) {
  const t = magic.length;
  check(
    Buffer.isBuffer(snapshot) &&
      snapshot.length > t + 28 &&
      snapshot.length <= maxBytes + 4096 &&
      snapshot.subarray(0, t).equals(magic),
    'invalid_archive',
  );
  let text;
  try {
    const cipher = createDecipheriv('aes-256-gcm', key, snapshot.subarray(t, t + 12));
    cipher.setAAD(magic);
    cipher.setAuthTag(snapshot.subarray(t + 12, t + 28));
    text = Buffer.concat([cipher.update(snapshot.subarray(t + 28)), cipher.final()]).toString(
      'utf8',
    );
  } catch {
    throw Error('archive_authentication_failed');
  }
  const p = text.indexOf('\n');
  const header = JSON.parse(text.slice(0, p));
  const wire = text.slice(p + 1);
  check(
    header.version === 1 &&
      header.schema === 6 &&
      same(header.source, b) &&
      header.sha256 === hash(wire) &&
      wire.endsWith('\n'),
    'archive_metadata',
  );
  const rows = wire
    .slice(0, -1)
    .split('\n')
    .map((s) => normalize(JSON.parse(s), b));
  check(
    rows.length <= maxRows &&
      rows.length === header.count &&
      rows.every((r, i) => i === 0 || r._id > rows[i - 1]._id),
    'archive_rows',
  );
  validate(rows, b);
  return rows;
}
export async function exportSnapshot({ db, binding, key, offline }) {
  check(
    offline === true && Buffer.isBuffer(key) && key.length === 32,
    'offline_and_32byte_key_required',
  );
  const b = location(binding);
  const rows = await scan(db, b);
  validate(rows, b);
  const wire = encode(rows);
  const sha256 = hash(wire);
  check(hash(encode(await scan(db, b))) === sha256, 'source_changed');
  const header = { version: 1, schema: 6, source: b, count: rows.length, sha256 };
  return { snapshot: seal(`${JSON.stringify(header)}\n${wire}`, key), count: rows.length, sha256 };
}
// Credential, budget and audit lookup keys are opaque. A changed binding requires
// explicit invalidation of the first two; audits use their old opaque ID as a stable new key.
function materialize(rows, src, dest, policy) {
  const stats = { invalidatedCredentials: 0, resetBudgets: 0 };
  if (same(src, dest)) return { target: rows, stats };
  check(
    policy === 'invalidate-visitor-credentials-and-reset-rate-limits',
    'rebind_requires_explicit_policy',
  );
  const out = [];
  const turns = new Map();
  const rowsByTurn = new Map();
  for (const row of rows)
    if (row.kind === 'turn') {
      const t = JSON.parse(row.value);
      if (t.runId) {
        turns.set(t.runId, t);
        rowsByTurn.set(digest(t.conversationId, t.operationKey), t);
      }
    }
  for (const row of rows) {
    const r = { ...row, scope: scopeKey(dest) };
    const v = JSON.parse(row.value);
    let key;
    switch (row.kind) {
      case 'credential':
        stats.invalidatedCredentials++;
        continue;
      case 'budget':
        stats.resetBudgets++;
        continue;
      case 'audit':
        key = row._id;
        break;
      case 'binding':
        key = 'v6';
        r.value = JSON.stringify({ ...dest, schema: 6, nonce: digest(v.nonce, r.scope) });
        break;
      case 'job':
      case 'control':
        key = v.id;
        break;
      case 'turn':
        key = digest(v.conversationId, v.operationKey);
        break;
      case 'events':
        key = digest(v.at(-1).conversationId, String(row.position));
        break;
      case 'run': {
        key = rowsByTurn.get(v)?.runId;
        break;
      }
      case 'handle':
        key = turns.get(v)?.engineRunId;
        break;
      default:
        throw Error('unknown_kind');
    }
    check(typeof key === 'string' && key.length > 0, 'bad_lookup_key');
    if (row.kind !== 'audit') check(id(src, row.kind, key) === row._id, 'bad_source_key');
    r._id = id(dest, row.kind, key);
    out.push(r);
  }
  out.sort(byID);
  check(new Set(out.map((r) => r._id)).size === out.length, 'duplicate_target_id');
  validate(out, dest);
  return { target: out, stats };
}
async function commit(db, b, rows, prior = null) {
  await db.runTransaction(async (tx) => {
    const begin = performance.now();
    const c = tx.collection(b.namespace);
    for (const r of rows) {
      const res = await c.doc(r._id).get();
      check(
        res &&
          !res.code &&
          (prior === null ? res.data === null : same(normalize(res.data, b), prior)),
        'destination_conflict',
      );
    }
    for (const r of rows) {
      check(performance.now() - begin < 8000, 'restore_budget');
      const { _id, ...fields } = r;
      const ack = await c.doc(_id).set(fields);
      check(
        ack && !ack.code && (prior === null ? ack.upserted?.[0]?._id === _id : ack.updated === 1),
        'restore_write_unverified',
      );
    }
    check(performance.now() - begin < 8000, 'restore_budget');
  }, 0);
}
export async function restoreSnapshot({
  db,
  binding,
  source,
  snapshot,
  key,
  offline,
  rebind,
  resume = false,
}) {
  check(
    offline === true && Buffer.isBuffer(key) && key.length === 32,
    'offline_and_32byte_key_required',
  );
  const src = location(source);
  const b = location(binding);
  const rows = open(snapshot, key, src);
  const { target, stats } = materialize(rows, src, b, rebind);
  const expected = hash(encode(target));
  const marker = target.find((r) => r.kind === 'binding');
  // In an interrupted restore, normal verifyBinding() must refuse this collection.
  const lock = { ...marker, value: JSON.stringify({ restoring: expected }) };
  const current = await scan(db, b);
  if (hash(encode(current)) === expected)
    return {
      ...stats,
      count: target.length,
      written: 0,
      sha256: expected,
      state: 'already_verified',
    };
  const staged = target.map((r) => (r === marker ? lock : r));
  const byId = new Map(staged.map((r) => [r._id, r]));
  if (current.length) {
    check(
      resume === true &&
        current.some((r) => same(r, lock)) &&
        current.every((r) => same(r, byId.get(r._id))),
      'destination_not_empty',
    );
  } else await commit(db, b, [lock]);
  const seen = new Set(current.map((r) => r._id));
  const remaining = target.filter((r) => r !== marker && !seen.has(r._id));
  for (let n = 0; n < remaining.length; n += chunk)
    await commit(db, b, remaining.slice(n, n + chunk));
  check(hash(encode(await scan(db, b))) === hash(encode(staged)), 'staging_mismatch');
  await commit(db, b, [marker], lock);
  check(hash(encode(await scan(db, b))) === expected, 'readback_mismatch');
  return {
    ...stats,
    count: target.length,
    written: target.length - current.length,
    sha256: expected,
    state: 'verified',
  };
}
