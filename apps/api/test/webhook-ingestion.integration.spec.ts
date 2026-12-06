import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Module, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@rwp/database';
import type { PrismaClient as PrismaClientType } from '@rwp/database';
import type { WebhookRequest } from '@rwp/contracts';
import { WebhookService } from '../src/webhooks/webhook.service';
import { WebhooksController } from '../src/webhooks/webhooks.controller';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const eventIds = new Set<string>();
let applicationClient: PrismaClient;
let verificationClient: PrismaClient;
let app: INestApplication | undefined;
let baseUrl: string;

function assertSafeTestDatabaseUrl(databaseUrl: string): void {
  const parsedUrl = new URL(databaseUrl);
  const databaseName = decodeURIComponent(parsedUrl.pathname.slice(1));
  if (databaseUrl === process.env.DATABASE_URL) {
    throw new Error('TEST_DATABASE_URL must not equal DATABASE_URL');
  }
  if (/supabase\.(co|com)$/i.test(parsedUrl.hostname)
    || /pooler\.supabase\.com$/i.test(parsedUrl.hostname)) {
    throw new Error('API integration tests refuse Supabase hosts');
  }
  if (databaseName !== 'reliable_webhooks_test') {
    throw new Error('TEST_DATABASE_URL must target reliable_webhooks_test');
  }
}

function newTestClient(): PrismaClient {
  if (!testDatabaseUrl) {
    throw new Error('TEST_DATABASE_URL is required');
  }
  return new PrismaClient({ datasources: { db: { url: testDatabaseUrl } } });
}

