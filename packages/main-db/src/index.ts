import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient } from './generated/client';
import { resolveDatabasePoolMax } from './pool-config';

export { resolveDatabasePoolMax } from './pool-config';
export { verifyPassword } from './password';
export type MainDatabase = ReturnType<typeof createDatabase>;
export const mainDbConnectionTimeoutMs = 1500;
export const mainDbQueryTimeoutMs = 2000;

const temporaryPrismaCodes = new Set([
  'P1001',
  'P1002',
  'P1008',
  'P1017',
  'P2024',
  'P2034',
  'P2037',
]);
const temporaryPostgresCodes = new Set([
  '08000',
  '08001',
  '08003',
  '08004',
  '08006',
  '08007',
  '40001',
  '40P01',
  '53300',
  '57P01',
  '57P02',
  '57P03',
]);
// pg 8 emits these timeouts and disconnects without a driver error code.
const temporaryPgMessages = new Set([
  'Connection terminated',
  'Connection terminated unexpectedly',
  'Connection terminated due to connection timeout',
  'Query read timeout',
  'timeout exceeded when trying to connect',
]);

export function isTemporaryDatabaseError(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    return (
      temporaryPrismaCodes.has(error.code) ||
      (error.code === 'P2028' &&
        error.message ===
          'Transaction API error: Unable to start a transaction in the given time.') ||
      (error.code === 'P2010' &&
        isTemporaryPostgresAdapterError(error.meta?.driverAdapterError))
    );
  }
  if (error instanceof Prisma.PrismaClientInitializationError) {
    return (
      error.errorCode !== undefined && temporaryPrismaCodes.has(error.errorCode)
    );
  }
  if (!(error instanceof Error)) return false;
  if (error.name === 'DriverAdapterError')
    return isTemporaryPostgresAdapterError(error);
  return error.constructor === Error && temporaryPgMessages.has(error.message);
}

function postgresAdapterCause(error: unknown) {
  if (!(error instanceof Error) || error.name !== 'DriverAdapterError')
    return null;
  // Prisma 7.2 leaves unmapped PostgreSQL errors in the adapter cause.
  const cause: unknown = error.cause;
  if (
    typeof cause !== 'object' ||
    cause === null ||
    !('kind' in cause) ||
    cause.kind !== 'postgres' ||
    !('code' in cause) ||
    typeof cause.code !== 'string'
  ) {
    return null;
  }
  return {
    code: cause.code,
    message: 'message' in cause ? cause.message : null,
  };
}

function isTemporaryPostgresAdapterError(error: unknown): boolean {
  const cause = postgresAdapterCause(error);
  return (
    cause !== null &&
    (temporaryPostgresCodes.has(cause.code) ||
      (cause.code === '57014' &&
        cause.message === 'canceling statement due to statement timeout'))
  );
}

export function isPostgresStatementTimeout(error: unknown): boolean {
  const cause = postgresAdapterCause(
    error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2010'
      ? error.meta?.driverAdapterError
      : error,
  );
  return (
    (cause?.code === '57014' &&
      cause.message === 'canceling statement due to statement timeout') ||
    (cause?.code === '55P03' &&
      cause.message === 'canceling statement due to lock timeout')
  );
}

export function createDatabase(connectionString: string) {
  const adapter = new PrismaPg(
    {
      connectionString,
      connectionTimeoutMillis: mainDbConnectionTimeoutMs,
      query_timeout: mainDbQueryTimeoutMs,
      max: resolveDatabasePoolMax(),
    },
    {
      onPoolError: () =>
        console.error(
          JSON.stringify({ event: 'database_pool_error', database: 'main' }),
        ),
    },
  );
  return new PrismaClient({ adapter });
}
