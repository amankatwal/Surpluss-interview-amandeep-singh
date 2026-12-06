export type WebhookEventStatus =
  | 'PENDING'
  | 'PROCESSING'
  | 'RETRY_WAIT'
  | 'SUCCEEDED'
  | 'PERMANENTLY_FAILED';

export type WebhookSimulation =
  | 'ok'
  | 'always_fail'
  | `fail_then_succeed:${number}`
  | `slow:${number}`;

export interface WebhookData {
  orderId: string;
  simulate?: WebhookSimulation;
  [key: string]: unknown;
}

export interface WebhookRequest {
  eventId: string;
  type: string;
  data: WebhookData;
}

export interface WebhookAcceptedResponse {
  accepted: true;
  eventId: string;
  duplicate: boolean;
}
