-- CreateEnum
CREATE TYPE "webhook_event_status" AS ENUM ('PENDING', 'PROCESSING', 'RETRY_WAIT', 'SUCCEEDED', 'PERMANENTLY_FAILED');

-- CreateEnum
CREATE TYPE "processing_attempt_result" AS ENUM ('PROCESSING', 'SUCCEEDED', 'RETRY_SCHEDULED', 'PERMANENTLY_FAILED', 'LEASE_EXPIRED', 'LOST_LEASE');

-- CreateTable
CREATE TABLE "webhook_events" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "event_id" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "payload_hash" TEXT,
    "status" "webhook_event_status" NOT NULL DEFAULT 'PENDING',
    "received_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "total_attempts" INTEGER NOT NULL DEFAULT 0,
    "attempts_in_current_cycle" INTEGER NOT NULL DEFAULT 0,
    "retry_generation" INTEGER NOT NULL DEFAULT 0,
    "max_attempts" INTEGER NOT NULL DEFAULT 5,
    "next_attempt_at" TIMESTAMPTZ(6),
    "lease_owner" TEXT,
    "lease_token" TEXT,
    "lease_expires_at" TIMESTAMPTZ(6),
    "last_error" TEXT,
    "processed_at" TIMESTAMPTZ(6),

    CONSTRAINT "webhook_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "processing_attempts" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "event_id" TEXT NOT NULL,
    "attempt_number" INTEGER NOT NULL,
    "retry_generation" INTEGER NOT NULL,
    "worker_id" TEXT NOT NULL,
    "claim_token" TEXT NOT NULL,
    "started_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMPTZ(6),
    "result" "processing_attempt_result" NOT NULL,
    "error_message" TEXT,

    CONSTRAINT "processing_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "processed_orders" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "order_id" TEXT NOT NULL,
    "event_id" TEXT NOT NULL,
    "processed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "processed_orders_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "webhook_events_event_id_key" ON "webhook_events"("event_id");

-- CreateIndex
CREATE INDEX "idx_webhook_events_eligible" ON "webhook_events"("status", "next_attempt_at");

-- CreateIndex
CREATE INDEX "idx_webhook_events_expired_leases" ON "webhook_events"("status", "lease_expires_at");

-- CreateIndex
CREATE INDEX "idx_webhook_events_status_received" ON "webhook_events"("status", "received_at");

-- CreateIndex
CREATE INDEX "idx_webhook_events_received_at" ON "webhook_events"("received_at");

-- CreateIndex
CREATE INDEX "idx_processing_attempts_event_started" ON "processing_attempts"("event_id", "started_at");

-- CreateIndex
CREATE INDEX "idx_processing_attempts_worker_started" ON "processing_attempts"("worker_id", "started_at");

-- CreateIndex
CREATE UNIQUE INDEX "processing_attempts_event_id_attempt_number_key" ON "processing_attempts"("event_id", "attempt_number");

-- CreateIndex
CREATE UNIQUE INDEX "processed_orders_event_id_key" ON "processed_orders"("event_id");

-- CreateIndex
CREATE INDEX "idx_processed_orders_order_id" ON "processed_orders"("order_id");

-- CreateIndex
CREATE INDEX "idx_processed_orders_processed_at" ON "processed_orders"("processed_at");

-- AddForeignKey
ALTER TABLE "processing_attempts" ADD CONSTRAINT "processing_attempts_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "webhook_events"("event_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "processed_orders" ADD CONSTRAINT "processed_orders_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "webhook_events"("event_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- CHECK constraints required for database-enforced retry invariants
ALTER TABLE "webhook_events"
  ADD CONSTRAINT "chk_webhook_events_total_attempts_nonnegative"
  CHECK ("total_attempts" >= 0);

ALTER TABLE "webhook_events"
  ADD CONSTRAINT "chk_webhook_events_attempts_cycle_nonnegative"
  CHECK ("attempts_in_current_cycle" >= 0);

ALTER TABLE "webhook_events"
  ADD CONSTRAINT "chk_webhook_events_retry_generation_nonnegative"
  CHECK ("retry_generation" >= 0);

ALTER TABLE "webhook_events"
  ADD CONSTRAINT "chk_webhook_events_max_attempts_positive"
  CHECK ("max_attempts" >= 1);

ALTER TABLE "processing_attempts"
  ADD CONSTRAINT "chk_processing_attempts_attempt_number_positive"
  CHECK ("attempt_number" >= 1);

ALTER TABLE "processing_attempts"
  ADD CONSTRAINT "chk_processing_attempts_retry_generation_nonnegative"
  CHECK ("retry_generation" >= 0);
