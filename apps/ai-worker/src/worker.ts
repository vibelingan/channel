import { readFile } from 'node:fs/promises';
import { type Server, createServer } from 'node:http';
import { setTimeout as pause } from 'node:timers/promises';
import { isCatalogAction } from '@vibelingan-channel/ai-contracts';
import { AnythingLlmEngine, assertNoToolSurface } from '@vibelingan-channel/ai-engine-anythingllm';
import { VibeKbEngine } from '@vibelingan-channel/ai-engine-vibekb';
import {
  type EngineProvenance,
  assertEngineUsable,
  provenanceFromEnv,
} from '@vibelingan-channel/ai-engine/capabilities';
import { EngineError } from '@vibelingan-channel/ai-engine/errors';
import { FakeEngine } from '@vibelingan-channel/ai-engine/fake';
import { PRODUCT_PROFILE_ID, QUESTION_BUDGET_EXHAUSTED } from '@vibelingan-channel/ai-engine/port';
import type {
  ConversationEngine,
  EngineEvent,
  EngineUsage,
} from '@vibelingan-channel/ai-engine/port';
import {
  EMPTY_NEED,
  type NeedState,
  type RawSuggestion,
  buildContext,
  enforceGroundedFinal,
  isNeedState,
  mergeNeed,
  needRequirement,
  normalizeCitations,
  parseNeedUpdate,
  parseSuggestions,
  preparePublicTurns,
  publicSuggestions,
} from '@vibelingan-channel/ai-policy';
import {
  type AiStorePort,
  type OutboxItem,
  type RunExecutionContext,
  type WakeProtocol,
  createDocumentStore,
  createWakeProtocol,
  isDatabaseUnavailable,
  selectAiStore,
} from '@vibelingan-channel/ai-store';
import { GroundedAnswerStream } from './answer-stream.ts';
import { explainCatalog } from './catalog-answer.ts';
import {
  type CatalogCursor,
  PublicCatalog,
  isCatalogCursor,
  parseProductPlan,
} from './product-workflow.ts';
import { FIXED_REPLIES, fixedReply, screenVisitorMessage, smallTalkStreak } from './screen.ts';
import { WorkerWake } from './wake.ts';

export interface WorkerConfig {
  catalog?: PublicCatalog;
  pollMs: number;
  leaseSeconds: number;
  maxAttempts: number;
  profileId: string;
  maxDeliveredOutputUnits: number;
  maxStreamDurationMs: number;
  maxToolCalls: number;
  approvedSourcePrefix: string;
  citationSiteOrigin: string;
  /** Estimated tokens of recent dialogue sent with each request (ROUND2-DESIGN §7.2). */
  historyTokens?: number;
  /** Estimated input ceiling of any one model call. */
  maxInputTokensPerCall?: number;
  /** Input available to one visitor question across all its calls and attempts. */
  maxInputTokensPerQuestion?: number;
}

export const DEFAULT_INPUT_BUDGET = Object.freeze({
  historyTokens: 6_000,
  perCall: 16_000,
  perQuestion: 32_000,
});

/** The reply when a question has used its whole input budget: a way to continue, not an error. */
export const BUDGET_REPLY = {
  en: 'This needs more than I can check in one answer. Ask about one part at a time, or review an inquiry and our team will answer it.',
  zh: '这个问题一次回答需要查的内容太多。你可以一次问一部分，或核对询盘后交给团队解答。',
};

export function validateWorkerConfig(config: WorkerConfig): WorkerConfig {
  if (config.leaseSeconds * 1_000 <= config.maxStreamDurationMs + 5_000) {
    throw new Error('AI_WORKER_LEASE_SECONDS must exceed AI_MAX_STREAM_DURATION_MS by 5 seconds');
  }
  if (!config.approvedSourcePrefix.trim()) {
    throw new Error('AI_APPROVED_SOURCE_PREFIX must not be empty');
  }
  const site = new URL(config.citationSiteOrigin);
  if (site.protocol !== 'https:' && !(site.protocol === 'http:' && site.hostname === 'localhost')) {
    throw new Error('AI_SITE_ORIGIN must be HTTPS or local HTTP');
  }
  return config;
}

/**
 * Evidence produced by an authenticated round-trip against the live knowledge
 * base, written by scripts/probe-anythingllm.mjs. Secret-free by construction.
 */
