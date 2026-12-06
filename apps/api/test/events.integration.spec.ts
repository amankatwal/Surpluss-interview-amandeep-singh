import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Module, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@rwp/database';
import type { WebhookRequest } from '@rwp/contracts';
import { EventsController } from '../src/events/events.controller';
import { EventsService } from '../src/events/events.service';
import type { WorkerConfig } from '../../worker/src/config';
import { WorkerRepository } from '../../worker/src/worker.repository';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const eventIds = new Set<string>();
const claimConfig: WorkerConfig = {
  maxAttempts: 5,
  baseRetryDelayMs: 1,
  maxRetryDelayMs: 1,
  retryJitterFactor: 0,
  leaseDurationMs: 5_000,
  leaseHeartbeatIntervalMs: 1_000,
  pollIntervalMs: 1,
};

let applicationClient: PrismaClient;
let verificationClient: PrismaClient;
let app: INestApplication;
let baseUrl: string;

function assertSafeTestDatabaseUrl(databaseUrl: string): void {
  const parsedUrl = new URL(databaseUrl);
  const databaseName = decodeURIComponent(parsedUrl.pathname.slice(1));
  if (databaseUrl === process.env.DATABASE_URL) {
    throw new Error('TEST_DATABASE_URL must not equal DATABASE_URL');
  }
  if (/supabase\.(co|com)$/i.test(parsedUrl.hostname)
    || /pooler\.supabase\.com$/i.test(parsedUrl.hostname)) {
    throw new Error('Events integration tests refuse Supabase hosts');
  }
  if (databaseName !== 'reliable_webhooks_test') {
    throw new Error('TEST_DATABASE_URL must target reliable_webhooks_test');
  }
}

async function requestJson(path: string, method = 'GET'): Promise<{
  status: number;
  body: any;
}> {
  const response = await fetch(new URL(path, baseUrl), { method });
  return { status: response.status, body: await response.json() };
}

async function seedEvent(options: {
  eventId?: string;
  orderId?: string;
  status?: 'PENDING' | 'PROCESSING' | 'SUCCEEDED' | 'PERMANENTLY_FAILED';
  receivedAt?: Date;
  attempts?: number;
  attemptsInCurrentCycle?: number;
  retryGeneration?: number;
  maxAttempts?: number;
  processedAt?: Date | null;
} = {}): Promise<string> {
  const eventId = options.eventId ?? `events-api-test-${randomUUID()}`;
  const orderId = options.orderId ?? `order-${randomUUID()}`;
  const payload: WebhookRequest = {
    eventId,
    type: 'order.created',
    data: { orderId },
  };
  const receivedAt = options.receivedAt ?? new Date();
  const status = options.status ?? 'PENDING';

  await applicationClient.$executeRaw`
    INSERT INTO "webhook_events"
      ("id", "event_id", "event_type", "payload", "status", "received_at", "updated_at",
       "total_attempts", "attempts_in_current_cycle", "retry_generation", "max_attempts", "processed_at")
    VALUES
      (gen_random_uuid(), ${eventId}, 'order.created', ${JSON.stringify(payload)}::jsonb,
       ${status}::"webhook_event_status", ${receivedAt}, ${receivedAt}, ${options.attempts ?? 0},
       ${options.attemptsInCurrentCycle ?? 0}, ${options.retryGeneration ?? 0},
       ${options.maxAttempts ?? 5}, ${options.processedAt ?? null})
  `;
  eventIds.add(eventId);
  return eventId;
}

async function seedAttempt(
  eventId: string,
  options: {
    attemptNumber: number;
    retryGeneration: number;
    workerId: string;
    result: 'RETRY_SCHEDULED' | 'SUCCEEDED' | 'PERMANENTLY_FAILED';
    startedAt: Date;
    finishedAt?: Date;
    errorMessage?: string | null;
  },
): Promise<void> {
  await applicationClient.$executeRaw`
    INSERT INTO "processing_attempts"
      ("id", "event_id", "attempt_number", "retry_generation", "worker_id", "claim_token",
       "started_at", "finished_at", "result", "error_message")
    VALUES
      (gen_random_uuid(), ${eventId}, ${options.attemptNumber}, ${options.retryGeneration},
       ${options.workerId}, ${`fixture-${eventId}-${options.attemptNumber}`}, ${options.startedAt},
       ${options.finishedAt ?? null}, ${options.result}::"processing_attempt_result", ${options.errorMessage ?? null})
  `;
}

