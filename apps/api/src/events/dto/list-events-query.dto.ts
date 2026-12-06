import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import type { WebhookEventStatus } from '@rwp/contracts';

const eventStatuses: WebhookEventStatus[] = [
  'PENDING',
  'PROCESSING',
  'RETRY_WAIT',
  'SUCCEEDED',
  'PERMANENTLY_FAILED',
];

export class ListEventsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100_000)
  page = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize = 25;

  @IsOptional()
  @IsIn(eventStatuses)
  status?: WebhookEventStatus;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  eventId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  orderId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  search?: string;

  @IsOptional()
  @IsIn(['ASC', 'DESC'])
  sortDirection: 'ASC' | 'DESC' = 'DESC';
}