export interface KnowledgeEvidence {
  schema: string;
  recordedAt: string;
  credentialId: string | null;
  workspaceSlug: string | null;
  workspaceId: string | null;
  rotationCounter: number | null;
  corpusGeneration: string | null;
  positiveControl: {
    retrieved: boolean;
    resultCount: number;
    approvedSourceCount: number;
    citationsObserved: number;
  };
  generationControl: {
    sync: { ok: boolean; citationCount: number };
    stream: { ok: boolean; citationCount: number };
  };
  toolSurface: { inspected: boolean; enabledCount: number; verdict: string };
  transport: { https: boolean; insecureOverride: boolean };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Narrow the evidence file's contents, rather than asserting a shape over it.
 *
 * The file crosses a trust boundary — it is disk I/O, and on a compromised or
 * simply half-written probe run it can be truncated, `null`, or the wrong JSON
 * entirely. A cast would let any of those through as a well-typed object whose
 * nested fields are `undefined`, and `verifyKnowledgeAttestation` would then
 * reason about `undefined` instead of refusing outright — the worst case being
 * a crash on `evidence.positiveControl.retrieved` deep inside the readiness
 * path rather than the clear refusal this exists to produce.
 */
export function parseKnowledgeEvidence(value: unknown, sourcePath: string): KnowledgeEvidence {
  if (!isRecord(value)) {
    throw new Error(`knowledge evidence at ${sourcePath} is not a JSON object`);
  }
  const record = value;
  if (typeof record.schema !== 'string' || typeof record.recordedAt !== 'string') {
    throw new Error(`knowledge evidence at ${sourcePath} is missing schema or recordedAt`);
  }
  const positiveControl = record.positiveControl;
  if (!isRecord(positiveControl)) {
    throw new Error(`knowledge evidence at ${sourcePath} is missing positiveControl`);
  }
  const generationControl = record.generationControl;
  if (!isRecord(generationControl)) {
    throw new Error(`knowledge evidence at ${sourcePath} is missing generationControl`);
  }
  const syncGeneration = generationControl.sync;
  const streamGeneration = generationControl.stream;
  if (!isRecord(syncGeneration) || !isRecord(streamGeneration)) {
    throw new Error(
      `knowledge evidence at ${sourcePath} is missing generationControl sync or stream`,
    );
  }
  const toolSurface = record.toolSurface;
  if (!isRecord(toolSurface)) {
    throw new Error(`knowledge evidence at ${sourcePath} is missing toolSurface`);
  }
  const transport = record.transport;
  if (!isRecord(transport)) {
    throw new Error(`knowledge evidence at ${sourcePath} is missing transport`);
  }
  const num = (value: unknown): number => {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
  };
  return {
    schema: record.schema,
    recordedAt: record.recordedAt,
    credentialId: typeof record.credentialId === 'string' ? record.credentialId : null,
    workspaceSlug: typeof record.workspaceSlug === 'string' ? record.workspaceSlug : null,
    workspaceId: typeof record.workspaceId === 'string' ? record.workspaceId : null,
    rotationCounter: typeof record.rotationCounter === 'number' ? record.rotationCounter : null,
    corpusGeneration: typeof record.corpusGeneration === 'string' ? record.corpusGeneration : null,
    positiveControl: {
      retrieved: positiveControl.retrieved === true,
      resultCount: num(positiveControl.resultCount),
      approvedSourceCount: num(positiveControl.approvedSourceCount),
      citationsObserved: num(positiveControl.citationsObserved),
    },
    generationControl: {
      sync: {
        ok: syncGeneration.ok === true,
        citationCount: num(syncGeneration.citationCount),
      },
      stream: {
        ok: streamGeneration.ok === true,
        citationCount: num(streamGeneration.citationCount),
      },
    },
    toolSurface: {
      inspected: toolSurface.inspected === true,
      enabledCount: num(toolSurface.enabledCount),
      verdict: typeof toolSurface.verdict === 'string' ? toolSurface.verdict : 'unknown',
    },
    transport: {
      https: transport.https === true,
      insecureOverride: transport.insecureOverride === true,
    },
  };
}

/**
 * Prove the engine that is about to serve is the one the evidence was gathered
 * from — against the EVIDENCE, not against the environment.
 *
 * The previous check asked the adapter what it had been configured with and
 * compared that to the same variables the adapter was configured from. That is
 * a tautology: it passes against an empty workspace, against the wrong
 * workspace, and against a credential that can read the whole instance,
 * because none of those facts are inputs to it. It cannot fail for any reason
 * that matters, which is the most expensive kind of green.
 */
export async function verifyKnowledgeAttestation(
  engine: ConversationEngine,
  evidence: KnowledgeEvidence,
  options: {
    maxAgeMs?: number;
    expectedCredentialId?: string;
    expectedWorkspaceId?: string;
    expectedCorpusGeneration?: string;
    allowInsecureTransport?: boolean;
  } = {},
): Promise<void> {
  const actual = await engine.attestKnowledgeCredential();
  const reasons: string[] = [];

  if (evidence.schema !== 'channel.ai.kb-evidence/2') reasons.push('unrecognised evidence schema');
  if (actual.credentialId !== evidence.credentialId) {
    reasons.push('the serving credential is not the one the evidence was produced with');
  }
  if (options.expectedCredentialId && evidence.credentialId !== options.expectedCredentialId) {
    reasons.push('the evidence credential is not the operator-approved credential');
  }
  if (actual.spaceId !== evidence.workspaceSlug) {
    reasons.push('the serving workspace is not the one the evidence was produced against');
  }
  if (!evidence.workspaceId) reasons.push('the evidence names no workspace id');
  if (options.expectedWorkspaceId && evidence.workspaceId !== options.expectedWorkspaceId) {
    reasons.push('the serving workspace id does not match the evidence');
  }
  if (!evidence.corpusGeneration) reasons.push('the evidence names no corpus generation');
  if (
    options.expectedCorpusGeneration &&
    evidence.corpusGeneration !== options.expectedCorpusGeneration
  ) {
    reasons.push('the serving corpus generation does not match the evidence');
  }
  if (Number(actual.rotationCounter) !== Number(evidence.rotationCounter)) {
    reasons.push('credential rotation counter does not match the evidence');
  }
  // The positive control is the part the old check had no equivalent of: an
  // empty workspace authenticates perfectly and answers nothing.
  if (!evidence.positiveControl?.retrieved || evidence.positiveControl.resultCount < 1) {
    reasons.push('no positive-control retrieval; an empty corpus cannot be ready');
  }
  if (Number(evidence.positiveControl?.approvedSourceCount ?? 0) < 1) {
    reasons.push('the positive control returned no approved source');
  }
  if (evidence.generationControl?.sync?.ok !== true) {
    reasons.push('synchronous generation did not complete');
  }
  if (Number(evidence.generationControl?.sync?.citationCount ?? 0) < 1) {
    reasons.push('synchronous generation returned no citation');
  }
  if (evidence.generationControl?.stream?.ok !== true) {
    reasons.push('streaming generation did not complete');
  }
  if (Number(evidence.generationControl?.stream?.citationCount ?? 0) < 1) {
    reasons.push('streaming generation returned no citation');
  }
  if (evidence.toolSurface?.inspected !== true) reasons.push('tool surface was never inspected');
  if (evidence.toolSurface?.verdict !== 'none') {
    reasons.push('the workspace has an agent or tool surface enabled');
  }
  if (evidence.transport?.https !== true && options.allowInsecureTransport !== true) {
    reasons.push('evidence was gathered over plaintext');
  }

  const maxAgeMs = options.maxAgeMs;
  if (maxAgeMs !== undefined) {
    const age = Date.now() - Date.parse(evidence.recordedAt);
    if (!Number.isFinite(age) || age < 0 || age > maxAgeMs) {
      reasons.push('the evidence is older than the accepted window');
    }
  }

  if (reasons.length > 0) {
    throw new Error(
      `refusing to serve; knowledge evidence is not acceptable:\n${reasons.map((r) => `  - ${r}`).join('\n')}`,
    );
  }
}

export async function processOne(
  store: AiStorePort,
  engine: ConversationEngine,
  config: WorkerConfig,
): Promise<'idle' | 'processed' | 'retried' | 'dead_letter'> {
  const item = await store.claimNextOutbox(config.leaseSeconds);
  if (!item) return 'idle';
  return handleOutboxItem(store, engine, config, item);
}

function retrySeconds(attempts: number) {
  return Math.min(60, 2 ** Math.min(attempts, 5));
}

/** Run one claimed job to its end. The pool claims; this never reads the queue. */
export async function handleOutboxItem(
  store: AiStorePort,
  engine: ConversationEngine,
  config: WorkerConfig,
  item: OutboxItem,
): Promise<'processed' | 'retried' | 'dead_letter'> {
  try {
    if (item.type === 'start_run') {
      await startRun(store, engine, item, config);
    } else if (item.type === 'cancel_run') {
      await cancelRun(store, engine, item);
    } else {
      throw new WorkerFailure('unavailable', `handler_not_configured:${item.type}`);
    }
    await store.completeOutbox(item.id, item.claimEpoch);
    return 'processed';
  } catch (caught) {
    const failure = normalizeFailure(caught);
    console.error(
      JSON.stringify({
        level: 'error',
        event: 'outbox_attempt_failed',
        itemType: item.type,
        attempt: item.attempts,
        category: failure.category,
        stage: failure.message,
        ...(caught instanceof EngineError && caught.safeDetail
          ? { detail: caught.safeDetail }
          : {}),
      }),
    );
    // ONE transaction. These were two statements: the outbox row committed as
    // permanently dead-lettered, and only then was the run failed. Anything
    // that stopped the process in between — a crash, a lost connection, a
    // container restart — left a conversation pointing at a run no worker would
    // ever claim, with the visitor watching a spinner that never resolves.
    const disposition = await store.failOutboxAttempt({
      id: item.id,
      claimEpoch: item.claimEpoch,
      category: failure.category,
      delaySeconds: retrySeconds(item.attempts),
      maxAttempts: config.maxAttempts,
      runId: item.runId,
      type: item.type,
      failurePayload: { category: failure.category },
    });
    return disposition === 'dead_letter' ? 'dead_letter' : 'retried';
  }
}

async function startRun(
  store: AiStorePort,
  engine: ConversationEngine,
  item: OutboxItem,
  config: WorkerConfig,
): Promise<void> {
  const runId = item.runId;
  if (!runId) throw new WorkerFailure('invalid_request', 'start_run_without_run');
  // A paused worker may resume after another worker acquired the same outbox item.
  const claim = await workerStage('claim_run', () =>
    store.claimRun(runId, { id: item.id, claimEpoch: item.claimEpoch }),
  );
  if (!claim) return;
  if (claim.reclaimed) {
    // The previous owner lost its outbox lease. Incrementing claim_epoch above
    // fences any zombie; this worker cannot resume the old HTTP stream, so it
    // terminalizes instead of creating a duplicate provider generation.
    await workerStage('terminalize_reclaimed_run', () =>
      store.terminalizeRun({
        runId,
        reason: 'reclaimed',
        claimEpoch: claim.claimEpoch,
        failurePayload: { category: 'transient' },
      }),
    );
    return;
  }
  const context = await workerStage('load_run_context', () => store.getRunExecutionContext(runId));
  if (!context) throw new WorkerFailure('invalid_request', 'run_context_missing');
  const controller = new AbortController();
  // Our own deadline and an unreadable fence are failures to terminalize; other
  // aborts mean the run was cancelled or fenced off, and its owner has already
  // terminalized it.
  let timedOut = false;
  let fenceUnreadable = false;
  const deadline = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, config.maxStreamDurationMs);
  const stopWatching = watchRunFence(store, context, controller, () => {
    fenceUnreadable = true;
  });
  const fenced = {
    conversationId: context.conversationId,
    runId: context.runId,
    expectedControlVersion: context.controlVersion,
    claimEpoch: context.claimEpoch,
  };
  const answerStream = new GroundedAnswerStream(config.approvedSourcePrefix);
  const publishSentence = async (
    text: string,
    citations: import('@vibelingan-channel/ai-engine/port').EngineCitation[],
  ) => {
    controller.signal.throwIfAborted();
    const delta = answerStream.accept(text, citations);
    if (delta === undefined) return;
    if (!(await store.appendEventFenced({ ...fenced, type: 'token', payload: { text: delta } }))) {
      controller.abort();
      controller.signal.throwIfAborted();
    }
  };
  const need: NeedState = isNeedState(context.needState) ? context.needState : EMPTY_NEED;
  const latestVisitorText =
    context.turns.filter((turn) => turn.role === 'visitor').at(-1)?.text ?? '';
  const chinese = /[㐀-鿿]/.test(latestVisitorText);
  const perQuestion = config.maxInputTokensPerQuestion ?? DEFAULT_INPUT_BUDGET.perQuestion;
  // Whatever this run already recorded counts too (a replayed run is
  // terminalized before this point, so normally nothing has been).
  let questionLeft = Math.max(0, perQuestion - context.usage.inputTokens);
  const recordUsage = async (usage: EngineUsage) => {
    questionLeft = Math.max(0, questionLeft - usage.inputTokens);
    await workerStage('record_usage', () => store.addRunUsage(context.runId, usage));
  };
  const built = buildContext({
    turns: context.turns,
    need,
    historyTokens: config.historyTokens ?? DEFAULT_INPUT_BUDGET.historyTokens,
  });
  const limits = () => ({
    maxDeliveredOutputUnits: config.maxDeliveredOutputUnits,
    maxStreamDurationMs: config.maxStreamDurationMs,
    maxToolCalls: config.maxToolCalls,
    maxInputTokens: config.maxInputTokensPerCall ?? DEFAULT_INPUT_BUDGET.perCall,
    questionInputTokens: questionLeft,
  });
  /** The summary and follow-ups proposed with this answer's plan, checked. */
  let nextNeed = need;
  let proposed: RawSuggestion[] = [];
  const suggestionsFor = (raw: readonly RawSuggestion[]) => {
    const shown = publicSuggestions(raw, nextNeed, latestVisitorText);
    return shown.length ? { suggestions: shown } : {};
  };
  const needChange = () => (nextNeed.version !== need.version ? { needState: nextNeed } : {});
  const finishBudgetSpent = () =>
    store.finishRunFenced({
      ...fenced,
      status: 'completed',
      events: [
        {
          type: 'final',
          payload: {
            text: BUDGET_REPLY[chinese ? 'zh' : 'en'],
            kind: 'team_followup',
            ...(needRequirement(nextNeed)
              ? { inquirySuggestion: { requirement: needRequirement(nextNeed) } }
              : {}),
          },
        },
      ],
      ...needChange(),
    });
  const finishProduct = async (action: Parameters<PublicCatalog['execute']>[0]) => {
    const catalog = config.catalog;
    if (!catalog) throw new WorkerFailure('invalid_request', 'catalog_not_configured');
    if (engine instanceof VibeKbEngine)
      await store.appendEventFenced({
        ...fenced,
        type: 'tool.progress',
        payload: { action: 'product_search' },
      });
    let after: CatalogCursor | undefined;
    if (action.kind === 'more') {
      const cursor = await workerStage('load_catalog_cursor', () =>
        store.getCatalogCursor(context.conversationId, action.after),
      );
      // An answer with nothing more to show (or an old one) has no cursor.
      if (!isCatalogCursor(cursor)) {
        await store.finishRunFenced({
          ...fenced,
          status: 'completed',
          events: [
            {
              type: 'final',
              payload: {
                kind: 'no_match',
                text: 'There are no more published options for this request. Ask with a broader product type and I will search again.',
              },
            },
          ],
        });
        return;
      }
      after = cursor;
    }
    const result = await workerStage('read_public_catalog', () =>
      catalog.execute(action, controller.signal, after),
    );
    const explanation =
      engine instanceof VibeKbEngine && context.catalogAction === undefined
        ? await explainCatalog(
            engine,
            {
              operationId: context.operationId,
              conversationRef: context.conversationId,
              turns: preparePublicTurns(built.turns),
              ...(built.memory ? { memory: built.memory } : {}),
              profileId: PRODUCT_PROFILE_ID,
              locale: context.locale,
              limits: { ...limits(), maxToolCalls: 0 },
            },
            result.products,
            controller.signal,
            config.approvedSourcePrefix,
            recordUsage,
            publishSentence,
          )
        : null;
    await store.finishRunFenced({
      ...fenced,
      status: 'completed',
      events: [
        ...(explanation
          ? approvedEvents(explanation, answerStream.delivered)
              .map(storeEvent)
              .filter((event) => event.type !== 'final')
          : []),
        {
          type: 'final',
          payload: {
            ...result,
            ...(explanation ? { text: explanation.text } : {}),
            ...(result.products.length ? suggestionsFor(proposed) : {}),
          },
        },
      ],
      ...needChange(),
    });
  };
  try {
    if (context.catalogAction !== undefined) {
      if (!isCatalogAction(context.catalogAction))
        throw new WorkerFailure('invalid_request', 'invalid_catalog_action');
      await finishProduct(context.catalogAction);
      return;
    }
    const screened = config.catalog ? screenVisitorMessage(context.turns) : null;
    if (screened) {
      // Only the topic is logged, never the message.
      console.info(
        JSON.stringify({ level: 'info', event: 'message_screened', runId, topic: screened }),
      );
      const reply = fixedReply(
        screened,
        latestVisitorText,
        context.locale,
        smallTalkStreak(context.turns),
      );
      await workerStage('finish_screened', () =>
        store.finishRunFenced({
          ...fenced,
          status: 'completed',
          events: [
            {
              type: 'final',
              payload: {
                text: reply.text,
                kind: reply.kind,
                // Worker-only: marks a fixed reply for context and for the BFF.
                screened,
                ...suggestionsFor(reply.suggestions),
              },
            },
          ],
        }),
      );
      return;
    }
    const useBudget = config.catalog !== undefined;
    if (useBudget && questionLeft === 0) {
      await workerStage('finish_budget_spent', finishBudgetSpent);
      return;
    }
    const handle = await workerStage('create_engine_run', () =>
      engine.createRun(
        {
          operationId: context.operationId,
          conversationRef: context.conversationId,
          turns: preparePublicTurns(useBudget ? built.turns : context.turns),
          ...(useBudget && built.memory ? { memory: built.memory } : {}),
          profileId: config.catalog ? PRODUCT_PROFILE_ID : config.profileId,
          locale: context.locale,
          limits: useBudget
            ? limits()
            : {
                maxDeliveredOutputUnits: config.maxDeliveredOutputUnits,
                maxStreamDurationMs: config.maxStreamDurationMs,
                maxToolCalls: config.maxToolCalls,
              },
        },
        controller.signal,
      ),
    );
    await workerStage('record_engine_handle', () =>
      store.recordEngineHandle({
        conversationId: context.conversationId,
        runId: context.runId,
        operationId: context.operationId,
        engineRunId: handle.engineRunId,
      }),
    );

    for await (const rawEvent of engine.streamRun(handle, controller.signal)) {
      if (!(await workerStage('check_run_fence', () => store.isRunCommitAuthorized(context)))) {
        controller.abort();
        return;
      }
      if (rawEvent.type === 'usage') {
        await recordUsage(rawEvent.usage);
        continue;
      }
      if (rawEvent.type === 'activity') {
        const committed = await store.appendEventFenced({
          ...fenced,
          type: 'tool.progress',
          payload: { action: rawEvent.action },
        });
        if (!committed) {
          controller.abort();
          return;
        }
        continue;
      }

      if (rawEvent.type === 'token' || rawEvent.type === 'citation') {
        // Only evidence-bound, complete answer sentences take the early path.
        // Legacy vendor tokens and late vendor citations remain withheld.
        if (rawEvent.type === 'token' && rawEvent.citations)
          await publishSentence(rawEvent.text, rawEvent.citations);
        continue;
      }

      if (rawEvent.type === 'error') {
        if (rawEvent.safeDetail === QUESTION_BUDGET_EXHAUSTED) {
          await workerStage('finish_budget_spent', finishBudgetSpent);
          return;
        }
        const committed = await workerStage('finish_engine_error', () =>
          store.finishRunFenced({
            ...fenced,
            status: 'failed',
            events: [storeEvent(rawEvent)],
          }),
        );
        if (!committed) {
          controller.abort();
          return;
        }
        return;
      }

      let candidate = rawEvent;
      if (config.catalog) {
        let plan: ReturnType<typeof parseProductPlan>;
        try {
          plan = parseProductPlan(rawEvent.text);
        } catch {
          throw new WorkerFailure('invalid_request', 'invalid_product_plan');
        }
        const extras = planExtras(rawEvent.text);
        proposed = extras.suggestions;
        nextNeed = mergeNeed(need, extras.need, {
          latestVisitorText,
          turn: context.visitorTurn,
          shown: shownProducts(context.turns),
        });
        // Missing evidence is a normal handoff, not a service outage. Publish
        // only the fixed application reply; keep the model's claim withheld.
        if (plan.kind === 'answer' && rawEvent.citations.length === 0) {
          plan = { kind: 'help', topic: 'no_knowledge' };
          proposed = [];
        }
        if (plan.kind === 'search' || plan.kind === 'lookup') {
          await finishProduct(plan);
          return;
        }
        if (plan.kind === 'clarify') {
          await store.finishRunFenced({
            ...fenced,
            status: 'completed',
            events: [
              {
                type: 'final',
                payload: {
                  text: plan.question,
                  kind: 'clarification',
                  ...suggestionsFor(proposed),
                },
              },
            ],
            ...needChange(),
          });
          return;
        }
        if (plan.kind === 'inquiry' || plan.kind === 'help') {
          if (plan.kind === 'inquiry' && plan.productId) {
            const latestProducts = new Map<string, unknown>();
            for (const turn of context.turns) {
              for (const product of turn.publicCatalog?.products ?? [])
                latestProducts.set(product.id, product);
              for (const id of turn.publicCatalog?.unavailableProductIds ?? [])
                latestProducts.delete(id);
            }
            if (!latestProducts.has(plan.productId))
              throw new WorkerFailure('invalid_request', 'inquiry_product_not_in_context');
          }
          const text =
            plan.kind === 'inquiry'
              ? chinese
                ? '我已整理采购需求。请核对需求、填写邮箱，并确认是否交给团队跟进；确认前不会提交。'
                : 'Your purchase requirements are ready to review. Check the details and add your email before confirming. Nothing is submitted yet.'
              : plan.topic === 'greeting'
                ? (FIXED_REPLIES.greeting.replies[0][chinese ? 'zh' : 'en'] as string)
                : plan.topic === 'unsupported'
                  ? chinese
                    ? '这件事超出我目前能处理的范围。我可以帮你查产品、了解服务，或者整理需求交给团队。'
                    : 'I cannot carry out that request. I can help with products, our services, or preparing a requirement for our team.'
                  : chinese
                    ? '这部分需要团队进一步确认。你可以继续说明需求，或核对询盘后交给团队跟进。'
                    : 'Our team needs to confirm that detail. You can describe your needs or review an inquiry for follow-up.';
          await store.finishRunFenced({
            ...fenced,
            status: 'completed',
            events: [
              {
                type: 'final',
                payload: {
                  text,
                  kind:
                    plan.kind === 'help' && plan.topic === 'unsupported'
                      ? 'unsupported'
                      : plan.kind === 'help' && plan.topic === 'greeting'
                        ? 'answer'
                        : 'team_followup',
                  ...(plan.kind === 'inquiry'
                    ? {
                        inquirySuggestion: {
                          requirement: plan.summary,
                          ...(plan.productId ? { productId: plan.productId } : {}),
                        },
                      }
                    : suggestionsFor(proposed)),
                },
              },
            ],
            ...needChange(),
          });
          return;
        }
        candidate = { ...rawEvent, text: plan.text };
      }
      const policyResult = enforceGroundedFinal(candidate, {
        approvedSourcePrefix: config.approvedSourcePrefix,
      });
      const approved =
        policyResult.type === 'final'
          ? {
              ...policyResult,
              citations: normalizeCitations(policyResult.citations, {
                siteOrigin: config.citationSiteOrigin,
              }),
            }
          : policyResult;
      const safeEvents = approvedEvents(approved, answerStream.delivered).map(storeEvent);
      const status = approved.type === 'final' ? 'completed' : 'failed';
      if (status === 'completed' && config.catalog) {
        const final = safeEvents.find((event) => event.type === 'final');
        if (final) Object.assign(final.payload, suggestionsFor(proposed));
      }
      const committed = await workerStage(`finish_${status}`, () =>
        store.finishRunFenced({
          ...fenced,
          status,
          events: safeEvents,
          ...(status === 'completed' ? needChange() : {}),
        }),
      );
      if (!committed) {
        controller.abort();
        return;
      }
      return;
    }
    if (fenceUnreadable) throw new WorkerFailure('transient', 'run_fence_read_failed');
    if (timedOut) throw new WorkerFailure('timeout', 'stream_deadline_exceeded');
    if (!controller.signal.aborted)
      throw new WorkerFailure('transient', 'stream_ended_without_terminal_event');
  } finally {
    clearTimeout(deadline);
    await stopWatching();
    controller.abort();
  }
}

