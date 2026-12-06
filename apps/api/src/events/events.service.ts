import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { PrismaClient } from '@rwp/database';
import { WEBHOOK_DATABASE } from '../webhooks/webhook.service';
import type { ListEventsQueryDto } from './dto/list-events-query.dto';

interface EventSummaryRow {
  event_id: string;
  type: string;
  status: string;
  received_at: Date;
  processed_at: Date | null;
  total_attempts: number;
  attempts_in_current_cycle: number;
  max_attempts: number;
  last_error: string | null;
  next_attempt_at: Date | null;
}

interface EventCountRow {
  total: bigint;
}

interface RetryUpdatedRow {
  event_id: string;
  retry_generation: number;
  total_attempts: number;
}

interface EventStatusRow {
  status: string;
}

interface EventSummaryCountsRow {
  total: bigint;
  pending: bigint;
  processing: bigint;
  retry_wait: bigint;
  succeeded: bigint;
  permanently_failed: bigint;
}

@Injectable()
export class EventsService {
  constructor(@Inject(WEBHOOK_DATABASE) private readonly database: PrismaClient) {}

  async summary() {
    const [counts] = await this.database.$queryRaw<EventSummaryCountsRow[]>`
      SELECT
        COUNT(*) AS "total",
        COUNT(*) FILTER (WHERE "status" = 'PENDING'::"webhook_event_status") AS "pending",
        COUNT(*) FILTER (WHERE "status" = 'PROCESSING'::"webhook_event_status") AS "processing",
        COUNT(*) FILTER (WHERE "status" = 'RETRY_WAIT'::"webhook_event_status") AS "retry_wait",
        COUNT(*) FILTER (WHERE "status" = 'SUCCEEDED'::"webhook_event_status") AS "succeeded",
        COUNT(*) FILTER (WHERE "status" = 'PERMANENTLY_FAILED'::"webhook_event_status") AS "permanently_failed"
      FROM "webhook_events"
    `;

    return {
      totalEvents: Number(counts?.total ?? 0n),
      counts: {
        PENDING: Number(counts?.pending ?? 0n),
        PROCESSING: Number(counts?.processing ?? 0n),
        RETRY_WAIT: Number(counts?.retry_wait ?? 0n),
        SUCCEEDED: Number(counts?.succeeded ?? 0n),
        PERMANENTLY_FAILED: Number(counts?.permanently_failed ?? 0n),
      },
    };
  }

  async list(query: ListEventsQueryDto) {
    const offset = (query.page - 1) * query.pageSize;
    const status = query.status ?? null;
    const eventId = query.eventId?.trim() || null;
    const orderId = query.orderId?.trim() || null;
    const search = query.search?.trim() || null;

    const [events, countRows] = await Promise.all([
      this.database.$queryRaw<EventSummaryRow[]>`
        SELECT
          e."event_id",
          e."event_type" AS "type",
          e."status"::text AS "status",
          e."received_at",
          e."processed_at",
          e."total_attempts",
          e."attempts_in_current_cycle",
          e."max_attempts",
          e."last_error",
          e."next_attempt_at"
        FROM "webhook_events" AS e
        WHERE (${status}::text IS NULL OR e."status"::text = ${status})
          AND (${eventId}::text IS NULL OR e."event_id" ILIKE '%' || ${eventId} || '%')
          AND (${orderId}::text IS NULL OR e."payload" #>> '{data,orderId}' ILIKE '%' || ${orderId} || '%')
          AND (
            ${search}::text IS NULL
            OR e."event_id" ILIKE '%' || ${search} || '%'
            OR e."payload" #>> '{data,orderId}' ILIKE '%' || ${search} || '%'
          )
        ORDER BY
          CASE WHEN ${query.sortDirection} = 'ASC' THEN e."received_at" END ASC,
          CASE WHEN ${query.sortDirection} = 'DESC' THEN e."received_at" END DESC,
          e."event_id" DESC
        LIMIT ${query.pageSize} OFFSET ${offset}
      `,
      this.database.$queryRaw<EventCountRow[]>`
        SELECT COUNT(*) AS "total"
        FROM "webhook_events" AS e
        WHERE (${status}::text IS NULL OR e."status"::text = ${status})
          AND (${eventId}::text IS NULL OR e."event_id" ILIKE '%' || ${eventId} || '%')
          AND (${orderId}::text IS NULL OR e."payload" #>> '{data,orderId}' ILIKE '%' || ${orderId} || '%')
          AND (
            ${search}::text IS NULL
            OR e."event_id" ILIKE '%' || ${search} || '%'
            OR e."payload" #>> '{data,orderId}' ILIKE '%' || ${search} || '%'
          )
      `,
    ]);

    return {
      items: events.map((event) => ({
        eventId: event.event_id,
        type: event.type,
        status: event.status,
        receivedAt: event.received_at,
        processedAt: event.processed_at,
        totalAttempts: event.total_attempts,
        attemptsInCurrentCycle: event.attempts_in_current_cycle,
        maxAttempts: event.max_attempts,
        lastError: event.last_error,
        nextAttemptAt: event.next_attempt_at,
      })),
      page: query.page,
      pageSize: query.pageSize,
      total: Number(countRows[0]?.total ?? 0n),
    };
  }

