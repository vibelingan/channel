import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import {
  CHAT_WINDOW_END_COMMENT,
  PRODUCT_KINDS,
  isAnswerSuggestions,
  isInquirySuggestion,
  isProductCards,
  isProductResultSet,
} from '@vibelingan-channel/ai-contracts';
import {
  type AiApiErrorCode,
  type AiApiErrorEnvelope,
  type AnswerExtrasV2,
  type AppendMessageResponse,
  type ChatTurnV2,
  type ConversationSnapshotV2,
  type CreateConversationResponse,
  type PublicSseEvent,
  isAppendMessageRequest,
  isCreateConversationRequest,
  isOperationKey,
  isUuid,
} from '@vibelingan-channel/ai-contracts';
import { isInquirySubmission } from '@vibelingan-channel/ai-contracts/inquiry';
import {
  type EngineProvenance,
  provenanceFromEnv,
} from '@vibelingan-channel/ai-engine/capabilities';
import {
  type AiStorePort,
  type EventRow,
  type SnapshotRow,
  createDocumentStore,
  createWakeProtocol,
  isDatabaseUnavailable,
  selectAiStore,
} from '@vibelingan-channel/ai-store';
import {
  type InquiryClient,
  InquiryRejected,
  InquirySubmissionChanged,
  configuredInquiryClient,
} from './inquiry-client.ts';
import { workerLink } from './worker-wake.ts';

export interface AiBffConfig {
  allowedOrigins: ReadonlySet<string>;
  credentialTtlSeconds: number;
  engineId: string;
  engineVersion: string;
  /** What produced the answers this BFF records. Must match the worker's. */
  engineProvenance?: EngineProvenance;
  globalRequestsPerMinute: number;
  ipRequestsPerMinute: number;
  /** Limits on new questions, which are what cost a model call. Absent: none. */
  questionLimits?: QuestionLimits;
  ipHashSecret: string;
  trustProxy: boolean;
  ssePollMs: number;
  sseHeartbeatMs: number;
  sseMaxDurationMs: number;
}

export interface QuestionLimits {
  perConversationPerMinute: number;
  perConversationPerDay: number;
  perIpPerDay: number;
  /** Refusals in one cooldown window before the conversation waits out the window. */
  refusalsBeforeCooldown: number;
  cooldownSeconds: number;
  /**
   * After this many idle answers in a row (fixed small-talk replies or
   * out-of-scope refusals), further questions also share a small allowance:
   * `idleQuestionsPerWindow` per `idleWindowSeconds`. The window is short on
   * purpose: a visitor who comes back with a real question waits minutes, not
   * hours, and the first answer that is not idle ends it. Unset: no allowance.
   */
  idleRepliesBeforeSlowdown?: number;
  idleQuestionsPerWindow?: number;
  idleWindowSeconds?: number;
}

/** The composer allows this much; a longer question is refused, not cut. */
export const MAX_QUESTION_CHARS = 2000;

export interface AiBffServerOptions {
  inquiryClient?: InquiryClient;
  wake?: Pick<ReturnType<typeof workerLink>, 'connected' | 'notify'>;
  /**
   * False while startup is still waiting for the database. Until then every
   * route except liveness answers 503, so a visitor gets "try again shortly"
   * rather than a failure from a store that has not been migrated yet.
   */
  isReady?: () => boolean;
}

