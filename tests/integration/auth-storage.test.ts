import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import request from 'supertest';
import { createApi } from '../../apps/api/dist/app';
import { AuthRepository } from '../../apps/api/dist/auth/auth-repository';
import {
  createDatabase,
  isTemporaryDatabaseError,
} from '../../packages/main-db/dist';
import {
  prepareDatabases,
  testAuthEnv,
  testAuthOrigin,
  testCompose,
  testDatabaseUrl,
} from './fixtures';

const runNode = promisify(execFile);

it('seeds foundation and demo accounts atomically when two seed processes start against empty tables', async () => {
  const mainEnv = {
    ...testAuthEnv(),
    MAIN_DATABASE_URL: testDatabaseUrl('main'),
  };
  const db = createDatabase(mainEnv.MAIN_DATABASE_URL);
  const startSeed = (args: string[], demo: boolean) =>
    runNode(process.execPath, args, {
      env: { ...mainEnv, AUTH_SEED_DEMO: String(demo) },
      timeout: 15_000,
    });
  const launcher = ['scripts/db-task.mjs', 'seed', 'main'];
  const entrypoint = ['packages/main-db/dist/seed.js'];
  let seeds: Promise<PromiseSettledResult<unknown>[]> | undefined;
  try {
    await db.user.deleteMany();
    await db.serviceMetadata.deleteMany({ where: { key: 'foundation' } });

    await startSeed(launcher, false);
    expect(await db.user.count()).toBe(0);
    expect(
      await db.serviceMetadata.findUnique({ where: { key: 'foundation' } }),
    ).toMatchObject({ value: 'main' });
    await db.serviceMetadata.deleteMany({ where: { key: 'foundation' } });

    await db.$transaction(
      async (tx) => {
        // Both processes can select, but neither can insert before this lock is released.
        await tx.$executeRaw`LOCK TABLE "users" IN SHARE MODE`;
        seeds = Promise.allSettled([
          startSeed(launcher, true),
          startSeed(entrypoint, true),
        ]);
        const deadline = performance.now() + 8_000;
        while (performance.now() < deadline) {
          const [{ count }] = await db.$queryRaw<[{ count: number }]>`
          SELECT count(*)::integer AS count
          FROM pg_stat_activity
          WHERE datname = current_database()
            AND wait_event_type = 'Lock'
            AND query LIKE 'INSERT INTO %"users"%'
        `;
          if (count === 2) return;
          await delay(25);
        }
        throw new Error(
          'Both demo seed inserts did not reach the database lock',
        );
      },
      { timeout: 10_000 },
    );
    expect(await seeds).toEqual([
      expect.objectContaining({ status: 'fulfilled' }),
      expect.objectContaining({ status: 'fulfilled' }),
    ]);
    const users = await db.user.findMany({ orderBy: { login: 'asc' } });
    expect(users.map(({ login, role }) => [login, role])).toEqual([
      ['initiator1', 'INITIATOR'],
      ['initiator2', 'INITIATOR'],
      ['operator1', 'OPERATOR'],
    ]);
    const foundation = await db.serviceMetadata.findUniqueOrThrow({
      where: { key: 'foundation' },
    });
    expect(foundation.value).toBe('main');
    await startSeed(launcher, true);
    expect(await db.user.findMany({ orderBy: { login: 'asc' } })).toEqual(
      users,
    );
    expect(
      await db.serviceMetadata.findUnique({ where: { key: 'foundation' } }),
    ).toEqual(foundation);
  } finally {
    await seeds;
    await db.$disconnect();
  }
});

it('repeats the demo seed without changing IDs or hashes', async () => {
  const db = createDatabase(testDatabaseUrl('main'));
  try {
    const read = () => db.user.findMany({ orderBy: { login: 'asc' } });
    const before = await read();
    expect(before.map(({ login, role }) => [login, role])).toEqual([
      ['initiator1', 'INITIATOR'],
      ['initiator2', 'INITIATOR'],
      ['operator1', 'OPERATOR'],
    ]);
    const hashes = before.map(({ passwordHash }) => passwordHash);
    expect(new Set(hashes).size).toBe(3);
    for (const hash of hashes) {
      expect(hash).toMatch(/^scrypt\$32768\$8\$3\$[a-f0-9]{32}\$[a-f0-9]{64}$/);
    }
    prepareDatabases('seed');
    expect(await read()).toEqual(before);
  } finally {
    await db.$disconnect();
  }
});

