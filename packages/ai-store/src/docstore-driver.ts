import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isProductCards } from '@vibelingan-channel/ai-contracts';
import { DocumentBudget, reserveQuestion } from './docstore-budget.ts';
import {
  type Database,
  Documents,
  type WriteSet,
  connectCloudBase,
  digest,
} from './docstore-dao.ts';
import type {
  DocumentBinding,
  DocumentStore,
  DocumentStoreFactory,
  LimitedResult,
  AiStorePort as Port,
  QuestionAdmission,
} from './runtime.ts';
import { SessionWrites } from './session-writes.ts';
import type {
  ConversationRow,
  EventRow,
  NewRun,
  OutboxItem,
  RunExecutionContext,
  RunUsage,
  SnapshotRow,
  TerminalizeRunInput,
} from './store.ts';

type Message = Parameters<Port['appendVisitorMessage']>[0];
type Fence = Parameters<Port['isRunCommitAuthorized']>[0];
type Data = Record<string, unknown>;
type Control = ConversationRow & {
  locale: string;
  createdAt: string;
  ordinal: number;
  seq: number;
  pending: string[];
  activeKey: string | null;
  assignedUserId?: string;
  needState?: Data;
  idle: number;
  lease?: { until: number; epoch: number } | undefined;
};
type Turn = NonNullable<Awaited<ReturnType<Port['getChatTurn']>>> & {
  ordinal: number;
  acceptedEpoch: number;
  content: string;
  catalogAction?: unknown;
  engine: Pick<Message, 'engineId' | 'engineVersion' | 'provenance'>;
  jobId: string;
  claimEpoch: number;
  leaseEpoch: number;
  usage: RunUsage;
  engineRunId?: string;
  finalPayload: Data | null;
  createdAt: string;
};
type Job = OutboxItem & {
  status: 'pending' | 'processing' | 'done' | 'dead_letter';
  due: number;
  error?: string;
};
type Credential = { conversationId: string; expires: number };
type EventInput = Pick<EventRow, 'type' | 'payload'>;
type Marker = DocumentBinding & { schema: 6; nonce: string };
const turnKey = (id: string, key: string) => digest(id, key);
const operation = (t: Turn) => `run:${t.runId}`;
const now = () => new Date().toISOString();
function publicState({
  id,
  status,
  controlVersion,
  takeoverEpoch,
  activeRunId,
}: Control): ConversationRow {
  return { id, status, controlVersion, takeoverEpoch, activeRunId };
}
function validContent(content: unknown): asserts content is string {
  if (typeof content !== 'string' || !content.length || [...content].length > 8000)
    throw new Error('invalid_chat_content');
}
function checkEvent({ type, payload: p }: EventInput) {
  switch (type) {
    case 'token':
      if (typeof p.text === 'string') return;
      break;
    case 'final':
      validContent(p.text);
      return;
    case 'error':
      if (typeof p.category === 'string') return;
      break;
    case 'citation':
      if (typeof p.sourceId === 'string' && typeof p.title === 'string') return;
      break;
    case 'tool.progress':
      if (
        Object.keys(p).length === 1 &&
        typeof p.action === 'string' &&
        ['knowledge_search', 'model_answer', 'product_search'].includes(p.action)
      )
        return;
      break;
    case 'handoff.started':
    case 'assistant.cancelled':
    case 'run.failed':
    case 'conversation.closed':
      if (
        !['text', 'content', 'message', 'vendor', 'prompt', 'stack'].some((key) =>
          Object.hasOwn(p, key),
        )
      )
        return;
  }
  throw new Error('invalid_chat_event');
}
function audit(tx: WriteSet, conversationId: string, action: string, metadata: Data) {
  tx.put(
    'audit',
    randomUUID(),
    { conversationId, action, metadata, at: now() },
    `audit:${conversationId}`,
    Date.now(),
  );
}
function storeJob(tx: WriteSet, j: Job) {
  tx.put(
    'job',
    j.id,
    j,
    j.status === 'pending' || j.status === 'processing' ? 'jobs' : 'archive',
    j.due,
  );
}
function addJob(tx: WriteSet, t: Turn, type: 'start_run' | 'cancel_run') {
  const id = type === 'start_run' ? t.jobId : randomUUID();
  storeJob(tx, {
    id,
    conversationId: t.conversationId,
    runId: t.runId,
    type,
    payload: type === 'start_run' ? { messageId: t.messageId } : {},
    attempts: 0,
    claimEpoch: 0,
    status: 'pending',
    due: Date.now(),
  });
}
function saveTurn(tx: WriteSet, t: Turn) {
  tx.put(
    'turn',
    turnKey(t.conversationId, t.operationKey),
    t,
    `turn:${t.conversationId}`,
    t.ordinal,
  );
}
async function runTurn(tx: WriteSet, id: string) {
  const key = await tx.get<string>('run', id);
  const t = key ? await tx.get<Turn>('turn', key) : null;
  if (t && t.runId !== id) throw new Error('run_mismatch');
  return t;
}
function start(tx: WriteSet, c: Control, t: Turn): NewRun {
  if (
    c.activeRunId ||
    c.status !== 'ai' ||
    t.status !== 'queued' ||
    t.acceptedEpoch !== c.takeoverEpoch
  )
    throw new Error('invalid_pending_turn');
  t.runId = randomUUID();
  t.status = 'creating';
  t.controlVersion = c.controlVersion;
  c.activeRunId = t.runId;
  c.activeKey = t.operationKey;
  tx.put('run', t.runId, turnKey(c.id, t.operationKey));
  addJob(tx, t, 'start_run');
  saveTurn(tx, t);
  return { id: t.runId, operationId: operation(t) };
}
function emit(tx: WriteSet, c: Control, runId: string, events: EventInput[]) {
  const rows: EventRow[] = events.map((event) => {
    checkEvent(event);
    return {
      id: randomUUID(),
      conversationId: c.id,
      runId,
      sequence: ++c.seq,
      type: event.type,
      payload: event.payload,
      createdAt: now(),
    };
  });
  // A single document covers the entire approved batch. The indexed position
  // is its LAST sequence, so a reconnect within the batch still fetches it.
  tx.put('events', digest(c.id, String(c.seq)), rows, `events:${c.id}`, c.seq);
  return rows;
}
async function conclude(
  tx: WriteSet,
  c: Control,
  t: Turn,
  status: 'completed' | 'failed' | 'cancelled',
) {
  t.status = status;
  saveTurn(tx, t);
  if (t.runId !== c.activeRunId) throw new Error('active_run_mismatch');
  c.activeRunId = null;
  c.activeKey = null;
  c.lease = undefined;
  if (c.status === 'ai' && c.pending.length) {
    const key = c.pending.shift();
    if (key === undefined) throw new Error('queue_corrupt');
    const next = await tx.get<Turn>('turn', turnKey(c.id, key));
    if (!next) throw new Error('queue_corrupt');
    start(tx, c, next);
  }
  tx.put('control', c.id, c);
}
async function terminal(tx: WriteSet, input: TerminalizeRunInput) {
  const t = await runTurn(tx, input.runId);
  if (!t || !t.runId || !['creating', 'running'].includes(t.status)) return false;
  const c = await tx.get<Control>('control', t.conversationId);
  if (!c || c.activeRunId !== t.runId) return false;
  switch (input.reason) {
    case 'cancel_requested':
      if (!t.cancelRequested) return false;
      break;
    case 'reclaimed':
      if (
        t.status !== 'running' ||
        input.claimEpoch !== t.claimEpoch ||
        t.leaseEpoch !== c.lease?.epoch
      )
        return false;
      break;
    case 'start_run_dead_letter':
    case 'cancel_run_dead_letter': {
      const job = input.outboxId ? await tx.get<Job>('job', input.outboxId) : null;
      if (
        !job ||
        job.status !== 'dead_letter' ||
        job.runId !== t.runId ||
        `${job.type}_dead_letter` !== input.reason ||
        (job.type === 'cancel_run' && !t.cancelRequested)
      )
        return false;
      break;
    }
    default:
      return false;
  }
  emit(tx, c, t.runId, [
    t.cancelRequested
      ? { type: 'assistant.cancelled', payload: {} }
      : { type: 'run.failed', payload: input.failurePayload ?? {} },
  ]);
  await conclude(tx, c, t, t.cancelRequested ? 'cancelled' : 'failed');
  return true;
}
function owns(c: Control | null, t: Turn | null, f: Fence) {
  return !!(
    c &&
    t &&
    c.id === f.conversationId &&
    c.status === 'ai' &&
    c.controlVersion === f.controlVersion &&
    c.activeRunId === f.runId &&
    t.runId === f.runId &&
    t.conversationId === c.id &&
    t.controlVersion === c.controlVersion &&
    t.status === 'running' &&
    !t.cancelRequested &&
    t.claimEpoch === f.claimEpoch &&
    t.leaseEpoch === c.lease?.epoch &&
    c.lease.until > Date.now()
  );
}
async function authorized(tx: WriteSet, f: Fence) {
  const c = await tx.get<Control>('control', f.conversationId);
  if (!c || c.activeKey === null || c.activeRunId !== f.runId) return null;
  const t = await tx.get<Turn>('turn', turnKey(c.id, c.activeKey));
  return t && owns(c, t, f) ? { c, t } : null;
}
async function cancel(tx: WriteSet, id: string, version: number, key?: string, runId?: string) {
  const c = await tx.get<Control>('control', id);
  if (!c) return false;
  const k = key ?? c.activeKey;
  if (k === null) return false;
  const t = await tx.get<Turn>('turn', turnKey(id, k));
  if (!t || !t.runId || t.controlVersion !== version || (runId && runId !== t.runId)) return false;
  if (t.cancelRequested || ['completed', 'failed', 'cancelled'].includes(t.status))
    return key !== undefined;
  if (c.status !== 'ai' || c.activeRunId !== t.runId || version !== c.controlVersion) return false;
  c.controlVersion++;
  t.cancelRequested = true;
  saveTurn(tx, t);
  tx.put('control', id, c);
  addJob(tx, t, 'cancel_run');
  audit(tx, id, 'run.cancel_requested', { runId: t.runId });
  return true;
}
function snapshot(turns: Turn[], limit: number) {
  const rows: SnapshotRow[] = [];
  for (const t of turns.reverse()) {
    const runStatus = t.status === 'queued' ? null : t.status;
    rows.push({
      role: 'visitor',
      content: t.content,
      operationKey: t.operationKey,
      runId: t.runId,
      runStatus,
      finalPayload: null,
    });
    if (t.finalPayload)
      rows.push({
        role: 'assistant',
        content: String(t.finalPayload.text),
        operationKey: null,
        runId: t.runId,
        runStatus,
        finalPayload: t.finalPayload,
      });
  }
  return rows.slice(-limit);
}
function modelTurns(history: SnapshotRow[]) {
  const turns = { rows: history.map((row) => ({ ...row, payload: row.finalPayload })) };
  const contextual: RunExecutionContext['turns'] = turns.rows.map((turn) => ({
    role: turn.role,
    text: turn.content,
    ...(turn.role === 'assistant' && turn.payload?.screened !== undefined
      ? { screened: true }
      : {}),
  }));
  for (let i = turns.rows.length - 1; i >= 0; i--) {
    const payload = turns.rows[i]?.payload;
    if (
      !payload ||
      (!Array.isArray(payload.products) && !Array.isArray(payload.unavailableProductIds))
    )
      continue;
    if (payload.products !== undefined && !isProductCards(payload.products)) continue;
    const missing = payload.unavailableProductIds ?? [];
    if (
      !Array.isArray(missing) ||
      missing.length > 2 ||
      !missing.every((id) => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id))
    )
      continue;
    const turn = contextual[i];
    if (turn?.role === 'assistant')
      turn.publicCatalog = {
        products: isProductCards(payload.products)
          ? payload.products.map((p) => ({
              id: p.id,
              name: p.name,
              summary: p.summary.slice(0, 500),
            }))
          : [],
        unavailableProductIds: missing,
      };
    break;
  }
  return contextual;
}
class CloudStore implements DocumentStore {
  readonly docs: Documents;
  readonly budget: DocumentBudget;
  constructor(binding: DocumentBinding, db: Database) {
    this.docs = new Documents(binding, db);
    this.budget = new DocumentBudget(this.docs);
  }
  private matching(m: Marker | null) {
    return (
      m?.schema === 6 &&
      m.environment === this.docs.binding.environment &&
      m.namespace === this.docs.binding.namespace
    );
  }
  async verifyBinding(signal: AbortSignal) {
    signal.throwIfAborted();
    const binding = this.docs.binding;
    await this.docs.atomic(async (tx) => {
      const marker = await tx.get<Marker>('binding', 'v6');
      if (marker && !this.matching(marker)) throw new Error('binding_mismatch');
      signal.throwIfAborted();
      tx.put('binding', 'v6', { ...binding, schema: 6, nonce: randomUUID() }, 'binding', 1);
    });
    signal.throwIfAborted();
    // Verify a committed read and the two indexed query shapes used by workers.
    const [current, forward, back] = await Promise.all([
      this.docs.read<Marker>('binding', 'v6'),
      this.docs.page<Marker>('binding', 'binding', 'asc', 1, { gt: 0 }),
      this.docs.page<Marker>('binding', 'binding', 'desc', 1, { lte: 1 }),
    ]);
    signal.throwIfAborted();
    if (
      !this.matching(current) ||
      !this.matching(forward[0] ?? null) ||
      !this.matching(back[0] ?? null)
    )
      throw new Error('binding_unreadable');
    return { ...binding, writeRead: true as const };
  }
  health: Port['health'] = async () => {
    if (!this.matching(await this.docs.read<Marker>('binding', 'v6')))
      throw new Error('binding_lost');
    return { database: 'live', isolation: 'snapshot' };
  };
  async close() {
    /* No connection pool: each request uses the SDK-managed transport. */
  }
  createConversationWithCredential: Port['createConversationWithCredential'] = async (
    locale,
    hash,
    expiry,
  ) =>
    this.docs.atomic(async (tx) => {
      if (hash.length !== 64 || !Number.isFinite(expiry.valueOf()))
        throw new Error('invalid_credential');
      if (await tx.get('credential', hash)) throw new Error('credential_already_used');
      const c: Control = {
        id: randomUUID(),
        status: 'ai',
        activeRunId: null,
        activeKey: null,
        controlVersion: 1,
        takeoverEpoch: 0,
        createdAt: now(),
        locale,
        ordinal: 0,
        seq: 0,
        pending: [],
        idle: 0,
      };
      tx.put('credential', hash, { conversationId: c.id, expires: expiry.valueOf() });
      tx.put('control', c.id, c);
      return publicState(c);
    });
  getConversation: Port['getConversation'] = async (id) => {
    const c = await this.docs.read<Control>('control', id);
    return c ? publicState(c) : null;
  };
  verifyCredential: Port['verifyCredential'] = async (id, hash) => {
    const row = await this.docs.read<Credential>('credential', hash);
    return !!row && row.conversationId === id && row.expires > Date.now();
  };
  reserveRateLimit: Port['reserveRateLimit'] = (input) => this.budget.reserve(input);
  rateLimitHits: Port['rateLimitHits'] = (key, seconds) => this.budget.hits(key, seconds);
  // Limit local contention on the shared daily IP counter. The transaction,
  // not this per-process map, enforces correctness across multiple replicas.
  readonly #admissions = new SessionWrites(128, 1024);
  readonly #inflight = new Map<
    string,
    {
      input: Message;
      admission: QuestionAdmission;
      result: Promise<LimitedResult>;
    }
  >();
  appendVisitorMessageLimited: NonNullable<Port['appendVisitorMessageLimited']> = async (
    input,
    admission,
  ) => {
    const key = digest(admission.sourceKey, input.conversationId, input.idempotencyKey);
    const prior = this.#inflight.get(key);
    if (
      prior &&
      isDeepStrictEqual(input, prior.input) &&
      isDeepStrictEqual(admission, prior.admission)
    ) {
      const value = await prior.result;
      return 'wait' in value ? value : { messageId: value.messageId, run: null, replayed: true };
    }
    const result = this.#admissions
      .submit(admission.sourceKey, () => this.append(input, admission))
      .catch((e: unknown) => {
        if (
          e &&
          typeof e === 'object' &&
          'code' in e &&
          (e.code === 'SESSION_QUEUE_FULL' || e.code === 'DATABASE_TRANSACTION_CONFLICT')
        )
          return { wait: { rule: 'overloaded', seconds: 1 } };
        throw e;
      });
    this.#inflight.set(key, { input, admission, result });
    try {
      return await result;
    } finally {
      if (this.#inflight.get(key)?.result === result) this.#inflight.delete(key);
    }
  };

  appendVisitorMessage: Port['appendVisitorMessage'] = (input) => this.append(input);
  private append(input: Message): ReturnType<Port['appendVisitorMessage']>;
  private append(input: Message, admission: QuestionAdmission): Promise<LimitedResult>;
  private append(input: Message, admission?: QuestionAdmission): Promise<LimitedResult> {
    return this.docs.atomic(async (tx) => {
      const {
        conversationId,
        content,
        idempotencyKey: key,
        catalogAction,
        engineId,
        engineVersion,
        provenance,
      } = input;
      const c = await tx.get<Control>('control', conversationId);
      if (!c) throw new Error('conversation_not_found');
      if (c.status === 'closed') throw new Error('conversation_closed');
      const prior = await tx.get<Turn>('turn', turnKey(c.id, key));
      if (prior) {
        if (
          input.strictReplay &&
          (prior.content !== content ||
            !isDeepStrictEqual(prior.catalogAction ?? null, catalogAction ?? null))
        )
          throw new Error('replay_content_conflict');
        return { messageId: prior.messageId, run: null, replayed: true };
      }
      validContent(content);
      if (!key || key.length > 512) throw new Error('invalid_message_key');
      const busy = c.status !== 'ai' || !!c.activeRunId;
      if (busy && (input.strictReplay || c.pending.length >= 64))
        throw new Error('conversation_busy');
      if (admission) {
        const wait = await reserveQuestion(tx, c, key, admission);
        if (wait) return { wait };
      }
      const t: Turn = {
        protocolVersion: 2,
        conversationId,
        operationKey: key,
        messageId: randomUUID(),
        createdAt: now(),
        runId: null,
        acceptedEpoch: c.takeoverEpoch,
        ordinal: ++c.ordinal,
        engine: { engineId, engineVersion, ...(provenance ? { provenance } : {}) },
        content,
        catalogAction,
        status: 'queued',
        controlVersion: null,
        cancelRequested: false,
        jobId: randomUUID(),
        claimEpoch: 0,
        leaseEpoch: 0,
        finalPayload: null,
        usage: { calls: 0, inputTokens: 0, outputTokens: 0, estimatedCalls: 0 },
      };
      audit(tx, c.id, 'message.accepted', { messageId: t.messageId });
      const run = busy ? null : start(tx, c, t);
      if (busy) {
        saveTurn(tx, t);
        if (c.status === 'ai') c.pending.push(key);
      }
      tx.put('control', c.id, c);
      return { messageId: t.messageId, run, replayed: false };
    });
  }
  getChatTurn: Port['getChatTurn'] = async (id, key) => {
    const t = await this.docs.read<Turn>('turn', turnKey(id, key));
    if (!t) return null;
    const {
      protocolVersion,
      conversationId,
      operationKey,
      messageId,
      runId,
      controlVersion,
      status,
      cancelRequested,
    } = t;
    return {
      protocolVersion,
      conversationId,
      operationKey,
      messageId,
      runId,
      controlVersion,
      status,
      cancelRequested,
    };
  };
  claimNextOutbox: Port['claimNextOutbox'] = async (seconds = 30) => {
    if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('invalid_lease');
    const candidates = await this.docs.page<Job>('job', 'jobs', 'asc', 12, { lte: Date.now() });
    for (const candidate of candidates) {
      const lease = await this.docs.atomic(async (tx) => {
        const j = await tx.get<Job>('job', candidate.id);
        if (!j || j.due > Date.now() || !['pending', 'processing'].includes(j.status)) return null;
        j.status = 'processing';
        j.claimEpoch++;
        j.attempts++;
        j.due = Date.now() + Math.ceil(seconds * 1000);
        if (j.type === 'start_run') {
          const c = await tx.get<Control>('control', j.conversationId);
          if (!c) throw new Error('job_control_missing');
          if (c.activeRunId === j.runId) {
            c.lease = { until: j.due, epoch: j.claimEpoch };
            tx.put('control', c.id, c);
          }
        }
        storeJob(tx, j);
        const { id, conversationId, runId, type, payload, attempts, claimEpoch } = j;
        return { id, conversationId, runId, type, payload, attempts, claimEpoch };
      });
      if (lease) return lease;
    }
    return null;
  };
  completeOutbox: Port['completeOutbox'] = async (id, epoch) =>
    this.docs.atomic(async (tx) => {
      const job = await tx.get<Job>('job', id);
      if (!job || job.status !== 'processing' || epoch !== job.claimEpoch || job.due <= Date.now())
        return false;
      job.status = 'done';
      storeJob(tx, job);
      return true;
    });
  failOutboxAttempt: Port['failOutboxAttempt'] = async (input) =>
    this.docs.atomic<'retry' | 'dead_letter' | 'stale'>(async (tx) => {
      const j = await tx.get<Job>('job', input.id);
      if (
        !j ||
        j.status !== 'processing' ||
        input.claimEpoch !== j.claimEpoch ||
        j.due <= Date.now() ||
        (input.type !== undefined && j.type !== input.type) ||
        (input.runId !== undefined && j.runId !== input.runId)
      )
        return 'stale';
      j.error = input.category;
      if (j.attempts >= input.maxAttempts) {
        j.status = 'dead_letter';
        storeJob(tx, j);
        if (j.runId && (j.type === 'start_run' || j.type === 'cancel_run')) {
          await terminal(tx, {
            runId: j.runId,
            outboxId: j.id,
            reason: j.type === 'start_run' ? 'start_run_dead_letter' : 'cancel_run_dead_letter',
            failurePayload: input.failurePayload ?? {},
          });
        }
        return 'dead_letter';
      }
      j.status = 'pending';
      j.due = Date.now() + Math.ceil(input.delaySeconds * 1000);
      storeJob(tx, j);
      if (j.type === 'start_run') {
        const c = await tx.get<Control>('control', j.conversationId);
        if (c && c.activeRunId === j.runId) {
          c.lease = undefined;
          tx.put('control', c.id, c);
        }
      }
      return 'retry';
    });
  claimRun: Port['claimRun'] = async (runId, lease) =>
    this.docs.atomic(async (tx) => {
      const t = await runTurn(tx, runId);
      if (!t || !['creating', 'running'].includes(t.status) || t.cancelRequested) return null;
      const c = await tx.get<Control>('control', t.conversationId);
      if (
        !c ||
        !c.lease ||
        c.lease.until <= Date.now() ||
        c.activeRunId !== runId ||
        c.status !== 'ai' ||
        t.controlVersion !== c.controlVersion ||
        (lease && (lease.id !== t.jobId || lease.claimEpoch !== c.lease.epoch)) ||
        t.leaseEpoch === c.lease.epoch
      )
        return null;
      const reclaimed = t.status === 'running';
      t.status = 'running';
      t.claimEpoch++;
      t.leaseEpoch = c.lease.epoch;
      saveTurn(tx, t);
      tx.put('control', c.id, c);
      return { reclaimed, claimEpoch: t.claimEpoch, controlVersion: c.controlVersion };
    });
  terminalizeRun: Port['terminalizeRun'] = async (input) =>
    this.docs.atomic((tx) => terminal(tx, input));
  getRunExecutionContext: Port['getRunExecutionContext'] = async (runId) => {
    const key = await this.docs.read<string>('run', runId);
    const t = key ? await this.docs.read<Turn>('turn', key) : null;
    if (!t || t.runId !== runId || t.status !== 'running' || !t.controlVersion || t.cancelRequested)
      return null;
    const c = await this.docs.read<Control>('control', t.conversationId);
    const fence = {
      conversationId: t.conversationId,
      runId,
      controlVersion: t.controlVersion,
      claimEpoch: t.claimEpoch,
    };
    if (!c || !owns(c, t, fence)) return null;
    const turns = (
      await this.docs.page<Turn>('turn', `turn:${t.conversationId}`, 'desc', 30, { lte: t.ordinal })
    ).filter((row) => row.runId !== null);
    if (turns[0]?.runId !== runId) throw new Error('turn_history_incomplete');
    return {
      ...fence,
      locale: c.locale,
      turns: modelTurns(snapshot(turns, 30)),
      visitorTurn: t.ordinal,
      operationId: operation(t),
      usage: t.usage,
      ...(t.catalogAction ? { catalogAction: t.catalogAction } : {}),
      ...(c.needState ? { needState: c.needState } : {}),
    };
  };
  addRunUsage: Port['addRunUsage'] = async (id, { inputTokens, outputTokens, estimated }) =>
    this.docs.atomic(async (tx) => {
      if (![inputTokens, outputTokens].every((n) => Number.isSafeInteger(n) && n >= 0))
        throw new Error('invalid_usage');
      const t = await runTurn(tx, id);
      if (!t) throw new Error('missing_run');
      const u = t.usage;
      u.calls++;
      u.inputTokens += inputTokens;
      u.outputTokens += outputTokens;
      if (estimated) u.estimatedCalls++;
      saveTurn(tx, t);
    });
  idleAnswerStreak: Port['idleAnswerStreak'] = async (id, limit) =>
    Math.min(limit, (await this.docs.read<Control>('control', id))?.idle ?? 0);
  getCatalogCursor: Port['getCatalogCursor'] = async (id, key) =>
    (await this.docs.read<Turn>('turn', turnKey(id, key)))?.finalPayload?.catalogCursor;
  recordEngineHandle: Port['recordEngineHandle'] = async (input) =>
    this.docs.atomic(async (tx) => {
      const t = await runTurn(tx, input.runId);
      if (
        !t ||
        t.conversationId !== input.conversationId ||
        operation(t) !== input.operationId ||
        !input.engineRunId
      )
        throw new Error('engine_handle_mismatch');
      if (t.engineRunId === input.engineRunId) return;
      if (t.engineRunId || (await tx.get('handle', input.engineRunId)))
        throw new Error('duplicate_engine_handle');
      tx.put('handle', input.engineRunId, input.runId);
      t.engineRunId = input.engineRunId;
      saveTurn(tx, t);
    });
  getEngineHandle: Port['getEngineHandle'] = async (id) => {
    const key = await this.docs.read<string>('run', id);
    const t = key ? await this.docs.read<Turn>('turn', key) : null;
    return t?.engineRunId ? { operationId: operation(t), engineRunId: t.engineRunId } : null;
  };
  isRunCommitAuthorized: Port['isRunCommitAuthorized'] = async (f) => {
    const c = await this.docs.read<Control>('control', f.conversationId);
    if (!c || c.activeKey === null || c.activeRunId !== f.runId) return false;
    const t = await this.docs.read<Turn>('turn', turnKey(c.id, c.activeKey));
    return owns(c, t, f);
  };
  appendEventFenced: Port['appendEventFenced'] = async (input) =>
    this.docs.atomic(async (tx) => {
      const active = await authorized(tx, {
        ...input,
        controlVersion: input.expectedControlVersion,
      });
      if (!active) return null;
      if (!['token', 'citation', 'tool.progress'].includes(input.type))
        throw new Error('terminal_event_requires_atomic_finish');
      const [row] = emit(tx, active.c, input.runId, [input]);
      tx.put('control', active.c.id, active.c);
      return row ?? null;
    });
  finishRunFenced: Port['finishRunFenced'] = async (input) =>
    this.docs.atomic(async (tx) => {
      if (!input.events.length) throw new Error('terminal_event_set_empty');
      const finals = input.events.filter((e) => e.type === 'final');
      if (input.status === 'completed' && finals.length !== 1)
        throw new Error('completed_run_requires_one_final');
      if (input.status === 'failed' && finals.length !== 0)
        throw new Error('failed_run_cannot_publish_final');
      const active = await authorized(tx, {
        ...input,
        controlVersion: input.expectedControlVersion,
      });
      if (!active) return false;
      const { c, t } = active;
      emit(tx, c, input.runId, input.events);
      const final = finals[0]?.payload;
      if (final) {
        t.finalPayload = final;
        c.idle = 'screened' in final || final.kind === 'unsupported' ? c.idle + 1 : 0;
        if (input.needState) c.needState = input.needState;
      }
      await conclude(tx, c, t, input.status);
      return true;
    });
  transitionControl: Port['transitionControl'] = async (input) =>
    this.docs.atomic(async (tx) => {
      const c = await tx.get<Control>('control', input.conversationId);
      if (!c || c.status !== input.from || c.controlVersion !== input.expectedVersion) return null;
      if (c.activeRunId && c.activeKey !== null) {
        const t = await tx.get<Turn>('turn', turnKey(c.id, c.activeKey));
        if (!t || t.runId !== c.activeRunId) throw new Error('control_run_missing');
        if (!t.cancelRequested) {
          t.cancelRequested = true;
          addJob(tx, t, 'cancel_run');
          saveTurn(tx, t);
        }
      }
      c.controlVersion++;
      c.status = input.to;
      if (c.status === 'human') c.takeoverEpoch++;
      if (c.status !== 'ai') c.pending = [];
      if (input.assignedUserId) c.assignedUserId = input.assignedUserId;
      audit(tx, c.id, 'control.changed', {
        from: input.from,
        to: input.to,
        version: c.controlVersion,
      });
      tx.put('control', c.id, c);
      return publicState(c);
    });
  requestCancellation: Port['requestCancellation'] = async (id, version) =>
    this.docs.atomic((tx) => cancel(tx, id, version));
  cancelChatTurn: Port['cancelChatTurn'] = async (id, key, runId, version) =>
    this.docs.atomic((tx) => cancel(tx, id, version, key, runId));
  getConversationSnapshot: Port['getConversationSnapshot'] = async (id, limit = 60) => {
    if (limit <= 0) return [];
    return snapshot(
      await this.docs.page<Turn>('turn', `turn:${id}`, 'desc', Math.min(limit, 100)),
      limit,
    );
  };
  listEvents: Port['listEvents'] = async (id, start = 0, limit = 200) => {
    let after: number = start ?? 0;
    if (limit <= 0) return [];
    const rows: EventRow[] = [];
    while (rows.length < limit) {
      const count = Math.min(limit - rows.length, 100);
      const batches: EventRow[][] = await this.docs.page<EventRow[]>(
        'events',
        `events:${id}`,
        'asc',
        count,
        { gt: after },
      );
      const previous = after;
      for (const batch of batches) {
        for (const e of batch) {
          if (e.conversationId !== id) throw new Error('event_scope_mismatch');
          if (e.sequence <= after) continue;
          if (e.sequence !== after + 1) throw new Error('event_replay_gap');
          rows.push(e);
          after = e.sequence;
          if (rows.length === limit) return rows;
        }
      }
      if (batches.length < count) break;
      if (previous === after) throw new Error('event_replay_stalled');
    }
    return rows;
  };
}
export function createStoreWithDatabase(binding: DocumentBinding, db: Database): DocumentStore {
  return new CloudStore(binding, db);
}
export const createDocumentStore: DocumentStoreFactory = (binding) =>
  createStoreWithDatabase(binding, connectCloudBase(binding));