export function createAiBffServer(
  store: AiStorePort,
  config: AiBffConfig,
  options: AiBffServerOptions = {},
): Server {
  return createServer(async (request, response) => {
    const requestId = randomUUID();
    try {
      if (!applyCors(request, response, config.allowedOrigins)) return;
      if (request.method === 'OPTIONS') {
        response.writeHead(204).end();
        return;
      }

      const url = new URL(request.url ?? '/', 'http://ai-bff.local');

      const v2 = url.pathname.startsWith('/api/ai/v2/');
      if (v2) {
        response.setHeader('Cache-Control', 'private, no-store');
        url.pathname = url.pathname.replace('/api/ai/v2/', '/api/ai/');
      }

      // Liveness: unauthenticated, no dependencies. It answers "is this process
      // up", never "is it able to serve". Calling the database here means a
      // database blip restarts a healthy container, and the restart cannot fix
      // the database — so the outage gets longer, not shorter.
      if (request.method === 'GET' && url.pathname === '/api/ai/healthz') {
        json(response, 200, { status: 'live', service: 'channel-ai-bff' });
        return;
      }

      // Readiness: every dependency this service needs in order to answer, and
      // a 503 when one is not there, so the platform takes a broken instance
      // out of rotation instead of routing visitors to it. It returns only safe
      // status — never a host, path or credential.
      if (request.method === 'GET' && url.pathname === '/api/ai/readyz') {
        if (options.isReady && !options.isReady()) {
          json(response, 503, { status: 'starting' });
          return;
        }
        try {
          const database = await store.health();
          json(response, 200, {
            status: 'ready',
            database,
            service: 'channel-ai-bff',
            ...(options.wake ? { workerWake: options.wake.connected() } : {}),
          });
        } catch {
          json(response, 503, { status: 'unavailable', database: 'unavailable' });
        }
        return;
      }

      if (options.isReady && !options.isReady()) {
        unavailable(response, requestId);
        return;
      }

      const sourceIp = clientIp(request, config.trustProxy);
      const sourceKey = createHmac('sha256', config.ipHashSecret).update(sourceIp).digest('hex');
      const globalLimit = await store.reserveRateLimit({
        bucketKey: 'global',
        windowSeconds: 60,
        limit: config.globalRequestsPerMinute,
      });
      const ipLimit = await store.reserveRateLimit({
        bucketKey: `ip:${sourceKey}`,
        windowSeconds: 60,
        limit: config.ipRequestsPerMinute,
      });
      if (!globalLimit.allowed || !ipLimit.allowed) {
        response.setHeader('Retry-After', '60');
        error(response, 429, 'RATE_LIMITED', 'Too many requests', requestId);
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/ai/conversations') {
        const body = await readJson(request);
        if (!isCreateConversationRequest(body)) {
          error(response, 400, 'BAD_REQUEST', 'Invalid conversation request', requestId);
          return;
        }
        const credential = randomBytes(32).toString('base64url');
        const expiresAt = new Date(Date.now() + config.credentialTtlSeconds * 1000);
        const conversation = await store.createConversationWithCredential(
          body.locale ?? 'en',
          hashCredential(credential),
          expiresAt,
        );
        const payload: CreateConversationResponse = {
          conversationId: conversation.id,
          credential,
          expiresAt: expiresAt.toISOString(),
        };
        json(response, 201, payload);
        return;
      }

      const route = conversationRoute(url.pathname);
      if (!route) {
        error(response, 404, 'NOT_FOUND', 'Route not found', requestId);
        return;
      }
      if (!(await authorizeConversation(request, store, route.conversationId))) {
        error(response, 401, 'UNAUTHORIZED', 'Conversation credential is invalid', requestId);
        return;
      }

      if (v2 && request.method === 'POST' && route.action === 'inquiries') {
        if (!options.inquiryClient) {
          error(response, 404, 'NOT_FOUND', 'Inquiry submission is not enabled', requestId);
          return;
        }
        const body = await readJson(request, 32768);
        if (!isInquirySubmission(body)) {
          error(
            response,
            400,
            'BAD_REQUEST',
            'Confirm the inquiry details and contact permission',
            requestId,
            { outcome: 'not_started', reason: 'INVALID_DETAILS' },
          );
          return;
        }
        try {
          const receipt = await options.inquiryClient.submit({
            schemaVersion: '1',
            conversationId: route.conversationId,
            submission: body,
          });
          json(response, 200, receipt);
        } catch (e) {
          if (e instanceof InquiryRejected)
            error(response, 422, 'INQUIRY_REJECTED', 'The inquiry was not saved', requestId, {
              outcome: 'not_started',
              reason: e.reason,
            });
          else
            error(
              response,
              e instanceof InquirySubmissionChanged ? 409 : 503,
              e instanceof InquirySubmissionChanged ? 'CONFLICT' : 'UNAVAILABLE',
              'The original inquiry result could not be confirmed',
              requestId,
              { outcome: 'unknown' },
            );
        }
        return;
      }

      if (request.method === 'POST' && route.action === 'messages') {
        const body = await readJson(request);
        if (
          !isAppendMessageRequest(body) ||
          (v2 && !isOperationKey(body.idempotencyKey)) ||
          (!v2 && isAppendMessageRequest(body) && body.catalogAction !== undefined)
        ) {
          error(response, 400, 'BAD_REQUEST', 'Invalid message request', requestId);
          return;
        }
        const question = body.message.trim();
        if (v2 && question.length > MAX_QUESTION_CHARS) {
          error(response, 400, 'BAD_REQUEST', 'Shorten the question and send it again', requestId);
          return;
        }
        const limits = config.questionLimits;
        const input = {
          conversationId: route.conversationId,
          idempotencyKey: body.idempotencyKey,
          content: question,
          engineId: config.engineId,
          engineVersion: config.engineVersion,
          ...(config.engineProvenance ? { provenance: config.engineProvenance } : {}),
          ...(v2 ? { strictReplay: true, catalogAction: body.catalogAction } : {}),
        };
        // A document-store transaction admits the turn and accounts for it once.
        // Keep the existing check for stores without atomic admission.
        const admit = async () => {
          if (limits && store.appendVisitorMessageLimited)
            return store.appendVisitorMessageLimited(input, { sourceKey, limits });
          if (limits && !(await store.getChatTurn(input.conversationId, input.idempotencyKey))) {
            const wait = await questionWait(store, limits, input.conversationId, sourceKey);
            if (wait) return { wait };
          }
          return store.appendVisitorMessage(input);
        };
        const accepted = await admit();
        if ('wait' in accepted) {
          const { wait } = accepted;
          // Only the rule and the length are logged, never the question.
          console.info(
            JSON.stringify({
              level: 'info',
              requestId,
              code: 'question_limited',
              rule: wait.rule,
              length: question.length,
            }),
          );
          response.setHeader('Retry-After', String(wait.seconds));
          error(response, 429, 'RATE_LIMITED', 'Too many questions', requestId);
          return;
        }
        // Only a committed, new run has a job to pick up. A queued follow-up
        // is promoted and signalled by the finishing worker.
        if (accepted.run && !accepted.replayed) void options.wake?.notify();
        const payload: AppendMessageResponse = {
          messageId: accepted.messageId,
          runId: accepted.run?.id ?? null,
          disposition: accepted.replayed ? 'replayed' : accepted.run ? 'started' : 'queued',
        };
        if (v2) {
          const state = await store.getChatTurn(route.conversationId, body.idempotencyKey);
          json(response, accepted.replayed ? 200 : 202, state);
          return;
        }
        json(response, accepted.replayed ? 200 : 202, payload);
        return;
      }

      if (v2 && route.operationKey) {
        const state = await store.getChatTurn(route.conversationId, route.operationKey);
        if (!state) {
          error(response, 404, 'NOT_FOUND', 'Turn not found', requestId);
          return;
        }
        if (request.method === 'GET' && route.action === 'turn') {
          json(response, 200, state);
          return;
        }
        if (request.method === 'POST' && route.action === 'turn_cancel') {
          const body = await readJson(request);
          if (
            !body ||
            typeof body !== 'object' ||
            !('runId' in body) ||
            !isUuid(body.runId) ||
            !('controlVersion' in body) ||
            typeof body.controlVersion !== 'number' ||
            !Number.isSafeInteger(body.controlVersion) ||
            body.controlVersion < 1
          ) {
            error(response, 400, 'BAD_REQUEST', 'Invalid cancellation', requestId);
            return;
          }
          if (
            !(await store.cancelChatTurn(
              route.conversationId,
              route.operationKey,
              body.runId,
              body.controlVersion,
            ))
          ) {
            error(response, 409, 'CONFLICT', 'Turn changed', requestId);
            return;
          }
          void options.wake?.notify();
          json(response, 202, await store.getChatTurn(route.conversationId, route.operationKey));
          return;
        }
      }
      if (!v2 && request.method === 'POST' && route.action === 'cancel') {
        const conversation = await store.getConversation(route.conversationId);
        if (!conversation) {
          error(response, 404, 'NOT_FOUND', 'Conversation not found', requestId);
          return;
        }
        const cancelled = await store.requestCancellation(
          route.conversationId,
          conversation.controlVersion,
        );
        if (cancelled) void options.wake?.notify();
        json(response, cancelled ? 202 : 200, { cancelled });
        return;
      }

      if (v2 && request.method === 'GET' && route.action === 'snapshot') {
        json(
          response,
          200,
          conversationSnapshot(
            route.conversationId,
            await store.getConversationSnapshot(route.conversationId),
          ),
        );
        return;
      }

      if (request.method === 'GET' && route.action === 'events') {
        let turn: ChatTurnV2 | undefined;
        if (v2) {
          const key = url.searchParams.get('turn');
          if (!isOperationKey(key)) {
            error(response, 400, 'BAD_REQUEST', 'Turn key required', requestId);
            return;
          }
          const found = await store.getChatTurn(route.conversationId, key);
          if (!found?.runId) {
            error(response, 404, 'NOT_FOUND', 'Run not found', requestId);
            return;
          }
          turn = found;
        }
        await streamEvents(request, response, store, route.conversationId, config, turn);
        return;
      }

      error(response, 404, 'NOT_FOUND', 'Route not found', requestId);
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : 'unknown';
      if (message === 'body_too_large' || message === 'invalid_json') {
        error(response, 400, 'BAD_REQUEST', 'Invalid JSON body', requestId);
      } else if (message === 'conversation_closed') {
        error(response, 409, 'CONFLICT', 'Conversation is closed', requestId);
      } else if (message === 'replay_content_conflict' || message === 'conversation_busy') {
        error(
          response,
          409,
          'CONFLICT',
          'This submission changed or another answer is active',
          requestId,
        );
      } else if (isDatabaseUnavailable(caught)) {
        // An outage, not a bug: say so, and say when to try again.
        console.error(JSON.stringify({ level: 'error', requestId, code: 'database_unavailable' }));
        if (!response.headersSent) {
          unavailable(response, requestId);
        } else {
          response.end();
        }
      } else {
        console.error(JSON.stringify({ level: 'error', requestId, code: 'request_failed' }));
        if (!response.headersSent) {
          error(response, 500, 'INTERNAL', 'Request failed', requestId);
        } else {
          response.end();
        }
      }
    }
  });
}

