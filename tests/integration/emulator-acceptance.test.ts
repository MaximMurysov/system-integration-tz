import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import type { EmulatorDatabase } from '../../packages/emulator-db/dist';
import { createEmulator } from '../../apps/emulator/dist/app';
import { testServiceEnv } from './fixtures';
import { setupEmulator } from './emulator-fixture';

const payload = { title: 'Example', description: 'Description' };
let app: INestApplication;
let db: EmulatorDatabase;
setupEmulator((nextApp, nextDb) => {
  app = nextApp;
  db = nextDb;
});

it('accepts a new operation and acknowledges the current attempt', async () => {
  const input = { operationId: randomUUID(), attemptId: randomUUID(), payload };
  await request(app.getHttpServer())
    .post('/api/operations')
    .send(input)
    .expect(202, {
      operationId: input.operationId,
      attemptId: input.attemptId,
      accepted: true,
    });
});

it('does not acknowledge an operation while its database transaction is blocked', async () => {
  const operationId = randomUUID();
  await db.$executeRaw`CREATE FUNCTION f04_block_accept() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.title='COMMIT_BARRIER' THEN PERFORM pg_advisory_xact_lock(57898235); END IF; RETURN NEW; END $$`;
  await db.$executeRaw`CREATE TRIGGER f04_block_accept BEFORE INSERT ON external_operations FOR EACH ROW EXECUTE FUNCTION f04_block_accept()`;
  let response: Promise<{ status: number }> | undefined;
  try {
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(57898235)`;
      let completed = false;
      response = request(app.getHttpServer())
        .post('/api/operations')
        .send({
          operationId,
          attemptId: randomUUID(),
          payload: { ...payload, title: 'COMMIT_BARRIER' },
        })
        .then((result) => {
          completed = true;
          return result;
        });
      const deadline = Date.now() + 3000;
      let waiting = 0;
      while (Date.now() < deadline && waiting === 0) {
        const rows = await db.$queryRaw<
          { count: number }[]
        >`SELECT count(*)::integer AS count FROM pg_locks WHERE locktype='advisory' AND NOT granted`;
        waiting = rows[0]!.count;
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(waiting).toBeGreaterThan(0);
      expect(completed).toBe(false);
      expect(await db.externalOperation.count({ where: { operationId } })).toBe(
        0,
      );
    });
    expect((await response!).status).toBe(202);
    expect(await db.externalOperation.count({ where: { operationId } })).toBe(
      1,
    );
  } finally {
    await db.$executeRaw`DROP TRIGGER f04_block_accept ON external_operations`;
    await db.$executeRaw`DROP FUNCTION f04_block_accept()`;
  }
});

it('allows concurrent executors to create one effect per operation', async () => {
  const second = await createEmulator(testServiceEnv('emulator'));
  await second.app.init();
  try {
    const ids = Array.from({ length: 20 }, () => randomUUID());
    const results = await Promise.all(
      ids.map((operationId) =>
        request(app.getHttpServer())
          .post('/api/operations')
          .send({ operationId, attemptId: randomUUID(), payload }),
      ),
    );
    expect(results.every((result) => result.status === 202)).toBe(true);
    const deadline = Date.now() + 10000;
    while (
      Date.now() < deadline &&
      (await db.executionRecord.count({
        where: { operationId: { in: ids } },
      })) < ids.length
    )
      await new Promise((resolve) => setTimeout(resolve, 50));
    const records = await db.executionRecord.findMany({
      where: { operationId: { in: ids } },
    });
    expect(records).toHaveLength(ids.length);
    expect(new Set(records.map((record) => record.operationId)).size).toBe(
      ids.length,
    );
  } finally {
    await second.app.close();
  }
});

it('executes only after the persisted PostgreSQL deadline becomes due', async () => {
  const operationId = randomUUID();
  await db.$executeRaw`INSERT INTO external_operations (operation_id, title, description, execute_after) VALUES (${operationId}::uuid, 'Delayed', 'Execution', now()+interval '1 hour')`;
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(await db.executionRecord.count({ where: { operationId } })).toBe(0);
  await db.$executeRaw`UPDATE external_operations SET execute_after=now() WHERE operation_id=${operationId}::uuid`;
  const deadline = Date.now() + 5000;
  while (
    Date.now() < deadline &&
    (await db.executionRecord.count({ where: { operationId } })) === 0
  )
    await new Promise((resolve) => setTimeout(resolve, 50));
  expect(await db.executionRecord.count({ where: { operationId } })).toBe(1);
});

it('acknowledges acceptance before a delayed execution happens', async () => {
  const operationId = randomUUID();
  await db.$executeRaw`CREATE FUNCTION f04_delay_execution() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.title='ASYNC_BARRIER' THEN NEW.execute_after=now()+interval '1 hour'; END IF; RETURN NEW; END $$`;
  await db.$executeRaw`CREATE TRIGGER f04_delay_execution BEFORE INSERT ON external_operations FOR EACH ROW EXECUTE FUNCTION f04_delay_execution()`;
  try {
    await request(app.getHttpServer())
      .post('/api/operations')
      .send({
        operationId,
        attemptId: randomUUID(),
        payload: { ...payload, title: 'ASYNC_BARRIER' },
      })
      .expect(202);
    expect(await db.executionRecord.count({ where: { operationId } })).toBe(0);
    expect(
      (await db.externalOperation.findUniqueOrThrow({ where: { operationId } }))
        .status,
    ).toBe('ACCEPTED');
    await db.$executeRaw`UPDATE external_operations SET execute_after=now() WHERE operation_id=${operationId}::uuid`;
    const deadline = Date.now() + 5000;
    while (
      Date.now() < deadline &&
      (await db.executionRecord.count({ where: { operationId } })) === 0
    )
      await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await db.executionRecord.count({ where: { operationId } })).toBe(1);
  } finally {
    await db.$executeRaw`DROP TRIGGER f04_delay_execution ON external_operations`;
    await db.$executeRaw`DROP FUNCTION f04_delay_execution()`;
  }
});

it('deduplicates twenty concurrent deliveries and rejects changed payload', async () => {
  const operationId = randomUUID();
  const results = await Promise.all(
    Array.from({ length: 20 }, () => {
      const attemptId = randomUUID();
      return request(app.getHttpServer())
        .post('/api/operations')
        .send({ operationId, attemptId, payload })
        .then((response) => ({ response, attemptId }));
    }),
  );
  expect(results.map(({ response }) => response.status).sort()).toEqual([
    ...Array<number>(19).fill(200),
    202,
  ]);
  for (const { response, attemptId } of results) {
    expect(response.body).toEqual({ operationId, attemptId, accepted: true });
  }
  expect(await db.externalOperation.count({ where: { operationId } })).toBe(1);
  const deadline = Date.now() + 5000;
  while (
    Date.now() < deadline &&
    (await db.executionRecord.count({ where: { operationId } })) === 0
  )
    await new Promise((resolve) => setTimeout(resolve, 50));
  expect(await db.executionRecord.count({ where: { operationId } })).toBe(1);
  await request(app.getHttpServer())
    .post('/api/operations')
    .send({
      operationId,
      attemptId: randomUUID(),
      payload: { ...payload, title: 'Changed' },
    })
    .expect(409);
});

it('executes different operation IDs independently even with identical payloads', async () => {
  const ids = [randomUUID(), randomUUID()];
  for (const operationId of ids)
    await request(app.getHttpServer())
      .post('/api/operations')
      .send({ operationId, attemptId: randomUUID(), payload })
      .expect(202);
  const deadline = Date.now() + 5000;
  while (
    Date.now() < deadline &&
    (await db.executionRecord.count({ where: { operationId: { in: ids } } })) <
      2
  )
    await new Promise((resolve) => setTimeout(resolve, 50));
  expect(
    await db.executionRecord.count({ where: { operationId: { in: ids } } }),
  ).toBe(2);
});

it('accepts exactly one payload when conflicting deliveries race', async () => {
  const operationId = randomUUID();
  const responses = await Promise.all(
    ['first', 'second'].map((title) =>
      request(app.getHttpServer())
        .post('/api/operations')
        .send({
          operationId,
          attemptId: randomUUID(),
          payload: { ...payload, title },
        }),
    ),
  );
  expect(responses.map((response) => response.status).sort()).toEqual([
    202, 409,
  ]);
  expect(await db.externalOperation.count({ where: { operationId } })).toBe(1);
});

it('consumes an unavailable scenario without accepting the operation and recovers on retry', async () => {
  const operationId = randomUUID();
  await db.$executeRaw`INSERT INTO fault_scenarios (id, mode, remaining) VALUES (${randomUUID()}::uuid, 'UNAVAILABLE', 1)`;
  await request(app.getHttpServer())
    .post('/api/operations')
    .send({ operationId, attemptId: randomUUID(), payload })
    .expect(503);
  expect(await db.externalOperation.count({ where: { operationId } })).toBe(0);
  await request(app.getHttpServer())
    .post('/api/operations')
    .send({ operationId, attemptId: randomUUID(), payload })
    .expect(202);
});
