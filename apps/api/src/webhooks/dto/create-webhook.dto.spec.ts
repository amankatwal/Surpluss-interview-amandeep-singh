import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateWebhookDto } from './create-webhook.dto';

async function validatePayload(payload: unknown) {
  const dto = plainToInstance(CreateWebhookDto, payload);
  return validate(dto);
}

describe('CreateWebhookDto', () => {
  it('accepts a valid request and preserves additional data fields', async () => {
    const errors = await validatePayload({
      eventId: 'evt-1',
      type: 'order.created',
      data: { orderId: 'ORD-1', customerId: 'CUS-1', simulate: 'slow:30', extra: true },
    });

    expect(errors).toHaveLength(0);
  });

  it.each(['', '   '])('rejects missing or whitespace eventId: %p', async (eventId) => {
    expect(await validatePayload({ eventId, type: 'order.created', data: { orderId: 'ORD-1' } })).not.toHaveLength(0);
  });

  it.each(['', '   '])('rejects missing or whitespace type: %p', async (type) => {
    expect(await validatePayload({ eventId: 'evt-1', type, data: { orderId: 'ORD-1' } })).not.toHaveLength(0);
  });

  it.each([null, [], 'data', 42])('rejects invalid data: %p', async (data) => {
    expect(await validatePayload({ eventId: 'evt-1', type: 'order.created', data })).not.toHaveLength(0);
  });

  it.each([undefined, null, '', '   ', 42])('rejects missing or invalid orderId: %p', async (orderId) => {
    expect(await validatePayload({ eventId: 'evt-1', type: 'order.created', data: { orderId } })).not.toHaveLength(0);
  });

  it.each(['sometimes', 'fail_then_succeed:', 'slow:-1', 'slow:a'])('rejects invalid simulation: %p', async (simulate) => {
    expect(await validatePayload({ eventId: 'evt-1', type: 'order.created', data: { orderId: 'ORD-1', simulate } })).not.toHaveLength(0);
  });

  it.each(['ok', 'always_fail', 'fail_then_succeed:2', 'fail_then_succeed:999', 'slow:30', 'slow:999'])('accepts supported simulation: %p', async (simulate) => {
    expect(await validatePayload({ eventId: 'evt-1', type: 'order.created', data: { orderId: 'ORD-1', simulate } })).toHaveLength(0);
  });
});
