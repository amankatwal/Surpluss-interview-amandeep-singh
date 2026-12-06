import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, describe, it } from 'node:test';
import { PrismaClient } from '@rwp/database';
import type { WorkerConfig } from '../src/config.js';
import { calculateBackoffMs } from '../src/retry.js';
import { executeSimulation, parseSimulation, SimulationError } from '../src/simulation.js';
import { WorkerRepository } from '../src/worker.repository.js';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const eventIds = new Set<string>();
const testConfig: WorkerConfig = {
  maxAttempts: 5,
  baseRetryDelayMs: 1,
  maxRetryDelayMs: 1,
  retryJitterFactor: 0,
  leaseDurationMs: 5_000,
  leaseHeartbeatIntervalMs: 1_000,
  pollIntervalMs: 1,
};

let client: PrismaClient;
let repository: WorkerRepository;
const workerClients = new Set<PrismaClient>();

function createWorkerClient(): PrismaClient {
  const workerClient = new PrismaClient({ datasources: { db: { url: testDatabaseUrl } } });
  workerClients.add(workerClient);
  return workerClient;
}

function assertSafeTestDatabaseUrl(databaseUrl: string): void {
  const parsedUrl = new URL(databaseUrl);
  const databaseName = decodeURIComponent(parsedUrl.pathname.slice(1));
  if (process.env.DATABASE_URL === databaseUrl) {
    throw new Error('TEST_DATABASE_URL must not equal DATABASE_URL');
  }
  if (/supabase\.(co|com)$/i.test(parsedUrl.hostname)
    || /pooler\.supabase\.com$/i.test(parsedUrl.hostname)) {
    throw new Error('PostgreSQL integration tests refuse Supabase hosts');
  }
  if (databaseName !== 'reliable_webhooks_test') {
    throw new Error('TEST_DATABASE_URL must target reliable_webhooks_test');
  }
}

async function createEvent(options: {
  eventId?: string;
  simulation?: string;
  maxAttempts?: number;
} = {}): Promise<string> {
  const eventId = options.eventId ?? `worker-test-${randomUUID()}`;
  const payload = {
    eventId,
    type: 'order.created',
    data: { orderId: `order-${randomUUID()}`, simulate: options.simulation },
  };
  await client.$executeRaw`
    INSERT INTO "webhook_events"
      ("id", "event_id", "event_type", "payload", "status", "received_at", "updated_at",
       "total_attempts", "attempts_in_current_cycle", "retry_generation", "max_attempts")
    VALUES
      (gen_random_uuid(), ${eventId}, 'order.created', ${JSON.stringify(payload)}::jsonb,
       'PENDING'::"webhook_event_status", clock_timestamp(), clock_timestamp(), 0, 0, 0,
       ${options.maxAttempts ?? 5})
  `;
  eventIds.add(eventId);
  return eventId;
}

async function setLeaseExpired(eventId: string): Promise<void> {
  await client.$executeRaw`
    UPDATE "webhook_events"
    SET "lease_expires_at" = clock_timestamp() - interval '1 second'
    WHERE "event_id" = ${eventId}
  `;
}

async function eventState(eventId: string): Promise<{
  status: string;
  total_attempts: number;
  attempts_in_current_cycle: number;
  max_attempts: number;
  lease_token: string | null;
  lease_expires_at: Date | null;
  next_attempt_at: Date | null;
}> {
  const [row] = await client.$queryRaw<{
    status: string;
    total_attempts: number;
    attempts_in_current_cycle: number;
    max_attempts: number;
    lease_token: string | null;
    lease_expires_at: Date | null;
    next_attempt_at: Date | null;
  }[]>`
    SELECT "status"::text, "total_attempts", "attempts_in_current_cycle", "max_attempts",
           "lease_token", "lease_expires_at", "next_attempt_at"
    FROM "webhook_events"
    WHERE "event_id" = ${eventId}
  `;
  assert.ok(row);
  return row;
}

async function cleanupTestEvents(): Promise<void> {
  for (const eventId of eventIds) {
    await client.$executeRaw`DELETE FROM "processed_orders" WHERE "event_id" = ${eventId}`;
    await client.$executeRaw`DELETE FROM "processing_attempts" WHERE "event_id" = ${eventId}`;
    await client.$executeRaw`DELETE FROM "webhook_events" WHERE "event_id" = ${eventId}`;
  }
  eventIds.clear();
}

