const $queryRaw = jest.fn();

jest.mock('@rwp/database', () => ({
  prisma: {
    $queryRaw,
  },
}));

import { InternalServerErrorException } from '@nestjs/common';
import { WebhookService } from './webhook.service';

describe('WebhookService', () => {
  let service: WebhookService;

  beforeEach(() => {
    service = new WebhookService();
    $queryRaw.mockReset();
  });

  it('accepts a new event and reports duplicate false', async () => {
    $queryRaw.mockResolvedValue([{ event_id: 'evt-1' }]);

    await expect(service.accept({
      eventId: 'evt-1',
      type: 'order.created',
      data: { orderId: 'ORD-1' },
    })).resolves.toEqual({ accepted: true, eventId: 'evt-1', duplicate: false });
  });

  it('accepts a duplicate and reports duplicate true', async () => {
    $queryRaw.mockResolvedValue([]);

    await expect(service.accept({
      eventId: 'evt-1',
      type: 'order.created',
      data: { orderId: 'ORD-DIFFERENT' },
    })).resolves.toEqual({ accepted: true, eventId: 'evt-1', duplicate: true });
  });

  it('returns a safe server error when persistence fails', async () => {
    $queryRaw.mockRejectedValue(new Error('database credentials and stack details'));

    await expect(service.accept({
      eventId: 'evt-1',
      type: 'order.created',
      data: { orderId: 'ORD-1' },
    })).rejects.toBeInstanceOf(InternalServerErrorException);
  });
});
