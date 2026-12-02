import { describe, expect, it } from 'vitest';
import type {
  IncidentAuditEntry,
  IncidentProtocolError,
  ReconciliationRecord,
  Task,
  TaskHistoryEvent,
} from '@system-integration/contracts';
import { describeTaskGuidance, type DeliveryAttempt } from './status';
import { buildTaskTimeline } from './timeline';

const baseTask: Task = {
  id: '11111111-1111-4111-8111-111111111111',
  operationId: '22222222-2222-4222-8222-222222222222',
  ownerId: '33333333-3333-4333-8333-333333333333',
  title: 'Проверка',
  description: 'Описание',
  deliveryStatus: 'PENDING',
  executionStatus: 'NOT_CONFIRMED',
  incidentStatus: 'NONE',
  createdAt: '2026-12-02T10:00:00.000Z',
  updatedAt: '2026-12-02T10:00:00.000Z',
};

describe('describeTaskGuidance (T03)', () => {
  it('distinguishes DELIVERED+NOT_CONFIRMED from SUCCEEDED and warns on CLOSED incident', () => {
    const delivered = describeTaskGuidance({
      ...baseTask,
      deliveryStatus: 'DELIVERED',
      executionStatus: 'NOT_CONFIRMED',
    });
    expect(delivered.tone).toBe('info');
    expect(delivered.title).toContain('Доставлено');
    expect(delivered.description).toContain('не подтверждено');

    const succeeded = describeTaskGuidance({
      ...baseTask,
      deliveryStatus: 'DELIVERED',
      executionStatus: 'SUCCEEDED',
    });
    expect(succeeded.tone).toBe('success');
    expect(succeeded.title).toContain('Выполнено');

    const rejected = describeTaskGuidance({
      ...baseTask,
      deliveryStatus: 'DELIVERED',
      executionStatus: 'REJECTED',
    });
    expect(rejected.tone).toBe('error');

    const openIncident = describeTaskGuidance({
      ...baseTask,
      deliveryStatus: 'FAILED',
      executionStatus: 'NOT_CONFIRMED',
      incidentStatus: 'OPEN',
    });
    expect(openIncident.tone).toBe('warning');
    expect(openIncident.title).toContain('инцидент');

    const closedIncident = describeTaskGuidance({
      ...baseTask,
      deliveryStatus: 'FAILED',
      executionStatus: 'NOT_CONFIRMED',
      incidentStatus: 'CLOSED',
    });
    expect(closedIncident.tone).toBe('warning');
    expect(closedIncident.description).toContain('без подтверждения');
  });
});

describe('buildTaskTimeline (T03)', () => {
  it('merges all 5 sources in chronological order with deterministic tie-breaking', () => {
    const history: TaskHistoryEvent[] = [
      {
        id: 'a0000000-0000-4000-8000-000000000001',
        taskId: baseTask.id,
        eventType: 'TASK_CREATED',
        authorId: baseTask.ownerId,
        createdAt: '2026-12-02T10:00:00.000Z',
      },
      {
        id: 'a0000000-0000-4000-8000-000000000002',
        taskId: baseTask.id,
        eventType: 'EXECUTION_SUCCEEDED',
        externalEventId: 'b0000000-0000-4000-8000-000000000002',
        version: 2,
        executionId: 'c0000000-0000-4000-8000-000000000002',
        occurredAt: '2026-12-02T10:05:00.000Z',
        createdAt: '2026-12-02T10:05:01.000Z',
      },
    ];
    const attempts: DeliveryAttempt[] = [
      {
        id: 'd0000000-0000-4000-8000-000000000001',
        attemptNumber: 1,
        trigger: 'AUTOMATIC',
        status: 'RETRYABLE_ERROR',
        startedAt: '2026-12-02T10:01:00.000Z',
        finishedAt: '2026-12-02T10:01:01.000Z',
        httpStatus: 503,
        errorCode: 'HTTP_503',
      },
    ];
    const auditLog: IncidentAuditEntry[] = [
      {
        id: 'e0000000-0000-4000-8000-000000000001',
        action: 'INCIDENT_OPENED',
        actorId: null,
        actorLogin: null,
        reason: 'DELIVERY_FAILED',
        deliveryStatusBefore: 'RETRY_WAIT',
        deliveryStatusAfter: 'FAILED',
        executionStatusSnapshot: 'NOT_CONFIRMED',
        incidentStatusBefore: 'NONE',
        incidentStatusAfter: 'OPEN',
        createdAt: '2026-12-02T10:02:00.000Z',
      },
    ];
    const protocolErrors: IncidentProtocolError[] = [
      {
        id: 'f0000000-0000-4000-8000-000000000001',
        eventId: 'f0000000-0000-4000-8000-000000000009',
        version: 2,
        reasonCode: 'VERSION_CONFLICT',
        receivedAt: '2026-12-02T10:03:00.000Z',
      },
    ];
    const reconciliations: ReconciliationRecord[] = [
      {
        id: '10000000-0000-4000-8000-000000000001',
        taskId: baseTask.id,
        operationId: baseTask.operationId,
        actorId: baseTask.ownerId,
        actorLogin: 'operator1',
        externalState: 'SUCCEEDED',
        outcome: 'RESTORED_TERMINAL',
        discrepancyCode: 'LOST_TERMINAL_RESULT',
        executionStatusBefore: 'NOT_CONFIRMED',
        executionStatusAfter: 'SUCCEEDED',
        deliveryStatusBefore: 'DELIVERED',
        deliveryStatusAfter: 'DELIVERED',
        incidentStatusBefore: 'OPEN',
        incidentStatusAfter: 'RESOLVED',
        externalExecutionId: 'c0000000-0000-4000-8000-000000000002',
        externalErrorCode: null,
        reason: 'Проверка',
        createdAt: '2026-12-02T10:04:00.000Z',
      },
    ];

    const entries = buildTaskTimeline({
      history,
      attempts,
      auditLog,
      protocolErrors,
      reconciliations,
    });
    expect(entries.map((e) => e.source)).toEqual([
      'history',
      'attempt',
      'audit',
      'protocol',
      'reconciliation',
      'history',
    ]);
    expect(entries[0]?.summary).toContain('Задание создано');
    expect(entries[1]?.summary).toContain('Попытка 1');
    expect(entries[1]?.summary).toContain('HTTP 503');
    expect(entries[5]?.summary).toContain('ID исполнения:');
  });
});
