import { IsObject, IsString, Matches, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { WebhookDataDto } from './webhook-data.dto';

export class CreateWebhookDto {
  @IsString()
  @Matches(/\S/, { message: 'eventId must not be empty or whitespace-only' })
  eventId!: string;

  @IsString()
  @Matches(/\S/, { message: 'type must not be empty or whitespace-only' })
  type!: string;

  @IsObject()
  @ValidateNested()
  @Type(() => WebhookDataDto)
  data!: WebhookDataDto;
}
