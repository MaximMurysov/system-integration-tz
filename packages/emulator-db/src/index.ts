import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/client';

export function createDatabase(connectionString: string) {
  const adapter = new PrismaPg(
    {
      connectionString,
      connectionTimeoutMillis: 1500,
      query_timeout: 2000,
      max: 4,
    },
    {
      onPoolError: () =>
        console.error(
          JSON.stringify({
            event: 'database_pool_error',
            database: 'emulator',
          }),
        ),
    },
  );
  return new PrismaClient({ adapter });
}
