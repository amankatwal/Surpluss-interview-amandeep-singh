import { randomUUID } from 'node:crypto';
import { prisma } from '@rwp/database';
import type { PrismaClient } from '@rwp/database';
import type { WorkerConfig } from './config.js';
import { decideFailureOutcome, isAttemptBudgetExhausted } from './retry.js';

export interface ClaimedEvent {
  eventId: string;
  workerId: string;
  leaseToken: string;
  attemptNumber: number;
  attemptsInCurrentCycle: number;
  maxAttempts: number;
  payload: unknown;
}

interface ClaimCandidate {
  event_id: string;
  status: string;
  payload: unknown;
  total_attempts: number;
  attempts_in_current_cycle: number;
  retry_generation: number;
  max_attempts: number;
  lease_token: string | null;
}

export class WorkerRepository {
  constructor(private readonly client: PrismaClient = prisma) {}

  async claimNext(workerId: string, config: WorkerConfig): Promise<ClaimedEvent | null> {
    return this.client.$transaction(async (tx) => {
      while (true) {
        const [candidate] = await tx.$queryRaw<ClaimCandidate[]>`
          SELECT "event_id", "status"::text, "payload", "total_attempts",
                 "attempts_in_current_cycle", "retry_generation", "max_attempts", "lease_token"
          FROM "webhook_events"
          WHERE "status" = 'PENDING'::"webhook_event_status"
             OR ("status" = 'RETRY_WAIT'::"webhook_event_status"
                 AND "next_attempt_at" <= clock_timestamp())
             OR ("status" = 'PROCESSING'::"webhook_event_status"
                 AND "lease_expires_at" <= clock_timestamp())
          ORDER BY "received_at", "event_id"
          FOR UPDATE SKIP LOCKED
          LIMIT 1
        `;

        if (!candidate) {
          return null;
        }

        if (candidate.status === 'PROCESSING') {
          const expiredAttempts = await tx.$queryRaw<{ id: string }[]>`
            UPDATE "processing_attempts"
            SET "result" = 'LEASE_EXPIRED'::"processing_attempt_result",
                "finished_at" = clock_timestamp(),
                "error_message" = 'Lease expired before the attempt completed'
            WHERE "event_id" = ${candidate.event_id}
              AND "claim_token" = ${candidate.lease_token}
              AND "result" = 'PROCESSING'::"processing_attempt_result"
              AND "finished_at" IS NULL
            RETURNING "id"
          `;
          if (expiredAttempts.length !== 1) {
            throw new Error('Expired event did not have exactly one active processing attempt');
          }
        }

        if (isAttemptBudgetExhausted(
          candidate.attempts_in_current_cycle,
          candidate.max_attempts,
          config.maxAttempts,
        )) {
          await tx.$executeRaw`
            UPDATE "webhook_events"
            SET "status" = 'PERMANENTLY_FAILED'::"webhook_event_status",
                "lease_owner" = NULL,
                "lease_token" = NULL,
                "lease_expires_at" = NULL,
                "next_attempt_at" = NULL,
                    "last_error" = COALESCE("last_error", 'Retry budget exhausted before another attempt'),
                "updated_at" = clock_timestamp()
            WHERE "event_id" = ${candidate.event_id}
          `;
                  return null;
        }

        const leaseToken = randomUUID();
        const attemptNumber = candidate.total_attempts + 1;
        const nextCycleAttempt = candidate.attempts_in_current_cycle + 1;

        await tx.$executeRaw`
          UPDATE "webhook_events"
          SET "status" = 'PROCESSING'::"webhook_event_status",
              "total_attempts" = ${attemptNumber},
              "attempts_in_current_cycle" = ${nextCycleAttempt},
              "lease_owner" = ${workerId},
              "lease_token" = ${leaseToken},
              "lease_expires_at" = clock_timestamp() + (${config.leaseDurationMs} * interval '1 millisecond'),
              "next_attempt_at" = NULL,
              "updated_at" = clock_timestamp()
          WHERE "event_id" = ${candidate.event_id}
        `;

        await tx.$executeRaw`
          INSERT INTO "processing_attempts"
            ("id", "event_id", "attempt_number", "retry_generation", "worker_id", "claim_token", "result")
          VALUES
            (gen_random_uuid(), ${candidate.event_id}, ${attemptNumber}, ${candidate.retry_generation},
             ${workerId}, ${leaseToken}, 'PROCESSING'::"processing_attempt_result")
        `;

        return {
          eventId: candidate.event_id,
          workerId,
          leaseToken,
          attemptNumber,
          attemptsInCurrentCycle: nextCycleAttempt,
          maxAttempts: candidate.max_attempts,
          payload: candidate.payload,
        };
      }
    });
  }