async function cleanupFixtures(): Promise<void> {
  for (const eventId of eventIds) {
    await applicationClient.$executeRaw`DELETE FROM "processed_orders" WHERE "event_id" = ${eventId}`;
    await applicationClient.$executeRaw`DELETE FROM "processing_attempts" WHERE "event_id" = ${eventId}`;
    await applicationClient.$executeRaw`DELETE FROM "webhook_events" WHERE "event_id" = ${eventId}`;
  }
  eventIds.clear();
}

if (testDatabaseUrl) {
  assertSafeTestDatabaseUrl(testDatabaseUrl);
}

const databaseDescribe = testDatabaseUrl ? describe : describe.skip;

databaseDescribe('Events API PostgreSQL integration', () => {
  @Module({
    controllers: [EventsController],
    providers: [{
      provide: EventsService,
      useFactory: () => new EventsService(applicationClient),
    }],
  })
  class EventsIntegrationModule {}

  beforeAll(async () => {
    applicationClient = new PrismaClient({ datasources: { db: { url: testDatabaseUrl } } });
    verificationClient = new PrismaClient({ datasources: { db: { url: testDatabaseUrl } } });
    try {
      const [applicationDatabase, verificationDatabase] = await Promise.all([
        applicationClient.$queryRaw<{ database_name: string }[]>`
          SELECT current_database() AS "database_name"
        `,
        verificationClient.$queryRaw<{ database_name: string }[]>`
          SELECT current_database() AS "database_name"
        `,
      ]);
      if (applicationDatabase[0]?.database_name !== 'reliable_webhooks_test'
        || verificationDatabase[0]?.database_name !== 'reliable_webhooks_test') {
        throw new Error('Unexpected database name');
      }
    } catch {
      await Promise.all([applicationClient.$disconnect(), verificationClient.$disconnect()]);
      throw new Error('Could not connect to isolated reliable_webhooks_test');
    }

    app = await NestFactory.create(EventsIntegrationModule, { logger: false });
    app.useGlobalPipes(new ValidationPipe({
      whitelist: false,
      forbidNonWhitelisted: false,
      transform: true,
    }));
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();
  });

  afterEach(cleanupFixtures);

  afterAll(async () => {
    if (app) await app.close();
    if (applicationClient && verificationClient) {
      await Promise.all([applicationClient.$disconnect(), verificationClient.$disconnect()]);
    }
  });

  it('paginates newest-first, filters by status, searches event/order IDs, and reports total count', async () => {
    const newestPending = await seedEvent({
      eventId: `events-api-newest-${randomUUID()}`,
      orderId: 'ORD-PAGE-NEWEST',
      receivedAt: new Date('2026-01-03T00:00:00.000Z'),
    });
    const olderPending = await seedEvent({
      eventId: `events-api-older-${randomUUID()}`,
      orderId: 'ORD-PAGE-OLDER',
      receivedAt: new Date('2026-01-02T00:00:00.000Z'),
    });
    const succeededId = await seedEvent({
      eventId: `events-api-succeeded-${randomUUID()}`,
      orderId: 'ORD-DETAIL-SUCCEEDED',
      status: 'SUCCEEDED',
      receivedAt: new Date('2026-01-04T00:00:00.000Z'),
      processedAt: new Date('2026-01-04T00:01:00.000Z'),
    });

    const pageOne = await requestJson('/events?status=PENDING&page=1&pageSize=1');
    const pageTwo = await requestJson('/events?status=PENDING&page=2&pageSize=1');
    const eventIdSearch = await requestJson(`/events?eventId=${encodeURIComponent(newestPending)}`);
    const orderIdSearch = await requestJson('/events?orderId=ORD-PAGE-OLDER');
    const genericSearch = await requestJson('/events?search=ORD-PAGE-NEWEST');

    expect(pageOne.status).toBe(200);
    expect(pageOne.body.total).toBe(2);
    expect(pageOne.body.items).toHaveLength(1);
    expect(pageOne.body.items[0].eventId).toBe(newestPending);
    expect(pageOne.body.items[0]).toMatchObject({
      type: 'order.created',
      status: 'PENDING',
      totalAttempts: 0,
      attemptsInCurrentCycle: 0,
      maxAttempts: 5,
    });
    expect(pageTwo.body.total).toBe(2);
    expect(pageTwo.body.items[0].eventId).toBe(olderPending);
    expect(eventIdSearch.body.total).toBe(1);
    expect(eventIdSearch.body.items[0].eventId).toBe(newestPending);
    expect(orderIdSearch.body.total).toBe(1);
    expect(orderIdSearch.body.items[0].eventId).toBe(olderPending);
    expect(genericSearch.body.total).toBe(1);
    expect(genericSearch.body.items[0].eventId).toBe(newestPending);
    expect(pageOne.body.items.some((item: { eventId: string }) => item.eventId === succeededId)).toBe(false);
  });

  it('returns global lifecycle metrics independent of the current list page', async () => {
    await seedEvent({ status: 'PENDING' });
    await seedEvent({ status: 'PROCESSING' });
    await seedEvent({ status: 'SUCCEEDED' });
    await seedEvent({ status: 'PERMANENTLY_FAILED' });

    const response = await requestJson('/events/summary');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      totalEvents: 4,
      counts: {
        PENDING: 1,
        PROCESSING: 1,
        RETRY_WAIT: 0,
        SUCCEEDED: 1,
        PERMANENTLY_FAILED: 1,
      },
    });
  });

  it('returns zeroed global metrics when the event table is empty', async () => {
    const response = await requestJson('/events/summary');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      totalEvents: 0,
      counts: { PENDING: 0, PROCESSING: 0, RETRY_WAIT: 0, SUCCEEDED: 0, PERMANENTLY_FAILED: 0 },
    });
  });

  it('returns full event details, ordered attempts, and processed-order information', async () => {
    const eventId = await seedEvent({
      eventId: `events-api-detail-${randomUUID()}`,
      orderId: 'ORD-DETAIL-1',
      status: 'SUCCEEDED',
      attempts: 2,
      attemptsInCurrentCycle: 2,
      retryGeneration: 1,
      processedAt: new Date('2026-02-01T00:02:00.000Z'),
    });
    await seedAttempt(eventId, {
      attemptNumber: 1,
      retryGeneration: 1,
      workerId: 'unit-worker-a',
      result: 'RETRY_SCHEDULED',
      startedAt: new Date('2026-02-01T00:00:00.000Z'),
      finishedAt: new Date('2026-02-01T00:00:01.000Z'),
      errorMessage: 'temporary failure',
    });
    await seedAttempt(eventId, {
      attemptNumber: 2,
      retryGeneration: 1,
      workerId: 'unit-worker-b',
      result: 'SUCCEEDED',
      startedAt: new Date('2026-02-01T00:01:00.000Z'),
      finishedAt: new Date('2026-02-01T00:02:00.000Z'),
    });
    await applicationClient.$executeRaw`
      INSERT INTO "processed_orders" ("id", "order_id", "event_id", "processed_at")
      VALUES (gen_random_uuid(), 'ORD-DETAIL-1', ${eventId}, '2026-02-01T00:02:00Z')
    `;

    const response = await requestJson(`/events/${encodeURIComponent(eventId)}`);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      eventId,
      type: 'order.created',
      status: 'SUCCEEDED',
      totalAttempts: 2,
      attemptsInCurrentCycle: 2,
      retryGeneration: 1,
      maxAttempts: 5,
      leaseOwner: null,
      leaseExpiresAt: null,
      payload: { data: { orderId: 'ORD-DETAIL-1' } },
      processedOrder: { orderId: 'ORD-DETAIL-1' },
    });
    expect(response.body.attempts.map((attempt: { attemptNumber: number }) => attempt.attemptNumber))
      .toEqual([1, 2]);
    expect(response.body.attempts[0]).toMatchObject({
      retryGeneration: 1,
      workerId: 'unit-worker-a',
      result: 'RETRY_SCHEDULED',
      errorMessage: 'temporary failure',
    });
    expect(response.body).not.toHaveProperty('leaseToken');
    expect(response.body.attempts[0]).not.toHaveProperty('claimToken');
  });

  it('returns 404 for an event that does not exist', async () => {
    const response = await requestJson(`/events/missing-${randomUUID()}`);
    expect(response.status).toBe(404);
  });

  it('rejects invalid pagination values and limits page size', async () => {
    expect((await requestJson('/events?page=0')).status).toBe(400);
    expect((await requestJson('/events?page=100001')).status).toBe(400);
    expect((await requestJson('/events?pageSize=101')).status).toBe(400);
  });

  it('atomically retries permanent failure and the worker uses the next lifetime attempt number', async () => {
    const eventId = await seedEvent({
      eventId: `events-api-retry-${randomUUID()}`,
      orderId: 'ORD-RETRY-1',
      status: 'PERMANENTLY_FAILED',
      attempts: 2,
      attemptsInCurrentCycle: 2,
      retryGeneration: 1,
      maxAttempts: 2,
    });
    await seedAttempt(eventId, {
      attemptNumber: 1,
      retryGeneration: 1,
      workerId: 'failed-worker-a',
      result: 'PERMANENTLY_FAILED',
      startedAt: new Date('2026-03-01T00:00:00.000Z'),
      finishedAt: new Date('2026-03-01T00:00:01.000Z'),
      errorMessage: 'first failure',
    });
    await seedAttempt(eventId, {
      attemptNumber: 2,
      retryGeneration: 1,
      workerId: 'failed-worker-b',
      result: 'PERMANENTLY_FAILED',
      startedAt: new Date('2026-03-01T00:01:00.000Z'),
      finishedAt: new Date('2026-03-01T00:01:01.000Z'),
      errorMessage: 'retry budget exhausted',
    });

    const response = await requestJson(`/events/${encodeURIComponent(eventId)}/retry`, 'POST');
    const [resetState] = await verificationClient.$queryRaw<{
      status: string;
      attempts_in_current_cycle: number;
      retry_generation: number;
      total_attempts: number;
      last_error: string | null;
      next_attempt_at: Date | null;
      lease_owner: string | null;
      lease_token: string | null;
      lease_expires_at: Date | null;
    }[]>`
      SELECT "status"::text, "attempts_in_current_cycle", "retry_generation", "total_attempts",
             "last_error", "next_attempt_at", "lease_owner", "lease_token", "lease_expires_at"
      FROM "webhook_events" WHERE "event_id" = ${eventId}
    `;
    const [attemptCount] = await verificationClient.$queryRaw<{ count: bigint }[]>`
      SELECT COUNT(*) AS "count" FROM "processing_attempts" WHERE "event_id" = ${eventId}
    `;

    expect(response.status).toBe(202);
    expect(response.body).toEqual({
      accepted: true,
      eventId,
      status: 'PENDING',
      retryGeneration: 2,
      attemptsInCurrentCycle: 0,
      totalAttempts: 2,
    });
    expect(resetState).toMatchObject({
      status: 'PENDING',
      attempts_in_current_cycle: 0,
      retry_generation: 2,
      total_attempts: 2,
      last_error: null,
      next_attempt_at: null,
      lease_owner: null,
      lease_token: null,
      lease_expires_at: null,
    });
    expect(Number(attemptCount?.count)).toBe(2);

    const claim = await new WorkerRepository(verificationClient).claimNext('retry-integration-worker', claimConfig);
    expect(claim).toMatchObject({ eventId, attemptNumber: 3, attemptsInCurrentCycle: 1 });
    const [newAttempt] = await verificationClient.$queryRaw<{
      attempt_number: number;
      retry_generation: number;
    }[]>`
      SELECT "attempt_number", "retry_generation"
      FROM "processing_attempts"
      WHERE "event_id" = ${eventId} AND "attempt_number" = 3
    `;
    expect(newAttempt).toEqual({ attempt_number: 3, retry_generation: 2 });
  });

  it.each(['SUCCEEDED', 'PROCESSING'] as const)(
    'returns 409 when an event in %s state is manually retried',
    async (status: 'SUCCEEDED' | 'PROCESSING') => {
      const eventId = await seedEvent({
        eventId: `events-api-retry-conflict-${randomUUID()}`,
        status,
      });
      const response = await requestJson(`/events/${encodeURIComponent(eventId)}/retry`, 'POST');
      expect(response.status).toBe(409);
    },
  );

  it('returns 404 when manually retrying a missing event', async () => {
    const response = await requestJson(`/events/missing-${randomUUID()}/retry`, 'POST');
    expect(response.status).toBe(404);
  });

  it('allows only one generation increment for concurrent manual retry requests', async () => {
    const eventId = await seedEvent({
      eventId: `events-api-retry-concurrent-${randomUUID()}`,
      status: 'PERMANENTLY_FAILED',
      attempts: 3,
      attemptsInCurrentCycle: 3,
      retryGeneration: 4,
      maxAttempts: 3,
    });
    const responses = await Promise.all([
      requestJson(`/events/${encodeURIComponent(eventId)}/retry`, 'POST'),
      requestJson(`/events/${encodeURIComponent(eventId)}/retry`, 'POST'),
    ]);
    const [state] = await verificationClient.$queryRaw<{
      status: string;
      retry_generation: number;
      attempts_in_current_cycle: number;
      total_attempts: number;
    }[]>`
      SELECT "status"::text, "retry_generation", "attempts_in_current_cycle", "total_attempts"
      FROM "webhook_events" WHERE "event_id" = ${eventId}
    `;

    expect(responses.map((response) => response.status).sort()).toEqual([202, 409]);
    expect(state).toEqual({
      status: 'PENDING',
      retry_generation: 5,
      attempts_in_current_cycle: 0,
      total_attempts: 3,
    });
  });
});