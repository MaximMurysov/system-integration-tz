CREATE TYPE "ReconciliationExternalState" AS ENUM ('NOT_FOUND', 'ACCEPTED', 'SUCCEEDED', 'REJECTED');
CREATE TYPE "ReconciliationOutcome" AS ENUM ('RESTORED_TERMINAL', 'SYNCED_ACCEPTED', 'SYNCED_DELIVERY', 'NO_CHANGE', 'CONFLICT');
CREATE TYPE "ReconciliationDiscrepancyCode" AS ENUM (
  'LOST_TERMINAL_RESULT',
  'LOST_ACCEPTANCE',
  'LOST_DELIVERY_ACK',
  'PAYLOAD_MISMATCH',
  'EXTERNAL_MISSING',
  'EXTERNAL_STATE_REGRESSED',
  'TERMINAL_RESULT_CONFLICT',
  'EVENT_CONFLICT'
);

CREATE TABLE reconciliation_runs (
  id UUID PRIMARY KEY,
  task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  operation_id UUID NOT NULL,
  actor_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  external_state "ReconciliationExternalState" NOT NULL,
  outcome "ReconciliationOutcome" NOT NULL,
  discrepancy_code "ReconciliationDiscrepancyCode",
  execution_status_before "ExecutionStatus" NOT NULL,
  execution_status_after "ExecutionStatus" NOT NULL,
  delivery_status_before "DeliveryStatus" NOT NULL,
  delivery_status_after "DeliveryStatus" NOT NULL,
  incident_status_before "IncidentStatus" NOT NULL,
  incident_status_after "IncidentStatus" NOT NULL,
  external_execution_id UUID,
  external_error_code VARCHAR(64),
  reason VARCHAR(500),
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT reconciliation_runs_discrepancy_check CHECK (
    (outcome::text = 'NO_CHANGE') = (discrepancy_code IS NULL)
  ),
  CONSTRAINT reconciliation_runs_reason_check CHECK (
    reason IS NULL OR char_length(reason) BETWEEN 1 AND 500
  )
);

CREATE INDEX reconciliation_runs_task_id_created_at_id_idx
  ON reconciliation_runs(task_id, created_at DESC, id DESC);
CREATE INDEX reconciliation_runs_created_at_id_idx
  ON reconciliation_runs(created_at DESC, id DESC);