/** The requirement update and follow-ups a plan proposed; invalid parts are dropped. */
function planExtras(text: string): {
  need: ReturnType<typeof parseNeedUpdate>;
  suggestions: RawSuggestion[];
} {
  const plan: unknown = JSON.parse(text);
  return isRecord(plan)
    ? { need: parseNeedUpdate(plan.need), suggestions: parseSuggestions(plan.suggestions) }
    : { need: undefined, suggestions: [] };
}

/** Every product card the model saw in this request's turns, by id. */
function shownProducts(turns: RunExecutionContext['turns']): Map<string, string> {
  const shown = new Map<string, string>();
  for (const turn of turns)
    for (const product of turn.publicCatalog?.products ?? []) shown.set(product.id, product.name);
  return shown;
}

/** Check cancellation even when a provider is not sending any frames. */
function watchRunFence(
  store: AiStorePort,
  context: RunExecutionContext,
  controller: AbortController,
  onReadFailure: () => void,
) {
  const watch = new AbortController();
  const task = (async () => {
    while (!watch.signal.aborted) {
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          watch.signal.removeEventListener('abort', finish);
          resolve();
        };
        const timer = setTimeout(finish, 200);
        watch.signal.addEventListener('abort', finish, { once: true });
      });
      if (watch.signal.aborted) return;
      try {
        if (!(await store.isRunCommitAuthorized(context))) {
          controller.abort();
          return;
        }
      } catch {
        // Unknown is not cancelled: the run still needs a terminal state.
        onReadFailure();
        controller.abort();
        return;
      }
    }
  })();
  return async () => {
    watch.abort();
    await task;
  };
}

