CREATE TABLE "execution_records" (
  "execution_id" UUID PRIMARY KEY,
  "operation_id" UUID NOT NULL UNIQUE REFERENCES "external_operations"("operation_id") ON DELETE RESTRICT,
  "executed_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE "external_events" (
  "event_id" UUID PRIMARY KEY,
  "operation_id" UUID NOT NULL REFERENCES "external_operations"("operation_id") ON DELETE RESTRICT,
  "version" INTEGER NOT NULL,
  "status" TEXT NOT NULL,
  "content" JSONB NOT NULL,
  "occurred_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "external_events_operation_id_version_key" UNIQUE ("operation_id", "version")
);
CREATE TABLE "event_deliveries" (
  "id" UUID PRIMARY KEY,
  "event_id" UUID NOT NULL REFERENCES "external_events"("event_id") ON DELETE RESTRICT,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "next_attempt_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "event_deliveries_status_next_attempt_at_idx" ON "event_deliveries"("status", "next_attempt_at");
