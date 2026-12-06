import {
  ReconciliationBudgetError,
  reconciliationBudgetMs,
} from './reconciliation-deadline';
import {
  BadGatewayException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { isTemporaryDatabaseError } from '@system-integration/main-db';
import type {
  AuthUser,
  ReconcileTaskInput,
  ReconcileTaskResponse,
  ReconciliationRecord,
} from '@system-integration/contracts';
import {
  ReconciliationClient,
  ReconciliationClientError,
} from './reconciliation-client';
import type { ReconciliationConfig } from './reconciliation-config';
import {
  ReconciliationRepository,
  type ReconciliationCheckpoint,
  type ReconciliationTaskRef,
} from './reconciliation-repository';

@Injectable()
export class ReconciliationService {
  constructor(
    private readonly config: ReconciliationConfig,
    private readonly repository: ReconciliationRepository,
    private readonly client: ReconciliationClient,
  ) {}

  private ensureEnabled() {
    if (!this.config.enabled) {
      throw new ServiceUnavailableException({
        code: 'RECONCILIATION_DISABLED',
      });
    }
  }

  private async runDb<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (isTemporaryDatabaseError(error)) {
        throw new ServiceUnavailableException();
      }
      throw error;
    }
  }

  async listTaskReconciliations(
    taskId: string,
  ): Promise<ReconciliationRecord[]> {
    const items = await this.runDb(() => this.repository.listByTask(taskId));
    if (!items) throw new NotFoundException();
    return items;
  }

  async applyFreshSnapshot(
    task: ReconciliationTaskRef,
    actorId: string,
    reason?: string,
    deadlineAt = Date.now() + reconciliationBudgetMs,
    checkpoint?: ReconciliationCheckpoint,
  ) {
    let taskRef = task;
    const budget = new AbortController();
    if (Date.now() >= deadlineAt) {
      throw new ReconciliationClientError('EXTERNAL_UNAVAILABLE');
    }
    const timer = setTimeout(() => budget.abort(), deadlineAt - Date.now());
    try {
      for (let read = 0; read < 2; read += 1) {
        const external = await this.client.fetchOperationState(
          taskRef.operationId,
          budget.signal,
        );
        if (budget.signal.aborted) {
          throw new ReconciliationClientError('EXTERNAL_UNAVAILABLE');
        }
        const result = await this.runDb(() =>
          this.repository.applyExternalState({
            taskRef,
            actorId,
            reason,
            external,
            deadlineAt,
            checkpoint,
          }),
        );
        if (result.kind !== 'refresh_snapshot') return result;
        taskRef = result.task;
      }
      throw new ReconciliationClientError('EXTERNAL_UNAVAILABLE');
    } finally {
      clearTimeout(timer);
    }
  }

  async reconcileTask(
    actor: AuthUser,
    taskId: string,
    input: ReconcileTaskInput,
    deadlineAt = Date.now() + reconciliationBudgetMs,
  ): Promise<ReconcileTaskResponse> {
    this.ensureEnabled();
    try {
      const taskRef = await this.runDb(() =>
        this.repository.findTaskRef(taskId, deadlineAt),
      );
      if (!taskRef) throw new NotFoundException();
      const result = await this.applyFreshSnapshot(
        taskRef,
        actor.id,
        input.reason,
        deadlineAt,
      );
      if (result.kind === 'not_found') throw new NotFoundException();
      return { record: result.record, detail: result.detail };
    } catch (error) {
      if (error instanceof ReconciliationBudgetError) {
        throw new ServiceUnavailableException({ code: 'EXTERNAL_UNAVAILABLE' });
      }
      if (error instanceof ReconciliationClientError) {
        if (error.code === 'EXTERNAL_UNAVAILABLE') {
          throw new ServiceUnavailableException({
            code: 'EXTERNAL_UNAVAILABLE',
          });
        }
        throw new BadGatewayException({ code: 'EXTERNAL_BAD_RESPONSE' });
      }
      throw error;
    }
  }
}
