import { randomUUID } from 'node:crypto';
import type { MainDatabase } from '@system-integration/main-db';
import type {
  IncidentConflictCode,
  IncidentDetail,
  IncidentList,
  IncidentListQuery,
} from '@system-integration/contracts';
import {
  activeDeliveryStatuses,
  mapDetail,
  mapSummary,
  summarySelect,
} from './operator-incidents-mapper';

type TxClient = Parameters<Parameters<MainDatabase['$transaction']>[0]>[0];
type DbReader = Pick<MainDatabase, 'task'>;

export type IncidentMutationResult =
  | { kind: 'ok'; detail: IncidentDetail }
  | { kind: 'not_found' }
  | { kind: 'conflict'; code: IncidentConflictCode };

export class OperatorIncidentsRepository {
  constructor(private readonly database: MainDatabase) {}

  private async loadDetail(
    reader: DbReader,
    taskId: string,
  ): Promise<IncidentDetail | null> {
    const row = await reader.task.findUnique({
      where: { id: taskId },
      select: {
        ...summarySelect,
        description: true,
        externalExecutionId: true,
        externalErrorCode: true,
        incidentAudits: {
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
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
          orderBy: [{ receivedAt: 'desc' }, { id: 'desc' }],
          take: 50,
          select: {
            id: true,
            eventId: true,
            version: true,
            reasonCode: true,
            receivedAt: true,
          },
        },
      },
    });
    return row ? mapDetail(row) : null;
  }

