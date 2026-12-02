import { randomUUID } from 'node:crypto';
import type { MainDatabase } from '@system-integration/main-db';
import type {
  ExternalEvent,
  ExternalOperationState,
  IncidentStatus,
  ReconciliationDiscrepancyCode,
  ReconciliationOutcome,
} from '@system-integration/contracts';
import type {
  DeliveryStatus,
  ExecutionStatus,
  LockedTaskRow,
} from './reconciliation-decision';

export type ReconciliationTx = Parameters<
  Parameters<MainDatabase['$transaction']>[0]
>[0];

export async function insertReconciledInboxEvent(
  tx: ReconciliationTx,
  taskId: string,
  event: ExternalEvent,
  payloadHash: string,
  outcome: 'APPLIED' | 'STALE',
) {
  await tx.$executeRaw`INSERT INTO inbox_events (
      event_id, task_id, operation_id, version, status,
      payload_hash, payload, outcome, occurred_at, received_at
    ) VALUES (
      ${event.eventId}::uuid,
      ${taskId}::uuid,
      ${event.operationId}::uuid,
      ${event.version},
      ${event.status}::"ExternalEventStatus",
      ${payloadHash},
      ${JSON.stringify(event)}::jsonb,
      ${outcome}::"InboxOutcome",
      ${new Date(event.occurredAt)},
      clock_timestamp()
    )`;
}

export async function openConflictIncident(
  tx: ReconciliationTx,
  task: LockedTaskRow,
  conflictCode: ReconciliationDiscrepancyCode,
) {
  if (
    task.incident_status === 'OPEN' &&
    task.incident_reason_code === 'PROTOCOL_CONFLICT'
  ) {
    return;
  }
  await tx.$executeRaw`UPDATE tasks
    SET incident_status = 'OPEN'::"IncidentStatus",
        incident_reason_code = 'PROTOCOL_CONFLICT'::"IncidentReasonCode",
        incident_opened_at = CASE WHEN incident_status = 'OPEN' THEN incident_opened_at ELSE clock_timestamp() END,
        incident_resolved_at = NULL,
        incident_closed_at = NULL,
        incident_closed_by_id = NULL,
        incident_close_reason = NULL,
        updated_at = clock_timestamp()
    WHERE id = ${task.id}::uuid`;
  await tx.$executeRaw`INSERT INTO incident_audit_logs (
      id, task_id, action, actor_id, reason,
      delivery_status_before, delivery_status_after,
      execution_status_snapshot, incident_status_before, incident_status_after, created_at
    ) VALUES (
      ${randomUUID()}::uuid,
      ${task.id}::uuid,
      'INCIDENT_OPENED'::"IncidentAuditAction",
      NULL,
      ${conflictCode},
      ${task.delivery_status}::"DeliveryStatus",
      ${task.delivery_status}::"DeliveryStatus",
      ${task.execution_status}::"ExecutionStatus",
      ${task.incident_status}::"IncidentStatus",
      'OPEN'::"IncidentStatus",
      clock_timestamp()
    )`;
}

export async function insertReconciliationRun(
  tx: ReconciliationTx,
  params: {
    task: LockedTaskRow;
    actorId: string;
    externalState: ExternalOperationState['state'];
    outcome: ReconciliationOutcome;
    discrepancyCode: ReconciliationDiscrepancyCode | null;
    executionAfter: ExecutionStatus;
    deliveryAfter: DeliveryStatus;
    incidentAfter: IncidentStatus;
    externalExecutionId: string | null;
    externalErrorCode: string | null;
    reason?: string;
  },
) {
  const id = randomUUID();
  await tx.$executeRaw`INSERT INTO reconciliation_runs (
      id, task_id, operation_id, actor_id, external_state, outcome, discrepancy_code,
      execution_status_before, execution_status_after,
      delivery_status_before, delivery_status_after,
      incident_status_before, incident_status_after,
      external_execution_id, external_error_code, reason, created_at
    ) VALUES (
      ${id}::uuid,
      ${params.task.id}::uuid,
      ${params.task.operation_id}::uuid,
      ${params.actorId}::uuid,
      ${params.externalState}::"ReconciliationExternalState",
      ${params.outcome}::"ReconciliationOutcome",
      ${params.discrepancyCode}::"ReconciliationDiscrepancyCode",
      ${params.task.execution_status}::"ExecutionStatus",
      ${params.executionAfter}::"ExecutionStatus",
      ${params.task.delivery_status}::"DeliveryStatus",
      ${params.deliveryAfter}::"DeliveryStatus",
      ${params.task.incident_status}::"IncidentStatus",
      ${params.incidentAfter}::"IncidentStatus",
      ${params.externalExecutionId}::uuid,
      ${params.externalErrorCode},
      ${params.reason ?? null},
      clock_timestamp()
    )`;
  return id;
}
