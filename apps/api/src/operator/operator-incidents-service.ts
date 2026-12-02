import {
  ConflictException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { isTemporaryDatabaseError } from '@system-integration/main-db';
import type {
  AuthUser,
  CloseIncidentInput,
  IncidentListQuery,
  ManualRetryInput,
} from '@system-integration/contracts';
import { OperatorIncidentsRepository } from './operator-incidents-repository';

@Injectable()
export class OperatorIncidentsService {
  constructor(private readonly repository: OperatorIncidentsRepository) {}

  private async storage<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (isTemporaryDatabaseError(error)) {
        throw new ServiceUnavailableException();
      }
      throw error;
    }
  }

  list(query: IncidentListQuery) {
    return this.storage(() => this.repository.list(query));
  }

  async detail(taskId: string) {
    const incident = await this.storage(() => this.repository.detail(taskId));
    if (!incident) throw new NotFoundException();
    return incident;
  }

  async retry(user: AuthUser, taskId: string, input: ManualRetryInput) {
    const result = await this.storage(() =>
      this.repository.manualRetry(taskId, user.id, input.reason),
    );
    if (result.kind === 'not_found') throw new NotFoundException();
    if (result.kind === 'conflict') {
      throw new ConflictException({ code: result.code });
    }
    return result.detail;
  }

  async close(user: AuthUser, taskId: string, input: CloseIncidentInput) {
    const result = await this.storage(() =>
      this.repository.closeIncident(taskId, user.id, input.reason),
    );
    if (result.kind === 'not_found') throw new NotFoundException();
    if (result.kind === 'conflict') {
      throw new ConflictException({ code: result.code });
    }
    return result.detail;
  }
}
