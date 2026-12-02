import type {
  IncidentAuditEntry,
  IncidentProtocolError,
  ReconciliationRecord,
  TaskHistoryEvent,
} from '@system-integration/contracts';
import {
  attemptTriggerLabels,
  incidentAuditLabels,
  protocolErrorLabels,
} from '../incident/labels';
import {
  reconciliationExternalStateLabels,
  reconciliationOutcomeLabels,
} from '../reconciliation';
import type { DeliveryAttempt } from './status';

export type TimelineSource =
  'history' | 'attempt' | 'audit' | 'protocol' | 'reconciliation';

export interface TimelineEntry {
  key: string;
  source: TimelineSource;
  sourceLabel: string;
  color: 'blue' | 'green' | 'red' | 'orange' | 'gray';
  timestamp: string;
  summary: string;
}

const sourceOrder: Record<TimelineSource, number> = {
  history: 0,
  attempt: 1,
  audit: 2,
  protocol: 3,
  reconciliation: 4,
};

function formatDate(iso: string): string {
  return new Date(iso).toLocaleString();
}

function historyEntry(event: TaskHistoryEvent): TimelineEntry {
  if (event.eventType === 'TASK_CREATED') {
    return {
      key: `history:${event.id}`,
      source: 'history',
      sourceLabel: 'История',
      color: 'blue',
      timestamp: event.createdAt,
      summary: `Задание создано · ${formatDate(event.createdAt)} · Автор: ${event.authorId}`,
    };
  }
  if (event.eventType === 'EXTERNAL_ACCEPTED') {
    return {
      key: `history:${event.id}`,
      source: 'history',
      sourceLabel: 'История',
      color: 'blue',
      timestamp: event.occurredAt,
      summary: `Принято внешней системой · ${formatDate(event.occurredAt)}`,
    };
  }
  if (event.eventType === 'EXECUTION_SUCCEEDED') {
    return {
      key: `history:${event.id}`,
      source: 'history',
      sourceLabel: 'История',
      color: 'green',
      timestamp: event.occurredAt,
      summary: `Выполнено · ${formatDate(event.occurredAt)} · ID исполнения: ${event.executionId}`,
    };
  }
  return {
    key: `history:${event.id}`,
    source: 'history',
    sourceLabel: 'История',
    color: 'red',
    timestamp: event.occurredAt,
    summary: `Отклонено внешней системой · ${formatDate(event.occurredAt)} · Код: ${event.errorCode}`,
  };
}

function attemptEntry(attempt: DeliveryAttempt): TimelineEntry {
  const parts = [
    `Попытка ${attempt.attemptNumber} (${attemptTriggerLabels[attempt.trigger]})`,
    attempt.status,
    attempt.id,
  ];
  if (attempt.httpStatus !== null) parts.push(`HTTP ${attempt.httpStatus}`);
  if (attempt.errorCode) parts.push(attempt.errorCode);
  const color: TimelineEntry['color'] =
    attempt.status === 'ACKNOWLEDGED'
      ? 'green'
      : attempt.status === 'PERMANENT_ERROR'
        ? 'red'
        : attempt.status === 'RETRYABLE_ERROR' ||
            attempt.status === 'LEASE_EXPIRED'
          ? 'orange'
          : 'blue';
  return {
    key: `attempt:${attempt.id}`,
    source: 'attempt',
    sourceLabel: 'Доставка',
    color,
    timestamp: attempt.startedAt,
    summary: parts.join(' · '),
  };
}

function auditEntry(entry: IncidentAuditEntry): TimelineEntry {
  const parts = [
    incidentAuditLabels[entry.action],
    formatDate(entry.createdAt),
  ];
  if (entry.actorLogin) parts.push(`Оператор: ${entry.actorLogin}`);
  if (entry.reason) parts.push(`Причина: ${entry.reason}`);
  const color: TimelineEntry['color'] =
    entry.action === 'INCIDENT_RESOLVED'
      ? 'green'
      : entry.action === 'INCIDENT_OPENED'
        ? 'red'
        : 'orange';
  return {
    key: `audit:${entry.id}`,
    source: 'audit',
    sourceLabel: 'Инцидент',
    color,
    timestamp: entry.createdAt,
    summary: parts.join(' · '),
  };
}

function protocolEntry(err: IncidentProtocolError): TimelineEntry {
  const label = protocolErrorLabels[err.reasonCode] ?? err.reasonCode;
  return {
    key: `protocol:${err.id}`,
    source: 'protocol',
    sourceLabel: 'Протокол',
    color: 'red',
    timestamp: err.receivedAt,
    summary: `${label} · ${err.reasonCode} · v${err.version} · ${err.eventId}`,
  };
}

function reconciliationEntry(rec: ReconciliationRecord): TimelineEntry {
  const parts = [
    reconciliationOutcomeLabels[rec.outcome],
    `внешняя система: ${reconciliationExternalStateLabels[rec.externalState]}`,
  ];
  if (rec.discrepancyCode) {
    parts.push(`Расхождение: ${rec.discrepancyCode}`);
  }
  if (rec.actorLogin) parts.push(`Оператор: ${rec.actorLogin}`);
  if (rec.reason) parts.push(`Причина: ${rec.reason}`);
  const color: TimelineEntry['color'] =
    rec.outcome === 'CONFLICT'
      ? 'red'
      : rec.outcome === 'NO_CHANGE'
        ? 'gray'
        : 'green';
  return {
    key: `reconciliation:${rec.id}`,
    source: 'reconciliation',
    sourceLabel: 'Сверка',
    color,
    timestamp: rec.createdAt,
    summary: parts.join(' · '),
  };
}

export function buildTaskTimeline(input: {
  history?: TaskHistoryEvent[];
  attempts?: DeliveryAttempt[];
  auditLog?: IncidentAuditEntry[];
  protocolErrors?: IncidentProtocolError[];
  reconciliations?: ReconciliationRecord[];
}): TimelineEntry[] {
  const entries: TimelineEntry[] = [
    ...(input.history ?? []).map(historyEntry),
    ...(input.attempts ?? []).map(attemptEntry),
    ...(input.auditLog ?? []).map(auditEntry),
    ...(input.protocolErrors ?? []).map(protocolEntry),
    ...(input.reconciliations ?? []).map(reconciliationEntry),
  ];

  return entries.sort((left, right) => {
    const timeDiff = Date.parse(left.timestamp) - Date.parse(right.timestamp);
    if (timeDiff !== 0) return timeDiff;
    const sourceDiff = sourceOrder[left.source] - sourceOrder[right.source];
    if (sourceDiff !== 0) return sourceDiff;
    return left.key.localeCompare(right.key);
  });
}
