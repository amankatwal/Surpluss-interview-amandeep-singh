export interface WorkerConfig {
  maxAttempts: number;
  baseRetryDelayMs: number;
  maxRetryDelayMs: number;
  retryJitterFactor: number;
  leaseDurationMs: number;
  leaseHeartbeatIntervalMs: number;
  pollIntervalMs: number;
}

function positiveInteger(name: string, value: string | undefined, fallback: number): number {
  const parsed = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${name} must be a positive safe integer`);
  }
  return parsed;
}

export function readWorkerConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const config: WorkerConfig = {
    maxAttempts: positiveInteger('MAX_ATTEMPTS', env.MAX_ATTEMPTS, 5),
    baseRetryDelayMs: positiveInteger('BASE_RETRY_DELAY_MS', env.BASE_RETRY_DELAY_MS, 1_000),
    maxRetryDelayMs: positiveInteger('MAX_RETRY_DELAY_MS', env.MAX_RETRY_DELAY_MS, 60_000),
    retryJitterFactor: env.RETRY_JITTER_FACTOR === undefined ? 0.2 : Number(env.RETRY_JITTER_FACTOR),
    leaseDurationMs: positiveInteger('LEASE_DURATION_MS', env.LEASE_DURATION_MS, 30_000),
    leaseHeartbeatIntervalMs: positiveInteger(
      'LEASE_HEARTBEAT_INTERVAL_MS',
      env.LEASE_HEARTBEAT_INTERVAL_MS,
      10_000,
    ),
    pollIntervalMs: positiveInteger('WORKER_POLL_INTERVAL_MS', env.WORKER_POLL_INTERVAL_MS, 1_000),
  };

  if (!Number.isFinite(config.retryJitterFactor)
    || config.retryJitterFactor < 0
    || config.retryJitterFactor > 1) {
    throw new Error('RETRY_JITTER_FACTOR must be between 0 and 1');
  }
  if (config.baseRetryDelayMs > config.maxRetryDelayMs) {
    throw new Error('BASE_RETRY_DELAY_MS cannot exceed MAX_RETRY_DELAY_MS');
  }
  if (config.leaseHeartbeatIntervalMs >= config.leaseDurationMs) {
    throw new Error('LEASE_HEARTBEAT_INTERVAL_MS must be less than LEASE_DURATION_MS');
  }

  return config;
}