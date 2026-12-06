import { Inject, Injectable, InternalServerErrorException, Logger } from '@nestjs/common';
import {createHash} from 'node:crypto';
import { prisma } from '@rwp/database';
import type { PrismaClient } from '@rwp/database';
import type { WebhookAcceptedResponse, WebhookRequest } from '@rwp/contracts';

export const WEBHOOK_DATABASE = 'WEBHOOK_DATABASE';

@Injectable()
export class WebhookService {
  private readonly logger = new Logger(WebhookService.name);

  constructor(
    @Inject(WEBHOOK_DATABASE) private readonly database: PrismaClient = prisma,
  ) {}

  async accept(request: WebhookRequest): Promise<WebhookAcceptedResponse> {
    const payloadHash = createHash('sha256')
      .update(JSON.stringify(request))
      .digest('hex');

    try {
      const rows = await this.database.$queryRaw<{ event_id: string }[]>`
        INSERT INTO "webhook_events"
          ("id", "event_id", "event_type", "payload", "payload_hash", "status",
           "received_at", "updated_at", "total_attempts", "attempts_in_current_cycle",
           "retry_generation", "max_attempts")
        VALUES
          (gen_random_uuid(), ${request.eventId}, ${request.type},
           ${JSON.stringify(request)}::jsonb, ${payloadHash}, 'PENDING'::"webhook_event_status",
           CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 0, 0, 0, 5)
        ON CONFLICT ("event_id") DO NOTHING
        RETURNING "event_id"
      `;

      return {
        accepted: true,
        eventId: request.eventId,
        duplicate: rows.length !== 1,
      };
    } catch {
      this.logger.error('Webhook persistence failed');
      throw new InternalServerErrorException('Webhook could not be persisted');
    }
  }
}
