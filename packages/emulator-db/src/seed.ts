import { createDatabase } from './index';

async function seed(): Promise<void> {
  const url = process.env.EMULATOR_DATABASE_URL;
  if (!url) throw new Error('Missing EMULATOR_DATABASE_URL');

  const database = createDatabase(url);
  try {
    await database.serviceMetadata.upsert({
      where: { key: 'foundation' },
      create: { key: 'foundation', value: 'emulator' },
      update: { value: 'emulator' },
    });
  } finally {
    await database.$disconnect();
  }
}

void seed().catch(() => {
  console.error(JSON.stringify({ event: 'seed_failed', database: 'emulator' }));
  process.exitCode = 1;
});
