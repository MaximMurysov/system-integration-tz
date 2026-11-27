import { gzipSync } from 'node:zlib';
import request from 'supertest';
import { createApi } from '../../apps/api/dist/app';
import { createWorker } from '../../apps/worker/dist/app';
import { createEmulator } from '../../apps/emulator/dist/app';
import { createDatabase as createMainDatabase } from '../../packages/main-db/dist';
import { createDatabase as createEmulatorDatabase } from '../../packages/emulator-db/dist';
import {
  prepareDatabases,
  testCompose,
  testDatabaseUrl,
  testServiceEnv,
} from './fixtures';

type App = Awaited<ReturnType<typeof createApi>>['app'];

const apps = new Map<string, { app: App; base: string }>();

function service(name: string) {
  const entry = apps.get(name);
  if (!entry) throw new Error(`Missing fixture for ${name}`);
  return { client: request(entry.app.getHttpServer()), base: entry.base };
}

beforeAll(async () => {
  for (const [name, initialise, owner, base] of [
    ['api', createApi, 'main', '/api/health'],
    ['worker', createWorker, 'main', '/health'],
    ['emulator', createEmulator, 'emulator', '/health'],
  ] as const) {
    const { app } = await initialise(testServiceEnv(owner));
    apps.set(name, { app, base });
    await app.init();
  }
});

afterAll(async () => {
  await Promise.all([...apps.values()].map(({ app }) => app.close()));
});

it.each(['api', 'worker', 'emulator'])(
  '%s reports liveness and readiness over HTTP',
  async (name) => {
    const { client, base } = service(name);
    await client
      .get(base + '/live')
      .expect('Cache-Control', 'no-store')
      .expect(200, { status: 'ok' });
    await client
      .get(base + '/ready')
      .expect(200, { status: 'ready', database: 'up' });
  },
);

it('sanitizes HTTP errors', async () => {
  const { client } = service('api');
  await client
    .get('/api/unknown')
    .expect(404, { status: 404, title: 'Not Found' });
});

it.each(['api', 'worker', 'emulator'])(
  '%s leaves compressed request bodies unparsed',
  async (name) => {
    const { client, base } = service(name);
    await client
      .post(base + '/live')
      .set('Content-Type', 'application/json')
      .set('Content-Encoding', 'gzip')
      .send(gzipSync('{'))
      .expect(404, { status: 404, title: 'Not Found' });
  },
);

it.each([
  ['main', ['api', 'worker'], 'emulator'],
  ['emulator', ['emulator'], 'api'],
] as const)(
  'degrades only %s database clients and recovers after restart',
  async (owner, affected, unaffected) => {
    const createDatabase =
      owner === 'main' ? createMainDatabase : createEmulatorDatabase;
    const db = createDatabase(testDatabaseUrl(owner));
    let before;
    try {
      before = await db.serviceMetadata.findUniqueOrThrow({
        where: { key: 'foundation' },
      });
    } finally {
      await db.$disconnect();
    }

    testCompose('stop', owner);
    try {
      for (const name of affected) {
        const { client, base } = service(name);
        await client.get(base + '/live').expect(200, { status: 'ok' });
        await client
          .get(base + '/ready')
          .expect(503, { status: 'unavailable', database: 'down' });
      }
      const healthy = service(unaffected);
      await healthy.client
        .get(healthy.base + '/ready')
        .expect(200, { status: 'ready', database: 'up' });
    } finally {
      testCompose('up', owner);
    }

    for (const name of affected) {
      const { client, base } = service(name);
      await client
        .get(base + '/ready')
        .expect(200, { status: 'ready', database: 'up' });
    }

    const reconnected = createDatabase(testDatabaseUrl(owner));
    try {
      expect(
        await reconnected.serviceMetadata.findUnique({
          where: { key: 'foundation' },
        }),
      ).toEqual(before);
    } finally {
      await reconnected.$disconnect();
    }
  },
);

it('applies separate migrations and seeds idempotently', async () => {
  const main = createMainDatabase(testDatabaseUrl('main'));
  const emulator = createEmulatorDatabase(testDatabaseUrl('emulator'));
  try {
    const mainBefore = await main.serviceMetadata.findMany();
    const emulatorBefore = await emulator.serviceMetadata.findMany();
    expect(mainBefore).toEqual([
      { key: 'foundation', value: 'main', createdAt: expect.any(Date) },
    ]);
    expect(emulatorBefore).toEqual([
      { key: 'foundation', value: 'emulator', createdAt: expect.any(Date) },
    ]);

    prepareDatabases('migrate');
    prepareDatabases('seed');
    prepareDatabases('seed');

    expect(await main.serviceMetadata.findMany()).toEqual(mainBefore);
    expect(await emulator.serviceMetadata.findMany()).toEqual(emulatorBefore);
  } finally {
    await Promise.all([main.$disconnect(), emulator.$disconnect()]);
  }
});

it('rejects credentials from the other PostgreSQL instance', async () => {
  const main = new URL(testDatabaseUrl('main'));
  const emulator = new URL(testDatabaseUrl('emulator'));
  emulator.username = main.username;
  emulator.password = main.password;

  const db = createEmulatorDatabase(emulator.href);
  try {
    await expect(db.serviceMetadata.findMany()).rejects.toMatchObject({
      code: 'P1000',
    });
  } finally {
    await db.$disconnect();
  }
});
