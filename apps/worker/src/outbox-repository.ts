import type { MainDatabase } from '@system-integration/main-db';
import { randomUUID } from 'node:crypto';
import { retryDelay } from './retry-policy';

export type Claim = {
  outboxId: string;
  attemptId: string;
  leaseToken: string;
  attemptNumber: number;
  maxAttempts: number;
  operationId: string;
  title: string;
  description: string;
};

type TxClient = Parameters<Parameters<MainDatabase['$transaction']>[0]>[0];

async function markTaskDeliveryFailed(
  tx: TxClient,
  taskId: string,
  errorCode: string,
) {
  const lockedTasks = await tx.$queryRaw<
    {
      execution_status: string;
      delivery_status: string;
      incident_status: string;
    }[]
  >`SELECT execution_status, delivery_status, incident_status
    FROM tasks WHERE id = ${taskId}::uuid FOR UPDATE`;
  const task = lockedTasks[0];
  if (!task) throw new Error('Missing task for outbox entry');

  if (task.execution_status !== 'NOT_CONFIRMED') {
    await tx.$executeRaw`UPDATE tasks SET delivery_status = 'FAILED'::"DeliveryStatus",
      updated_at = clock_timestamp() WHERE id = ${taskId}::uuid`;
    return;
  }

  await tx.$executeRaw`UPDATE tasks
    SET delivery_status = 'FAILED'::"DeliveryStatus",
        incident_status = 'OPEN'::"IncidentStatus",
        incident_reason_code = CASE
          WHEN incident_status = 'OPEN' AND incident_reason_code = 'PROTOCOL_CONFLICT'
          THEN incident_reason_code
          ELSE 'DELIVERY_FAILED'::"IncidentReasonCode"
        END,
        incident_opened_at = CASE
          WHEN incident_status = 'OPEN' THEN incident_opened_at
          ELSE clock_timestamp()
        END,
        incident_resolved_at = NULL,
        incident_closed_at = NULL,
        incident_closed_by_id = NULL,
        incident_close_reason = NULL,
        updated_at = clock_timestamp()
    WHERE id = ${taskId}::uuid`;

  if (task.incident_status !== 'OPEN') {
    const auditReason = errorCode.slice(0, 500) || 'DELIVERY_FAILED';
    await tx.$executeRaw`INSERT INTO incident_audit_logs (
        id, task_id, action, actor_id, reason,
        delivery_status_before, delivery_status_after,
        execution_status_snapshot, incident_status_before, incident_status_after, created_at
      ) VALUES (
        ${randomUUID()}::uuid,
        ${taskId}::uuid,
        'INCIDENT_OPENED'::"IncidentAuditAction",
        NULL,
        ${auditReason},
        ${task.delivery_status}::"DeliveryStatus",
        'FAILED'::"DeliveryStatus",
        'NOT_CONFIRMED'::"ExecutionStatus",
        ${task.incident_status}::"IncidentStatus",
        'OPEN'::"IncidentStatus",
        clock_timestamp()
      )`;
  }
}

export class OutboxRepository {
  constructor(private readonly database: MainDatabase) {}

