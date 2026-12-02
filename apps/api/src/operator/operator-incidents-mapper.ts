import type {
  IncidentAuditEntry,
  IncidentDetail,
  IncidentProtocolError,
  IncidentSummary,
} from '@system-integration/contracts';

export const activeDeliveryStatuses = new Set([
  'PENDING',
  'SENDING',
  'RETRY_WAIT',
]);

export const summarySelect = {
  id: true,
  operationId: true,
  ownerId: true,
  title: true,
  executionStatus: true,
  deliveryStatus: true,
  incidentStatus: true,
  incidentReasonCode: true,
  incidentOpenedAt: true,
  incidentResolvedAt: true,
  incidentClosedAt: true,
  incidentClosedById: true,
  incidentCloseReason: true,
  confirmedAt: true,
  createdAt: true,
  updatedAt: true,
  outbox: {
    select: {
      attemptCount: true,
      lastErrorCode: true,
    },
  },
} as const;

export type SummaryRow = {
  id: string;
  operationId: string;
  ownerId: string;
  title: string;
  executionStatus: IncidentSummary['executionStatus'];
  deliveryStatus: IncidentSummary['deliveryStatus'];
  incidentStatus: IncidentSummary['incidentStatus'];
  incidentReasonCode: IncidentSummary['incidentReasonCode'];
  incidentOpenedAt: Date | null;
  incidentResolvedAt: Date | null;
  incidentClosedAt: Date | null;
  incidentClosedById: string | null;
  incidentCloseReason: string | null;
  confirmedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  outbox: { attemptCount: number; lastErrorCode: string | null } | null;
};

export type DetailRow = SummaryRow & {
  description: string;
  externalExecutionId: string | null;
  externalErrorCode: string | null;
  incidentAudits: {
    id: string;
    action: IncidentAuditEntry['action'];
    actorId: string | null;
    actor: { login: string } | null;
    reason: string | null;
    deliveryStatusBefore: IncidentAuditEntry['deliveryStatusBefore'];
    deliveryStatusAfter: IncidentAuditEntry['deliveryStatusAfter'];
    executionStatusSnapshot: IncidentAuditEntry['executionStatusSnapshot'];
    incidentStatusBefore: IncidentAuditEntry['incidentStatusBefore'];
    incidentStatusAfter: IncidentAuditEntry['incidentStatusAfter'];
    createdAt: Date;
  }[];
  protocolErrors: {
    id: string;
    eventId: string;
    version: number;
    reasonCode: IncidentProtocolError['reasonCode'];
    receivedAt: Date;
  }[];
};

export function mapSummary(row: SummaryRow): IncidentSummary {
  return {
    taskId: row.id,
    operationId: row.operationId,
    ownerId: row.ownerId,
    title: row.title,
    executionStatus: row.executionStatus,
    deliveryStatus: row.deliveryStatus,
    incidentStatus: row.incidentStatus,
    incidentReasonCode: row.incidentReasonCode,
    attemptCount: row.outbox?.attemptCount ?? 0,
    lastErrorCode: row.outbox?.lastErrorCode ?? null,
    incidentOpenedAt: row.incidentOpenedAt?.toISOString() ?? null,
    incidentResolvedAt: row.incidentResolvedAt?.toISOString() ?? null,
    incidentClosedAt: row.incidentClosedAt?.toISOString() ?? null,
    incidentClosedById: row.incidentClosedById,
    incidentCloseReason: row.incidentCloseReason,
    confirmedAt: row.confirmedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function mapDetail(row: DetailRow): IncidentDetail {
  return {
    incident: {
      ...mapSummary(row),
      description: row.description,
      externalExecutionId: row.externalExecutionId,
      externalErrorCode: row.externalErrorCode,
      canManualRetry:
        row.executionStatus === 'NOT_CONFIRMED' &&
        row.incidentStatus === 'OPEN' &&
        row.deliveryStatus === 'FAILED',
      canCloseIncident:
        row.incidentStatus === 'OPEN' &&
        (row.incidentReasonCode === 'PROTOCOL_CONFLICT' ||
          !activeDeliveryStatuses.has(row.deliveryStatus)),
    },
    auditLog: row.incidentAudits.map((entry) => ({
      id: entry.id,
      action: entry.action,
      actorId: entry.actorId,
      actorLogin: entry.actor?.login ?? null,
      reason: entry.reason,
      deliveryStatusBefore: entry.deliveryStatusBefore,
      deliveryStatusAfter: entry.deliveryStatusAfter,
      executionStatusSnapshot: entry.executionStatusSnapshot,
      incidentStatusBefore: entry.incidentStatusBefore,
      incidentStatusAfter: entry.incidentStatusAfter,
      createdAt: entry.createdAt.toISOString(),
    })),
    protocolErrors: row.protocolErrors.map((entry) => ({
      id: entry.id,
      eventId: entry.eventId,
      version: entry.version,
      reasonCode: entry.reasonCode,
      receivedAt: entry.receivedAt.toISOString(),
    })),
  };
}
