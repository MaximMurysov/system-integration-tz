import { createDatabase } from './index';
import type { Prisma } from './generated/client';
import { hashPassword } from './password';

const demoAccounts = [
  { login: 'initiator1', role: 'INITIATOR' },
  { login: 'initiator2', role: 'INITIATOR' },
  { login: 'operator1', role: 'OPERATOR' },
] as const;

async function seed(): Promise<void> {
  const url = process.env.MAIN_DATABASE_URL;
  if (!url) throw new Error('Missing MAIN_DATABASE_URL');

  const database = createDatabase(url);
  try {
    await database.serviceMetadata.upsert({
      where: { key: 'foundation' },
      create: { key: 'foundation', value: 'main' },
      update: { value: 'main' },
    });
    if (process.env.AUTH_SEED_DEMO === 'true') {
      const existing = await database.user.findMany({
        where: { login: { in: demoAccounts.map(({ login }) => login) } },
        select: { login: true },
      });
      const existingLogins = new Set(existing.map(({ login }) => login));
      const users: Prisma.UserCreateManyInput[] = [];
      for (const account of demoAccounts) {
        if (!existingLogins.has(account.login)) {
          users.push({
            ...account,
            passwordHash: await hashPassword('demo-password'),
          });
        }
      }
      if (users.length)
        await database.user.createMany({ data: users, skipDuplicates: true });
    }
  } finally {
    await database.$disconnect();
  }
}

void seed().catch(() => {
  console.error(JSON.stringify({ event: 'seed_failed', database: 'main' }));
  process.exitCode = 1;
});