  list(query: IncidentListQuery): Promise<IncidentList> {
    const where = {
      incidentStatus: query.incidentStatus,
      incidentReasonCode: query.reasonCode,
      executionStatus: query.executionStatus,
      deliveryStatus: query.deliveryStatus,
      ...(query.search
        ? {
            title: {
              contains: query.search.replace(/[\\%_]/g, '\\$&'),
              mode: 'insensitive' as const,
            },
          }
        : {}),
    };
    return this.database.$transaction(
      async (tx) => {
        const rows = await tx.task.findMany({
          where,
          select: summarySelect,
          orderBy: [
            { incidentOpenedAt: { sort: 'desc', nulls: 'last' } },
            { id: 'desc' },
          ],
          skip: (query.page - 1) * query.pageSize,
          take: query.pageSize,
        });
        const total = await tx.task.count({ where });
        return {
          items: rows.map(mapSummary),
          total,
          page: query.page,
          pageSize: query.pageSize,
        };
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }

  detail(taskId: string): Promise<IncidentDetail | null> {
    return this.loadDetail(this.database, taskId);
  }

  private async lockOutboxAndTask(tx: TxClient, taskId: string) {
    const outboxes = await tx.$queryRaw<
      { id: string; status: string; attempt_count: number }[]
    >`SELECT id, status, attempt_count FROM outbox WHERE task_id = ${taskId}::uuid FOR UPDATE`;
    const tasks = await tx.$queryRaw<
      {
        id: string;
        execution_status: string;
        delivery_status: string;
        incident_status: string;
        incident_reason_code: string | null;
      }[]
    >`SELECT id, execution_status, delivery_status, incident_status, incident_reason_code
      FROM tasks WHERE id = ${taskId}::uuid FOR UPDATE`;
    return { outbox: outboxes[0] ?? null, task: tasks[0] ?? null };
  }

  manualRetry(
    taskId: string,
    actorId: string,
    reason?: string,
  ): Promise<IncidentMutationResult> {
    return this.database.$transaction(
      async (tx) => {
        const { outbox, task } = await this.lockOutboxAndTask(tx, taskId);
        if (!task || !outbox) return { kind: 'not_found' as const };
        if (task.execution_status !== 'NOT_CONFIRMED') {
          return {
            kind: 'conflict' as const,
            code: 'EXECUTION_ALREADY_CONFIRMED' as const,
          };
        }
        if (task.incident_status === 'CLOSED') {
          return {
            kind: 'conflict' as const,
            code: 'INCIDENT_CLOSED' as const,
          };
        }
        if (task.incident_status !== 'OPEN') {
          return {
            kind: 'conflict' as const,
            code: 'INCIDENT_NOT_OPEN' as const,
          };
        }
        if (outbox.status === 'DELIVERED') {
          return {
            kind: 'conflict' as const,
            code: 'ALREADY_DELIVERED' as const,
          };
        }
        if (outbox.status !== 'FAILED') {
          return {
            kind: 'conflict' as const,
            code: 'DELIVERY_ALREADY_ACTIVE' as const,
          };
        }

        const updatedOutbox = await tx.$executeRaw`UPDATE outbox
          SET status = 'PENDING'::"OutboxStatus",
              next_attempt_at = NULL,
              lease_until = NULL,
              lease_token = NULL,
              max_attempts = attempt_count + 1,
              next_attempt_trigger = 'MANUAL'::"DeliveryAttemptTrigger",
              updated_at = clock_timestamp()
          WHERE id = ${outbox.id}::uuid AND status = 'FAILED'`;
        if (updatedOutbox !== 1) {
          return {
            kind: 'conflict' as const,
            code: 'DELIVERY_ALREADY_ACTIVE' as const,
          };
        }

        await tx.$executeRaw`UPDATE tasks
          SET delivery_status = 'PENDING'::"DeliveryStatus",
              updated_at = clock_timestamp()
          WHERE id = ${taskId}::uuid`;

        await tx.$executeRaw`INSERT INTO incident_audit_logs (
            id, task_id, action, actor_id, reason,
            delivery_status_before, delivery_status_after,
            execution_status_snapshot, incident_status_before, incident_status_after, created_at
          ) VALUES (
            ${randomUUID()}::uuid,
            ${taskId}::uuid,
            'MANUAL_RETRY'::"IncidentAuditAction",
            ${actorId}::uuid,
            ${reason ?? null},
            'FAILED'::"DeliveryStatus",
            'PENDING'::"DeliveryStatus",
            'NOT_CONFIRMED'::"ExecutionStatus",
            'OPEN'::"IncidentStatus",
            'OPEN'::"IncidentStatus",
            clock_timestamp()
          )`;

        const detail = await this.loadDetail(tx, taskId);
        if (!detail) return { kind: 'not_found' as const };
        return { kind: 'ok' as const, detail };
      },
      { isolationLevel: 'ReadCommitted' },
    );
  }

  closeIncident(
    taskId: string,
    actorId: string,
    reason: string,
  ): Promise<IncidentMutationResult> {
    return this.database.$transaction(
      async (tx) => {
        const { outbox, task } = await this.lockOutboxAndTask(tx, taskId);
        if (!task) return { kind: 'not_found' as const };
        if (task.incident_status === 'CLOSED') {
          return {
            kind: 'conflict' as const,
            code: 'INCIDENT_ALREADY_CLOSED' as const,
          };
        }
        if (task.incident_status !== 'OPEN') {
          return {
            kind: 'conflict' as const,
            code: 'INCIDENT_NOT_OPEN' as const,
          };
        }
        if (
          task.incident_reason_code !== 'PROTOCOL_CONFLICT' &&
          outbox &&
          activeDeliveryStatuses.has(outbox.status)
        ) {
          return {
            kind: 'conflict' as const,
            code: 'DELIVERY_ALREADY_ACTIVE' as const,
          };
        }

        const updated = await tx.$executeRaw`UPDATE tasks
          SET incident_status = 'CLOSED'::"IncidentStatus",
              incident_closed_at = clock_timestamp(),
              incident_closed_by_id = ${actorId}::uuid,
              incident_close_reason = ${reason},
              updated_at = clock_timestamp()
          WHERE id = ${taskId}::uuid AND incident_status = 'OPEN'`;
        if (updated !== 1) {
          return {
            kind: 'conflict' as const,
            code: 'INCIDENT_NOT_OPEN' as const,
          };
        }

        await tx.$executeRaw`INSERT INTO incident_audit_logs (
            id, task_id, action, actor_id, reason,
            delivery_status_before, delivery_status_after,
            execution_status_snapshot, incident_status_before, incident_status_after, created_at
          ) VALUES (
            ${randomUUID()}::uuid,
            ${taskId}::uuid,
            'INCIDENT_CLOSED'::"IncidentAuditAction",
            ${actorId}::uuid,
            ${reason},
            ${task.delivery_status}::"DeliveryStatus",
            ${task.delivery_status}::"DeliveryStatus",
            ${task.execution_status}::"ExecutionStatus",
            'OPEN'::"IncidentStatus",
            'CLOSED'::"IncidentStatus",
            clock_timestamp()
          )`;

        const detail = await this.loadDetail(tx, taskId);
        if (!detail) return { kind: 'not_found' as const };
        return { kind: 'ok' as const, detail };
      },
      { isolationLevel: 'ReadCommitted' },
    );
  }
}
