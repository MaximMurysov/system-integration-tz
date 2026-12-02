ALTER TABLE "event_deliveries" ADD COLUMN "lease_token" UUID, ADD COLUMN "lease_until" TIMESTAMPTZ;
CREATE TABLE "event_delivery_attempts" (
  "id" UUID PRIMARY KEY,
  "delivery_id" UUID NOT NULL REFERENCES "event_deliveries"("id") ON DELETE RESTRICT,
  "attempt_number" INTEGER NOT NULL,
  "status" TEXT NOT NULL,
  "started_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "finished_at" TIMESTAMPTZ,
  "http_status" INTEGER,
  CONSTRAINT "event_delivery_attempts_delivery_id_attempt_number_key" UNIQUE ("delivery_id", "attempt_number")
);