/**
 * Seconds to wait before this conversation may ask again, and which limit
 * applies; null when it may ask now. Every limit is a fixed window that ends
 * by itself, so a visitor who was refused earlier is never blocked for good.
 */
export async function questionWait(
  store: Pick<AiStorePort, 'reserveRateLimit' | 'rateLimitHits' | 'idleAnswerStreak'>,
  limits: QuestionLimits,
  conversationId: string,
  sourceKey: string,
): Promise<{ rule: string; seconds: number } | null> {
  const untilEnd = (windowSeconds: number) =>
    windowSeconds - (Math.floor(Date.now() / 1000) % windowSeconds);
  const refusals = `question-refusals:${conversationId}`;
  if (
    (await store.rateLimitHits(refusals, limits.cooldownSeconds)) >= limits.refusalsBeforeCooldown
  )
    return { rule: 'cooldown', seconds: untilEnd(limits.cooldownSeconds) };
  const windows = [
    [
      'conversation_minute',
      `questions:${conversationId}:minute`,
      60,
      limits.perConversationPerMinute,
    ],
    ['conversation_day', `questions:${conversationId}:day`, 86_400, limits.perConversationPerDay],
    ['ip_day', `questions:ip:${sourceKey}:day`, 86_400, limits.perIpPerDay],
  ] as Array<readonly [string, string, number, number]>;
  const {
    idleRepliesBeforeSlowdown: idleAfter,
    idleQuestionsPerWindow: idleLimit,
    idleWindowSeconds: idleWindow,
  } = limits;
  if (
    idleAfter !== undefined &&
    idleLimit !== undefined &&
    idleWindow !== undefined &&
    (await store.idleAnswerStreak(conversationId, idleAfter)) >= idleAfter
  )
    windows.push(['idle', `questions:${conversationId}:idle`, idleWindow, idleLimit]);
  for (const [rule, bucketKey, windowSeconds, limit] of windows) {
    if ((await store.reserveRateLimit({ bucketKey, windowSeconds, limit })).allowed) continue;
    await store.reserveRateLimit({
      bucketKey: refusals,
      windowSeconds: limits.cooldownSeconds,
      limit: limits.refusalsBeforeCooldown,
    });
    return { rule, seconds: untilEnd(windowSeconds) };
  }
  return null;
}

