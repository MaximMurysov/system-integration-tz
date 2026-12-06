import {
  ConflictException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type { BatchReconciliationInput } from '@system-integration/contracts';
import { isTemporaryDatabaseError } from '@system-integration/main-db';
import { ReconciliationClientError } from './reconciliation-client';
import type { ReconciliationConfig } from './reconciliation-config';
import {
  ReconciliationBudgetError,
  reconciliationBudgetMs,
} from './reconciliation-deadline';
import {
  ReconciliationScanRepository,
  ScanLeaseLostError,
  type ScanCandidate,
  type ScanClaim,
} from './reconciliation-scan-repository';
import { ReconciliationService } from './reconciliation-service';

const idlePollMs = 250;
const maxItemMs = 3100;
const persistenceReserveMs = 350;

export class ReconciliationScanService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(ReconciliationScanService.name);
  private timer?: ReturnType<typeof setTimeout>;
  private active?: Promise<void>;
  private stopped = false;

  constructor(
    private readonly config: ReconciliationConfig,
    private readonly scans: ReconciliationScanRepository,
    private readonly reconciliation: ReconciliationService,
  ) {}

  onModuleInit() {
    if (this.config.enabled) this.schedule(idlePollMs);
  }

  async onModuleDestroy() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.active;
  }

  private schedule(delay: number) {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.active = this.processSegment().then(
        (worked) => this.schedule(worked ? 0 : idlePollMs),
        (error: unknown) => {
          if (
            !(error instanceof ReconciliationBudgetError) &&
            !(error instanceof ScanLeaseLostError)
          ) {
            this.logger.warn(
              'Could not process reconciliation segment. An expired lease can be reclaimed.',
            );
          }
          this.schedule(idlePollMs);
        },
      );
    }, delay);
    this.timer.unref();
  }

  async start(
    actorId: string,
    input: BatchReconciliationInput,
    deadlineAt: number,
  ) {
    if (!this.config.enabled) {
      throw new ServiceUnavailableException({
        code: 'RECONCILIATION_DISABLED',
      });
    }
    const result = await this.request(() =>
      this.scans.start(actorId, input, deadlineAt),
    );
    if (!result)
      throw new ConflictException({ code: 'RECONCILIATION_SCAN_CONFLICT' });
    return result;
  }

  async status(
    actorId: string,
    scanId: string | undefined,
    deadlineAt: number,
  ) {
    const status = await this.request(() =>
      this.scans.status(actorId, scanId, deadlineAt),
    );
    if (scanId && !status) throw new NotFoundException();
    return status;
  }

  private async request<T>(action: () => Promise<T>) {
    try {
      return await action();
    } catch (error) {
      if (
        error instanceof ReconciliationBudgetError ||
        isTemporaryDatabaseError(error)
      ) {
        throw new ServiceUnavailableException();
      }
      throw error;
    }
  }

  private async processSegment() {
    const deadlineAt = Date.now() + reconciliationBudgetMs;
    const claim = await this.scans.claim(deadlineAt);
    if (!claim) return false;

    const candidates = await this.scans.candidates(claim, deadlineAt);
    let processed = 0;
    for (const candidate of candidates) {
      const remaining = deadlineAt - Date.now();
      if (this.stopped || remaining <= persistenceReserveMs) break;
      // Give a slow item a fresh segment if prior items used part of this one.
      if (processed > 0 && remaining < maxItemMs + persistenceReserveMs) break;
      const itemDeadline = Math.min(
        Date.now() + maxItemMs,
        deadlineAt - persistenceReserveMs,
      );
      try {
        await this.processItem(claim, candidate, itemDeadline, deadlineAt);
      } catch (error) {
        if (!(error instanceof ReconciliationBudgetError)) throw error;
        // The item rolled back. A separate fenced transaction records this attempt.
        const disposition = await this.scans.recordBudgetFailure(
          claim,
          candidate,
          deadlineAt,
        );
        if (disposition === 'deferred') return true;
      }
      processed += 1;
    }

    await this.scans.release(
      claim,
      processed === candidates.length && candidates.length < claim.pageSize,
      deadlineAt,
    );
    return true;
  }

  private async processItem(
    claim: ScanClaim,
    candidate: ScanCandidate,
    itemDeadline: number,
    segmentDeadline: number,
  ) {
    try {
      const result = await this.reconciliation.applyFreshSnapshot(
        candidate,
        claim.actorId,
        undefined,
        itemDeadline,
        {
          lock: (tx) => this.scans.lock(tx, claim, candidate),
          record: (tx, record) =>
            this.scans.record(tx, claim, candidate, {
              recordId: record.id,
              outcome: record.outcome,
            }),
        },
      );
      if (result.kind === 'ok') return;
    } catch (error) {
      if (
        error instanceof ScanLeaseLostError ||
        error instanceof ReconciliationBudgetError
      )
        throw error;
      const code =
        error instanceof ReconciliationClientError ? error.code : 'ITEM_FAILED';
      await this.scans.recordFailure(claim, candidate, code, segmentDeadline);
      return;
    }
    await this.scans.recordFailure(
      claim,
      candidate,
      'ITEM_FAILED',
      segmentDeadline,
    );
  }
}
