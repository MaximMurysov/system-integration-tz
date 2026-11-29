import type { MainDatabase } from '@system-integration/main-db';
import { randomUUID } from 'node:crypto';
import { retryDelay } from './retry-policy';

export type Claim = {
  outboxId: string;
  attemptId: string;
  leaseToken: string;
  attemptNumber: number;
  operationId: string;
  title: string;
  description: string;
};

export class OutboxRepository {
  constructor(private readonly database: MainDatabase) {}

  async fail(
    claim: Claim,
    retryable: boolean,
    errorCode: string,
    delayMs: number,
    maxAttempts = 5,
    httpStatus?: number,
  ): Promise<boolean> {
    const failed = !retryable || claim.attemptNumber >= maxAttempts;
    const status = failed ? 'FAILED' : 'RETRY_WAIT';
    return this.database.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM outbox WHERE id = ${claim.outboxId}::uuid FOR UPDATE`;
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
      await tx.$executeRaw`UPDATE tasks SET delivery_status = ${status}::"DeliveryStatus",
        updated_at = clock_timestamp() WHERE id = ${rows[0].task_id}::uuid`;
      return true;
    });
  }

  async recoverExpired(maxAttempts = 5, delayMs?: number): Promise<boolean> {
    return this.database.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<
        { id: string; task_id: string; attempt_count: number }[]
      >`SELECT id, task_id, attempt_count FROM outbox
        WHERE status = 'SENDING' AND lease_until <= clock_timestamp()
        ORDER BY lease_until, id FOR UPDATE SKIP LOCKED LIMIT 1`;
      const row = rows[0];
      if (!row) return false;
      const delay = delayMs ?? retryDelay(row.attempt_count);
      const finished =
        await tx.$executeRaw`UPDATE delivery_attempts SET status = 'LEASE_EXPIRED', finished_at = clock_timestamp(), error_code = 'LEASE_EXPIRED' WHERE outbox_id = ${row.id}::uuid AND attempt_number = ${row.attempt_count} AND status = 'IN_PROGRESS'`;
      if (finished !== 1) throw new Error('Missing active delivery attempt');
      const failed = row.attempt_count >= maxAttempts;
      if (failed) {
        await tx.$executeRaw`UPDATE outbox SET status = 'FAILED', lease_until = NULL,
          lease_token = NULL, next_attempt_at = NULL, last_error_code = 'LEASE_EXPIRED',
          updated_at = clock_timestamp() WHERE id = ${row.id}::uuid`;
      } else {
        await tx.$executeRaw`UPDATE outbox SET status = 'RETRY_WAIT', lease_until = NULL,
          lease_token = NULL, next_attempt_at = clock_timestamp() + ${delay} * interval '1 millisecond',
          last_error_code = 'LEASE_EXPIRED', updated_at = clock_timestamp() WHERE id = ${row.id}::uuid`;
      }
      const taskStatus = failed ? 'FAILED' : 'RETRY_WAIT';
      await tx.$executeRaw`UPDATE tasks SET delivery_status = ${taskStatus}::"DeliveryStatus",
        updated_at = clock_timestamp() WHERE id = ${row.task_id}::uuid`;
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
        { id: string; task_id: string; attempt_count: number }[]
      >`SELECT id, task_id, attempt_count FROM outbox
        WHERE status = 'PENDING'
          OR (status = 'RETRY_WAIT' AND next_attempt_at <= clock_timestamp())
        ORDER BY created_at, id FOR UPDATE SKIP LOCKED LIMIT 1`;
      const row = rows[0];
      if (!row) return null;
      const leaseToken = randomUUID();
      const attemptId = randomUUID();
      const attemptNumber = row.attempt_count + 1;
      await tx.$executeRaw`UPDATE outbox SET status = 'SENDING',
        attempt_count = ${attemptNumber}, lease_token = ${leaseToken}::uuid,
        lease_until = clock_timestamp() + ${leaseMs} * interval '1 millisecond',
        next_attempt_at = NULL, updated_at = clock_timestamp() WHERE id = ${row.id}::uuid`;
      const task = await tx.task.findUniqueOrThrow({
        where: { id: row.task_id },
      });
      await tx.$executeRaw`UPDATE tasks SET delivery_status = 'SENDING',
        updated_at = clock_timestamp() WHERE id = ${row.task_id}::uuid`;
      await tx.deliveryAttempt.create({
        data: { id: attemptId, outboxId: row.id, attemptNumber },
      });
      return {
        outboxId: row.id,
        attemptId,
        leaseToken,
        attemptNumber,
        operationId: task.operationId,
        title: task.title,
        description: task.description,
      };
    });
  }
}