/** "Try again shortly": the database is out, or startup has not reached it yet. */
function unavailable(response: ServerResponse, requestId: string): void {
  response.setHeader('Retry-After', '5');
  error(response, 503, 'UNAVAILABLE', 'The assistant is temporarily unavailable', requestId);
}

function applyCors(
  request: IncomingMessage,
  response: ServerResponse,
  allowedOrigins: ReadonlySet<string>,
): boolean {
  const origin = request.headers.origin;
  if (!origin) return true;
  if (!allowedOrigins.has(origin)) {
    response.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'Origin denied' } }));
    return false;
  }
  response.setHeader('Access-Control-Allow-Origin', origin);
  response.setHeader('Vary', 'Origin');
  response.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Last-Event-ID');
  response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  // The widget reads Retry-After on 429/503; browsers hide it cross-origin unless exposed.
  response.setHeader('Access-Control-Expose-Headers', 'Retry-After');
  return true;
}

async function authorizeConversation(
  request: IncomingMessage,
  store: AiStorePort,
  conversationId: string,
): Promise<boolean> {
  const authorization = request.headers.authorization;
  if (!authorization?.startsWith('Bearer ')) return false;
  const token = authorization.slice('Bearer '.length);
  if (token.length < 32 || token.length > 128) return false;
  return store.verifyCredential(conversationId, hashCredential(token));
}

