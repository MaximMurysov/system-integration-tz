ALTER TYPE "ExecutionStatus" ADD VALUE 'SUCCEEDED';
ALTER TYPE "ExecutionStatus" ADD VALUE 'REJECTED';

ALTER TYPE "TaskEventType" ADD VALUE 'EXTERNAL_ACCEPTED';
ALTER TYPE "TaskEventType" ADD VALUE 'EXECUTION_SUCCEEDED';
ALTER TYPE "TaskEventType" ADD VALUE 'EXECUTION_REJECTED';

CREATE TYPE "ExternalEventStatus" AS ENUM ('ACCEPTED', 'SUCCEEDED', 'REJECTED');
CREATE TYPE "InboxOutcome" AS ENUM ('APPLIED', 'STALE');
CREATE TYPE "InboxConflictReason" AS ENUM ('EVENT_ID_CONFLICT', 'VERSION_CONFLICT', 'UNKNOWN_OPERATION');

ALTER TABLE tasks
  ADD COLUMN last_event_version INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN external_execution_id UUID,
  ADD COLUMN external_error_code VARCHAR(64),
  ADD COLUMN confirmed_at TIMESTAMPTZ(3),
  ADD CONSTRAINT tasks_execution_projection_check CHECK (
    (
      execution_status::text = 'NOT_CONFIRMED'
      AND last_event_version IN (0, 1)
      AND external_execution_id IS NULL
      AND external_error_code IS NULL
      AND confirmed_at IS NULL
    ) OR (
      execution_status::text = 'SUCCEEDED'
      AND last_event_version = 2
      AND external_execution_id IS NOT NULL
      AND external_error_code IS NULL
      AND confirmed_at IS NOT NULL
    ) OR (
      execution_status::text = 'REJECTED'
      AND last_event_version = 2
      AND external_execution_id IS NULL
      AND external_error_code IS NOT NULL
      AND confirmed_at IS NOT NULL
    )
  );

CREATE TABLE inbox_events (
  event_id UUID PRIMARY KEY,
  task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  operation_id UUID NOT NULL,
  version INTEGER NOT NULL,
  status "ExternalEventStatus" NOT NULL,
  payload_hash CHAR(64) NOT NULL,
  payload JSONB NOT NULL,
  outcome "InboxOutcome" NOT NULL,
  occurred_at TIMESTAMPTZ(3) NOT NULL,
  received_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT inbox_events_version_status_check CHECK (
    (version = 1 AND status = 'ACCEPTED')
    OR (version = 2 AND status IN ('SUCCEEDED', 'REJECTED'))
  )
);
CREATE UNIQUE INDEX inbox_events_operation_id_version_key ON inbox_events(operation_id, version);
CREATE INDEX inbox_events_task_id_version_idx ON inbox_events(task_id, version);

CREATE TABLE inbox_protocol_errors (
  id UUID PRIMARY KEY,
  task_id UUID REFERENCES tasks(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  event_id UUID NOT NULL,
  operation_id UUID NOT NULL,
  version INTEGER NOT NULL,
  reason_code "InboxConflictReason" NOT NULL,
  payload_hash CHAR(64) NOT NULL,
  received_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX inbox_protocol_errors_operation_id_received_at_idx ON inbox_protocol_errors(operation_id, received_at DESC);
CREATE INDEX inbox_protocol_errors_task_id_received_at_idx ON inbox_protocol_errors(task_id, received_at DESC);

ALTER TABLE task_history
  ALTER COLUMN author_id DROP NOT NULL,
  ADD COLUMN external_event_id UUID REFERENCES inbox_events(event_id) ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD COLUMN event_version INTEGER,
  ADD COLUMN occurred_at TIMESTAMPTZ(3),
  ADD COLUMN execution_id UUID,
  ADD COLUMN error_code VARCHAR(64),
  ADD CONSTRAINT task_history_event_fields_check CHECK (
    (
      event_type::text = 'TASK_CREATED'
      AND author_id IS NOT NULL
      AND external_event_id IS NULL
      AND event_version IS NULL
      AND occurred_at IS NULL
      AND execution_id IS NULL
      AND error_code IS NULL
    ) OR (
      event_type::text = 'EXTERNAL_ACCEPTED'
      AND author_id IS NULL
      AND external_event_id IS NOT NULL
      AND event_version = 1
      AND occurred_at IS NOT NULL
      AND execution_id IS NULL
      AND error_code IS NULL
    ) OR (
      event_type::text = 'EXECUTION_SUCCEEDED'
      AND author_id IS NULL
      AND external_event_id IS NOT NULL
      AND event_version = 2
      AND occurred_at IS NOT NULL
      AND execution_id IS NOT NULL
      AND error_code IS NULL
    ) OR (
      event_type::text = 'EXECUTION_REJECTED'
      AND author_id IS NULL
      AND external_event_id IS NOT NULL
      AND event_version = 2
      AND occurred_at IS NOT NULL
      AND execution_id IS NULL
      AND error_code IS NOT NULL
    )
  );
CREATE UNIQUE INDEX task_history_external_event_id_key ON task_history(external_event_id);