async function countRows(table: 'processed_orders' | 'processing_attempts', eventId: string): Promise<number> {
  const [row] = table === 'processed_orders'
    ? await client.$queryRaw<{ count: bigint }[]>`
      SELECT COUNT(*) AS "count" FROM "processed_orders" WHERE "event_id" = ${eventId}
    `
    : await client.$queryRaw<{ count: bigint }[]>`
      SELECT COUNT(*) AS "count" FROM "processing_attempts" WHERE "event_id" = ${eventId}
    `;
  assert.ok(row);
  return Number(row.count);
}

async function runSimulationToTerminal(eventId: string, simulationValue: string): Promise<void> {
  for (let index = 0; index < testConfig.maxAttempts; index += 1) {
    const claim = await repository.claimNext(`worker-integration-${index}`, testConfig);
    assert.ok(claim, 'expected a due event to be claimed');
    try {
      await executeSimulation(
        parseSimulation(simulationValue),
        claim.attemptNumber,
        new AbortController().signal,
      );
      assert.equal(await repository.complete(claim, `order-${eventId}`), true);
      return;
    } catch (error) {
      assert.ok(error instanceof SimulationError);
      await repository.fail(claim, testConfig, error.message, new Date(0));
      const state = await eventState(eventId);
      if (state.status === 'PERMANENTLY_FAILED') {
        return;
      }
    }
  }
}

