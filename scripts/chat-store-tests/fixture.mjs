import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
// Real installed CloudBase Node database SDK for get/set, serialisation, callbacks and retries.
// Only the network transport is replaced: versioned SQLite documents approximate a consistent
// snapshot and atomic commit with conflict detection on the written set, not on reads.
import { DatabaseSync } from 'node:sqlite';
const require = createRequire(import.meta.url);
const sdkRoot = `${process.env.CHANNEL_ROOT}/node_modules/.pnpm/@cloudbase+database@1.4.3/node_modules/@cloudbase/database`;
const { Db } = require(`${sdkRoot}/dist/commonjs/index.js`);
export const sdk = require(`${sdkRoot}/package.json`).version;
Db.reqClass = class LocalRequest {
  constructor(config) {
    this.target = config.offline;
  }
  async send(name, p) {
    return this.target.execute(name, p);
  }
};
const decode = (s) =>
  JSON.parse(s, (_key, item) =>
    item &&
    typeof item === 'object' &&
    ('$numberInt' in item || '$numberLong' in item || '$numberDouble' in item)
      ? Number(item.$numberInt ?? item.$numberLong ?? item.$numberDouble)
      : item,
  );
export class Snapshot {
  #db = new DatabaseSync(':memory:');
  #client = new Db({ offline: this });
  #rev = 0;
  #pending = new Map();
  stats = { calls: 0, attempts: 0, conflicts: 0, retries: 0, maxOps: 0, docReads: 0, docWrites: 0 };
  constructor() {
    this.#db.exec(
      'CREATE TABLE versions(k TEXT, rev INTEGER, row TEXT NOT NULL, PRIMARY KEY(k,rev))',
    );
    this.at = this.#db.prepare(
      'SELECT row FROM versions WHERE k=? AND rev<=? ORDER BY rev DESC LIMIT 1',
    );
    this.changed = this.#db.prepare('SELECT 1 FROM versions WHERE k=? AND rev>? LIMIT 1');
    this.put = this.#db.prepare('INSERT INTO versions (k,rev,row) VALUES (?,?,?)');
  }
  get(collection, id) {
    return JSON.parse(this.at.get(`${collection}/${id}`, this.#rev)?.row ?? 'null');
  }
  // An out-of-transaction stand-in for an indexed replay or queue query, not a cost estimate.
  rows(collection) {
    return this.#db
      .prepare(
        'SELECT v.row FROM versions v JOIN (SELECT k,max(rev) AS rev FROM versions GROUP BY k) w ON w.k=v.k AND w.rev=v.rev WHERE v.k LIKE ?',
      )
      .all(`${collection}/%`)
      .map((x) => JSON.parse(x.row));
  }
  get client() {
    return this.#client;
  }
  runTransaction(callback, times) {
    this.stats.calls++;
    return this.#client.runTransaction(callback, times);
  }
  execute(name, p) {
    if (name === 'database.startTransaction') {
      const transactionId = `t${++this.stats.attempts}`;
      this.stats.retries = this.stats.attempts - this.stats.calls;
      this.#pending.set(transactionId, { cut: this.#rev, pending: new Map(), ops: 0 });
      return { transactionId };
    }
    if (!p.transactionId && name === 'database.removeDocument') {
      const key = `${p.collectionName}/${decode(p.query)._id}`;
      const gone = this.#db.prepare('DELETE FROM versions WHERE k=?').run(key);
      return { data: { deleted: gone.changes > 0 ? 1 : 0 } };
    }
    if (!p.transactionId && name === 'database.getDocument') {
      this.stats.docReads++;
      let rows = this.#db
        .prepare(
          'SELECT v.k,v.row FROM versions v JOIN (SELECT k,max(rev) AS rev FROM versions GROUP BY k) w ON w.k=v.k AND w.rev=v.rev WHERE substr(v.k,1,?)=?',
        )
        .all(p.collectionName.length + 1, `${p.collectionName}/`)
        .map(({ k, row }) => ({ _id: k.split('/')[1], ...JSON.parse(row) }));
      const q = decode(p.query ?? '{}');
      for (const [k, v] of Object.entries(q))
        rows = rows.filter((r) => {
          if (v && typeof v === 'object') {
            if ('$lte' in v) return r[k] <= v.$lte;
            if ('$gt' in v) return r[k] > v.$gt;
            throw new Error('unsupported fixture predicate');
          }
          return r[k] === v;
        });
      if (p.order) {
        const { position, _id } = decode(p.order);
        if (_id) {
          assert.equal(_id, 1);
          rows.sort((a, b) => (a._id > b._id ? 1 : -1));
        } else rows.sort((a, b) => position * (a.position - b.position));
      }
      return { data: { list: rows.slice(0, p.limit ?? 100).map((x) => JSON.stringify(x)) } };
    }
    const entry = this.#pending.get(p.transactionId);
    assert.ok(entry, 'missing transaction');
    const { cut, pending } = entry;
    if (name === 'database.abortTransaction') {
      this.#pending.delete(p.transactionId);
      return {};
    }
    if (name === 'database.commitTransaction') {
      this.#pending.delete(p.transactionId);
      if (!pending.size) return {};
      this.#db.exec('BEGIN IMMEDIATE');
      try {
        for (const k of pending.keys())
          if (this.changed.get(k, cut)) {
            this.#db.exec('ROLLBACK');
            this.stats.conflicts++;
            return { code: 'DATABASE_TRANSACTION_CONFLICT' };
          }
        for (const [k, row] of pending) this.put.run(k, this.#rev + 1, row);
        this.#db.exec('COMMIT');
        this.#rev++;
        return {};
      } catch (err) {
        this.#db.exec('ROLLBACK');
        throw err;
      }
    }
    this.stats.maxOps = Math.max(this.stats.maxOps, ++entry.ops);
    assert.ok(entry.ops <= 98, 'prototype operation budget exceeded');
    assert.equal(p.queryType, 'DOC');
    const id = JSON.parse(p.query)._id;
    assert.match(id, /^[a-z0-9]{1,32}$/);
    const k = `${p.collectionName}/${id}`;
    const prev = this.at.get(k, cut);
    if (name === 'database.getDocument') {
      assert.equal(pending.size, 0, 'all reads must precede writes');
      this.stats.docReads++;
      return { data: { list: prev ? [JSON.stringify({ _id: id, ...JSON.parse(prev.row) })] : [] } };
    }
    assert.equal(name, 'database.modifyDocument');
    assert.equal(p.merge, false);
    assert.equal(p.upsert, true);
    this.stats.docWrites++;
    const fields = decode(p.data);
    assert.ok(!('_id' in fields));
    pending.set(k, JSON.stringify(fields));
    return { data: prev ? { updated: 1 } : { updated: 0, upsert_id: id } };
  }
  close() {
    assert.equal(this.#pending.size, 0);
    this.#db.close();
  }
}

export function memoryDatabase() {
  const engine = new Snapshot();
  // Count SDK-level retries independently from calls to the real driver.
  const db = new Proxy(engine.client, {
    get(target, k) {
      return k === 'runTransaction' ? engine.runTransaction.bind(engine) : target[k];
    },
  });
  return { db, engine, close: () => engine.close() };
}
