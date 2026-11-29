ALTER TYPE "DeliveryStatus" ADD VALUE 'SENDING';
ALTER TYPE "DeliveryStatus" ADD VALUE 'RETRY_WAIT';
ALTER TYPE "DeliveryStatus" ADD VALUE 'DELIVERED';
ALTER TYPE "DeliveryStatus" ADD VALUE 'FAILED';
ALTER TYPE "OutboxStatus" ADD VALUE 'SENDING';
ALTER TYPE "OutboxStatus" ADD VALUE 'RETRY_WAIT';
ALTER TYPE "OutboxStatus" ADD VALUE 'DELIVERED';
ALTER TYPE "OutboxStatus" ADD VALUE 'FAILED';

CREATE TYPE "DeliveryAttemptStatus" AS ENUM ('IN_PROGRESS', 'ACKNOWLEDGED', 'RETRYABLE_ERROR', 'PERMANENT_ERROR', 'LEASE_EXPIRED');

ALTER TABLE outbox
  ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN next_attempt_at TIMESTAMPTZ(3),
  ADD COLUMN lease_until TIMESTAMPTZ(3),
  ADD COLUMN lease_token UUID,
  ADD COLUMN last_error_code TEXT,
  ADD COLUMN delivered_at TIMESTAMPTZ(3),
  ADD COLUMN updated_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD CONSTRAINT outbox_attempt_count_nonnegative CHECK (attempt_count >= 0),
  ADD CONSTRAINT outbox_lease_pair CHECK ((lease_token IS NULL) = (lease_until IS NULL)),
  ADD CONSTRAINT outbox_lease_state CHECK ((status::text = 'SENDING') = (lease_token IS NOT NULL)),
  ADD CONSTRAINT outbox_retry_state CHECK ((status::text = 'RETRY_WAIT') = (next_attempt_at IS NOT NULL)),
  ADD CONSTRAINT outbox_delivered_state CHECK ((status::text = 'DELIVERED') = (delivered_at IS NOT NULL));

CREATE TABLE delivery_attempts (
  id UUID PRIMARY KEY,
  outbox_id UUID NOT NULL REFERENCES outbox(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),
  status "DeliveryAttemptStatus" NOT NULL DEFAULT 'IN_PROGRESS',
  started_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  finished_at TIMESTAMPTZ(3),
  http_status INTEGER,
  error_code TEXT,
  CONSTRAINT delivery_attempt_finished CHECK ((status = 'IN_PROGRESS') = (finished_at IS NULL)),
  CONSTRAINT delivery_attempt_http_status CHECK (http_status IS NULL OR http_status BETWEEN 100 AND 599)
);
CREATE UNIQUE INDEX delivery_attempts_outbox_id_attempt_number_key ON delivery_attempts(outbox_id, attempt_number);
CREATE INDEX outbox_status_next_attempt_at_idx ON outbox(status, next_attempt_at);
CREATE INDEX outbox_status_lease_until_idx ON outbox(status, lease_until);
