import {
  reconciliationTransaction,
  type ReconciliationTx,
} from './reconciliation-deadline';
import { randomUUID } from 'node:crypto';
import type { MainDatabase } from '@system-integration/main-db';
import type {
  ExternalOperationState,
  IncidentDetail,
  IncidentStatus,
  ReconciliationDiscrepancyCode,
  ReconciliationOutcome,
  ReconciliationRecord,
} from '@system-integration/contracts';
import {
  detailSelect,
  mapDetail,
  type DetailRow,
} from '../operator/operator-incidents-mapper';
import {
  detectReconciliationConflict,
  normalizeExternalSnapshot,
  type DeliveryStatus,
  type ExecutionStatus,
  type ExistingInboxEventRow,
  type LockedTaskRow,
} from './reconciliation-decision';
import {
  insertReconciledInboxEvent,
  insertReconciliationRun,
  openConflictIncident,
} from './reconciliation-writes';

const syncableOutboxStatuses = new Set(['PENDING', 'RETRY_WAIT', 'FAILED']);
const taskRefSelect = {
  id: true,
  operationId: true,
  lastEventVersion: true,
  deliveryStatus: true,
  executionStatus: true,
} as const;

// Keep each relation read explicit so it uses the remaining budget before reaching PostgreSQL.
async function readReconciliationDetail(
  tx: ReconciliationTx,
  taskId: string,
): Promise<DetailRow | null> {
  const {
    outbox,
    incidentAudits,
    protocolErrors,
    reconciliationRuns,
    ...taskSelect
  } = detailSelect;
  const task = await tx.run((db) =>
    db.task.findUnique({
      where: { id: taskId },
      select: taskSelect,
    }),
  );
  if (!task) return null;
  const delivery = await tx.run((db) =>
    db.outbox.findUnique({
      where: { taskId },
      ...outbox,
    }),
  );
  const audits = await tx.run((db) =>
    db.incidentAuditLog.findMany({
      where: { taskId },
      ...incidentAudits,
      select: { ...incidentAudits.select, actor: false },
    }),
  );
  const errors = await tx.run((db) =>
    db.inboxProtocolError.findMany({
      where: { taskId },
      ...protocolErrors,
    }),
  );
  const runs = await tx.run((db) =>
    db.reconciliationRun.findMany({
      where: { taskId },
      ...reconciliationRuns,
      select: { ...reconciliationRuns.select, actor: false },
    }),
  );
  const actorIds = new Set([
    ...audits.flatMap((audit) => (audit.actorId ? [audit.actorId] : [])),
    ...runs.map((run) => run.actorId),
  ]);
  const users = await tx.run((db) =>
    db.user.findMany({
      where: { id: { in: [...actorIds] } },
      select: { id: true, login: true },
    }),
  );
  const actors = new Map(users.map(({ id, login }) => [id, { login }]));
  return {
    ...task,
    outbox: delivery,
    incidentAudits: audits.map((audit) => ({
      ...audit,
      actor: audit.actorId ? (actors.get(audit.actorId) ?? null) : null,
    })),
    protocolErrors: errors,
    reconciliationRuns: runs.map((run) => {
      const actor = actors.get(run.actorId);
      if (!actor) throw new Error('Reconciliation actor was not found');
      return { ...run, actor };
    }),
  };
}

export type ReconciliationTaskRef = {
  id: string;
  operationId: string;
  lastEventVersion: number;
  deliveryStatus: DeliveryStatus;
  executionStatus: ExecutionStatus;
};

export type ReconcileApplyResult =
  | { kind: 'not_found' }
  | { kind: 'refresh_snapshot'; task: ReconciliationTaskRef }
  | { kind: 'ok'; record: ReconciliationRecord; detail: IncidentDetail };

export type ReconciliationCheckpoint = {
  lock: (tx: ReconciliationTx) => Promise<void>;
  record: (tx: ReconciliationTx, record: ReconciliationRecord) => Promise<void>;
};

export class ReconciliationRepository {
  constructor(private readonly database: MainDatabase) {}

  findTaskRef(
    taskId: string,
    deadlineAt: number,
  ): Promise<ReconciliationTaskRef | null> {
    return reconciliationTransaction(this.database, deadlineAt, (tx) =>
      tx.run((db) =>
        db.task.findUnique({
          where: { id: taskId },
          select: taskRefSelect,
        }),
      ),
    );
  }

