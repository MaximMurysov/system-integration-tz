import { createHash, randomUUID } from 'node:crypto';
import type { MainDatabase } from '@system-integration/main-db';
import type {
  CreateTaskInput,
  TaskListQuery,
} from '@system-integration/contracts';

const publicFields = {
  id: true,
  operationId: true,
  ownerId: true,
  title: true,
  description: true,
  executionStatus: true,
  deliveryStatus: true,
  incidentStatus: true,
  createdAt: true,
  updatedAt: true,
} as const;

export class TasksRepository {
  constructor(private readonly database: MainDatabase) {}

  create(ownerId: string, key: string, input: CreateTaskInput) {
    const hash = createHash('sha256')
      .update(
        JSON.stringify({ title: input.title, description: input.description }),
      )
      .digest('hex');
    return this.database.$transaction(
      async (tx) => {
        const id = randomUUID();
        const operationId = randomUUID();
        const inserted = await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO tasks (id, operation_id, owner_id, idempotency_key, payload_hash, title, description, updated_at)
        VALUES (${id}::uuid, ${operationId}::uuid, ${ownerId}::uuid, ${key}::uuid, ${hash}, ${input.title}, ${input.description}, now())
        ON CONFLICT (owner_id, idempotency_key) DO NOTHING RETURNING id`;
        // A separate READ COMMITTED statement sees a concurrent winner after INSERT waited for its commit.
        const stored = await tx.task.findUniqueOrThrow({
          where: { ownerId_idempotencyKey: { ownerId, idempotencyKey: key } },
        });
        if (stored.payloadHash !== hash) return { conflict: true as const };
        const created = inserted.length === 1;
        if (created) {
          await tx.taskHistory.create({
            data: {
              taskId: stored.id,
              authorId: ownerId,
              eventType: 'TASK_CREATED',
            },
          });
          await tx.outbox.create({ data: { taskId: stored.id } });
        }
        const task = await tx.task.findUniqueOrThrow({
          where: { id: stored.id },
          select: publicFields,
        });
        return { conflict: false as const, task, created };
      },
      { isolationLevel: 'ReadCommitted' },
    );
  }

  list(scope: { ownerId?: string }, query: TaskListQuery) {
    const where = {
      ...scope,
      ...(query.ownerId ? { ownerId: query.ownerId } : {}),
      ...(query.search
        ? {
            title: {
              contains: query.search.replace(/[\\%_]/g, '\\$&'),
              mode: 'insensitive' as const,
            },
          }
        : {}),
      executionStatus: query.executionStatus,
      deliveryStatus: query.deliveryStatus,
      incidentStatus: query.incidentStatus,
    };
    return this.database.$transaction(
      async (tx) => ({
        items: await tx.task.findMany({
          where,
          select: publicFields,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip: (query.page - 1) * query.pageSize,
          take: query.pageSize,
        }),
        total: await tx.task.count({ where }),
        page: query.page,
        pageSize: query.pageSize,
      }),
      { isolationLevel: 'RepeatableRead' },
    );
  }

  detail(id: string, scope: { ownerId?: string }) {
    return this.database.task.findFirst({
      where: { id, ...scope },
      select: publicFields,
    });
  }

  history(id: string, scope: { ownerId?: string }) {
    return this.database.task.findFirst({
      where: { id, ...scope },
      select: {
        history: {
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: {
            id: true,
            taskId: true,
            eventType: true,
            authorId: true,
            externalEventId: true,
            eventVersion: true,
            occurredAt: true,
            executionId: true,
            errorCode: true,
            createdAt: true,
          },
        },
      },
    });
  }

  attempts(id: string, scope: { ownerId?: string }) {
    return this.database.task.findFirst({
      where: { id, ...scope },
      select: {
        outbox: {
          select: {
            attempts: {
              orderBy: { attemptNumber: 'asc' },
              select: {
                id: true,
                attemptNumber: true,
                trigger: true,
                status: true,
                startedAt: true,
                finishedAt: true,
                httpStatus: true,
                errorCode: true,
              },
            },
          },
        },
      },
    });
  }
}
