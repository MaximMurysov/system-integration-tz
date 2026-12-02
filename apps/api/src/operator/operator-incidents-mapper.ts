import type {
  IncidentAuditEntry,
  IncidentDetail,
  IncidentProtocolError,
  IncidentSummary,
  ReconciliationRecord,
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

export const detailSelect = {
  ...summarySelect,
  description: true,
  externalExecutionId: true,
  externalErrorCode: true,
  incidentAudits: {
    orderBy: [{ createdAt: 'asc' as const }, { id: 'asc' as const }],
    select: {
      id: true,
      action: true,
      actorId: true,
      actor: { select: { login: true } },
      reason: true,
      deliveryStatusBefore: true,
      deliveryStatusAfter: true,
      executionStatusSnapshot: true,
      incidentStatusBefore: true,
      incidentStatusAfter: true,
      createdAt: true,
    },
  },
  protocolErrors: {
    orderBy: [{ receivedAt: 'desc' as const }, { id: 'desc' as const }],
    take: 50,
    select: {
      id: true,
      eventId: true,
      version: true,
      reasonCode: true,
      receivedAt: true,
    },
  },
  reconciliationRuns: {
    orderBy: [{ createdAt: 'desc' as const }, { id: 'desc' as const }],
    take: 50,
    select: {
      id: true,
      taskId: true,
      operationId: true,
      actorId: true,
      actor: { select: { login: true } },
      externalState: true,
      outcome: true,
      discrepancyCode: true,
      executionStatusBefore: true,
      executionStatusAfter: true,
      deliveryStatusBefore: true,
      deliveryStatusAfter: true,
      incidentStatusBefore: true,
      incidentStatusAfter: true,
      externalExecutionId: true,
      externalErrorCode: true,
      reason: true,
      createdAt: true,
    },
  },
};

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
  reconciliationRuns: {
    id: string;
    taskId: string;
    operationId: string;
    actorId: string;
    actor: { login: string };
    externalState: ReconciliationRecord['externalState'];
    outcome: ReconciliationRecord['outcome'];
    discrepancyCode: ReconciliationRecord['discrepancyCode'];
    executionStatusBefore: ReconciliationRecord['executionStatusBefore'];
    executionStatusAfter: ReconciliationRecord['executionStatusAfter'];
    deliveryStatusBefore: ReconciliationRecord['deliveryStatusBefore'];
    deliveryStatusAfter: ReconciliationRecord['deliveryStatusAfter'];
    incidentStatusBefore: ReconciliationRecord['incidentStatusBefore'];
    incidentStatusAfter: ReconciliationRecord['incidentStatusAfter'];
    externalExecutionId: string | null;
    externalErrorCode: string | null;
    reason: string | null;
    createdAt: Date;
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
    reconciliations: row.reconciliationRuns.map((entry) => ({
      id: entry.id,
      taskId: entry.taskId,
      operationId: entry.operationId,
      actorId: entry.actorId,
      actorLogin: entry.actor.login,
      externalState: entry.externalState,
      outcome: entry.outcome,
      discrepancyCode: entry.discrepancyCode,
      executionStatusBefore: entry.executionStatusBefore,
      executionStatusAfter: entry.executionStatusAfter,
      deliveryStatusBefore: entry.deliveryStatusBefore,
      deliveryStatusAfter: entry.deliveryStatusAfter,
      incidentStatusBefore: entry.incidentStatusBefore,
      incidentStatusAfter: entry.incidentStatusAfter,
      externalExecutionId: entry.externalExecutionId,
      externalErrorCode: entry.externalErrorCode,
      reason: entry.reason,
      createdAt: entry.createdAt.toISOString(),
    })),
  };
}