async function workerStage<T>(stage: string, operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (caught) {
    if (caught instanceof WorkerFailure || caught instanceof EngineError) throw caught;
    throw new WorkerFailure('transient', stage);
  }
}

function approvedEvents(terminal: EngineEvent, delivered = ''): EngineEvent[] {
  if (terminal.type !== 'final') return [terminal];
  // Already delivered sentences must not be appended twice. A policy replacement
  // is published by the final event, which replaces the visible partial answer.
  const remaining = terminal.text.startsWith(delivered)
    ? terminal.text.slice(delivered.length)
    : '';
  const tokens: EngineEvent[] = remaining ? [{ type: 'token', text: remaining }] : [];
  const citations: EngineEvent[] = terminal.citations.map((citation) => ({
    type: 'citation',
    citation,
  }));
  return [...tokens, ...citations, terminal];
}

function storeEvent(event: EngineEvent): {
  type: 'token' | 'citation' | 'final' | 'error';
  payload: Record<string, unknown>;
} {
  if (
    event.type !== 'token' &&
    event.type !== 'citation' &&
    event.type !== 'final' &&
    event.type !== 'error'
  ) {
    throw new WorkerFailure('invalid_request', 'unsupported_engine_event');
  }
  const payload =
    event.type === 'token'
      ? { text: event.text }
      : event.type === 'citation'
        ? {
            sourceId: event.citation.sourceId,
            title: event.citation.title,
            ...(event.citation.url ? { url: event.citation.url } : {}),
          }
        : event.type === 'final'
          ? { text: event.text }
          : { category: event.category, retriable: event.retriable };
  return { type: event.type, payload };
}

