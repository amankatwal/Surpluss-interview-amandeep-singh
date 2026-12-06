import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readWorkerConfig } from './config.js';

test('uses the documented worker defaults', () => {
  assert.deepEqual(readWorkerConfig({}), {
    maxAttempts: 5,
    baseRetryDelayMs: 1_000,
    maxRetryDelayMs: 60_000,
    retryJitterFactor: 0.2,
    leaseDurationMs: 30_000,
    leaseHeartbeatIntervalMs: 10_000,
    pollIntervalMs: 1_000,
  });
});

test('loads numeric settings from the environment', () => {
  assert.deepEqual(readWorkerConfig({
    MAX_ATTEMPTS: '3',
    BASE_RETRY_DELAY_MS: '250',
    MAX_RETRY_DELAY_MS: '5000',
    RETRY_JITTER_FACTOR: '0.1',
    LEASE_DURATION_MS: '9000',
    LEASE_HEARTBEAT_INTERVAL_MS: '3000',
    WORKER_POLL_INTERVAL_MS: '400',
  }), {
    maxAttempts: 3,
    baseRetryDelayMs: 250,
    maxRetryDelayMs: 5_000,
    retryJitterFactor: 0.1,
    leaseDurationMs: 9_000,
    leaseHeartbeatIntervalMs: 3_000,
    pollIntervalMs: 400,
  });
});

test('rejects unsafe lease and retry settings', () => {
  assert.throws(() => readWorkerConfig({ LEASE_DURATION_MS: '10000', LEASE_HEARTBEAT_INTERVAL_MS: '10000' }));
  assert.throws(() => readWorkerConfig({ RETRY_JITTER_FACTOR: '1.1' }));
  assert.throws(() => readWorkerConfig({ MAX_ATTEMPTS: '0' }));
});