  async renewLease(claim: ClaimedEvent, leaseDurationMs: number): Promise<boolean> {
    const rows = await this.client.$queryRaw<{ event_id: string }[]>`
      UPDATE "webhook_events"
      SET "lease_expires_at" = clock_timestamp() + (${leaseDurationMs} * interval '1 millisecond'),
          "updated_at" = clock_timestamp()
      WHERE "event_id" = ${claim.eventId}
        AND "status" = 'PROCESSING'::"webhook_event_status"
        AND "lease_token" = ${claim.leaseToken}
        AND "lease_expires_at" > clock_timestamp()
      RETURNING "event_id"
    `;
    return rows.length === 1;
  }

  async complete(claim: ClaimedEvent, orderId: string): Promise<boolean> {
    return this.client.$transaction(async (tx) => {
      const owned = await tx.$queryRaw<{ event_id: string }[]>`
        SELECT "event_id"
        FROM "webhook_events"
        WHERE "event_id" = ${claim.eventId}
          AND "status" = 'PROCESSING'::"webhook_event_status"
          AND "lease_token" = ${claim.leaseToken}
          AND "lease_expires_at" > clock_timestamp()
        FOR UPDATE
      `;
      if (owned.length !== 1) {
        return false;
      }

      await tx.$executeRaw`
        INSERT INTO "processed_orders" ("id", "order_id", "event_id", "processed_at")
        VALUES (gen_random_uuid(), ${orderId}, ${claim.eventId}, clock_timestamp())
        ON CONFLICT ("event_id") DO NOTHING
      `;

      const events = await tx.$queryRaw<{ event_id: string }[]>`
        UPDATE "webhook_events"
        SET "status" = 'SUCCEEDED'::"webhook_event_status",
            "processed_at" = clock_timestamp(),
            "lease_owner" = NULL,
            "lease_token" = NULL,
            "lease_expires_at" = NULL,
            "next_attempt_at" = NULL,
            "last_error" = NULL,
            "updated_at" = clock_timestamp()
        WHERE "event_id" = ${claim.eventId}
          AND "status" = 'PROCESSING'::"webhook_event_status"
          AND "lease_token" = ${claim.leaseToken}
          AND "lease_expires_at" > clock_timestamp()
        RETURNING "event_id"
      `;
      if (events.length !== 1) {
        throw new Error('Lease expired while committing successful processing');
      }

      const attempts = await tx.$queryRaw<{ id: string }[]>`
        UPDATE "processing_attempts"
        SET "result" = 'SUCCEEDED'::"processing_attempt_result",
            "finished_at" = clock_timestamp(),
            "error_message" = NULL
        WHERE "event_id" = ${claim.eventId}
          AND "claim_token" = ${claim.leaseToken}
          AND "result" = 'PROCESSING'::"processing_attempt_result"
          AND "finished_at" IS NULL
        RETURNING "id"
      `;
      if (attempts.length !== 1) {
        throw new Error('Successful event did not have exactly one active processing attempt');
      }

      return true;
    });
  }

  async fail(
    claim: ClaimedEvent,
    config: WorkerConfig,
    errorMessage: string,
    nextAttemptAt: Date,
  ): Promise<'RETRY_SCHEDULED' | 'PERMANENTLY_FAILED' | 'LOST_LEASE'> {
    return this.client.$transaction(async (tx) => {
      const outcome = decideFailureOutcome(
        claim.attemptsInCurrentCycle,
        claim.maxAttempts,
        config.maxAttempts,
      );
      const eventStatus = outcome === 'PERMANENTLY_FAILED' ? 'PERMANENTLY_FAILED' : 'RETRY_WAIT';
      const retryAt = outcome === 'RETRY_SCHEDULED' ? nextAttemptAt : null;
      const events = await tx.$queryRaw<{ event_id: string }[]>`
        UPDATE "webhook_events"
        SET "status" = ${eventStatus}::"webhook_event_status",
            "next_attempt_at" = ${retryAt},
            "last_error" = ${errorMessage},
            "lease_owner" = NULL,
            "lease_token" = NULL,
            "lease_expires_at" = NULL,
            "updated_at" = clock_timestamp()
        WHERE "event_id" = ${claim.eventId}
          AND "status" = 'PROCESSING'::"webhook_event_status"
          AND "lease_token" = ${claim.leaseToken}
          AND "lease_expires_at" > clock_timestamp()
        RETURNING "event_id"
      `;
      if (events.length !== 1) {
        return 'LOST_LEASE';
      }

      const attempts = await tx.$queryRaw<{ id: string }[]>`
        UPDATE "processing_attempts"
        SET "result" = ${outcome}::"processing_attempt_result",
            "finished_at" = clock_timestamp(),
            "error_message" = ${errorMessage}
        WHERE "event_id" = ${claim.eventId}
          AND "claim_token" = ${claim.leaseToken}
          AND "result" = 'PROCESSING'::"processing_attempt_result"
          AND "finished_at" IS NULL
        RETURNING "id"
      `;
      if (attempts.length !== 1) {
        throw new Error('Failed event did not have exactly one active processing attempt');
      }

      return outcome;
    });
  }
}