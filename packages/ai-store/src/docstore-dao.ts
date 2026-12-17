import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import type * as CloudSDK from '@cloudbase/node-sdk';
import type { DocumentBinding } from './runtime.ts';

export type Database = ReturnType<ReturnType<typeof CloudSDK.init>['database']>;
type Client = Pick<Database, 'collection'>;
type Row = {
  schema: 6;
  scope: string;
  kind: string;
  stream: string;
  position: number;
  value: string;
  updated: number;
};
export function connectCloudBase(binding: DocumentBinding): Database {
  const nodeSDK = createRequire(import.meta.url)('@cloudbase/node-sdk') as typeof CloudSDK;
  const accessKey = process.env.CLOUDBASE_APIKEY;
  if (accessKey !== undefined && (!accessKey || accessKey.trim() !== accessKey))
    throw new Error('invalid_cloudbase_credential');
  const db = nodeSDK
    .init({ env: binding.environment, timeout: 5000, ...(accessKey ? { accessKey } : {}) })
    .database();
  if ((db.config.envName ?? db.config.env) !== binding.environment)
    throw new Error('unverified_environment');
  return db;
}
export function digest(...parts: string[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
}
export function scopeKey(binding: DocumentBinding) {
  return digest('channel-chat-v6', binding.environment, binding.namespace);
}
class TransactionBudgetExceeded extends Error {
  readonly code = 'DOCSTORE_TX_BUDGET';
  constructor() {
    super('document_tx_budget_exceeded');
  }
}
function softReadFailure(e: unknown): boolean {
  return (
    e instanceof Error &&
    'code' in e &&
    ['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', 'EPIPE'].includes(String(e.code))
  );
}
// Retrying a failed standalone read is safe. A lost commit reply is ambiguous
// and must never be treated as a failed write or a reason to replay a charge.
async function readOnceMore<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (e) {
    if (!softReadFailure(e)) throw e;
    return read();
  }
}
function check(response: unknown) {
  const result = response as { code?: unknown } | null;
  if (!result || result.code)
    throw Object.assign(new Error('document_request_failed'), { code: result?.code });
}
function unpack<T>(row: Row, scope: string, kind: string, stream?: string): T {
  if (
    row.schema !== 6 ||
    row.scope !== scope ||
    row.kind !== kind ||
    typeof row.value !== 'string' ||
    (stream !== undefined && row.stream !== stream)
  ) {
    throw new Error('unexpected_document_schema_or_scope');
  }
  return JSON.parse(row.value) as T;
}
export class Documents {
  readonly scope: string;
  constructor(
    readonly binding: DocumentBinding,
    readonly db: Database,
  ) {
    this.scope = scopeKey(binding);
    const selected = db.config?.envName ?? db.config?.env;
    if (selected && selected !== binding.environment) throw new Error('environment_mismatch');
  }
  id(kind: string, key: string) {
    return digest(this.scope, kind, key);
  }
  async read<T>(kind: string, key: string, tx?: Client): Promise<T | null> {
    const read = () =>
      (tx ?? this.db).collection(this.binding.namespace).doc(this.id(kind, key)).get();
    const result = tx ? await read() : await readOnceMore(read);
    check(result);
    const data = tx ? result.data : (result.data?.[0] ?? null);
    if (!tx && !Array.isArray(result.data)) throw new Error('unexpected_document_reply');
    return data === null ? null : unpack<T>(data, this.scope, kind);
  }
  async page<T>(
    kind: string,
    stream: string,
    direction: 'asc' | 'desc',
    limit: number,
    range?: { gt: number } | { lte: number },
  ): Promise<T[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new Error('invalid_document_page');
    const predicate = range
      ? { position: 'gt' in range ? this.db.command.gt(range.gt) : this.db.command.lte(range.lte) }
      : {};
    const result = await readOnceMore(() =>
      this.db
        .collection(this.binding.namespace)
        .where({ stream, ...predicate })
        .orderBy('position', direction)
        .limit(limit)
        .get(),
    );
    check(result);
    if (!Array.isArray(result.data)) throw new Error('unexpected_query_reply');
    return result.data.map((row: Row) => unpack<T>(row, this.scope, kind, stream));
  }
  // Only the SDK may retry a conflicted transaction. No model, network side
  // effects or callbacks outside this database are allowed inside the closure.
  async atomic<T>(work: (tx: WriteSet) => Promise<T>): Promise<T> {
    const attempt = (retries: number) =>
      this.db.runTransaction(async (client: Client) => {
        const tx = new WriteSet(this, client);
        const value = await work(tx);
        await tx.flush();
        return value;
      }, retries);
    try {
      return await attempt(3);
    } catch (e) {
      // Our own timeout fires only INSIDE the closure, before any commit.
      // The SDK has already requested rollback. Allow one fresh snapshot.
      if (!(e instanceof TransactionBudgetExceeded)) throw e;
      return attempt(0);
    }
  }
}
export class WriteSet {
  readonly #staged = new Map<string, Row>();
  readonly #start = performance.now();
  constructor(
    readonly docs: Documents,
    readonly client: Client,
  ) {}
  async get<T>(kind: string, key: string): Promise<T | null> {
    const row = this.#staged.get(this.docs.id(kind, key));
    return row ? unpack<T>(row, this.docs.scope, kind) : this.docs.read<T>(kind, key, this.client);
  }
  put(kind: string, key: string, data: unknown, stream = kind, position = 0) {
    const value = JSON.stringify(data);
    if (!Number.isSafeInteger(position) || Buffer.byteLength(value) > 256 * 1024)
      throw new Error('document_bounds');
    this.#staged.set(this.docs.id(kind, key), {
      kind,
      stream,
      position,
      schema: 6,
      scope: this.docs.scope,
      value,
      updated: Date.now(),
    });
  }
  async flush() {
    // CloudBase snapshot transactions expire after ten seconds. Finish early
    // when the budget is exhausted. A failed SDK call must roll everything back.
    for (const [id, row] of this.#staged) {
      if (performance.now() - this.#start > 8000) throw new TransactionBudgetExceeded();
      const ack = await this.client.collection(this.docs.binding.namespace).doc(id).set(row);
      check(ack);
      if (ack.updated !== 1 && ack.upserted?.[0]?._id !== id)
        throw new Error('document_write_unverified');
    }
  }
}
