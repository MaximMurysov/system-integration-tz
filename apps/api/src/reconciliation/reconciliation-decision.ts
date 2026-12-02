import type {
  ExternalEvent,
  ExternalOperationState,
  IncidentReasonCode,
  IncidentStatus,
  ReconciliationDiscrepancyCode,
  ReconciliationRecord,
} from '@system-integration/contracts';
import {
  canonicalEventHash,
  normalizeExternalEvent,
} from '../inbox/inbox-signature';

export type DeliveryStatus = ReconciliationRecord['deliveryStatusBefore'];
export type ExecutionStatus = ReconciliationRecord['executionStatusBefore'];

export type LockedTaskRow = {
  id: string;
  operation_id: string;
  payload_hash: string;
  execution_status: ExecutionStatus;
  delivery_status: DeliveryStatus;
  last_event_version: number;
  external_execution_id: string | null;
  external_error_code: string | null;
  incident_status: IncidentStatus;
  incident_reason_code: IncidentReasonCode | null;
};

export type ExistingInboxEventRow = {
  event_id: string;
  task_id: string;
  version: number;
  payload_hash: string;
};

export type NormalizedExternalEvents = {
  v1: { event: ExternalEvent; hash: string } | null;
  v2: { event: ExternalEvent; hash: string } | null;
  externalExecutionId: string | null;
  externalErrorCode: string | null;
};

export function normalizeExternalSnapshot(
  external: ExternalOperationState,
): NormalizedExternalEvents {
  if (external.state === 'NOT_FOUND') {
    return {
      v1: null,
      v2: null,
      externalExecutionId: null,
      externalErrorCode: null,
    };
  }
  const v1Event = normalizeExternalEvent(external.acceptedEvent);
  const v1 = { event: v1Event, hash: canonicalEventHash(v1Event) };
  if (external.state === 'ACCEPTED') {
    return { v1, v2: null, externalExecutionId: null, externalErrorCode: null };
  }
  const v2Event = normalizeExternalEvent(external.terminalEvent);
  const v2 = { event: v2Event, hash: canonicalEventHash(v2Event) };
  return {
    v1,
    v2,
    externalExecutionId:
      v2Event.status === 'SUCCEEDED' ? v2Event.result.executionId : null,
    externalErrorCode:
      v2Event.status === 'REJECTED' ? v2Event.result.code : null,
  };
}

export function detectReconciliationConflict(
  task: LockedTaskRow,
  external: ExternalOperationState,
  normalized: NormalizedExternalEvents,
  existingEvents: ExistingInboxEventRow[],
): ReconciliationDiscrepancyCode | null {
  if (
    external.state !== 'NOT_FOUND' &&
    external.payloadHash !== task.payload_hash
  ) {
    return 'PAYLOAD_MISMATCH';
  }
  if (
    external.state === 'NOT_FOUND' &&
    (task.last_event_version >= 1 ||
      task.delivery_status === 'DELIVERED' ||
      task.execution_status !== 'NOT_CONFIRMED')
  ) {
    return 'EXTERNAL_MISSING';
  }
  if (
    external.state === 'ACCEPTED' &&
    task.execution_status !== 'NOT_CONFIRMED'
  ) {
    return 'EXTERNAL_STATE_REGRESSED';
  }
  if (
    (external.state === 'SUCCEEDED' || external.state === 'REJECTED') &&
    task.execution_status !== 'NOT_CONFIRMED'
  ) {
    if (
      external.state === 'SUCCEEDED' &&
      (task.execution_status !== 'SUCCEEDED' ||
        task.external_execution_id?.toLowerCase() !==
          normalized.externalExecutionId?.toLowerCase())
    ) {
      return 'TERMINAL_RESULT_CONFLICT';
    }
    if (
      external.state === 'REJECTED' &&
      (task.execution_status !== 'REJECTED' ||
        task.external_error_code !== normalized.externalErrorCode)
    ) {
      return 'TERMINAL_RESULT_CONFLICT';
    }
  }

  for (const candidate of [normalized.v1, normalized.v2]) {
    if (!candidate) continue;
    const byVersion = existingEvents.find(
      (row) =>
        row.task_id === task.id && row.version === candidate.event.version,
    );
    if (
      byVersion &&
      (byVersion.event_id.toLowerCase() !== candidate.event.eventId ||
        byVersion.payload_hash !== candidate.hash)
    ) {
      return 'EVENT_CONFLICT';
    }
    const byId = existingEvents.find(
      (row) => row.event_id.toLowerCase() === candidate.event.eventId,
    );
    if (
      byId &&
      (byId.task_id !== task.id ||
        byId.version !== candidate.event.version ||
        byId.payload_hash !== candidate.hash)
    ) {
      return 'EVENT_CONFLICT';
    }
  }

  return null;
}
