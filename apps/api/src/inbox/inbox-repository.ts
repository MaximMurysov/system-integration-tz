import { randomUUID } from 'node:crypto';
import type { MainDatabase } from '@system-integration/main-db';
import type { ExternalEvent } from '@system-integration/contracts';
import { canonicalEventHash, normalizeExternalEvent } from './inbox-signature';

export type ConflictReason =
  'EVENT_ID_CONFLICT' | 'VERSION_CONFLICT' | 'UNKNOWN_OPERATION';

export type IngestResult =
  | { kind: 'applied' }
  | { kind: 'duplicate' }
  | { kind: 'stale' }
  | {
      kind: 'conflict';
      reason: 'EVENT_ID_CONFLICT' | 'VERSION_CONFLICT';
      taskId: string;
      payloadHash: string;
    }
  | { kind: 'unknown_operation'; payloadHash: string };

export class InboxRepository {
  constructor(private readonly database: MainDatabase) {}

  async ingest(rawEvent: ExternalEvent): Promise<IngestResult> {
    const event = normalizeExternalEvent(rawEvent);
    const payloadHash = canonicalEventHash(event);

    const existing = await this.database.inboxEvent.findUnique({
      where: { eventId: event.eventId },
      select: { taskId: true, payloadHash: true },
    });
    if (existing) {
      return existing.payloadHash === payloadHash
        ? { kind: 'duplicate' }
        : {
            kind: 'conflict',
            reason: 'EVENT_ID_CONFLICT',
            taskId: existing.taskId,
            payloadHash,
          };
    }

    return this.database.$transaction(
      async (tx) => {
        const tasks = await tx.$queryRaw<
          { id: string; last_event_version: number }[]
        >`SELECT id, last_event_version FROM tasks WHERE operation_id = ${event.operationId}::uuid FOR UPDATE`;
        const task = tasks[0];
        if (!task) {
          return { kind: 'unknown_operation' as const, payloadHash };
        }

        const outcome =
          event.version > task.last_event_version ? 'APPLIED' : 'STALE';
        const occurredAt = new Date(event.occurredAt);
        const inserted = await tx.$queryRaw<{ event_id: string }[]>`
          INSERT INTO inbox_events (
            event_id, task_id, operation_id, version, status,
            payload_hash, payload, outcome, occurred_at, received_at
          ) VALUES (
            ${event.eventId}::uuid,
            ${task.id}::uuid,
            ${event.operationId}::uuid,
            ${event.version},
            ${event.status}::"ExternalEventStatus",
            ${payloadHash},
            ${JSON.stringify(event)}::jsonb,
            ${outcome}::"InboxOutcome",
            ${occurredAt},
            clock_timestamp()
          )
          ON CONFLICT DO NOTHING
          RETURNING event_id`;

        if (inserted.length === 0) {
          const byId = await tx.inboxEvent.findUnique({
            where: { eventId: event.eventId },
            select: { taskId: true, payloadHash: true },
          });
          if (byId) {
            return byId.payloadHash === payloadHash
              ? { kind: 'duplicate' as const }
              : {
                  kind: 'conflict' as const,
                  reason: 'EVENT_ID_CONFLICT' as const,
                  taskId: byId.taskId,
                  payloadHash,
                };
          }
          return {
            kind: 'conflict' as const,
            reason: 'VERSION_CONFLICT' as const,
            taskId: task.id,
            payloadHash,
          };
        }

        if (outcome === 'STALE') {
          return { kind: 'stale' as const };
        }

        if (event.status === 'ACCEPTED') {
          const updated = await tx.$executeRaw`
            UPDATE tasks
            SET last_event_version = 1, updated_at = clock_timestamp()
            WHERE id = ${task.id}::uuid AND last_event_version = 0`;
          if (updated !== 1) throw new Error('Task version invariant failed');
          await tx.taskHistory.create({
            data: {
              taskId: task.id,
              eventType: 'EXTERNAL_ACCEPTED',
              externalEventId: event.eventId,
              eventVersion: 1,
              occurredAt,
            },
          });
        } else if (event.status === 'SUCCEEDED') {
          const updated = await tx.$executeRaw`
            UPDATE tasks
            SET execution_status = 'SUCCEEDED'::"ExecutionStatus",
                last_event_version = 2,
                external_execution_id = ${event.result.executionId}::uuid,
                external_error_code = NULL,
                confirmed_at = clock_timestamp(),
                updated_at = clock_timestamp()
            WHERE id = ${task.id}::uuid AND last_event_version < 2`;
          if (updated !== 1) throw new Error('Task version invariant failed');
          await tx.taskHistory.create({
            data: {
              taskId: task.id,
              eventType: 'EXECUTION_SUCCEEDED',
              externalEventId: event.eventId,
              eventVersion: 2,
              executionId: event.result.executionId,
              occurredAt,
            },
          });
        } else {
          const updated = await tx.$executeRaw`
            UPDATE tasks
            SET execution_status = 'REJECTED'::"ExecutionStatus",
                last_event_version = 2,
                external_execution_id = NULL,
                external_error_code = ${event.result.code},
                confirmed_at = clock_timestamp(),
                updated_at = clock_timestamp()
            WHERE id = ${task.id}::uuid AND last_event_version < 2`;
          if (updated !== 1) throw new Error('Task version invariant failed');
          await tx.taskHistory.create({
            data: {
              taskId: task.id,
              eventType: 'EXECUTION_REJECTED',
              externalEventId: event.eventId,
              eventVersion: 2,
              errorCode: event.result.code,
              occurredAt,
            },
          });
        }

        return { kind: 'applied' as const };
      },
      { isolationLevel: 'ReadCommitted' },
    );
  }

  async recordProtocolError(entry: {
    taskId: string | null;
    eventId: string;
    operationId: string;
    version: number;
    reasonCode: ConflictReason;
    payloadHash: string;
  }) {
    await this.database.inboxProtocolError.create({
      data: {
        id: randomUUID(),
        taskId: entry.taskId,
        eventId: entry.eventId.toLowerCase(),
        operationId: entry.operationId.toLowerCase(),
        version: entry.version,
        reasonCode: entry.reasonCode,
        payloadHash: entry.payloadHash,
      },
    });
  }
}
