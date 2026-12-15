import { type WaitForDatabaseOptions, waitForDatabase } from './resilience.ts';
import { SessionWrites } from './session-writes.ts';
import { AiStore } from './store.ts';

// Public business methods only. Neither a SQL pool nor a transaction client
// belongs in a server or worker handler, including when PostgreSQL is selected.
export const STORE_METHODS = [
  'addRunUsage',
  'appendEventFenced',
  'appendVisitorMessage',
  'cancelChatTurn',
  'claimNextOutbox',
  'claimRun',
  'close',
  'completeOutbox',
  'createConversationWithCredential',
  'failOutboxAttempt',
  'finishRunFenced',
  'getCatalogCursor',
  'getChatTurn',
  'getConversation',
  'getConversationSnapshot',
  'getEngineHandle',
  'getRunExecutionContext',
  'health',
  'idleAnswerStreak',
  'isRunCommitAuthorized',
  'listEvents',
  'rateLimitHits',
  'recordEngineHandle',
  'requestCancellation',
  'reserveRateLimit',
  'terminalizeRun',
  'transitionControl',
  'verifyCredential',
] as const satisfies readonly (keyof AiStore)[];
export interface QuestionAdmission {
  sourceKey: string;
  limits: {
    perConversationPerMinute: number;
    perConversationPerDay: number;
    perIpPerDay: number;
    refusalsBeforeCooldown: number;
    cooldownSeconds: number;
    idleRepliesBeforeSlowdown?: number;
    idleQuestionsPerWindow?: number;
    idleWindowSeconds?: number;
  };
}
export type LimitedResult =
  | Awaited<ReturnType<AiStore['appendVisitorMessage']>>
  | { wait: { rule: string; seconds: number } };

export type AiStorePort = Omit<Pick<AiStore, (typeof STORE_METHODS)[number]>, 'claimRun'> & {
  appendVisitorMessageLimited?(
    input: Parameters<AiStore['appendVisitorMessage']>[0],
    admission: QuestionAdmission,
  ): Promise<LimitedResult>;
  claimRun(
    runId: string,
    lease?: { id: string; claimEpoch: number },
  ): ReturnType<AiStore['claimRun']>;
};

export interface DocumentBinding {
  readonly environment: string;
  readonly namespace: string;
}

export interface DocumentStore extends AiStorePort {
  // Driver must check its actual environment, collection permissions, indexes
  // and an isolated write/read test. Echoing the supplied binding is not sufficient.
  verifyBinding(signal: AbortSignal): Promise<DocumentBinding & { writeRead: true }>;
}
export type DocumentStoreFactory = (scope: DocumentBinding) => DocumentStore;
export interface RuntimeStore {
  readonly candidate: boolean;
  readonly backend: 'postgres' | 'docstore';
  readonly store: AiStorePort;
  ready(options?: WaitForDatabaseOptions): Promise<void>;
}