function hashCredential(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function conversationRoute(pathname: string): {
  conversationId: string;
  action: 'messages' | 'cancel' | 'events' | 'turn' | 'turn_cancel' | 'inquiries' | 'snapshot';
  operationKey?: string;
} | null {
  const turn = pathname.match(
    /^\/api\/ai\/conversations\/([0-9a-f-]{36})\/turns\/([a-zA-Z0-9_-]{8,128})(\/cancel)?$/,
  );
  if (turn?.[1] && turn[2])
    return {
      conversationId: turn[1],
      operationKey: turn[2],
      action: turn[3] ? 'turn_cancel' : 'turn',
    };
  const match = pathname.match(
    /^\/api\/ai\/conversations\/([0-9a-f-]{36})\/(messages|cancel|events|inquiries|snapshot)$/,
  );
  if (!match?.[1] || !match[2]) return null;
  return {
    conversationId: match[1],
    action: match[2] as 'messages' | 'cancel' | 'events' | 'inquiries' | 'snapshot',
  };
}

async function readJson(request: IncomingMessage, maxBytes = 16384): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) throw new Error('body_too_large');
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as unknown;
  } catch {
    throw new Error('invalid_json');
  }
}

async function streamEvents(
  request: IncomingMessage,
  response: ServerResponse,
  store: AiStorePort,
  conversationId: string,
  config: AiBffConfig,
  turn?: ChatTurnV2,
): Promise<void> {
  response.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  let sequence = parseSequence(request.headers['last-event-id']);
  const startedAt = Date.now();
  let heartbeatAt = startedAt;

  while (!request.destroyed && Date.now() - startedAt < config.sseMaxDurationMs) {
    if (turn && !(await authorizeConversation(request, store, conversationId))) {
      response.end();
      return;
    }
    const events = await store.listEvents(conversationId, sequence);
    for (const event of events) {
      sequence = event.sequence;
      if (turn && event.runId !== turn.runId) continue;
      if (!turn && event.type === 'tool.progress') continue;
      const publicEvent = turn
        ? {
            ...toPublicEvent(event),
            ...(event.type === 'final' ? productFields(event.payload) : {}),
            protocolVersion: 2,
            conversationId,
            messageId: turn.messageId,
            runId: turn.runId,
            controlVersion: turn.controlVersion,
          }
        : toPublicEvent(event);
      response.write(
        `id: ${event.sequence}\nevent: ${event.type}\ndata: ${JSON.stringify(publicEvent)}\n\n`,
      );
      if (
        turn &&
        [
          'final',
          'error',
          'run.failed',
          'assistant.cancelled',
          'handoff.started',
          'conversation.closed',
        ].includes(event.type)
      ) {
        response.end();
        return;
      }
    }
    if (Date.now() - heartbeatAt >= config.sseHeartbeatMs) {
      response.write(': heartbeat\n\n');
      heartbeatAt = Date.now();
    }
    await delay(config.ssePollMs, request);
  }
  if (turn && !request.destroyed) response.write(`${CHAT_WINDOW_END_COMMENT}\n\n`);
  response.end();
}

