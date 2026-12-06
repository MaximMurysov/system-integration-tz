import { retryDelay } from '@system-integration/service-runtime';
import { randomUUID } from 'node:crypto';
import type { MainDatabase } from '@system-integration/main-db';
import {
  batchReconciliationResponseSchema,
  type BatchReconciliationInput,
  type ReconciliationOutcome,
} from '@system-integration/contracts';
import {
  reconciliationTransaction,
  type ReconciliationTx,
} from './reconciliation-deadline';
import type { ReconciliationTaskRef } from './reconciliation-repository';

export type ScanClaim = {
  id: string;
  actorId: string;
  leaseToken: string;
  pageSize: number;
  throughAt: Date | null;
  throughId: string | null;
  cursorAt: Date | null;
  cursorId: string | null;
};

export type ScanCandidate = ReconciliationTaskRef & { createdAt: Date };

type ScanResult =
  | { recordId: string; outcome: ReconciliationOutcome }
  | {
      errorCode:
        | 'EXTERNAL_UNAVAILABLE'
        | 'EXTERNAL_BAD_RESPONSE'
        | 'ITEM_FAILED'
        | 'DB_TIMEOUT';
    };

export const scanReadBudgetMs = 1500;
const maxBudgetAttempts = 5;

export class ScanLeaseLostError extends Error {}

export class ReconciliationScanRepository {
  constructor(private readonly database: MainDatabase) {}

  async start(
    actorId: string,
    input: BatchReconciliationInput,
    deadlineAt = Infinity,
  ) {
    const pageSize = input.limit ?? 20;
    return reconciliationTransaction(
      this.database,
      Math.min(deadlineAt, Date.now() + scanReadBudgetMs),
      async (tx) => {
        // The upper key is fixed at creation; newly queued tasks belong to a later scan.
        await tx.$executeRaw`
        INSERT INTO reconciliation_scans (id, actor_id, page_size, through_at, through_id)
        SELECT ${input.scanId}::uuid, ${actorId}::uuid, ${pageSize}, horizon.created_at, horizon.id
        FROM (SELECT 1) AS seed
        LEFT JOIN LATERAL (
          SELECT created_at, id FROM tasks
          WHERE execution_status = 'NOT_CONFIRMED'::"ExecutionStatus"
          ORDER BY created_at DESC, id DESC LIMIT 1
        ) AS horizon ON TRUE
        ON CONFLICT DO NOTHING`;
        const scan = await tx.run((db) =>
          db.reconciliationScan.findFirst({
            where: { id: input.scanId, actorId, pageSize },
            select: { id: true },
          }),
        );
        return scan ? this.readStatus(tx, actorId, scan.id) : null;
      },
    );
  }

  status(actorId: string, scanId?: string, deadlineAt = Infinity) {
    return reconciliationTransaction(
      this.database,
      Math.min(deadlineAt, Date.now() + scanReadBudgetMs),
      (tx) => this.readStatus(tx, actorId, scanId),
    );
  }

