import type { PrismaClient } from '@rwp/database';
import { EventsService } from './events.service';

describe('EventsService', () => {
  it('maps database aggregate counts to the summary contract', async () => {
    const queryRaw = jest.fn().mockResolvedValueOnce([{
      total: 6n,
      pending: 1n,
      processing: 2n,
      retry_wait: 1n,
      succeeded: 1n,
      permanently_failed: 1n,
    }]);
    const service = new EventsService({ $queryRaw: queryRaw as PrismaClient['$queryRaw'] } as PrismaClient);

    await expect(service.summary()).resolves.toEqual({
      totalEvents: 6,
      counts: { PENDING: 1, PROCESSING: 2, RETRY_WAIT: 1, SUCCEEDED: 1, PERMANENTLY_FAILED: 1 },
    });
  });

  it('maps paginated database summaries and their matching total', async () => {
    const queryRaw = jest.fn()
      .mockResolvedValueOnce([{
        event_id: 'evt-list-1',
        type: 'order.created',
        status: 'PENDING',
        received_at: new Date('2026-01-01T00:00:00Z'),
        processed_at: null,
        total_attempts: 2,
        attempts_in_current_cycle: 1,
        max_attempts: 5,
        last_error: 'previous transient error',
        next_attempt_at: null,
      }])
      .mockResolvedValueOnce([{ total: 11n }]);
    const service = new EventsService({ $queryRaw: queryRaw as PrismaClient['$queryRaw'] } as PrismaClient);

    await expect(service.list({
      page: 2,
      pageSize: 5,
      status: 'PENDING',
      eventId: 'evt-list',
      orderId: 'ORD-1',
      search: 'needle',
      sortDirection: 'DESC',
    })).resolves.toEqual({
      items: [{
        eventId: 'evt-list-1',
        type: 'order.created',
        status: 'PENDING',
        receivedAt: new Date('2026-01-01T00:00:00Z'),
        processedAt: null,
        totalAttempts: 2,
        attemptsInCurrentCycle: 1,
        maxAttempts: 5,
        lastError: 'previous transient error',
        nextAttemptAt: null,
      }],
      page: 2,
      pageSize: 5,
      total: 11,
    });
    expect(queryRaw).toHaveBeenCalledTimes(2);
  });

  it('returns event details without lease tokens and preserves ordered history fields', async () => {
    const event = {
      eventId: 'evt-details',
      eventType: 'order.created',
      payload: { eventId: 'evt-details', type: 'order.created', data: { orderId: 'ORD-1' } },
      status: 'PROCESSING',
      receivedAt: new Date('2026-01-01T00:00:00Z'),
      processedAt: null,
      totalAttempts: 1,
      attemptsInCurrentCycle: 1,
      retryGeneration: 2,
      maxAttempts: 5,
      lastError: null,
      nextAttemptAt: null,
      leaseOwner: 'worker-a',
      leaseToken: 'must-not-be-returned',
      leaseExpiresAt: new Date('2026-01-01T00:01:00Z'),
      attempts: [{
        attemptNumber: 1,
        retryGeneration: 2,
        workerId: 'worker-a',
        startedAt: new Date('2026-01-01T00:00:01Z'),
        finishedAt: null,
        result: 'PROCESSING',
        errorMessage: null,
      }],
      processedOrder: null,
    };
    const findUnique = jest.fn().mockResolvedValue(event);
    const service = new EventsService({
      webhookEvent: { findUnique } as unknown as PrismaClient['webhookEvent'],
    } as PrismaClient);

    const result = await service.getByEventId('evt-details');

    expect(findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: { eventId: 'evt-details' },
      include: expect.objectContaining({
        attempts: expect.objectContaining({ orderBy: { attemptNumber: 'asc' } }),
      }),
    }));
    expect(result).toMatchObject({ eventId: 'evt-details', leaseOwner: 'worker-a' });
    expect(result).not.toHaveProperty('leaseToken');
    expect(result.attempts).toHaveLength(1);
  });

  it('increments generation and resets only the current-cycle budget on retry', async () => {
    const queryRaw = jest.fn().mockResolvedValueOnce([{
      event_id: 'evt-retry',
      retry_generation: 3,
      total_attempts: 7,
    }]);
    const transaction = jest.fn(async (callback: (tx: { $queryRaw: typeof queryRaw }) => Promise<unknown>) => callback({
      $queryRaw: queryRaw,
    }));
    const service = new EventsService({ $transaction: transaction } as unknown as PrismaClient);

    await expect(service.retry('evt-retry')).resolves.toEqual({
      accepted: true,
      eventId: 'evt-retry',
      status: 'PENDING',
      retryGeneration: 3,
      attemptsInCurrentCycle: 0,
      totalAttempts: 7,
    });
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });
});