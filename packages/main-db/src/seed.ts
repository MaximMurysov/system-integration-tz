import { createDatabase } from './index';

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
  } finally {
    await database.$disconnect();
  }
}

void seed().catch(() => {
  console.error(JSON.stringify({ event: 'seed_failed', database: 'main' }));
  process.exitCode = 1;
});
