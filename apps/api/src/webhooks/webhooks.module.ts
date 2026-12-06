import { Module } from '@nestjs/common';
import { prisma } from '@rwp/database';
import { EventsController } from '../events/events.controller';
import { EventsService } from '../events/events.service';
import { WEBHOOK_DATABASE, WebhookService } from './webhook.service';
import { WebhooksController } from './webhooks.controller';

@Module({
  controllers: [WebhooksController, EventsController],
  providers: [
    { provide: WEBHOOK_DATABASE, useValue: prisma },
    WebhookService,
    EventsService,
  ],
})
export class WebhooksModule {}