  async fail(
    claim: Claim,
    retryable: boolean,
    errorCode: string,
    delayMs: number,
    maxAttempts?: number,
    httpStatus?: number,
  ): Promise<boolean> {
    return this.database.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<
        { id: string; max_attempts: number }[]
      >`SELECT id, max_attempts FROM outbox WHERE id = ${claim.outboxId}::uuid FOR UPDATE`;
      const outbox = locked[0];
      if (!outbox) return false;
      const limit = maxAttempts ?? outbox.max_attempts;
      const failed = !retryable || claim.attemptNumber >= limit;
      const status = failed ? 'FAILED' : 'RETRY_WAIT';
      const rows = await tx.$queryRaw<{ task_id: string }[]>`UPDATE outbox
        SET status = ${status}::"OutboxStatus", lease_until = NULL, lease_token = NULL,
          next_attempt_at = CASE WHEN ${failed} THEN NULL ELSE clock_timestamp() + ${delayMs} * interval '1 millisecond' END,
          last_error_code = ${errorCode}, updated_at = clock_timestamp()
        WHERE id = ${claim.outboxId}::uuid AND status = 'SENDING'
          AND lease_token = ${claim.leaseToken}::uuid AND lease_until > clock_timestamp()
        RETURNING task_id`;
      if (!rows[0]) return false;
      const attemptStatus = retryable ? 'RETRYABLE_ERROR' : 'PERMANENT_ERROR';
      const finished =
        await tx.$executeRaw`UPDATE delivery_attempts SET status = ${attemptStatus}::"DeliveryAttemptStatus", finished_at = clock_timestamp(), error_code = ${errorCode}, http_status = ${httpStatus ?? null} WHERE id = ${claim.attemptId}::uuid AND outbox_id = ${claim.outboxId}::uuid AND status = 'IN_PROGRESS'`;
      if (finished !== 1) throw new Error('Missing active delivery attempt');
      if (failed) {
        await markTaskDeliveryFailed(tx, rows[0].task_id, errorCode);
      } else {
        await tx.$executeRaw`UPDATE tasks SET delivery_status = 'RETRY_WAIT'::"DeliveryStatus",
          updated_at = clock_timestamp() WHERE id = ${rows[0].task_id}::uuid`;
      }
      return true;
    });
  }

  async recoverExpired(
    maxAttempts?: number,
    delayMs?: number,
  ): Promise<boolean> {
    return this.database.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<
        {
          id: string;
          task_id: string;
          attempt_count: number;
          max_attempts: number;
        }[]
      >`SELECT id, task_id, attempt_count, max_attempts FROM outbox
        WHERE status = 'SENDING' AND lease_until <= clock_timestamp()
        ORDER BY lease_until, id FOR UPDATE SKIP LOCKED LIMIT 1`;
      const row = rows[0];
      if (!row) return false;
      const delay = delayMs ?? retryDelay(row.attempt_count);
      const finished =
        await tx.$executeRaw`UPDATE delivery_attempts SET status = 'LEASE_EXPIRED', finished_at = clock_timestamp(), error_code = 'LEASE_EXPIRED' WHERE outbox_id = ${row.id}::uuid AND attempt_number = ${row.attempt_count} AND status = 'IN_PROGRESS'`;
      if (finished !== 1) throw new Error('Missing active delivery attempt');
      const limit = maxAttempts ?? row.max_attempts;
      const failed = row.attempt_count >= limit;
      if (failed) {
        await tx.$executeRaw`UPDATE outbox SET status = 'FAILED', lease_until = NULL,
          lease_token = NULL, next_attempt_at = NULL, last_error_code = 'LEASE_EXPIRED',
          updated_at = clock_timestamp() WHERE id = ${row.id}::uuid`;
        await markTaskDeliveryFailed(tx, row.task_id, 'LEASE_EXPIRED');
      } else {
        await tx.$executeRaw`UPDATE outbox SET status = 'RETRY_WAIT', lease_until = NULL,
          lease_token = NULL, next_attempt_at = clock_timestamp() + ${delay} * interval '1 millisecond',
          last_error_code = 'LEASE_EXPIRED', updated_at = clock_timestamp() WHERE id = ${row.id}::uuid`;
        await tx.$executeRaw`UPDATE tasks SET delivery_status = 'RETRY_WAIT'::"DeliveryStatus",
          updated_at = clock_timestamp() WHERE id = ${row.task_id}::uuid`;
      }
      return true;
    });
  }

  async acknowledge(claim: Claim, httpStatus?: number): Promise<boolean> {
    return this.database.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM outbox WHERE id = ${claim.outboxId}::uuid FOR UPDATE`;
      const rows = await tx.$queryRaw<{ task_id: string }[]>`UPDATE outbox
        SET status = 'DELIVERED', delivered_at = clock_timestamp(), lease_until = NULL,
            lease_token = NULL, last_error_code = NULL, updated_at = clock_timestamp()
        WHERE id = ${claim.outboxId}::uuid AND status = 'SENDING'
          AND lease_token = ${claim.leaseToken}::uuid AND lease_until > clock_timestamp()
        RETURNING task_id`;
      if (!rows[0]) return false;
      const finished =
        await tx.$executeRaw`UPDATE delivery_attempts SET status = 'ACKNOWLEDGED', finished_at = clock_timestamp(), http_status = ${httpStatus ?? null} WHERE id = ${claim.attemptId}::uuid AND outbox_id = ${claim.outboxId}::uuid AND status = 'IN_PROGRESS'`;
      if (finished !== 1) throw new Error('Missing active delivery attempt');
      await tx.$executeRaw`UPDATE tasks SET delivery_status = 'DELIVERED',
        updated_at = clock_timestamp() WHERE id = ${rows[0].task_id}::uuid`;
      return true;
    });
  }

  async claim(leaseMs = 30_000): Promise<Claim | null> {
    return this.database.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<
        {
          id: string;
          task_id: string;
          attempt_count: number;
          max_attempts: number;
          next_attempt_trigger: 'AUTOMATIC' | 'MANUAL';
        }[]
      >`SELECT id, task_id, attempt_count, max_attempts, next_attempt_trigger FROM outbox
        WHERE status = 'PENDING'
          OR (status = 'RETRY_WAIT' AND next_attempt_at <= clock_timestamp())
        ORDER BY created_at, id FOR UPDATE SKIP LOCKED LIMIT 1`;
      const row = rows[0];
      if (!row) return null;
      const leaseToken = randomUUID();
      const attemptId = randomUUID();
      const attemptNumber = row.attempt_count + 1;
      await tx.$executeRaw`UPDATE outbox SET status = 'SENDING',
        attempt_count = ${attemptNumber},
        next_attempt_trigger = 'AUTOMATIC'::"DeliveryAttemptTrigger",
        lease_token = ${leaseToken}::uuid,
        lease_until = clock_timestamp() + ${leaseMs} * interval '1 millisecond',
        next_attempt_at = NULL, updated_at = clock_timestamp() WHERE id = ${row.id}::uuid`;
      const task = await tx.task.findUniqueOrThrow({
        where: { id: row.task_id },
      });
      await tx.$executeRaw`UPDATE tasks SET delivery_status = 'SENDING',
        updated_at = clock_timestamp() WHERE id = ${row.task_id}::uuid`;
      await tx.deliveryAttempt.create({
        data: {
          id: attemptId,
          outboxId: row.id,
          attemptNumber,
          trigger: row.next_attempt_trigger,
        },
      });
      return {
        outboxId: row.id,
        attemptId,
        leaseToken,
        attemptNumber,
        maxAttempts: row.max_attempts,
        operationId: task.operationId,
        title: task.title,
        description: task.description,
      };
    });
  }
}