async function bounded<T>(op: (signal: AbortSignal) => Promise<T>, parent?: AbortSignal) {
  const deadline = AbortSignal.timeout(10_000);
  const signal = parent ? AbortSignal.any([deadline, parent]) : deadline;
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  const stop = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error('docstore_check_aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([op(signal), stop]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

export function selectAiStore(
  env: Readonly<Record<string, string | undefined>>,
  create?: DocumentStoreFactory,
): RuntimeStore {
  const mode = env.AI_CHAT_START_MODE;
  if (mode !== undefined && mode !== 'serve' && mode !== 'candidate') {
    throw new Error('invalid_chat_start_mode');
  }
  if (env.AI_STORE_BACKEND === 'postgres') {
    if (mode === 'candidate') throw new Error('candidate_requires_docstore');
    if (!env.DATABASE_URL) throw new Error('DATABASE_URL is required');
    const pg = new AiStore(env.DATABASE_URL);
    return {
      backend: 'postgres',
      candidate: false,
      store: pg,
      ready: (opts) => waitForDatabase(pg, opts),
    };
  }
  if (env.AI_STORE_BACKEND !== 'docstore') throw new Error('explicit_ai_store_backend_required');
  if (env.NODE_ENV === 'production' && !mode) {
    throw new Error('explicit_docstore_start_mode_required');
  }
  if (!create) throw new Error('docstore_driver_not_installed');
  const environment = env.AI_DOCSTORE_ENV;
  const namespace = env.AI_DOCSTORE_NAMESPACE;
  if (
    !environment ||
    !/^[a-z0-9][a-z0-9-]{1,63}$/.test(environment) ||
    !namespace ||
    !/^[a-z][a-z0-9_]{1,31}$/.test(namespace)
  ) {
    throw new Error('invalid_docstore_binding');
  }
  // Only the required identity is injected. No secret, DSN or module name can
  // be selected by a conversation. Never attempt a SQL connection on this path.
  let driver: DocumentStore;
  try {
    driver = create(Object.freeze({ environment, namespace }));
  } catch (error) {
    if (error instanceof Error && error.message === 'docstore_driver_not_installed') throw error;
    throw new Error('docstore_init_failed');
  }
  if (
    !driver ||
    typeof driver.verifyBinding !== 'function' ||
    STORE_METHODS.some((method) => typeof driver[method] !== 'function')
  ) {
    throw new Error('docstore_driver_incomplete');
  }
  const queue = new SessionWrites();
  const health: AiStorePort['health'] = async () => {
    const result = await bounded(() => driver.health());
    if (result.database !== 'live' || result.isolation !== 'snapshot') {
      throw new Error('docstore_unhealthy');
    }
    return { database: 'live', isolation: 'snapshot' };
  };
  const store: AiStorePort = {
    addRunUsage: driver.addRunUsage.bind(driver),
    appendVisitorMessage: driver.appendVisitorMessage.bind(driver),
    ...(driver.appendVisitorMessageLimited
      ? { appendVisitorMessageLimited: driver.appendVisitorMessageLimited.bind(driver) }
      : {}),
    cancelChatTurn: driver.cancelChatTurn.bind(driver),
    claimNextOutbox: driver.claimNextOutbox.bind(driver),
    claimRun: driver.claimRun.bind(driver),
    close: driver.close.bind(driver),
    completeOutbox: driver.completeOutbox.bind(driver),
    createConversationWithCredential: driver.createConversationWithCredential.bind(driver),
    failOutboxAttempt: driver.failOutboxAttempt.bind(driver),
    getCatalogCursor: driver.getCatalogCursor.bind(driver),
    getChatTurn: driver.getChatTurn.bind(driver),
    getConversation: driver.getConversation.bind(driver),
    getConversationSnapshot: driver.getConversationSnapshot.bind(driver),
    getEngineHandle: driver.getEngineHandle.bind(driver),
    getRunExecutionContext: driver.getRunExecutionContext.bind(driver),
    idleAnswerStreak: driver.idleAnswerStreak.bind(driver),
    isRunCommitAuthorized: driver.isRunCommitAuthorized.bind(driver),
    listEvents: driver.listEvents.bind(driver),
    rateLimitHits: driver.rateLimitHits.bind(driver),
    recordEngineHandle: driver.recordEngineHandle.bind(driver),
    requestCancellation: driver.requestCancellation.bind(driver),
    reserveRateLimit: driver.reserveRateLimit.bind(driver),
    terminalizeRun: driver.terminalizeRun.bind(driver),
    transitionControl: driver.transitionControl.bind(driver),
    verifyCredential: driver.verifyCredential.bind(driver),
    health,
    appendEventFenced: (input) =>
      queue.submit(input.conversationId, () => driver.appendEventFenced(input)),
    finishRunFenced: (input) =>
      queue.submit(input.conversationId, () => driver.finishRunFenced(input)),
  };
  return {
    backend: 'docstore',
    candidate: mode === 'candidate',
    store,
    async ready(options = {}) {
      try {
        const verified = await bounded((signal) => driver.verifyBinding(signal), options.signal);
        if (
          verified.environment !== environment ||
          verified.namespace !== namespace ||
          verified.writeRead !== true
        )
          throw new Error('mismatched_docstore');
        await bounded(health, options.signal);
      } catch {
        // Do not leak provider errors, endpoints or credentials into service logs.
        throw new Error('docstore_not_ready');
      }
    },
  };
}