function toPublicEvent(event: EventRow): PublicSseEvent {
  const sequence = event.sequence;
  switch (event.type) {
    case 'tool.progress': {
      const action = event.payload.action;
      if (action !== 'knowledge_search' && action !== 'model_answer' && action !== 'product_search')
        throw new Error('Invalid public tool progress');
      return { type: 'tool.progress', sequence, action };
    }
    case 'token':
      return { type: 'token', sequence, text: stringField(event.payload, 'text') };
    case 'citation': {
      const url = optionalStringField(event.payload, 'url');
      return {
        type: 'citation',
        sequence,
        sourceId: stringField(event.payload, 'sourceId'),
        title: stringField(event.payload, 'title'),
        ...(url ? { url } : {}),
      };
    }
    case 'final':
      return { type: 'final', sequence, text: stringField(event.payload, 'text') };
    case 'error':
      return {
        type: 'error',
        sequence,
        category: stringField(event.payload, 'category'),
        retriable: event.payload.retriable === true,
      };
    case 'run.failed': {
      const category = optionalStringField(event.payload, 'category');
      return { type: 'run.failed', sequence, ...(category ? { category } : {}) };
    }
    case 'handoff.started':
    case 'assistant.cancelled':
    case 'conversation.closed':
      return { type: event.type, sequence };
  }
}

function stringField(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  return typeof value === 'string' ? value : '';
}

function optionalStringField(payload: Record<string, unknown>, key: string): string | undefined {
  const value = payload[key];
  return typeof value === 'string' ? value : undefined;
}

function parseSequence(value: string | string[] | undefined): number {
  const parsed = Number(Array.isArray(value) ? value[0] : (value ?? 0));
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function delay(ms: number, request: IncomingMessage): Promise<void> {
  return new Promise((resolve) => {
    const onClose = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      request.off('close', onClose);
      resolve();
    }, ms);
    request.once('close', onClose);
  });
}

function clientIp(request: IncomingMessage, trustProxy: boolean): string {
  if (!trustProxy) return request.socket.remoteAddress || 'unknown';
  const forwarded = request.headers['x-forwarded-for'];
  const value = Array.isArray(forwarded) ? forwarded[0] : forwarded?.split(',')[0];
  return value?.trim() || request.socket.remoteAddress || 'unknown';
}

function json(response: ServerResponse, status: number, payload: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(payload));
}

