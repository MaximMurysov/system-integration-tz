CREATE TYPE "IncidentStatus" AS ENUM ('NONE', 'OPEN', 'RESOLVED', 'CLOSED');
CREATE TYPE "IncidentReasonCode" AS ENUM ('DELIVERY_FAILED', 'PROTOCOL_CONFLICT');
CREATE TYPE "IncidentAuditAction" AS ENUM ('INCIDENT_OPENED', 'MANUAL_RETRY', 'INCIDENT_CLOSED', 'INCIDENT_RESOLVED');
CREATE TYPE "DeliveryAttemptTrigger" AS ENUM ('AUTOMATIC', 'MANUAL');

ALTER TABLE tasks
  ADD COLUMN incident_status "IncidentStatus" NOT NULL DEFAULT 'NONE',
  ADD COLUMN incident_reason_code "IncidentReasonCode",
  ADD COLUMN incident_opened_at TIMESTAMPTZ(3),
  ADD COLUMN incident_resolved_at TIMESTAMPTZ(3),
  ADD COLUMN incident_closed_at TIMESTAMPTZ(3),
  ADD COLUMN incident_closed_by_id UUID REFERENCES users(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD COLUMN incident_close_reason VARCHAR(500),
  ADD CONSTRAINT tasks_incident_state_check CHECK (
    (
      incident_status::text = 'NONE'
      AND incident_reason_code IS NULL
      AND incident_opened_at IS NULL
      AND incident_resolved_at IS NULL
      AND incident_closed_at IS NULL
      AND incident_closed_by_id IS NULL
      AND incident_close_reason IS NULL
    ) OR (
      incident_status::text = 'OPEN'
      AND incident_reason_code IS NOT NULL
      AND incident_opened_at IS NOT NULL
      AND incident_resolved_at IS NULL
      AND incident_closed_at IS NULL
      AND incident_closed_by_id IS NULL
      AND incident_close_reason IS NULL
    ) OR (
      incident_status::text = 'RESOLVED'
      AND incident_reason_code IS NOT NULL
      AND incident_opened_at IS NOT NULL
      AND incident_resolved_at IS NOT NULL
      AND incident_closed_at IS NULL
      AND incident_closed_by_id IS NULL
      AND incident_close_reason IS NULL
    ) OR (
      incident_status::text = 'CLOSED'
      AND incident_reason_code IS NOT NULL
      AND incident_opened_at IS NOT NULL
      AND incident_resolved_at IS NULL
      AND incident_closed_at IS NOT NULL
      AND incident_closed_by_id IS NOT NULL
      AND incident_close_reason IS NOT NULL
      AND char_length(incident_close_reason) BETWEEN 1 AND 500
    )
  );

CREATE INDEX tasks_incident_status_incident_opened_at_id_idx
  ON tasks(incident_status, incident_opened_at DESC, id DESC);

ALTER TABLE outbox
  ADD COLUMN max_attempts INTEGER NOT NULL DEFAULT 5,
  ADD COLUMN next_attempt_trigger "DeliveryAttemptTrigger" NOT NULL DEFAULT 'AUTOMATIC',
  ADD CONSTRAINT outbox_max_attempts_check CHECK (max_attempts >= 1);

ALTER TABLE delivery_attempts
  ADD COLUMN trigger "DeliveryAttemptTrigger" NOT NULL DEFAULT 'AUTOMATIC';

CREATE TABLE incident_audit_logs (
  id UUID PRIMARY KEY,
  task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  action "IncidentAuditAction" NOT NULL,
  actor_id UUID REFERENCES users(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  reason VARCHAR(500),
  delivery_status_before "DeliveryStatus" NOT NULL,
  delivery_status_after "DeliveryStatus" NOT NULL,
  execution_status_snapshot "ExecutionStatus" NOT NULL,
  incident_status_before "IncidentStatus" NOT NULL,
  incident_status_after "IncidentStatus" NOT NULL,
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT incident_audit_logs_fields_check CHECK (
    (action NOT IN ('MANUAL_RETRY', 'INCIDENT_CLOSED') OR actor_id IS NOT NULL)
    AND (action NOT IN ('INCIDENT_OPENED', 'INCIDENT_RESOLVED') OR actor_id IS NULL)
    AND (action <> 'INCIDENT_CLOSED' OR (reason IS NOT NULL AND char_length(reason) BETWEEN 1 AND 500))
    AND (reason IS NULL OR char_length(reason) BETWEEN 1 AND 500)
  )
);

CREATE INDEX incident_audit_logs_task_id_created_at_id_idx
  ON incident_audit_logs(task_id, created_at, id);

UPDATE outbox
  SET max_attempts = GREATEST(5, attempt_count)
  WHERE attempt_count > 5;

WITH opened AS (
  UPDATE tasks
    SET incident_status = 'OPEN',
        incident_reason_code = 'DELIVERY_FAILED',
        incident_opened_at = updated_at
    WHERE delivery_status = 'FAILED'
      AND execution_status = 'NOT_CONFIRMED'
      AND incident_status = 'NONE'
    RETURNING id, updated_at
)
INSERT INTO incident_audit_logs (
  id,
  task_id,
  action,
  actor_id,
  reason,
  delivery_status_before,
  delivery_status_after,
  execution_status_snapshot,
  incident_status_before,
  incident_status_after,
  created_at
)
SELECT
  gen_random_uuid(),
  opened.id,
  'INCIDENT_OPENED',
  NULL,
  LEFT(COALESCE(NULLIF(o.last_error_code, ''), 'DELIVERY_FAILED'), 500),
  'FAILED',
  'FAILED',
  'NOT_CONFIRMED',
  'NONE',
  'OPEN',
  opened.updated_at
FROM opened
LEFT JOIN outbox o ON o.task_id = opened.id;