  private async readStatus(
    tx: ReconciliationTx,
    actorId: string,
    scanId?: string,
  ) {
    const [scan] = await tx.$queryRaw<
      {
        id: string;
        completedAt: Date | null;
        startedAt: Date | null;
        checkedCount: number;
        restoredCount: number;
        syncedCount: number;
        unchangedCount: number;
        conflictCount: number;
        failedCount: number;
        errors: unknown;
      }[]
    >`
      SELECT /* reconciliation scan status */ scan.id,
             completed_at AS "completedAt", started_at AS "startedAt",
             checked_count AS "checkedCount", restored_count AS "restoredCount",
             synced_count AS "syncedCount", unchanged_count AS "unchangedCount",
             conflict_count AS "conflictCount", failed_count AS "failedCount",
             COALESCE(errors.items, '[]'::jsonb) AS errors
      FROM (
        SELECT * FROM reconciliation_scans
        WHERE actor_id = ${actorId}::uuid
          AND (${scanId ?? null}::uuid IS NULL OR id = ${scanId ?? null}::uuid)
        ORDER BY completed_at DESC NULLS FIRST, created_at DESC, id DESC
        LIMIT 1
      ) AS scan
      LEFT JOIN LATERAL (
        SELECT jsonb_agg(
          jsonb_strip_nulls(jsonb_build_object(
            'taskId', task_id, 'errorCode', error_code,
            'attempts', CASE WHEN error_code = 'DB_TIMEOUT' THEN (
              SELECT jsonb_agg(attempted_at ORDER BY attempt)
              FROM reconciliation_scan_attempts
              WHERE scan_id = scan.id AND reconciliation_scan_attempts.task_id = recent_errors.task_id
            ) ELSE NULL END
          )) ORDER BY task_id
        ) AS items
        FROM (
          SELECT task_id, error_code FROM "reconciliation_scan_items"
          WHERE scan_id = scan.id AND error_code IS NOT NULL
          ORDER BY task_id LIMIT 20
        ) AS recent_errors
      ) AS errors ON TRUE`;
    if (!scan) return null;
    return batchReconciliationResponseSchema.parse({
      id: scan.id,
      state: scan.completedAt
        ? 'COMPLETED'
        : scan.startedAt
          ? 'RUNNING'
          : 'QUEUED',
      checkedCount: scan.checkedCount,
      restoredCount: scan.restoredCount,
      syncedCount: scan.syncedCount,
      unchangedCount: scan.unchangedCount,
      conflictCount: scan.conflictCount,
      failedCount: scan.failedCount,
      errors: scan.errors,
    });
  }

  async claim(deadlineAt: number) {
    const leaseToken = randomUUID();
    return reconciliationTransaction(this.database, deadlineAt, async (tx) => {
      const [scan] = await tx.$queryRaw<ScanClaim[]>`
        WITH next_scan AS (
          SELECT id FROM reconciliation_scans
          WHERE completed_at IS NULL
            AND COALESCE(lease_until, available_at) <= statement_timestamp()
          ORDER BY COALESCE(lease_until, available_at), created_at, id
          LIMIT 1 FOR UPDATE SKIP LOCKED
        )
        UPDATE reconciliation_scans AS scan
        SET lease_token = ${leaseToken}::uuid,
            lease_until = clock_timestamp() + INTERVAL '5 seconds',
            started_at = COALESCE(started_at, clock_timestamp())
        FROM next_scan
        WHERE scan.id = next_scan.id
        RETURNING scan.id, actor_id AS "actorId", lease_token AS "leaseToken",
                  page_size AS "pageSize", through_at AS "throughAt", through_id AS "throughId",
                  cursor_at AS "cursorAt", cursor_id AS "cursorId"`;
      return scan ?? null;
    });
  }

  candidates(claim: ScanClaim, deadlineAt: number) {
    const { cursorAt, cursorId, throughAt, throughId, pageSize } = claim;
    if (!throughAt || !throughId) return Promise.resolve([]);
    return reconciliationTransaction(
      this.database,
      deadlineAt,
      (tx) =>
        tx.$queryRaw<ScanCandidate[]>`
        SELECT id, created_at AS "createdAt", operation_id AS "operationId",
               last_event_version AS "lastEventVersion", delivery_status AS "deliveryStatus",
               execution_status AS "executionStatus"
        FROM tasks
        WHERE execution_status = 'NOT_CONFIRMED'::"ExecutionStatus"
          AND (${cursorAt}::timestamptz IS NULL OR (created_at, id) > (${cursorAt}::timestamptz, ${cursorId}::uuid))
          AND (created_at, id) <= (${throughAt}::timestamptz, ${throughId}::uuid)
        ORDER BY created_at ASC, id ASC
        LIMIT ${pageSize}`,
    );
  }