function error(
  response: ServerResponse,
  status: number,
  code: AiApiErrorCode,
  message: string,
  requestId: string,
  inquiry?: Pick<AiApiErrorEnvelope['error'], 'outcome' | 'reason'>,
): void {
  const payload: AiApiErrorEnvelope = { error: { code, message, requestId, ...inquiry } };
  json(response, status, payload);
}

function configFromEnvironment(): AiBffConfig {
  const origins = (process.env.CORS_ALLOWED_ORIGINS ?? 'http://localhost:4321')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  return {
    allowedOrigins: new Set(origins),
    credentialTtlSeconds: numberEnv('AI_CREDENTIAL_TTL_SECONDS', 86_400),
    engineId: process.env.AI_ENGINE_ID ?? 'fake',
    engineVersion: process.env.AI_ENGINE_VERSION ?? '0.1.0',
    // Read through the SAME parser the worker uses, so the two processes cannot
    // disagree about what produced a run: the BFF stamps the row, the worker
    // serves it, and a mismatch would make every run's provenance unfalsifiable.
    ...(process.env.AI_ENGINE_PROVENANCE_KIND
      ? { engineProvenance: provenanceFromEnv(process.env) }
      : {}),
    globalRequestsPerMinute: numberEnv('AI_GLOBAL_REQUESTS_PER_MINUTE', 600),
    ipRequestsPerMinute: numberEnv('AI_IP_REQUESTS_PER_MINUTE', 60),
    questionLimits: {
      perConversationPerMinute: numberEnv('AI_CONVERSATION_QUESTIONS_PER_MINUTE', 6),
      perConversationPerDay: numberEnv('AI_CONVERSATION_QUESTIONS_PER_DAY', 60),
      perIpPerDay: numberEnv('AI_IP_QUESTIONS_PER_DAY', 200),
      refusalsBeforeCooldown: numberEnv('AI_QUESTION_REFUSALS_BEFORE_COOLDOWN', 5),
      cooldownSeconds: numberEnv('AI_QUESTION_COOLDOWN_SECONDS', 600),
      idleRepliesBeforeSlowdown: numberEnv('AI_IDLE_REPLIES_BEFORE_SLOWDOWN', 5),
      idleQuestionsPerWindow: numberEnv('AI_IDLE_QUESTIONS_PER_WINDOW', 3),
      idleWindowSeconds: numberEnv('AI_IDLE_WINDOW_SECONDS', 600),
    },
    ipHashSecret: requiredSecretEnv('AI_IP_HASH_SECRET'),
    trustProxy: process.env.AI_TRUST_PROXY === '1',
    ssePollMs: numberEnv('AI_SSE_POLL_MS', 250),
    sseHeartbeatMs: numberEnv('AI_SSE_HEARTBEAT_MS', 15_000),
    sseMaxDurationMs: numberEnv('AI_SSE_MAX_DURATION_MS', 55_000),
  };
}

function requiredSecretEnv(name: string): string {
  const value =
    process.env[name] ??
    ((process.env.AI_ENGINE_ID ?? 'fake') === 'fake' ? 'local-development-only-secret' : '');
  if (value.length < 24) throw new Error(`${name} is required and must be at least 24 characters`);
  return value;
}