if (!testDatabaseUrl) {
  it('requires TEST_DATABASE_URL for PostgreSQL guarantees', { skip: 'Dedicated PostgreSQL test database is not configured' }, () => {});
} else {
  assertSafeTestDatabaseUrl(testDatabaseUrl);

  describe('worker PostgreSQL integration', () => {
    before(async () => {
      client = new PrismaClient({ datasources: { db: { url: testDatabaseUrl } } });
      try {
        const [database] = await client.$queryRaw<{ database_name: string }[]>`
          SELECT current_database() AS "database_name"
        `;
        if (database?.database_name !== 'reliable_webhooks_test') {
          throw new Error('Unexpected database name');
        }
      } catch {
        await client.$disconnect();
        throw new Error('Could not connect to the isolated reliable_webhooks_test database');
      }
      repository = new WorkerRepository(client);
    });

    afterEach(cleanupTestEvents);

    after(async () => {
      for (const workerClient of workerClients) {
        await workerClient.$disconnect();
      }
      await client.$disconnect();
    });

    it('allows only one of two workers to claim the same event', async () => {
      const eventId = await createEvent();
      const workerAClient = createWorkerClient();
      const workerBClient = createWorkerClient();
      const [workerAConnection, workerBConnection] = await Promise.all([
        workerAClient.$queryRaw<{ backend_pid: number }[]>`SELECT pg_backend_pid() AS "backend_pid"`,
        workerBClient.$queryRaw<{ backend_pid: number }[]>`SELECT pg_backend_pid() AS "backend_pid"`,
      ]);
      assert.notEqual(workerAConnection[0]?.backend_pid, workerBConnection[0]?.backend_pid);

      const settled = await Promise.allSettled([
        new WorkerRepository(workerAClient).claimNext('worker-a', testConfig),
        new WorkerRepository(workerBClient).claimNext('worker-b', testConfig),
      ]);
      assert.ok(settled.every((result) => result.status === 'fulfilled'));
      const results = settled.map((result) => result.status === 'fulfilled' ? result.value : null);
      assert.equal(results.filter(Boolean).length, 1);
      assert.equal(results.filter((claim) => claim?.eventId === eventId).length, 1);
    });

    it('lets concurrent workers claim different available events', async () => {
      const firstId = await createEvent();
      const secondId = await createEvent();
      const workerAClient = createWorkerClient();
      const workerBClient = createWorkerClient();
      const [workerAConnection, workerBConnection] = await Promise.all([
        workerAClient.$queryRaw<{ backend_pid: number }[]>`SELECT pg_backend_pid() AS "backend_pid"`,
        workerBClient.$queryRaw<{ backend_pid: number }[]>`SELECT pg_backend_pid() AS "backend_pid"`,
      ]);
      assert.notEqual(workerAConnection[0]?.backend_pid, workerBConnection[0]?.backend_pid);

      const settled = await Promise.allSettled([
        new WorkerRepository(workerAClient).claimNext('worker-a', testConfig),
        new WorkerRepository(workerBClient).claimNext('worker-b', testConfig),
      ]);
      assert.ok(settled.every((result) => result.status === 'fulfilled'));
      const results = settled.map((result) => result.status === 'fulfilled' ? result.value : null);
      assert.ok(results[0] && results[1]);
      assert.notEqual(results[0].eventId, results[1].eventId);
      assert.deepEqual(new Set(results.map((claim) => claim?.eventId)), new Set([firstId, secondId]));
    });

    it('reclaims an expired lease with a fresh token and closes its attempt', async () => {
      const eventId = await createEvent();
      const first = await repository.claimNext('worker-a', testConfig);
      assert.ok(first);
      assert.equal(first.eventId, eventId);
      const claimedState = await eventState(eventId);
      assert.equal(claimedState.status, 'PROCESSING');
      assert.equal(claimedState.total_attempts, 1);
      assert.equal(claimedState.attempts_in_current_cycle, 1);
      assert.ok(claimedState.lease_expires_at);
      const [leaseWasFuture] = await client.$queryRaw<{ valid: boolean }[]>`
        SELECT ${claimedState.lease_expires_at} > clock_timestamp() AS "valid"
      `;
      assert.equal(leaseWasFuture?.valid, true);

      await setLeaseExpired(eventId);
      const expiredState = await eventState(eventId);
      assert.equal(expiredState.status, 'PROCESSING');
      assert.ok(expiredState.lease_expires_at);
      const [leaseWasPast] = await client.$queryRaw<{ valid: boolean }[]>`
        SELECT ${expiredState.lease_expires_at} < clock_timestamp() AS "valid"
      `;
      assert.equal(leaseWasPast?.valid, true);
      assert.ok(expiredState.attempts_in_current_cycle < expiredState.max_attempts);

      const second = await repository.claimNext('worker-b', testConfig);
      assert.ok(second);
      assert.equal(second.eventId, eventId);
      assert.equal(second.attemptNumber, 2);
      assert.equal(second.attemptsInCurrentCycle, 2);
      assert.notEqual(first.leaseToken, second.leaseToken);
      const reclaimedState = await eventState(eventId);
      assert.equal(reclaimedState.status, 'PROCESSING');
      assert.equal(reclaimedState.total_attempts, 2);
      assert.equal(reclaimedState.attempts_in_current_cycle, 2);
      assert.equal(reclaimedState.lease_token, second.leaseToken);
      assert.equal(await countRows('processing_attempts', eventId), 2);
      const [oldAttempt] = await client.$queryRaw<{ result: string; finished_at: Date | null }[]>`
        SELECT "result"::text, "finished_at" FROM "processing_attempts"
        WHERE "event_id" = ${eventId} AND "claim_token" = ${first.leaseToken}
      `;
      assert.ok(oldAttempt);
      assert.equal(oldAttempt.result, 'LEASE_EXPIRED');
      assert.ok(oldAttempt.finished_at);
      assert.equal(await repository.renewLease(first, testConfig.leaseDurationMs), false);
      assert.equal(await repository.complete(first, 'stale-reclaimed-order'), false);
      assert.equal(await countRows('processed_orders', eventId), 0);
    });

    it('rejects lease renewal by a worker after its claim is replaced', async () => {
      const eventId = await createEvent();
      const staleClaim = await repository.claimNext('worker-a', testConfig);
      assert.ok(staleClaim);
      await setLeaseExpired(eventId);
      await repository.claimNext('worker-b', testConfig);
      assert.equal(await repository.renewLease(staleClaim, testConfig.leaseDurationMs), false);
    });

    it('rejects stale completion without inserting a business row', async () => {
      const eventId = await createEvent();
      const staleClaim = await repository.claimNext('worker-a', testConfig);
      assert.ok(staleClaim);
      await setLeaseExpired(eventId);
      await repository.claimNext('worker-b', testConfig);
      assert.equal(await repository.complete(staleClaim, 'stale-order'), false);
      assert.equal(await countRows('processed_orders', eventId), 0);
    });

    it('allocates unique increasing attempt numbers across reclaimed leases', async () => {
      const eventId = await createEvent();
      const claims = [];
      for (let index = 0; index < 3; index += 1) {
        const claim = await repository.claimNext(`worker-${index}`, testConfig);
        assert.ok(claim);
        claims.push(claim);
        if (index < 2) await setLeaseExpired(eventId);
      }
      assert.deepEqual(claims.map((claim) => claim.attemptNumber), [1, 2, 3]);
      assert.equal(new Set(claims.map((claim) => claim.leaseToken)).size, 3);
    });

    it('eventually succeeds for fail_then_succeed:N when the budget allows it', async () => {
      const eventId = await createEvent({ simulation: 'fail_then_succeed:2' });
      await runSimulationToTerminal(eventId, 'fail_then_succeed:2');
      assert.equal((await eventState(eventId)).status, 'SUCCEEDED');
      assert.equal(await countRows('processing_attempts', eventId), 3);
      assert.equal(await countRows('processed_orders', eventId), 1);
    });

    it('does not claim retry work before backoff is due and preserves lifetime attempts', async () => {
      const eventId = await createEvent();
      const first = await repository.claimNext('worker-before-backoff', testConfig);
      assert.ok(first);
      const backoffMs = calculateBackoffMs(1, 60_000, 60_000, 0, () => 0.5);
      const retryAt = new Date(Date.now() + backoffMs);
      assert.equal(await repository.fail(first, testConfig, 'temporary failure', retryAt), 'RETRY_SCHEDULED');
      assert.equal(await repository.claimNext('worker-too-early', testConfig), null);

      await client.$executeRaw`
        UPDATE "webhook_events"
        SET "next_attempt_at" = clock_timestamp() - interval '1 millisecond'
        WHERE "event_id" = ${eventId}
      `;
      const second = await repository.claimNext('worker-after-backoff', testConfig);
      assert.ok(second);
      assert.equal(second.attemptNumber, 2);
      assert.equal((await eventState(eventId)).total_attempts, 2);
    });

    it('permanently fails always_fail at the configured budget', async () => {
      const eventId = await createEvent({ simulation: 'always_fail', maxAttempts: 3 });
      await runSimulationToTerminal(eventId, 'always_fail');
      assert.equal((await eventState(eventId)).status, 'PERMANENTLY_FAILED');
      assert.equal((await eventState(eventId)).total_attempts, 3);
      assert.equal(await countRows('processing_attempts', eventId), 3);
      assert.equal(await countRows('processed_orders', eventId), 0);
    });

    it('creates exactly one processed order for a successful event', async () => {
      const eventId = await createEvent();
      const claim = await repository.claimNext('worker-success', testConfig);
      assert.ok(claim);
      assert.equal(await repository.complete(claim, 'one-order'), true);
      assert.equal(await countRows('processed_orders', eventId), 1);
    });

    it('makes repeated and conflicting completion attempts idempotent', async () => {
      const eventId = await createEvent();
      const claim = await repository.claimNext('worker-success', testConfig);
      assert.ok(claim);
      assert.equal(await repository.complete(claim, 'first-order'), true);
      assert.equal(await repository.complete(claim, 'first-order'), false);
      assert.equal(await repository.complete(claim, 'different-order'), false);
      assert.equal(await countRows('processed_orders', eventId), 1);
    });

    it('rolls back the order insert when the completion transaction fails', async () => {
      const eventId = await createEvent();
      const claim = await repository.claimNext('worker-failing', testConfig);
      assert.ok(claim);
      const suffix = randomUUID().replaceAll('-', '');
      const functionName = `worker_test_fail_${suffix}`;
      const triggerName = `worker_test_fail_${suffix}`;
      await client.$executeRawUnsafe(`
        CREATE FUNCTION "${functionName}"() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'injected integration failure'; END;
        $$
      `);
      try {
        await client.$executeRawUnsafe(`
          CREATE TRIGGER "${triggerName}" BEFORE INSERT ON "processed_orders"
          FOR EACH ROW EXECUTE FUNCTION "${functionName}"()
        `);
        await assert.rejects(repository.complete(claim, 'failing-order'));
      } finally {
        await client.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${triggerName}" ON "processed_orders"`);
        await client.$executeRawUnsafe(`DROP FUNCTION IF EXISTS "${functionName}"()`);
      }
      assert.equal((await eventState(eventId)).status, 'PROCESSING');
      assert.equal(await countRows('processed_orders', eventId), 0);
      const [attempt] = await client.$queryRaw<{ result: string }[]>`
        SELECT "result"::text FROM "processing_attempts"
        WHERE "event_id" = ${eventId}
      `;
      assert.ok(attempt);
      assert.equal(attempt.result, 'PROCESSING');
    });

    it('fails an expired event permanently without allocating an over-budget attempt', async () => {
      const eventId = await createEvent({ maxAttempts: 1 });
      const first = await repository.claimNext('worker-a', testConfig);
      assert.ok(first);
      await setLeaseExpired(eventId);
      assert.equal(await repository.claimNext('worker-b', testConfig), null);
      assert.equal((await eventState(eventId)).status, 'PERMANENTLY_FAILED');
      assert.equal((await eventState(eventId)).total_attempts, 1);
      assert.equal(await countRows('processing_attempts', eventId), 1);
    });
  });
}