async function cancelRun(
  store: AiStorePort,
  engine: ConversationEngine,
  item: OutboxItem,
): Promise<void> {
  if (!item.runId) return;
  const handle = await store.getEngineHandle(item.runId);
  if (handle && engine.capabilities.supportsOutOfBandStop) {
    await engine.cancelRun(handle);
  }
  await store.terminalizeRun({
    runId: item.runId,
    reason: 'cancel_requested',
  });
}

export interface WorkerHealthServerOptions {
  wake?: WorkerWake;
  protocol?: WakeProtocol;
  /** False until startup has reached the knowledge base and the database. */
  isStarted?: () => boolean;
}

export function createWorkerHealthServer(
  store: AiStorePort,
  engine: ConversationEngine,
  options: WorkerHealthServerOptions = {},
): Server {
  return createServer(async (request, response) => {
    if (
      request.method === 'POST' &&
      request.url === '/internal/jobs/wake' &&
      options.wake &&
      options.protocol
    ) {
      request.resume();
      if (!options.isStarted?.()) {
        response.writeHead(503).end();
        return;
      }
      const hint = request.headers['x-chat-wake'];
      const action = typeof hint === 'string' && options.protocol.accept(hint);
      if (!action || typeof hint !== 'string') {
        response.writeHead(403).end();
        return;
      }
      if (action !== 'duplicate') options.wake.confirmLink();
      if (action === 'job') options.wake.receiveJob();
      response.writeHead(204, { 'x-chat-received': options.protocol.receipt(hint) }).end();
      return;
    }
    if (request.method !== 'GET') {
      response.writeHead(404).end();
      return;
    }

    // Liveness answers "is this process up", never "is it able to work".
    // Checking the database here means a database blip restarts a perfectly
    // healthy container, and the restart cannot fix the database.
    if (request.url === '/healthz') {
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ status: 'live', service: 'channel-ai-worker' }));
      return;
    }

    if (request.url !== '/readyz') {
      response.writeHead(404).end();
      return;
    }

    // Still starting: the process is alive and waiting out an outage, but it
    // has not reached the knowledge base and the database yet.
    if (options.isStarted && !options.isStarted()) {
      response.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ status: 'starting' }));
      return;
    }

    // Readiness checks EVERY dependency the worker needs to answer, and says
    // 503 when one is down, so the platform stops sending it work instead of
    // letting every run fail against an engine that is not there.
    try {
      const database = await store.health();
      const engineHealth = await engine.health();
      const status = engineHealth.status === 'live' ? 200 : 503;
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ status: engineHealth.status, database }));
    } catch {
      response.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ status: 'unavailable' }));
    }
  });
}