  async lock(tx: ReconciliationTx, claim: ScanClaim, candidate: ScanCandidate) {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM reconciliation_scans
      WHERE id = ${claim.id}::uuid AND lease_token = ${claim.leaseToken}::uuid
        AND lease_until > clock_timestamp()
        AND (cursor_at IS NULL OR (cursor_at, cursor_id) < (${candidate.createdAt}, ${candidate.id}::uuid))
      FOR UPDATE`;
    if (rows.length === 0) throw new ScanLeaseLostError();
  }

  async record(
    tx: ReconciliationTx,
    claim: ScanClaim,
    candidate: ScanCandidate,
    result: ScanResult,
  ) {
    const outcome = 'outcome' in result ? result.outcome : null;
    await tx.run((db) =>
      db.reconciliationScanItem.create({
        data: {
          scanId: claim.id,
          taskId: candidate.id,
          ...('recordId' in result
            ? { recordId: result.recordId }
            : { errorCode: result.errorCode }),
        },
      }),
    );
    await tx.run((db) =>
      db.reconciliationScan.update({
        where: { id: claim.id },
        data: {
          cursorAt: candidate.createdAt,
          cursorId: candidate.id,
          checkedCount: { increment: 1 },
          restoredCount: { increment: Number(outcome === 'RESTORED_TERMINAL') },
          syncedCount: {
            increment: Number(
              outcome === 'SYNCED_ACCEPTED' || outcome === 'SYNCED_DELIVERY',
            ),
          },
          unchangedCount: { increment: Number(outcome === 'NO_CHANGE') },
          conflictCount: { increment: Number(outcome === 'CONFLICT') },
          failedCount: { increment: Number(outcome === null) },
        },
      }),
    );
  }

  recordFailure(
    claim: ScanClaim,
    candidate: ScanCandidate,
    errorCode: Extract<ScanResult, { errorCode: string }>['errorCode'],
    deadlineAt: number,
  ) {
    return reconciliationTransaction(this.database, deadlineAt, async (tx) => {
      await this.lock(tx, claim, candidate);
      await this.record(tx, claim, candidate, { errorCode });
    });
  }

  recordBudgetFailure(
    claim: ScanClaim,
    candidate: ScanCandidate,
    deadlineAt: number,
  ) {
    return reconciliationTransaction(this.database, deadlineAt, async (tx) => {
      await this.lock(tx, claim, candidate);
      const [entry] = await tx.$queryRaw<{ attempt: number }[]>`
        INSERT INTO reconciliation_scan_attempts (scan_id, task_id, attempt)
        SELECT ${claim.id}::uuid, ${candidate.id}::uuid, COALESCE(MAX(attempt), 0) + 1
        FROM reconciliation_scan_attempts
        WHERE scan_id = ${claim.id}::uuid AND task_id = ${candidate.id}::uuid
        RETURNING attempt`;
      if (!entry) throw new Error('Reconciliation retry was not recorded');
      if (entry.attempt >= maxBudgetAttempts) {
        await this.record(tx, claim, candidate, { errorCode: 'DB_TIMEOUT' });
        return 'terminal' as const;
      }
      await tx.$executeRaw`
        UPDATE reconciliation_scans
        SET lease_token = NULL, lease_until = NULL,
            available_at = clock_timestamp() + ${retryDelay(entry.attempt)} * INTERVAL '1 millisecond'
        WHERE id = ${claim.id}::uuid`;
      return 'deferred' as const;
    });
  }

  release(claim: ScanClaim, completed: boolean, deadlineAt: number) {
    return reconciliationTransaction(
      this.database,
      deadlineAt,
      (tx) =>
        tx.$executeRaw`
        UPDATE reconciliation_scans
        SET lease_token = NULL, lease_until = NULL,
            available_at = clock_timestamp(),
            completed_at = CASE WHEN ${completed} THEN clock_timestamp() ELSE NULL END
        WHERE id = ${claim.id}::uuid AND lease_token = ${claim.leaseToken}::uuid`,
    );
  }
}
