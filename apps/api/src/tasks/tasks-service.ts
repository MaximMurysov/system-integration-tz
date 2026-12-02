import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { isTemporaryDatabaseError } from '@system-integration/main-db';
import type {
  AuthUser,
  CreateTaskInput,
  TaskListQuery,
} from '@system-integration/contracts';
import { OwnershipPolicy } from '../auth/ownership-policy';
import { TasksRepository } from './tasks-repository';

@Injectable()
export class TasksService {
  constructor(
    private readonly repository: TasksRepository,
    private readonly ownership: OwnershipPolicy,
  ) {}
  private async storage<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (isTemporaryDatabaseError(error))
        throw new ServiceUnavailableException();
      throw error;
    }
  }
  async create(user: AuthUser, key: string, input: CreateTaskInput) {
    const result = await this.storage(() =>
      this.repository.create(user.id, key, input),
    );
    if (result.conflict) throw new ConflictException();
    return result;
  }
  list(user: AuthUser, query: TaskListQuery) {
    if (query.ownerId && user.role !== 'OPERATOR')
      throw new ForbiddenException();
    return this.storage(() =>
      this.repository.list(this.ownership.scope(user), query),
    );
  }
  async detail(user: AuthUser, id: string) {
    const task = await this.storage(() =>
      this.repository.detail(id, this.ownership.scope(user)),
    );
    if (!task) throw new NotFoundException();
    return task;
  }
  async history(user: AuthUser, id: string) {
    const task = await this.storage(() =>
      this.repository.history(id, this.ownership.scope(user)),
    );
    if (!task) throw new NotFoundException();
    return task.history.map((entry) => {
      if (entry.eventType === 'TASK_CREATED') {
        return {
          id: entry.id,
          taskId: entry.taskId,
          eventType: 'TASK_CREATED' as const,
          authorId: entry.authorId!,
          createdAt: entry.createdAt,
        };
      }
      if (entry.eventType === 'EXTERNAL_ACCEPTED') {
        return {
          id: entry.id,
          taskId: entry.taskId,
          eventType: 'EXTERNAL_ACCEPTED' as const,
          externalEventId: entry.externalEventId!,
          version: 1 as const,
          occurredAt: entry.occurredAt!,
          createdAt: entry.createdAt,
        };
      }
      if (entry.eventType === 'EXECUTION_SUCCEEDED') {
        return {
          id: entry.id,
          taskId: entry.taskId,
          eventType: 'EXECUTION_SUCCEEDED' as const,
          externalEventId: entry.externalEventId!,
          version: 2 as const,
          executionId: entry.executionId!,
          occurredAt: entry.occurredAt!,
          createdAt: entry.createdAt,
        };
      }
      return {
        id: entry.id,
        taskId: entry.taskId,
        eventType: 'EXECUTION_REJECTED' as const,
        externalEventId: entry.externalEventId!,
        version: 2 as const,
        errorCode: entry.errorCode!,
        occurredAt: entry.occurredAt!,
        createdAt: entry.createdAt,
      };
    });
  }
  async attempts(user: AuthUser, id: string) {
    const task = await this.storage(() =>
      this.repository.attempts(id, this.ownership.scope(user)),
    );
    if (!task) throw new NotFoundException();
    return task.outbox?.attempts ?? [];
  }
}
