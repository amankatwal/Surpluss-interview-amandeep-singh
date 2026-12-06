-- Prevent deletion of webhook events when processing history or business records exist.
ALTER TABLE "processing_attempts"
  DROP CONSTRAINT "processing_attempts_event_id_fkey";

ALTER TABLE "processing_attempts"
  ADD CONSTRAINT "processing_attempts_event_id_fkey"
  FOREIGN KEY ("event_id") REFERENCES "webhook_events"("event_id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "processed_orders"
  DROP CONSTRAINT "processed_orders_event_id_fkey";

ALTER TABLE "processed_orders"
  ADD CONSTRAINT "processed_orders_event_id_fkey"
  FOREIGN KEY ("event_id") REFERENCES "webhook_events"("event_id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