  async listByTask(taskId: string): Promise<ReconciliationRecord[] | null> {
    const task = await this.database.task.findUnique({
      where: { id: taskId },
      select: { id: true },
    });
    if (!task) return null;
    const rows = await this.database.reconciliationRun.findMany({
      where: { taskId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 50,
      include: { actor: { select: { login: true } } },
    });
    return rows.map((entry) => ({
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
    }));
  }

  async applyExternalState(input: {
    taskRef: ReconciliationTaskRef;
    actorId: string;
    reason?: string;
    external: ExternalOperationState;
    deadlineAt: number;
    checkpoint?: ReconciliationCheckpoint;
  }): Promise<ReconcileApplyResult> {
    const normalized = normalizeExternalSnapshot(input.external);
    const { v1, v2 } = normalized;
    return reconciliationTransaction(
      this.database,
      input.deadlineAt,
      async (tx) => {
        await input.checkpoint?.lock(tx);
        const outboxes = await tx.$queryRaw<{ id: string; status: string }[]>`
          SELECT id, status FROM outbox WHERE task_id = ${input.taskRef.id}::uuid FOR UPDATE`;
        const tasks = await tx.$queryRaw<LockedTaskRow[]>`
          SELECT id, operation_id, payload_hash, execution_status, delivery_status,
                 last_event_version, external_execution_id, external_error_code,
                 incident_status, incident_reason_code
          FROM tasks WHERE id = ${input.taskRef.id}::uuid FOR UPDATE`;
        const task = tasks[0];
        if (!task) return { kind: 'not_found' as const };
        const outbox = outboxes[0] ?? null;

        const candidateIds = [v1?.event.eventId, v2?.event.eventId].filter(
          (id): id is string => Boolean(id),
        );
        const existingEvents =
          candidateIds.length > 0
            ? await tx.$queryRaw<ExistingInboxEventRow[]>`
                SELECT event_id, task_id, version, payload_hash
                FROM inbox_events
                WHERE task_id = ${task.id}::uuid
                   OR event_id = ANY(${candidateIds}::uuid[])`
            : await tx.$queryRaw<ExistingInboxEventRow[]>`
                SELECT event_id, task_id, version, payload_hash
                FROM inbox_events
                WHERE task_id = ${task.id}::uuid`;

        const conflictCode = detectReconciliationConflict(
          task,
          input.external,
          normalized,
          existingEvents,
        );
        if (
          (conflictCode === 'EXTERNAL_MISSING' ||
            conflictCode === 'EXTERNAL_STATE_REGRESSED') &&
          (task.last_event_version !== input.taskRef.lastEventVersion ||
            task.delivery_status !== input.taskRef.deliveryStatus ||
            task.execution_status !== input.taskRef.executionStatus)
        ) {
          // A concurrent ACK or Inbox result may be newer than the HTTP snapshot.
          return {
            kind: 'refresh_snapshot' as const,
            task: {
              id: task.id,
              operationId: task.operation_id,
              lastEventVersion: task.last_event_version,
              deliveryStatus: task.delivery_status,
              executionStatus: task.execution_status,
            },
          };
        }

        let outcome: ReconciliationOutcome = 'NO_CHANGE';
        let discrepancyCode: ReconciliationDiscrepancyCode | null = null;
        let executionAfter: ExecutionStatus = task.execution_status;
        let deliveryAfter: DeliveryStatus = task.delivery_status;
        let incidentAfter: IncidentStatus = task.incident_status;

        if (conflictCode) {
          outcome = 'CONFLICT';
          discrepancyCode = conflictCode;
          incidentAfter = 'OPEN';
          await openConflictIncident(tx, task, conflictCode);
        } else if (input.external.state !== 'NOT_FOUND') {
          if (outbox && syncableOutboxStatuses.has(outbox.status)) {
            const updatedOutbox = await tx.$executeRaw`UPDATE outbox
              SET status = 'DELIVERED'::"OutboxStatus",
                  delivered_at = COALESCE(delivered_at, clock_timestamp()),
                  next_attempt_at = NULL,
                  last_error_code = NULL,
                  updated_at = clock_timestamp()
              WHERE id = ${outbox.id}::uuid
                AND status IN ('PENDING'::"OutboxStatus", 'RETRY_WAIT'::"OutboxStatus", 'FAILED'::"OutboxStatus")`;
            if (updatedOutbox === 1) deliveryAfter = 'DELIVERED';
          }

          let advancedV1 = false;
          if (
            v1 &&
            !existingEvents.some(
              (row) => row.task_id === task.id && row.version === 1,
            )
          ) {
            const v1Outcome = task.last_event_version < 1 ? 'APPLIED' : 'STALE';
            await insertReconciledInboxEvent(
              tx,
              task.id,
              v1.event,
              v1.hash,
              v1Outcome,
            );
            if (v1Outcome === 'APPLIED') {
              advancedV1 = true;
              await tx.run((db) =>
                db.taskHistory.create({
                  data: {
                    taskId: task.id,
                    eventType: 'EXTERNAL_ACCEPTED',
                    externalEventId: v1.event.eventId,
                    eventVersion: 1,
                    occurredAt: new Date(v1.event.occurredAt),
                  },
                }),
              );
            }
          }

          if (
            v2 &&
            (input.external.state === 'SUCCEEDED' ||
              input.external.state === 'REJECTED') &&
            task.execution_status === 'NOT_CONFIRMED'
          ) {
            if (
              !existingEvents.some(
                (row) => row.task_id === task.id && row.version === 2,
              )
            ) {
              await insertReconciledInboxEvent(
                tx,
                task.id,
                v2.event,
                v2.hash,
                'APPLIED',
              );
              await tx.run((db) =>
                db.taskHistory.create({
                  data:
                    input.external.state === 'SUCCEEDED'
                      ? {
                          taskId: task.id,
                          eventType: 'EXECUTION_SUCCEEDED',
                          externalEventId: v2.event.eventId,
                          eventVersion: 2,
                          executionId: normalized.externalExecutionId,
                          occurredAt: new Date(v2.event.occurredAt),
                        }
                      : {
                          taskId: task.id,
                          eventType: 'EXECUTION_REJECTED',
                          externalEventId: v2.event.eventId,
                          eventVersion: 2,
                          errorCode: normalized.externalErrorCode,
                          occurredAt: new Date(v2.event.occurredAt),
                        },
                }),
              );
            }

            const shouldResolveIncident =
              task.incident_status === 'OPEN' &&
              task.incident_reason_code === 'DELIVERY_FAILED';
            executionAfter = input.external.state;
            if (shouldResolveIncident) incidentAfter = 'RESOLVED';

            await tx.$executeRaw`UPDATE tasks
              SET execution_status = ${executionAfter}::"ExecutionStatus",
                  delivery_status = ${deliveryAfter}::"DeliveryStatus",
                  last_event_version = 2,
                  external_execution_id = ${normalized.externalExecutionId}::uuid,
                  external_error_code = ${normalized.externalErrorCode},
                  confirmed_at = clock_timestamp(),
                  incident_status = CASE WHEN ${shouldResolveIncident} THEN 'RESOLVED'::"IncidentStatus" ELSE incident_status END,
                  incident_resolved_at = CASE WHEN ${shouldResolveIncident} THEN clock_timestamp() ELSE incident_resolved_at END,
                  updated_at = clock_timestamp()
              WHERE id = ${task.id}::uuid`;

            if (shouldResolveIncident) {
              await tx.$executeRaw`INSERT INTO incident_audit_logs (
                  id, task_id, action, actor_id, reason,
                  delivery_status_before, delivery_status_after,
                  execution_status_snapshot, incident_status_before, incident_status_after, created_at
                ) VALUES (
                  ${randomUUID()}::uuid,
                  ${task.id}::uuid,
                  'INCIDENT_RESOLVED'::"IncidentAuditAction",
                  NULL,
                  ${`RECONCILED_${input.external.state}`},
                  ${task.delivery_status}::"DeliveryStatus",
                  ${deliveryAfter}::"DeliveryStatus",
                  ${executionAfter}::"ExecutionStatus",
                  'OPEN'::"IncidentStatus",
                  'RESOLVED'::"IncidentStatus",
                  clock_timestamp()
                )`;
            }
            outcome = 'RESTORED_TERMINAL';
            discrepancyCode = 'LOST_TERMINAL_RESULT';
          } else if (advancedV1) {
            await tx.$executeRaw`UPDATE tasks
              SET last_event_version = 1,
                  delivery_status = ${deliveryAfter}::"DeliveryStatus",
                  updated_at = clock_timestamp()
              WHERE id = ${task.id}::uuid`;
            outcome = 'SYNCED_ACCEPTED';
            discrepancyCode = 'LOST_ACCEPTANCE';
          } else if (deliveryAfter !== task.delivery_status) {
            await tx.$executeRaw`UPDATE tasks
              SET delivery_status = ${deliveryAfter}::"DeliveryStatus",
                  updated_at = clock_timestamp()
              WHERE id = ${task.id}::uuid`;
            outcome = 'SYNCED_DELIVERY';
            discrepancyCode = 'LOST_DELIVERY_ACK';
          }
        }

        const runId = await insertReconciliationRun(tx, {
          task,
          actorId: input.actorId,
          externalState: input.external.state,
          outcome,
          discrepancyCode,
          executionAfter,
          deliveryAfter,
          incidentAfter,
          externalExecutionId: normalized.externalExecutionId,
          externalErrorCode: normalized.externalErrorCode,
          reason: input.reason,
        });

        const detailRow = await readReconciliationDetail(tx, task.id);
        if (!detailRow) return { kind: 'not_found' as const };
        const detail = mapDetail(detailRow);
        const record = detail.reconciliations.find((item) => item.id === runId);
        if (!record) throw new Error('Reconciliation run was not persisted');
        await input.checkpoint?.record(tx, record);
        return { kind: 'ok' as const, record, detail };
      },
    );
  }
}
