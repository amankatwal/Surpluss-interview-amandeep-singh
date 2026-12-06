import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WorkerConfig } from './config.js';
import type { ClaimedEvent } from './worker.repository.js';
import { WorkerService } from './worker.service.js';

const config: WorkerConfig = {
  maxAttempts: 5,
  baseRetryDelayMs: 1_000,
  maxRetryDelayMs: 60_000,
  retryJitterFactor: 0.2,
  leaseDurationMs: 30_000,
  leaseHeartbeatIntervalMs: 10_000,
  pollIntervalMs: 1_000,
};

test('logs lease loss when a completion is rejected by the repository', async () => {
  const claim: ClaimedEvent = {
    eventId: 'evt-lease-loss',
    workerId: 'worker-test',
    leaseToken: 'stale-token',
    attemptNumber: 1,
    attemptsInCurrentCycle: 1,
    maxAttempts: 5,
    payload: { data: { orderId: 'order-safe', simulate: 'ok' } },
  };
  const entries: string[] = [];
  const serviceReference: { current?: WorkerService } = {};
  let returnedClaim = false;
  const repository = {
    async claimNext() {
      if (returnedClaim) return null;
      returnedClaim = true;
      return claim;
    },
    async renewLease() {
      return true;
    },
    async complete() {
      serviceReference.current?.stop();
      return false;
    },
    async fail() {
      throw new Error('Failure should not be recorded after a rejected completion');
    },
  };
  const service = new WorkerService(config, repository, {
    info: (entry) => entries.push(entry),
    error: (entry) => entries.push(entry),
  }, 'worker-test');
  serviceReference.current = service;

  await service.run();

  assert.ok(entries.some((entry) => JSON.parse(entry).outcome === 'lease_lost'));
  assert.ok(entries.every((entry) => !entry.includes('order-safe')));
});

test('generates a distinct worker identifier per process instance', () => {
  const first = new WorkerService(config).workerId;
  const second = new WorkerService(config).workerId;
  assert.notEqual(first, second);
});