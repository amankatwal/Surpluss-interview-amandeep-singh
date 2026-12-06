import { IsOptional, IsString, Matches } from 'class-validator';

export class WebhookDataDto {
  @IsString()
  @Matches(/\S/, { message: 'orderId must not be empty or whitespace-only' })
  orderId!: string;

  @IsOptional()
  @IsString()
  @Matches(/^(ok|always_fail|fail_then_succeed:\d+|slow:\d+)$/, {
    message: 'simulate must be ok, always_fail, fail_then_succeed:N, or slow:N',
  })
  simulate?: 'ok' | 'always_fail' | `fail_then_succeed:${number}` | `slow:${number}`;

  [key: string]: unknown;
}
