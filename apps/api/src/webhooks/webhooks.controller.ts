import { Body, Controller, HttpCode, HttpStatus, Post } from '@nestjs/common';
import type { WebhookAcceptedResponse } from '@rwp/contracts';
import { CreateWebhookDto } from './dto/create-webhook.dto';
import { WebhookService } from './webhook.service';

@Controller('webhooks')
export class WebhooksController {
  constructor(private readonly webhookService: WebhookService) {}

  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  accept(@Body() request: CreateWebhookDto): Promise<WebhookAcceptedResponse> {
    return this.webhookService.accept(request);
  }
}