class WorkerFailure extends Error {
  readonly category: string;

  constructor(category: string, safeDetail: string) {
    super(safeDetail);
    this.category = category;
  }
}

function normalizeFailure(caught: unknown): WorkerFailure {
  if (caught instanceof WorkerFailure) return caught;
  if (caught instanceof EngineError)
    return new WorkerFailure(caught.category, 'engine_operation_failed');
  return new WorkerFailure('transient', 'worker_operation_failed');
}

function envNumber(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`invalid_${name}`);
  return value;
}

function envNonNegativeNumber(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`invalid_${name}`);
  return value;
}

async function delay(ms: number, signal?: AbortSignal): Promise<void> {
  try {
    await pause(ms, undefined, { signal });
  } catch (error) {
    if (!signal?.aborted) throw error;
  }
}

/**
 * How old knowledge-base evidence may be when the worker starts. Every deploy
 * records fresh evidence; 30 days covers a restart long after the last one.
 */
export const KB_EVIDENCE_MAX_AGE_MS_DEFAULT = 30 * 24 * 60 * 60 * 1000;

const MAX_BACKOFF_MS = 30_000;

/**
 * Whether a startup failure is an outage worth waiting out rather than a
 * mistake. The database or the knowledge base being briefly unreachable passes
 * on its own; stale evidence, a wrong key or an enabled agent surface does not.
 */
export function isRetryableStartupError(error: unknown): boolean {
  if (isDatabaseUnavailable(error)) return true;
  if (error instanceof EngineError) {
    return (
      error.category === 'transient' ||
      error.category === 'timeout' ||
      error.category === 'unavailable'
    );
  }
  return error instanceof TypeError && /fetch failed/i.test(error.message);
}

function logFailure(event: string, error: unknown, extra: Record<string, unknown> = {}): void {
  let code: string | null = null;
  if (error instanceof EngineError) code = error.category;
  else if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
    code = error.code;
  }
  console.error(JSON.stringify({ level: 'error', event, code, ...extra }));
}

/** Run one startup step until it succeeds, waiting out outages and stopping on mistakes. */
async function retryStartupStep(
  event: string,
  step: () => Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  for (let attempt = 1; !signal.aborted; attempt += 1) {
    try {
      await step();
      return;
    } catch (error) {
      if (!isRetryableStartupError(error)) throw error;
      logFailure(event, error, { attempt });
      await delay(Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** Math.min(attempt - 1, 5)), signal);
    }
  }
}

/**
 * How often a resting pool asks the database for work. Every empty poll is one
 * billed read, around the clock: 1 s is 86,400 reads a day for one instance.
 */
export const IDLE_POLL_MS = 1_000;
export const RECOVERY_POLL_MS = 15_000;

/**
 * How long after its last job the pool keeps asking at `pollMs`. A visitor in
 * a conversation asks again within minutes, and should not wait for a resting
 * poll each time.
 */
export const ACTIVE_WINDOW_MS = 120_000;

export interface WorkerLoopOptions<T = OutboxItem> {
  wake?: Pick<WorkerWake, 'connected' | 'wait' | 'notify'>;
  /** Ask the store for the next job; null when nothing is due. */
  claim: () => Promise<T | null>;
  /** Run one claimed job to its end. */
  handle: (item: T) => Promise<unknown>;
  /** Pause between empty polls while the pool is active. */
  pollMs: number;
  /** Pause between empty polls while resting. Never shorter than `pollMs`. */
  idlePollMs?: number;
  /** See ACTIVE_WINDOW_MS. */
  activeWindowMs?: number;
  now?: () => number;
  shouldStop: () => boolean;
  sleep?: (ms: number) => Promise<void>;
  /** Must not throw; if it does, the pool ends with that error. */
  onError?: (error: unknown, databaseUnavailable: boolean) => void;
}

// Keep headroom in the shared ten-connection store pool. This is a per-process cap.
function checkConcurrency(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 8) {
    throw new Error('invalid_AI_WORKER_CONCURRENCY');
  }
  return value;
}

/**
 * The worker's main loop: ONE poller claims jobs and up to `concurrency` of
 * them run at once. It used to be `concurrency` loops that each polled on
 * their own, so an idle worker read the database `concurrency` times per
 * `pollMs` all day (4 loops at 250 ms: 1.38 million reads a day).
 *
 * With a wake link, a committed job or a freed slot interrupts the wait.
 * A sweep recovers missed notifications. During rollout a worker that has
 * not heard from a new BFF yet keeps the previous resting interval.
 * Without a link the pool is active while a job runs and for `activeWindowMs` after the last
 * one, and polls every `pollMs`; otherwise it rests and polls every
 * `idlePollMs`. A found job is followed by the next poll at once, so jobs
 * queued together are claimed one after another with no pause in between.
 *
 * One poll at a time: a poll that hangs holds up new jobs until the store
 * gives up on it (the document store after 5 s, then one more try), where the
 * other loops used to carry on. Running jobs are not affected.
 *
 * A failed poll is logged and retried after a growing pause instead of ending
 * the process: while the database is out every poll fails the same way, and
 * exiting would only have CloudRun restart the worker into the same outage.
 */
