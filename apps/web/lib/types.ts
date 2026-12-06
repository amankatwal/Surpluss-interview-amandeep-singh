import type { WebhookEventStatus } from '@rwp/contracts';

export type EventStatus = WebhookEventStatus;

export interface EventSummary {
  eventId: string;
  type: string;
  status: EventStatus;
  receivedAt: string;
  processedAt: string | null;
  totalAttempts: number;
  attemptsInCurrentCycle: number;
  maxAttempts: number;
  lastError: string | null;
  nextAttemptAt: string | null;
}

export interface EventPage {
  items: EventSummary[];
  page: number;
  pageSize: number;
  total: number;
}

export interface EventMetrics {
  totalEvents: number;
  counts: Record<EventStatus, number>;
}

export type AttemptResult =
  | 'PROCESSING'
  | 'SUCCEEDED'
  | 'RETRY_SCHEDULED'
  | 'PERMANENTLY_FAILED'
  | 'LEASE_EXPIRED'
  | 'LOST_LEASE';

export interface ProcessingAttempt {
  attemptNumber: number;
  retryGeneration: number;
  workerId: string;
  startedAt: string;
  finishedAt: string | null;
  result: AttemptResult | string;
  errorMessage: string | null;
}

export interface EventDetail extends EventSummary {
  payload: unknown;
  retryGeneration: number;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  attempts: ProcessingAttempt[];
  processedOrder: { orderId: string; processedAt: string } | null;
}

export interface ApiErrorResponse {
  message?: string | string[];
  statusCode?: number;
}