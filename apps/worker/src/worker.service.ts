import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { WorkerConfig } from './config.js';
import {
  executeSimulation,
  parseSimulation,
  SimulationError,
} from './simulation.js';
import { calculateBackoffMs } from './retry.js';
import {
  ClaimedEvent,
  WorkerRepository,
} from './worker.repository.js';

interface WorkerPersistence {
  claimNext(workerId: string, config: WorkerConfig): Promise<ClaimedEvent | null>;
  renewLease(claim: ClaimedEvent, leaseDurationMs: number): Promise<boolean>;
  complete(claim: ClaimedEvent, orderId: string): Promise<boolean>;
  fail(
    claim: ClaimedEvent,
    config: WorkerConfig,
    errorMessage: string,
    nextAttemptAt: Date,
  ): Promise<'RETRY_SCHEDULED' | 'PERMANENTLY_FAILED' | 'LOST_LEASE'>;
}

interface WorkerLogger {
  info(entry: string): void;
  error(entry: string): void;
}

interface StoredPayload {
  data?: {
    orderId?: unknown;
    simulate?: unknown;
  };
}

export class WorkerService {
  readonly workerId: string;
  private stopping = false;

  constructor(
    private readonly config: WorkerConfig,
    private readonly repository: WorkerPersistence = new WorkerRepository(),
    private readonly logger: WorkerLogger = console,
    workerId = process.env.WORKER_ID ?? `worker-${process.pid}-${randomUUID()}`,
  ) {
    this.workerId = workerId;
  }

  stop(): void {
    this.stopping = true;
  }

  async run(): Promise<void> {
    this.write('info', { outcome: 'started' });
    while (!this.stopping) {
      let claim: ClaimedEvent | null;
      try {
        claim = await this.repository.claimNext(this.workerId, this.config);
      } catch {
        this.write('error', { outcome: 'claim_error' });
        await this.waitForPoll();
        continue;
      }

      if (claim) {
        await this.processClaim(claim);
      } else {
        await this.waitForPoll();
      }
    }
    this.write('info', { outcome: 'stopped' });
  }

  private async waitForPoll(): Promise<void> {
    const jitter = 0.9 + (Math.random() * 0.2);
    await delay(Math.round(this.config.pollIntervalMs * jitter));
  }

  private async processClaim(claim: ClaimedEvent): Promise<void> {
    const controller = new AbortController();
    const heartbeat = this.maintainLease(claim, controller);

    try {
      const payload = claim.payload as StoredPayload | null;
      const orderId = payload?.data?.orderId;
      if (typeof orderId !== 'string' || orderId.trim().length === 0) {
        throw new SimulationError('Stored webhook payload is invalid');
      }

      const simulation = parseSimulation(payload?.data?.simulate);
      await executeSimulation(simulation, claim.attemptNumber, controller.signal);
      if (controller.signal.aborted) {
        this.writeClaim('error', claim, 'lease_lost');
        return;
      }

      const completed = await this.repository.complete(claim, orderId);
      this.writeClaim(completed ? 'info' : 'error', claim, completed ? 'succeeded' : 'lease_lost');
    } catch (error) {
      if (controller.signal.aborted) {
        this.writeClaim('error', claim, 'lease_lost');
        return;
      }

      const errorMessage = error instanceof SimulationError
        ? error.message
        : 'Processing failed due to an internal error';
      try {
        const backoffMs = calculateBackoffMs(
          claim.attemptsInCurrentCycle,
          this.config.baseRetryDelayMs,
          this.config.maxRetryDelayMs,
          this.config.retryJitterFactor,
        );
        const outcome = await this.repository.fail(
          claim,
          this.config,
          errorMessage,
          new Date(Date.now() + backoffMs),
        );
        this.writeClaim(outcome === 'LOST_LEASE' ? 'error' : 'info', claim, outcome.toLowerCase());
      } catch {
        this.writeClaim('error', claim, 'failure_transition_error');
      }
    } finally {
      controller.abort();
      await heartbeat;
    }
  }

  private async maintainLease(claim: ClaimedEvent, controller: AbortController): Promise<void> {
    while (!controller.signal.aborted) {
      try {
        await delay(this.config.leaseHeartbeatIntervalMs, undefined, { signal: controller.signal });
      } catch {
        return;
      }

      if (controller.signal.aborted) {
        return;
      }

      let renewed = false;
      try {
        renewed = await this.repository.renewLease(claim, this.config.leaseDurationMs);
      } catch {
        this.writeClaim('error', claim, 'lease_renewal_error');
      }

      if (!renewed) {
        controller.abort();
        return;
      }
    }
  }

  private writeClaim(level: 'info' | 'error', claim: ClaimedEvent, outcome: string): void {
    this.write(level, {
      eventId: claim.eventId,
      attemptNumber: claim.attemptNumber,
      outcome,
    });
  }

  private write(level: 'info' | 'error', fields: Record<string, string | number>): void {
    const entry = JSON.stringify({ workerId: this.workerId, ...fields });
    this.logger[level](entry);
  }
}