export async function runWorkerPool<T = OutboxItem>(
  options: WorkerLoopOptions<T>,
  concurrency = 1,
): Promise<void> {
  const slots = checkConcurrency(concurrency);
  const sleep = options.sleep ?? delay;
  const now = options.now ?? Date.now;
  const onError =
    options.onError ??
    ((error: unknown, databaseUnavailable: boolean) =>
      logFailure('worker_iteration_failed', error, { databaseUnavailable }));
  const idlePollMs = Math.max(options.pollMs, options.idlePollMs ?? IDLE_POLL_MS);
  const activeWindowMs = options.activeWindowMs ?? ACTIVE_WINDOW_MS;
  const running = new Set<Promise<void>>();
  let lastWorkAt = Number.NEGATIVE_INFINITY;
  let failedClaims = 0;
  const reporterFailures: unknown[] = [];

  // The stop check comes only before a claim: a job that a claim already
  // returned is always handled, or it would sit leased until the lease expires.
  while (!options.shouldStop() && reporterFailures.length === 0) {
    if (running.size >= slots) {
      await Promise.race(running);
      continue;
    }
    let item: T | null;
    try {
      item = await options.claim();
      failedClaims = 0;
    } catch (error) {
      failedClaims += 1;
      onError(error, isDatabaseUnavailable(error));
      await sleep(Math.min(MAX_BACKOFF_MS, options.pollMs * 2 ** Math.min(failedClaims, 10)));
      continue;
    }
    if (item !== null) {
      const claimed = item;
      lastWorkAt = now();
      // A failed job is reported and its slot freed; the store has already
      // rescheduled it, or its lease runs out and it is claimed again.
      const task: Promise<void> = Promise.resolve()
        .then(() => options.handle(claimed))
        .then(
          () => undefined,
          (error: unknown) => onError(error, isDatabaseUnavailable(error)),
        )
        .catch((error: unknown) => {
          reporterFailures.push(error);
        })
        .finally(() => {
          lastWorkAt = now();
          running.delete(task);
          // The transaction may also have promoted the next queued turn.
          options.wake?.notify();
        });
      running.add(task);
      continue;
    }
    if (options.wake) {
      await options.wake.wait(options.wake.connected() ? RECOVERY_POLL_MS : idlePollMs);
      continue;
    }
    const active = running.size > 0 || now() - lastWorkAt < activeWindowMs;
    await sleep(active ? options.pollMs : idlePollMs);
  }
  // Let running answers finish before the caller retires the store.
  await Promise.all(running);
  if (reporterFailures.length > 0) throw reporterFailures[0];
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const engine = engineFromEnvironment();
  assertEngineUsable(engine.capabilities, {
    // The worker persists the run before any provider call. A reclaimed
    // RUNNING item increments claim_epoch and fails closed; it never replays
    // create/stream. This is the durable compensation for non-idempotent APIs.
    operationIdMappingLayerConfigured: true,
    unrecordedHandleRecoveryConfigured: true,
    answerPolicyRequiresCitations: true,
    knowledgeSourceConfigured: true,
  });
  if ((process.env.AI_ENGINE_ID ?? 'fake') === 'anythingllm') {
    // Load the evidence a real probe produced, and check the engine against
    // THAT. Reading the expected values out of the same environment the adapter
    // was built from proved only that two copies of one variable agree.
    const evidenceJson = process.env.AI_KB_EVIDENCE_JSON?.trim();
    const evidencePath = process.env.AI_KB_EVIDENCE_FILE?.trim();
    if (!evidenceJson && !evidencePath) {
      throw new Error('AI_KB_EVIDENCE_JSON or AI_KB_EVIDENCE_FILE is required for AnythingLLM');
    }
    let evidenceSource: string;
    let serialized: string;
    let evidence: KnowledgeEvidence;
    try {
      if (evidenceJson) {
        evidenceSource = 'AI_KB_EVIDENCE_JSON';
        serialized = evidenceJson;
      } else if (evidencePath) {
        evidenceSource = evidencePath;
        serialized = await readFile(evidencePath, 'utf8');
      } else {
        throw new Error('knowledge evidence location disappeared during startup');
      }
      const raw: unknown = JSON.parse(serialized);
      evidence = parseKnowledgeEvidence(raw, evidenceSource);
    } catch (caught) {
      const detail = caught instanceof Error ? caught.message : 'unreadable';
      throw new Error(
        `refusing to serve; knowledge evidence is unusable (${detail}). Run \`pnpm test:ai:kb\` with AI_KB_EVIDENCE_FILE set against the approved workspace first.`,
      );
    }
    await verifyKnowledgeAttestation(engine, evidence, {
      maxAgeMs: envNumber('AI_KB_EVIDENCE_MAX_AGE_MS', KB_EVIDENCE_MAX_AGE_MS_DEFAULT),
      expectedCredentialId: requiredEnv('AI_KNOWLEDGE_CREDENTIAL_ID'),
      expectedWorkspaceId: requiredEnv('KB_WORKSPACE_ID'),
      expectedCorpusGeneration: requiredEnv('AI_CORPUS_GENERATION'),
      allowInsecureTransport: process.env.ALLOW_INSECURE_KB === 'true',
    });
    if (!(engine instanceof AnythingLlmEngine)) {
      throw new Error('AnythingLLM engine construction mismatch');
    }
  }
  const config = validateWorkerConfig({
    ...(process.env.AI_PUBLIC_CATALOG_ORIGIN
      ? { catalog: new PublicCatalog(process.env.AI_PUBLIC_CATALOG_ORIGIN) }
      : {}),
    pollMs: envNumber('AI_WORKER_POLL_MS', 250),
    leaseSeconds: envNumber('AI_WORKER_LEASE_SECONDS', 90),
    maxAttempts: envNumber('AI_WORKER_MAX_ATTEMPTS', 5),
    profileId: process.env.AI_PROFILE_ID ?? 'channel-public-v1',
    // The env var keeps its deployed name; the field does not. This bounds what
    // the worker RECEIVES, not what the vendor generates or bills — engines in
    // this protocol family accept a per-run token field, return success, and
    // ignore it. Renamed from maxOutputTokens, which promised the second thing.
    maxDeliveredOutputUnits: envNumber('AI_MAX_OUTPUT_TOKENS', 4096),
    maxStreamDurationMs: envNumber('AI_MAX_STREAM_DURATION_MS', 55_000),
    maxToolCalls: envNonNegativeNumber('AI_MAX_TOOL_CALLS', engine instanceof VibeKbEngine ? 8 : 0),
    approvedSourcePrefix: process.env.AI_APPROVED_SOURCE_PREFIX ?? 'channelkb',
    citationSiteOrigin: process.env.AI_SITE_ORIGIN ?? 'http://localhost:4321',
    historyTokens: envNumber('AI_HISTORY_TOKENS', DEFAULT_INPUT_BUDGET.historyTokens),
    maxInputTokensPerCall: envNumber('AI_MAX_INPUT_TOKENS_PER_CALL', DEFAULT_INPUT_BUDGET.perCall),
    maxInputTokensPerQuestion: envNumber(
      'AI_MAX_INPUT_TOKENS_PER_QUESTION',
      DEFAULT_INPUT_BUDGET.perQuestion,
    ),
  });
  const concurrency = checkConcurrency(envNumber('AI_WORKER_CONCURRENCY', 1));
  const runtime = selectAiStore(process.env, createDocumentStore);
  const { store } = runtime;

  // Answer health checks before anything that can wait on an outage, so the
  // platform sees a live process that is not ready yet, not a container that
  // never opened its port.
  let started = false;
  const stopping = new AbortController();
  const protocol = createWakeProtocol(process.env);
  const wake = protocol ? new WorkerWake() : undefined;
  const healthServer = createWorkerHealthServer(store, engine, {
    isStarted: () => started,
    ...(wake && protocol ? { wake, protocol } : {}),
  });
  healthServer.listen(envNumber('PORT', 8080), '0.0.0.0');
  const shutdown = (): void => {
    started = false;
    stopping.abort();
    wake?.notify();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);

  if (engine instanceof AnythingLlmEngine) {
    await retryStartupStep(
      'knowledge_base_unreachable',
      async () => {
        const surface = await engine.inspectToolSurface();
        if (!surface.known) {
          // A rejected key is a mistake to stop on; a timeout or a server error
          // is an outage to wait out.
          if (/status 40[13]/.test(surface.detail)) {
            throw new Error(
              `refusing to serve; the knowledge base rejected the key (${surface.detail})`,
            );
          }
          throw new EngineError('unavailable', { safeDetail: surface.detail });
        }
        // An enabled agent surface is a mistake, and this throws for it.
        await assertNoToolSurface(async () => surface);
      },
      stopping.signal,
    );
  }
  if (engine instanceof VibeKbEngine) {
    await retryStartupStep(
      'public_knowledge_unreachable',
      async () => {
        await engine.verifyKnowledge();
      },
      stopping.signal,
    );
  }

  let databaseReady = false;
  try {
    await runtime.ready({
      signal: stopping.signal,
      onRetry: (attempt, error) => logFailure('database_unavailable', error, { attempt }),
    });
    databaseReady = true;
  } catch (error) {
    if (!stopping.signal.aborted) throw error;
  }

  if (databaseReady && runtime.candidate && !stopping.signal.aborted) {
    // Even with zero HTTP traffic a running pool would claim jobs immediately.
    console.log(JSON.stringify({ level: 'info', event: 'worker_candidate_checked' }));
    await new Promise<void>((resolve) => {
      if (stopping.signal.aborted) resolve();
      else stopping.signal.addEventListener('abort', () => resolve(), { once: true });
    });
  } else if (databaseReady && !runtime.candidate && !stopping.signal.aborted) {
    started = true;
    console.log(JSON.stringify({ level: 'info', event: 'worker_started', concurrency }));
    // One aggregate per instance. Empty claims are application-level checks,
    // not an invoice: SDK retries and reads in other services are separate.
    const summary =
      wake &&
      setInterval(() => {
        console.log(
          JSON.stringify({
            level: 'info',
            event: 'worker_queue_window',
            linked: wake.connected(),
            ...wake.takeCounts(),
          }),
        );
      }, 300_000).unref();
    await runWorkerPool(
      {
        claim: async () => {
          const item = await store.claimNextOutbox(config.leaseSeconds);
          wake?.recordClaim(item !== null);
          return item;
        },
        ...(wake ? { wake } : {}),
        handle: async (item) => {
          const result = await handleOutboxItem(store, engine, config, item);
          if (wake && result === 'retried') {
            setTimeout(() => wake.notify(), retrySeconds(item.attempts) * 1000).unref();
          }
        },
        pollMs: config.pollMs,
        shouldStop: () => stopping.signal.aborted,
        sleep: (ms) => delay(ms, stopping.signal),
      },
      concurrency,
    );
    clearInterval(summary);
  }

  // Finish outstanding work and health requests before retiring the shared pool.
  await new Promise<void>((resolve) => healthServer.close(() => resolve()));
  await store.close();
}