async function postWebhook(
  url: string,
  request: WebhookRequest,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(new URL('/webhooks', url), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(request),
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

async function countEvents(eventId: string): Promise<number> {
  const [row] = await verificationClient.$queryRaw<{ count: bigint }[]>`
    SELECT COUNT(*) AS "count" FROM "webhook_events" WHERE "event_id" = ${eventId}
  `;
  if (!row) throw new Error('Missing event count result');
  return Number(row.count);
}

async function countChildRows(
  table: 'processing_attempts' | 'processed_orders',
  eventId: string,
): Promise<number> {
  const [row] = table === 'processing_attempts'
    ? await verificationClient.$queryRaw<{ count: bigint }[]>`
      SELECT COUNT(*) AS "count" FROM "processing_attempts" WHERE "event_id" = ${eventId}
    `
    : await verificationClient.$queryRaw<{ count: bigint }[]>`
      SELECT COUNT(*) AS "count" FROM "processed_orders" WHERE "event_id" = ${eventId}
    `;
  if (!row) throw new Error('Missing child row count result');
  return Number(row.count);
}

@Module({
  controllers: [WebhooksController],
  providers: [{
    provide: WebhookService,
    useFactory: () => new WebhookService(applicationClient),
  }],
})
class PostgreSqlIntegrationModule {}

async function startApplication(module: typeof PostgreSqlIntegrationModule): Promise<INestApplication> {
  const testApp = await NestFactory.create(module, { logger: false });
  testApp.useGlobalPipes(new ValidationPipe({
    whitelist: false,
    forbidNonWhitelisted: false,
    transform: true,
  }));
  await testApp.listen(0, '127.0.0.1');
  return testApp;
}

if (testDatabaseUrl) {
  assertSafeTestDatabaseUrl(testDatabaseUrl);
}

const integrationDescribe = testDatabaseUrl ? describe : describe.skip;

integrationDescribe('Webhook ingestion PostgreSQL integration', () => {
  beforeAll(async () => {
    applicationClient = newTestClient();
    verificationClient = newTestClient();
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
      await Promise.all([
        applicationClient.$disconnect(),
        verificationClient.$disconnect(),
      ]);
      throw new Error('Could not connect to isolated reliable_webhooks_test using TEST_DATABASE_URL');
    }

    app = await startApplication(PostgreSqlIntegrationModule);
    baseUrl = await app.getUrl();
  });

  afterAll(async () => {
    if (app) await app.close();
    if (applicationClient && verificationClient) {
      for (const eventId of eventIds) {
        await applicationClient.$executeRaw`DELETE FROM "processed_orders" WHERE "event_id" = ${eventId}`;
        await applicationClient.$executeRaw`DELETE FROM "processing_attempts" WHERE "event_id" = ${eventId}`;
        await applicationClient.$executeRaw`DELETE FROM "webhook_events" WHERE "event_id" = ${eventId}`;
      }
      await Promise.all([
        applicationClient.$disconnect(),
        verificationClient.$disconnect(),
      ]);
    }
  });

  it('accepts a new webhook and exposes the commit to an independent client', async () => {
    const eventId = `api-integration-new-${randomUUID()}`;
    eventIds.add(eventId);
    const request: WebhookRequest = {
      eventId,
      type: 'order.created',
      data: { orderId: `order-${randomUUID()}`, customerId: 'customer-new' },
    };
    const response = await postWebhook(baseUrl, request);

    expect(response.status).toBe(202);
    expect(response.body).toEqual({ accepted: true, eventId, duplicate: false });
    expect(await countEvents(eventId)).toBe(1);
  });

  it('returns accepted for sequential duplicates and preserves the first payload', async () => {
    const eventId = `api-integration-sequential-${randomUUID()}`;
    eventIds.add(eventId);
    const firstPayload: WebhookRequest = {
      eventId,
      type: 'order.created',
      data: { orderId: `order-first-${randomUUID()}`, customerId: 'first-customer' },
    };
    const first = await postWebhook(baseUrl, firstPayload);
    const duplicate = await postWebhook(baseUrl, {
      eventId,
      type: 'order.updated',
      data: { orderId: `order-second-${randomUUID()}`, customerId: 'second-customer' },
    });
    const [stored] = await verificationClient.$queryRaw<{
      event_type: string;
      payload: WebhookRequest;
    }[]>`
      SELECT "event_type", "payload"
      FROM "webhook_events"
      WHERE "event_id" = ${eventId}
    `;

    expect(first.status).toBe(202);
    expect(first.body).toEqual({ accepted: true, eventId, duplicate: false });
    expect(duplicate.status).toBe(202);
    expect(duplicate.body).toEqual({ accepted: true, eventId, duplicate: true });
    expect(await countEvents(eventId)).toBe(1);
    expect(stored).toEqual({ event_type: 'order.created', payload: firstPayload });
  });

  it('preserves the original payload when a duplicate has different event and data fields', async () => {
    const eventId = `api-integration-first-write-${randomUUID()}`;
    eventIds.add(eventId);
    const original: WebhookRequest = {
      eventId,
      type: 'order.created',
      data: { orderId: 'original-order', customerId: 'original-customer', extra: 'original' },
    };
    await postWebhook(baseUrl, original);
    await postWebhook(baseUrl, {
      eventId,
      type: 'order.cancelled',
      data: { orderId: 'replacement-order', customerId: 'replacement-customer', extra: 'replacement' },
    });

    const [stored] = await verificationClient.$queryRaw<{ payload: WebhookRequest }[]>`
      SELECT "payload" FROM "webhook_events" WHERE "event_id" = ${eventId}
    `;
    expect(stored?.payload).toEqual(original);
    expect(await countEvents(eventId)).toBe(1);
  });

  it('deduplicates concurrent deliveries to one event and one non-duplicate response', async () => {
    const eventId = `api-integration-concurrent-${randomUUID()}`;
    eventIds.add(eventId);
    const responses = await Promise.all(Array.from({ length: 6 }, (_, index) => postWebhook(baseUrl, {
      eventId,
      type: 'order.created',
      data: { orderId: `concurrent-order-${index}` },
    })));

    expect(responses.map((response) => response.status)).toEqual(Array(6).fill(202));
    expect(responses.filter((response) => response.body.duplicate === false)).toHaveLength(1);
    expect(responses.filter((response) => response.body.duplicate === true)).toHaveLength(5);
    expect(await countEvents(eventId)).toBe(1);
  });

  it('does not create processing attempts or processed orders during ingestion', async () => {
    const eventId = `api-integration-no-business-${randomUUID()}`;
    eventIds.add(eventId);
    const response = await postWebhook(baseUrl, {
      eventId,
      type: 'order.created',
      data: { orderId: `order-${randomUUID()}` },
    });

    expect(response.status).toBe(202);
    expect(await countChildRows('processing_attempts', eventId)).toBe(0);
    expect(await countChildRows('processed_orders', eventId)).toBe(0);
  });
});

describe('Webhook persistence failure HTTP handling (injected, not PostgreSQL-backed)', () => {
  it('returns 500 rather than 202 when the persistence transaction rejects', async () => {
    const fakeDatabase = {
      $queryRaw: async (): Promise<never> => {
        throw new Error('injected persistence failure');
      },
    } as unknown as PrismaClientType;
    @Module({
      controllers: [WebhooksController],
      providers: [{
        provide: WebhookService,
        useFactory: () => new WebhookService(fakeDatabase),
      }],
    })
    class PersistenceFailureModule {}

    const failureApp = await startApplication(PersistenceFailureModule);
    try {
      const response = await postWebhook(await failureApp.getUrl(), {
        eventId: `api-integration-failure-${randomUUID()}`,
        type: 'order.created',
        data: { orderId: 'order-persistence-failure' },
      });
      expect(response.status).toBe(500);
      expect(response.body).not.toHaveProperty('accepted', true);
    } finally {
      await failureApp.close();
    }
  });
});