it('distinguishes unavailable authentication storage from invalid credentials', async () => {
  const { app } = await createApi(testAuthEnv());
  try {
    await app.init();
    const client = () => request(app.getHttpServer());
    const login = () =>
      client()
        .post('/api/auth/login')
        .set('Origin', testAuthOrigin)
        .send({ login: 'initiator1', password: 'demo-password' });
    const result = await login().expect(200);
    const cookie = result.get('Set-Cookie')?.[0]?.split(';')[0];
    if (!cookie) throw new Error('Missing session cookie');
    const me = () => client().get('/api/auth/me').set('Cookie', cookie);

    try {
      testCompose('stop', 'main');
      const error = { status: 503, title: 'Service Unavailable' };
      await login().expect(503, error);
      await me().expect(503, error);
      await client().get('/api/health/live').expect(200);
      await client().get('/api/health/ready').expect(503);
    } finally {
      testCompose('up', 'main');
    }
    await me().expect(200);
  } finally {
    await app.close();
  }
});

it('maps PostgreSQL statement_timeout to 503 and rolls back session replacement', async () => {
  const url = testDatabaseUrl('main');
  const timedUrl = new URL(url);
  timedUrl.searchParams.set('options', '-c statement_timeout=500');
  const db = createDatabase(url);
  const timedDb = createDatabase(timedUrl.href);
  const repo = new AuthRepository(timedDb);
  try {
    const [first, next] = await Promise.all([
      db.user.findUniqueOrThrow({ where: { login: 'initiator1' } }),
      db.user.findUniqueOrThrow({ where: { login: 'operator1' } }),
    ]);
    const original = await db.session.create({
      data: {
        userId: first.id,
        tokenHash: 'test-statement-timeout-original',
        csrfToken: 'test-original',
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const successor = {
      userId: next.id,
      tokenHash: 'test-statement-timeout-successor',
      csrfToken: 'test-successor',
      expiresAt: new Date(Date.now() + 60_000),
    };

    await db.$transaction(async (tx) => {
      // The delete can run, but the successor's foreign-key check waits here.
      await tx.$queryRaw`SELECT id FROM "users" WHERE id = ${next.id}::uuid FOR UPDATE`;
      await expect(
        repo.replaceSession(successor, original.tokenHash),
      ).rejects.toMatchObject({ status: 503 });
    });
    expect(await db.session.findUnique({ where: { id: original.id } })).toEqual(
      original,
    );
    expect(
      await db.session.findUnique({
        where: { tokenHash: successor.tokenHash },
      }),
    ).toBeNull();
  } finally {
    await Promise.all([db.$disconnect(), timedDb.$disconnect()]);
  }
});

it('recognizes the transaction-start timeout emitted by Prisma 7.2', async () => {
  const db = createDatabase(testDatabaseUrl('main'));
  let unlock!: () => void;
  const releasePool = new Promise<void>((resolve) => {
    unlock = resolve;
  });
  const ready: Promise<void>[] = [];
  const holders = Array.from({ length: 4 }, () => {
    let started!: () => void;
    ready.push(
      new Promise<void>((resolve) => {
        started = resolve;
      }),
    );
    return db.$transaction(
      async () => {
        started();
        await releasePool;
      },
      { timeout: 5_000 },
    );
  });
  const settled = Promise.allSettled(holders);
  try {
    await Promise.race([
      Promise.all(ready),
      settled.then(() => {
        throw new Error('Could not hold all four PostgreSQL connections');
      }),
    ]);
    const transaction = db.$transaction(async () => undefined, {
      maxWait: 100,
    });
    const failure = await transaction.catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 'P2028' });
    expect(isTemporaryDatabaseError(failure)).toBe(true);
  } finally {
    unlock();
    await settled;
    await db.$disconnect();
  }
});
