import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { WebhooksModule } from './webhooks/webhooks.module';

@Module({
  imports: [WebhooksModule],
  controllers: [AppController],
})
export class AppModule {}