function numberEnv(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`invalid_${name}`);
  return value;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const config = configFromEnvironment();
  const runtime = selectAiStore(process.env, createDocumentStore);
  const { store } = runtime;
  // Listen before waiting on the database. The platform then sees a live
  // process that is not ready yet, and visitors get "try again shortly"
  // instead of a refused connection, for as long as the outage lasts.
  let ready = false;
  const stopping = new AbortController();
  const protocol = createWakeProtocol(process.env);
  const origin = process.env.AI_WORKER_INTERNAL_ORIGIN;
  const wake = origin && protocol ? workerLink(origin, protocol, stopping.signal) : undefined;
  const server = createAiBffServer(store, config, {
    ...(wake ? { wake } : {}),
    isReady: () => ready,
    ...(process.env.AI_INQUIRY_ENABLED === '1'
      ? {
          inquiryClient: configuredInquiryClient(),
        }
      : {}),
  });
  const port = numberEnv('PORT', 8080);
  server.listen(port, '0.0.0.0', () => {
    console.log(JSON.stringify({ level: 'info', event: 'listening', port }));
  });
  const shutdown = (): void => {
    stopping.abort();
    server.close(() => void store.close());
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  try {
    await runtime.ready({
      signal: stopping.signal,
      onRetry: (attempt, error) => {
        const code = error instanceof Error && 'code' in error ? String(error.code) : null;
        console.error(
          JSON.stringify({ level: 'error', event: 'database_unavailable', attempt, code }),
        );
      },
    });
    if (!stopping.signal.aborted) {
      // Successful checks on a candidate do not authorize serving visitors.
      ready = !runtime.candidate;
      if (ready) wake?.start();
      const event = runtime.candidate ? 'bff_candidate_checked' : 'ready';
      console.log(JSON.stringify({ level: 'info', event }));
    }
  } catch (error) {
    if (!stopping.signal.aborted) throw error;
  }
}

/** Same projection as live `final` events: stored payloads never pass through as-is. */
function conversationSnapshot(conversationId: string, rows: SnapshotRow[]): ConversationSnapshotV2 {
  const messages: ConversationSnapshotV2['messages'] = [];
  for (const row of rows) {
    if (row.role === 'visitor' && row.operationKey)
      messages.push({
        role: 'visitor',
        operationKey: row.operationKey,
        runId: row.runId,
        status: row.runStatus ?? 'queued',
        text: row.content,
      });
    else if (row.role === 'assistant' && row.runId)
      messages.push({
        role: 'assistant',
        runId: row.runId,
        text: row.content,
        ...(row.finalPayload ? productFields(row.finalPayload) : {}),
      });
  }
  return { protocolVersion: 2, conversationId, messages };
}

function productFields(payload: Record<string, unknown>): AnswerExtrasV2 {
  // Rebuild cards explicitly: a valid shape does not authorize additional fields.
  const products = isProductCards(payload.products)
    ? payload.products.map((p) => ({
        id: p.id,
        name: p.name,
        summary: p.summary,
        revision: p.revision,
        href: p.href,
        ...(p.imageUrl ? { imageUrl: p.imageUrl } : {}),
        ...(p.retrievedAt ? { retrievedAt: p.retrievedAt } : {}),
        ...(p.toConfirm ? { toConfirm: [...p.toConfirm] } : {}),
      }))
    : undefined;
  // The worker's catalog cursor stays in the stored payload; only this goes out.
  const resultSet = isProductResultSet(payload.resultSet)
    ? { batch: payload.resultSet.batch, hasMore: payload.resultSet.hasMore }
    : undefined;
  const kind = PRODUCT_KINDS.find((value) => value === payload.kind);
  const unavailableProductIds =
    Array.isArray(payload.unavailableProductIds) &&
    payload.unavailableProductIds.length <= 2 &&
    payload.unavailableProductIds.every(
      (id) => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id),
    )
      ? payload.unavailableProductIds
      : undefined;
  const suggestions = isAnswerSuggestions(payload.suggestions)
    ? payload.suggestions.map((s) => ({
        id: s.id,
        label: s.label,
        utterance: s.utterance,
        kind: s.kind,
        baseCriteriaVersion: s.baseCriteriaVersion,
      }))
    : undefined;
  return {
    ...(products ? { products } : {}),
    ...(products && resultSet ? { resultSet } : {}),
    ...(suggestions ? { suggestions } : {}),
    ...(kind ? { kind } : {}),
    ...(unavailableProductIds ? { unavailableProductIds } : {}),
    ...(payload.kind === 'team_followup' && isInquirySuggestion(payload.inquirySuggestion)
      ? {
          inquirySuggestion: {
            requirement: payload.inquirySuggestion.requirement,
            ...(payload.inquirySuggestion.productId
              ? { productId: payload.inquirySuggestion.productId }
              : {}),
          },
        }
      : {}),
  };
}