  async getByEventId(eventId: string) {
    const event = await this.database.webhookEvent.findUnique({
      where: { eventId },
      include: {
        attempts: {
          orderBy: { attemptNumber: 'asc' },
          select: {
            attemptNumber: true,
            retryGeneration: true,
            workerId: true,
            startedAt: true,
            finishedAt: true,
            result: true,
            errorMessage: true,
          },
        },
        processedOrder: {
          select: {
            orderId: true,
            processedAt: true,
          },
        },
      },
    });

    if (!event) {
      throw new NotFoundException('Webhook event not found');
    }

    return {
      eventId: event.eventId,
      type: event.eventType,
      payload: event.payload,
      status: event.status,
      receivedAt: event.receivedAt,
      processedAt: event.processedAt,
      totalAttempts: event.totalAttempts,
      attemptsInCurrentCycle: event.attemptsInCurrentCycle,
      retryGeneration: event.retryGeneration,
      maxAttempts: event.maxAttempts,
      lastError: event.lastError,
      nextAttemptAt: event.nextAttemptAt,
      leaseOwner: event.status === 'PROCESSING' ? event.leaseOwner : null,
      leaseExpiresAt: event.status === 'PROCESSING' ? event.leaseExpiresAt : null,
      attempts: event.attempts,
      processedOrder: event.processedOrder,
    };
  }

  async retry(eventId: string) {
    return this.database.$transaction(async (transaction) => {
      const [updated] = await transaction.$queryRaw<RetryUpdatedRow[]>`
        UPDATE "webhook_events"
        SET "status" = 'PENDING'::"webhook_event_status",
            "attempts_in_current_cycle" = 0,
            "retry_generation" = "retry_generation" + 1,
            "next_attempt_at" = NULL,
            "lease_owner" = NULL,
            "lease_token" = NULL,
            "lease_expires_at" = NULL,
            "last_error" = NULL,
            "processed_at" = NULL,
            "updated_at" = clock_timestamp()
        WHERE "event_id" = ${eventId}
          AND "status" = 'PERMANENTLY_FAILED'::"webhook_event_status"
        RETURNING "event_id", "retry_generation", "total_attempts"
      `;

      if (updated) {
        return {
          accepted: true as const,
          eventId: updated.event_id,
          status: 'PENDING' as const,
          retryGeneration: updated.retry_generation,
          attemptsInCurrentCycle: 0,
          totalAttempts: updated.total_attempts,
        };
      }

      const [existing] = await transaction.$queryRaw<EventStatusRow[]>`
        SELECT "status"::text AS "status"
        FROM "webhook_events"
        WHERE "event_id" = ${eventId}
      `;
      if (!existing) {
        throw new NotFoundException('Webhook event not found');
      }

      throw new ConflictException('Only permanently failed events can be retried');
    });
  }
}