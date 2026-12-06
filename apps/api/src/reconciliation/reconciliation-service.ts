import {
  BadGatewayException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { isTemporaryDatabaseError } from '@system-integration/main-db';
import type {
  AuthUser,
  BatchReconciliationInput,
  BatchReconciliationItem,
  BatchReconciliationResponse,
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
  ReconciliationBudgetError,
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

  private async applyFreshSnapshot(
    task: ReconciliationTaskRef,
    actorId: string,
    reason?: string,
    deadlineAt = Date.now() + 3500,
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
          }),
        );
        if (result.kind !== 'refresh_snapshot') return result;
        taskRef = result.task;
      }
      throw new ReconciliationClientError('EXTERNAL_UNAVAILABLE');
    } catch (error) {
      if (error instanceof ReconciliationBudgetError) {
        throw new ReconciliationClientError('EXTERNAL_UNAVAILABLE');
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async reconcileTask(
    actor: AuthUser,
    taskId: string,
    input: ReconcileTaskInput,
  ): Promise<ReconcileTaskResponse> {
    this.ensureEnabled();
    const deadlineAt = Date.now() + 3500;
    const taskRef = await this.runDb(() => this.repository.findTaskRef(taskId));
    if (!taskRef) throw new NotFoundException();

    try {
      const result = await this.applyFreshSnapshot(
        taskRef,
        actor.id,
        input.reason,
        deadlineAt,
      );
      if (result.kind === 'not_found') throw new NotFoundException();
      return { record: result.record, detail: result.detail };
    } catch (error) {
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

  async runBatch(
    actor: AuthUser,
    input: BatchReconciliationInput,
  ): Promise<BatchReconciliationResponse> {
    this.ensureEnabled();
    const deadlineAt = Date.now() + 3500;
    const candidates = await this.runDb(() =>
      this.repository.listUnconfirmedCandidates(input.limit ?? 20),
    );

    const items: BatchReconciliationItem[] = [];
    let restoredCount = 0;
    let syncedCount = 0;
    let unchangedCount = 0;
    let conflictCount = 0;
    let failedCount = 0;
    let skippedCount = 0;

    for (const candidate of candidates) {
      if (Date.now() >= deadlineAt) {
        skippedCount += 1;
        items.push({
          taskId: candidate.id,
          operationId: candidate.operationId,
          status: 'skipped',
        });
        continue;
      }
      let applied;
      try {
        applied = await this.applyFreshSnapshot(
          candidate,
          actor.id,
          undefined,
          deadlineAt,
        );
      } catch (error) {
        if (error instanceof ReconciliationClientError) {
          failedCount += 1;
          items.push({
            taskId: candidate.id,
            operationId: candidate.operationId,
            status: 'error',
            errorCode: error.code,
          });
          continue;
        }
        throw error;
      }

      if (applied.kind === 'not_found') continue;
      const { record } = applied;
      if (record.outcome === 'RESTORED_TERMINAL') restoredCount += 1;
      else if (
        record.outcome === 'SYNCED_ACCEPTED' ||
        record.outcome === 'SYNCED_DELIVERY'
      ) {
        syncedCount += 1;
      } else if (record.outcome === 'NO_CHANGE') unchangedCount += 1;
      else conflictCount += 1;

      items.push({
        taskId: record.taskId,
        operationId: record.operationId,
        status: 'ok',
        record,
      });
    }

    return {
      checkedCount: items.length - skippedCount,
      restoredCount,
      syncedCount,
      unchangedCount,
      conflictCount,
      failedCount,
      skippedCount,
      items,
    };
  }
}