export function engineFromEnvironment(): ConversationEngine {
  const engineId = process.env.AI_ENGINE_ID ?? 'fake';
  if (engineId === 'fake') {
    return new FakeEngine({
      citations: [
        {
          sourceId: 'channelkb-g1-local-public-faq',
          // Named the way the approved corpus names its documents, because the
          // answer gate only grounds on that namespace. A fixture that would be
          // refused in production is a fixture that proves nothing.
          title: 'channelkb-g1-local-public-faq',
          retrievedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      // A harmless synthetic source outside the public namespace gives the
      // process-level acceptance test a deterministic way to prove the final
      // publication gate fired. The production workspace stays public-only;
      // it is never polluted with a fake internal document just to make a
      // security observer turn green.
      citationScenarios: [
        {
          whenMessageIncludes: 'gateway test document',
          citations: [
            {
              sourceId: 'acceptance-unapproved-fixture',
              title: 'Acceptance-only unapproved fixture',
              retrievedAt: '2026-01-01T00:00:00.000Z',
            },
          ],
        },
      ],
    });
  }
  if (engineId === 'vibekb') {
    const thinkingMode = process.env.AI_MODEL_THINKING_MODE;
    if (thinkingMode !== undefined && thinkingMode !== 'enabled' && thinkingMode !== 'disabled')
      throw new Error('invalid_AI_MODEL_THINKING_MODE');
    const reasoningEffort = process.env.AI_MODEL_REASONING_EFFORT;
    if (
      reasoningEffort !== undefined &&
      reasoningEffort !== 'low' &&
      reasoningEffort !== 'high' &&
      reasoningEffort !== 'max'
    )
      throw new Error('invalid_AI_MODEL_REASONING_EFFORT');
    const outputTokenLimit = process.env.AI_MAX_OUTPUT_TOKENS
      ? Math.min(envNumber('AI_MAX_OUTPUT_TOKENS', 4096), 4096)
      : undefined;
    return new VibeKbEngine({
      modelBaseUrl: requiredEnv('AI_MODEL_BASE_URL'),
      model: requiredEnv('AI_MODEL_ID'),
      modelApiKey: requiredEnv('AI_MODEL_API_KEY'),
      ...(outputTokenLimit !== undefined ? { outputTokenLimit } : {}),
      ...(thinkingMode ? { thinkingMode } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      provenance: provenanceFromEnvironment(),
      knowledge: {
        url: requiredEnv('VIBEKB_MCP_URL'),
        apiKey: requiredEnv('VIBEKB_PUBLIC_API_KEY'),
        sourcePrefix: process.env.AI_APPROVED_SOURCE_PREFIX ?? 'channelkb',
        allowLocalHttp: process.env.VIBEKB_MCP_ALLOW_LOOPBACK_HTTP === '1',
      },
    });
  }
  if (engineId !== 'anythingllm') throw new Error(`unsupported_AI_ENGINE_ID:${engineId}`);
  const baseUrl = requiredEnv('KB_BASE_URL');
  const apiKey = requiredEnv('KB_API_KEY');
  const workspaceSlug = requiredEnv('KB_WORKSPACE_SLUG');
  return new AnythingLlmEngine({
    baseUrl,
    apiKey,
    workspaceSlug,
    // The knowledge base holds an INSTANCE-WIDE developer token, not a
    // workspace-scoped read-only one: the same authenticated surface can read
    // system configuration and enumerate workspaces. Plain HTTP puts that
    // bearer in cleartext on the network path, and the supplied hosted KB was
    // found on exactly that footing on 2026-08-25. Remote HTTP therefore has to
    // be asked for by name, once, in a file that is not production.
    allowInsecureRemoteHttp: process.env.ALLOW_INSECURE_KB === 'true',
    engineVersion: requiredEnv('AI_ENGINE_VERSION'),
    provenance: provenanceFromEnvironment(),
    citationsVerified: process.env.KB_CITATIONS_VERIFIED === '1',
    credentialRotationCounter: envNumber('KB_CREDENTIAL_ROTATION', 1),
  });
}

/**
 * Read the engine's provenance, saying which KIND of artifact it names.
 *
 * The previous contract required AI_ENGINE_IMAGE_DIGEST unconditionally. The
 * knowledge base this now talks to is a Git checkout on a VM, so the only
 * values an operator could supply were a Git SHA or a placeholder — both of
 * them false in a field named for an OCI digest, and false in the direction
 * that makes an audit look successful. `assertProvenance` rejects a commit sha
 * offered as a digest rather than storing it.
 */
export function provenanceFromEnvironment(env: NodeJS.ProcessEnv = process.env): EngineProvenance {
  return provenanceFromEnv(env);
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}
