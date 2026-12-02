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
          {
            id: string;
            last_event_version: number;
            delivery_status: string;
            incident_status: string;
            incident_reason_code: string | null;
          }[]
        >`SELECT id, last_event_version, delivery_status, incident_status, incident_reason_code
          FROM tasks WHERE operation_id = ${event.operationId}::uuid FOR UPDATE`;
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

        const shouldResolveIncident =
          task.incident_status === 'OPEN' &&
          task.incident_reason_code === 'DELIVERY_FAILED';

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
                incident_status = CASE WHEN ${shouldResolveIncident} THEN 'RESOLVED'::"IncidentStatus" ELSE incident_status END,
                incident_resolved_at = CASE WHEN ${shouldResolveIncident} THEN clock_timestamp() ELSE incident_resolved_at END,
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
                incident_status = CASE WHEN ${shouldResolveIncident} THEN 'RESOLVED'::"IncidentStatus" ELSE incident_status END,
                incident_resolved_at = CASE WHEN ${shouldResolveIncident} THEN clock_timestamp() ELSE incident_resolved_at END,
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

        if (shouldResolveIncident && event.status !== 'ACCEPTED') {
          await tx.$executeRaw`INSERT INTO incident_audit_logs (
              id, task_id, action, actor_id, reason,
              delivery_status_before, delivery_status_after,
              execution_status_snapshot, incident_status_before, incident_status_after, created_at
            ) VALUES (
              ${randomUUID()}::uuid,
              ${task.id}::uuid,
              'INCIDENT_RESOLVED'::"IncidentAuditAction",
              NULL,
              ${event.status},
              ${task.delivery_status}::"DeliveryStatus",
              ${task.delivery_status}::"DeliveryStatus",
              ${event.status}::"ExecutionStatus",
              'OPEN'::"IncidentStatus",
              'RESOLVED'::"IncidentStatus",
              clock_timestamp()
            )`;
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
    if (!entry.taskId) {
      await this.database.inboxProtocolError.create({
        data: {
          id: randomUUID(),
          taskId: null,
          eventId: entry.eventId.toLowerCase(),
          operationId: entry.operationId.toLowerCase(),
          version: entry.version,
          reasonCode: entry.reasonCode,
          payloadHash: entry.payloadHash,
        },
      });
      return;
    }

    const taskId = entry.taskId;
    await this.database.$transaction(
      async (tx) => {
        const tasks = await tx.$queryRaw<
          {
            id: string;
            delivery_status: string;
            execution_status: string;
            incident_status: string;
            incident_reason_code: string | null;
          }[]
        >`SELECT id, delivery_status, execution_status, incident_status, incident_reason_code
          FROM tasks WHERE id = ${taskId}::uuid FOR UPDATE`;

        await tx.inboxProtocolError.create({
          data: {
            id: randomUUID(),
            taskId,
            eventId: entry.eventId.toLowerCase(),
            operationId: entry.operationId.toLowerCase(),
            version: entry.version,
            reasonCode: entry.reasonCode,
            payloadHash: entry.payloadHash,
          },
        });

        const task = tasks[0];
        if (!task) return;

        await tx.$executeRaw`UPDATE tasks
          SET incident_status = 'OPEN'::"IncidentStatus",
              incident_reason_code = 'PROTOCOL_CONFLICT'::"IncidentReasonCode",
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

        if (
          task.incident_status !== 'OPEN' ||
          task.incident_reason_code !== 'PROTOCOL_CONFLICT'
        ) {
          await tx.$executeRaw`INSERT INTO incident_audit_logs (
              id, task_id, action, actor_id, reason,
              delivery_status_before, delivery_status_after,
              execution_status_snapshot, incident_status_before, incident_status_after, created_at
            ) VALUES (
              ${randomUUID()}::uuid,
              ${taskId}::uuid,
              'INCIDENT_OPENED'::"IncidentAuditAction",
              NULL,
              ${entry.reasonCode},
              ${task.delivery_status}::"DeliveryStatus",
              ${task.delivery_status}::"DeliveryStatus",
              ${task.execution_status}::"ExecutionStatus",
              ${task.incident_status}::"IncidentStatus",
              'OPEN'::"IncidentStatus",
              clock_timestamp()
            )`;
        }
      },
      { isolationLevel: 'ReadCommitted' },
    );
  }
}
