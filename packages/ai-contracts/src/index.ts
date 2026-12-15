import type { InquiryOutcome, InquiryRejectionReason } from './inquiry.ts';
import { type CatalogAction, isCatalogAction } from './products.ts';
export interface CreateConversationRequest {
  locale?: string;
}

export interface CreateConversationResponse {
  conversationId: string;
  credential: string;
  expiresAt: string;
}

export interface AppendMessageRequest {
  message: string;
  idempotencyKey: string;
  catalogAction?: CatalogAction;
}

export interface AppendMessageResponse {
  messageId: string;
  runId: string | null;
  disposition: 'started' | 'queued' | 'replayed';
}

export interface CancelResponse {
  cancelled: boolean;
}

export type PublicSseEvent =
  | {
      type: 'tool.progress';
      sequence: number;
      action: 'knowledge_search' | 'model_answer' | 'product_search';
    }
  | { type: 'token'; sequence: number; text: string }
  | {
      type: 'citation';
      sequence: number;
      sourceId: string;
      title: string;
      url?: string;
    }
  | { type: 'final'; sequence: number; text: string }
  | { type: 'error'; sequence: number; category: string; retriable: boolean }
  | { type: 'handoff.started'; sequence: number }
  | { type: 'assistant.cancelled'; sequence: number }
  | { type: 'run.failed'; sequence: number; category?: string }
  | { type: 'conversation.closed'; sequence: number };

export type AiApiErrorCode =
  | 'BAD_REQUEST'
  | 'UNAUTHORIZED'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'RATE_LIMITED'
  | 'BUDGET_EXHAUSTED'
  | 'UNAVAILABLE'
  | 'INQUIRY_REJECTED'
  | 'INTERNAL';

export interface AiApiErrorEnvelope {
  error: {
    code: AiApiErrorCode;
    message: string;
    requestId: string;
    /** Inquiry submissions only: whether anything may have been saved. */
    outcome?: InquiryOutcome;
    reason?: InquiryRejectionReason;
  };
}

export function isAppendMessageRequest(value: unknown): value is AppendMessageRequest {
  if (!isRecord(value)) return false;
  return (
    typeof value.message === 'string' &&
    value.message.trim().length > 0 &&
    value.message.length <= 8000 &&
    typeof value.idempotencyKey === 'string' &&
    value.idempotencyKey.length >= 8 &&
    value.idempotencyKey.length <= 128 &&
    (value.catalogAction === undefined || isCatalogAction(value.catalogAction))
  );
}

export function isCreateConversationRequest(value: unknown): value is CreateConversationRequest {
  if (!isRecord(value)) return false;
  return (
    value.locale === undefined ||
    (typeof value.locale === 'string' && /^[a-z]{2}(?:-[A-Z]{2})?$/.test(value.locale))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// End of a normal v2 SSE time window. Older clients ignore comment frames.
// Never include this marker on a terminal event, auth failure or transport fault.
export const CHAT_WINDOW_END_COMMENT = ': channel-v2-window-end';

export {
  type AnswerExtrasV2,
  type ChatTurnV2,
  type ChatEventV2,
  type ConversationSnapshotV2,
  isChatTurnV2,
  isChatEventV2,
  isConversationSnapshotV2,
  isUuid,
  isOperationKey,
} from './chat-v2.ts';
export {
  type PublicProductCard,
  type CatalogAction,
  isCatalogAction,
  isPublicProductCard,
  isProductCards,
  PRODUCT_KINDS,
  PRODUCT_BATCH_SIZE,
  type ProductResultSet,
  isProductResultSet,
  isFeatureList,
  type InquirySuggestion,
  isInquirySuggestion,
  type AnswerSuggestion,
  isAnswerSuggestions,
  MAX_SUGGESTIONS,
} from './products.ts';
