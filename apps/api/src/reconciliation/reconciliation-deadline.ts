import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  isPostgresStatementTimeout,
  mainDbConnectionTimeoutMs,
  mainDbQueryTimeoutMs,
  type MainDatabase,
} from '@system-integration/main-db';

export const reconciliationBudgetMs = 3500;
const finishReserveMs = 100;
const httpDeadline = Symbol('reconciliation HTTP deadline');

type ReconciliationRequest = IncomingMessage & { [httpDeadline]?: number };

export function markReconciliationDeadline(
  request: ReconciliationRequest,
  _response: ServerResponse,
  next: () => void,
) {
  request[httpDeadline] = Date.now() + reconciliationBudgetMs;
  next();
}

export function reconciliationHttpDeadline(request: ReconciliationRequest) {
  return request[httpDeadline] ?? Date.now() + reconciliationBudgetMs;
}

type PrismaTransaction = Parameters<
  Parameters<MainDatabase['$transaction']>[0]
>[0];

export class ReconciliationBudgetError extends Error {}

export function remainingTime(deadlineAt: number) {
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) throw new ReconciliationBudgetError();
  return remaining;
}

export class ReconciliationTx {
  constructor(
    private readonly tx: PrismaTransaction,
    private readonly deadlineAt: number,
  ) {}

  async prepareStatement() {
    // Leave time for the driver to finish the transaction after PostgreSQL cancels a statement.
    const statementMs = Math.min(
      remainingTime(this.deadlineAt - finishReserveMs),
      mainDbQueryTimeoutMs - finishReserveMs,
    );
    const lockMs = Math.max(1, statementMs - 20);
    await this.tx.$queryRaw`SELECT
      set_config('statement_timeout', ${String(statementMs)}, true),
      set_config('lock_timeout', ${String(lockMs)}, true)`;
    remainingTime(this.deadlineAt - finishReserveMs);
  }

  async run<T>(operation: (tx: PrismaTransaction) => Promise<T>): Promise<T> {
    await this.prepareStatement();
    return operation(this.tx);
  }

  $queryRaw<T>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T> {
    return this.run((tx) => tx.$queryRaw<T>(strings, ...values));
  }

  $executeRaw(strings: TemplateStringsArray, ...values: unknown[]) {
    return this.run((tx) => tx.$executeRaw(strings, ...values));
  }
}

export async function reconciliationTransaction<T>(
  database: MainDatabase,
  deadlineAt: number,
  action: (tx: ReconciliationTx) => Promise<T>,
): Promise<T> {
  const timeout = remainingTime(deadlineAt - finishReserveMs);
  try {
    return await database.$transaction(
      async (databaseTx) => {
        const tx = new ReconciliationTx(databaseTx, deadlineAt);
        const result = await action(tx);
        // COMMIT also runs with the remaining PostgreSQL budget on this connection.
        await tx.prepareStatement();
        return result;
      },
      { maxWait: Math.min(timeout, mainDbConnectionTimeoutMs), timeout },
    );
  } catch (error) {
    if (
      isPostgresStatementTimeout(error) ||
      Date.now() >= deadlineAt - finishReserveMs
    ) {
      throw new ReconciliationBudgetError();
    }
    throw error;
  }
}
