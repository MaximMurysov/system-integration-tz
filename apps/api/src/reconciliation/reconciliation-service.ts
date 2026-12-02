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
import { ReconciliationRepository } from './reconciliation-repository';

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

  async reconcileTask(
    actor: AuthUser,
    taskId: string,
    input: ReconcileTaskInput,
  ): Promise<ReconcileTaskResponse> {
    this.ensureEnabled();
    const taskRef = await this.runDb(() => this.repository.findTaskRef(taskId));
    if (!taskRef) throw new NotFoundException();

    let external;
    try {
      external = await this.client.fetchOperationState(taskRef.operationId);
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

    const result = await this.runDb(() =>
      this.repository.applyExternalState({
        taskId: taskRef.id,
        actorId: actor.id,
        reason: input.reason,
        external,
      }),
    );
    if (result.kind === 'not_found') throw new NotFoundException();
    return { record: result.record, detail: result.detail };
  }

  async runBatch(
    actor: AuthUser,
    input: BatchReconciliationInput,
  ): Promise<BatchReconciliationResponse> {
    this.ensureEnabled();
    const candidates = await this.runDb(() =>
      this.repository.listUnconfirmedCandidates(input.limit ?? 20),
    );

    const items: BatchReconciliationItem[] = [];
    let restoredCount = 0;
    let syncedCount = 0;
    let unchangedCount = 0;
    let conflictCount = 0;
    let failedCount = 0;

    for (const candidate of candidates) {
      let external;
      try {
        external = await this.client.fetchOperationState(candidate.operationId);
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

      const applied = await this.runDb(() =>
        this.repository.applyExternalState({
          taskId: candidate.id,
          actorId: actor.id,
          external,
        }),
      );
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
      checkedCount: items.length,
      restoredCount,
      syncedCount,
      unchangedCount,
      conflictCount,
      failedCount,
      items,
    };
  }
}
