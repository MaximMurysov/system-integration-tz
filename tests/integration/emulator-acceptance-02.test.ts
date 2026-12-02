import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import type { EmulatorDatabase } from '../../packages/emulator-db/dist';
import { setupEmulator } from './emulator-fixture';

const payload = { title: 'Example', description: 'Description' };
let app: INestApplication;
let db: EmulatorDatabase;
setupEmulator((nextApp, nextDb) => {
  app = nextApp;
  db = nextDb;
});

it('consumes a single failure scenario only once across concurrent operations', async () => {
  const scenarioId = randomUUID();
  await db.$executeRaw`INSERT INTO fault_scenarios (id, mode, remaining) VALUES (${scenarioId}::uuid, 'UNAVAILABLE', 1)`;
  const responses = await Promise.all(
    Array.from({ length: 20 }, () =>
      request(app.getHttpServer())
        .post('/api/operations')
        .send({ operationId: randomUUID(), attemptId: randomUUID(), payload }),
    ),
  );
  expect(responses.filter((response) => response.status === 503)).toHaveLength(
    1,
  );
  expect(responses.filter((response) => response.status === 202)).toHaveLength(
    19,
  );
  expect(
    (await db.faultScenario.findUniqueOrThrow({ where: { id: scenarioId } }))
      .remaining,
  ).toBe(0);
});

it('rolls back a failed execution transaction and recovers the operation', async () => {
  const operationId = randomUUID();
  let observedFailure!: () => void;
  const failed = new Promise<void>((resolve) => {
    observedFailure = resolve;
  });
  const log = jest
    .spyOn(console, 'error')
    .mockImplementation((message: unknown) => {
      if (
        typeof message === 'string' &&
        message.includes('emulator_execution_failed')
      )
        observedFailure();
    });
  await db.$executeRaw`CREATE FUNCTION f04_reject_execution() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF EXISTS (SELECT 1 FROM external_operations WHERE operation_id=NEW.operation_id AND title='ROLLBACK_F04') THEN RAISE EXCEPTION 'test rollback'; END IF; RETURN NEW; END $$`;
  await db.$executeRaw`CREATE TRIGGER f04_reject_execution BEFORE INSERT ON execution_records FOR EACH ROW EXECUTE FUNCTION f04_reject_execution()`;
  try {
    await request(app.getHttpServer())
      .post('/api/operations')
      .send({
        operationId,
        attemptId: randomUUID(),
        payload: { ...payload, title: 'ROLLBACK_F04' },
      })
      .expect(202);
    await Promise.race([
      failed,
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error('Executor did not attempt the operation')),
          5000,
        ),
      ),
    ]);
    expect(
      (await db.externalOperation.findUniqueOrThrow({ where: { operationId } }))
        .status,
    ).toBe('ACCEPTED');
    expect(await db.executionRecord.count({ where: { operationId } })).toBe(0);
    expect(
      await db.externalEvent.count({ where: { operationId, version: 2 } }),
    ).toBe(0);
  } finally {
    await db.$executeRaw`DROP TRIGGER f04_reject_execution ON execution_records`;
    await db.$executeRaw`DROP FUNCTION f04_reject_execution()`;
    log.mockRestore();
  }
  const deadline = Date.now() + 5000;
  while (
    Date.now() < deadline &&
    (await db.executionRecord.count({ where: { operationId } })) === 0
  )
    await new Promise((resolve) => setTimeout(resolve, 50));
  expect(await db.executionRecord.count({ where: { operationId } })).toBe(1);
});

it('rejects invalid messages', async () => {
  await request(app.getHttpServer())
    .post('/api/operations')
    .send({
      operationId: randomUUID(),
      attemptId: randomUUID(),
      payload: { title: '', description: 'x' },
    })
    .expect(400);
});

it.each([
  { title: 'a'.repeat(201), description: 'valid' },
  { title: 'valid', description: 'a'.repeat(2001) },
  { title: '\u0000', description: 'valid' },
  { title: '\ud800', description: 'valid' },
  { title: 'valid', description: 'valid', unexpected: true },
])('rejects invalid operation payload %j', async (badPayload) => {
  await request(app.getHttpServer())
    .post('/api/operations')
    .send({
      operationId: randomUUID(),
      attemptId: randomUUID(),
      payload: badPayload,
    })
    .expect(400);
});

it('rejects malformed and oversized JSON at the operation route', async () => {
  await request(app.getHttpServer())
    .post('/api/operations')
    .set('Content-Type', 'application/json')
    .send('{')
    .expect(400);
  await request(app.getHttpServer())
    .post('/api/operations')
    .send({
      operationId: randomUUID(),
      attemptId: randomUUID(),
      payload: { title: 'x', description: 'x'.repeat(33000) },
    })
    .expect(400);
});

it('executes an accepted operation asynchronously only once', async () => {
  const operationId = randomUUID();
  await request(app.getHttpServer())
    .post('/api/operations')
    .send({
      operationId,
      attemptId: randomUUID(),
      payload,
    })
    .expect(202);
  const deadline = Date.now() + 5000;
  let count = 0;
  while (Date.now() < deadline) {
    const rows = await db.$queryRaw<{ count: number }[]>`
      SELECT count(*)::integer AS count FROM execution_records WHERE operation_id = ${operationId}::uuid`;
    count = rows[0]!.count;
    if (count) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  expect(count).toBe(1);
  const effects = await db.$queryRaw<
    { effect: unknown }[]
  >`SELECT effect FROM execution_records WHERE operation_id=${operationId}::uuid`;
  expect(effects[0]!.effect).toEqual(payload);
  await request(app.getHttpServer())
    .post('/api/operations')
    .send({
      operationId,
      attemptId: randomUUID(),
      payload,
    })
    .expect(200);
  const rows = await db.$queryRaw<{ count: number }[]>`
    SELECT count(*)::integer AS count FROM execution_records WHERE operation_id = ${operationId}::uuid`;
  expect(rows[0]!.count).toBe(1);
});

it('rejects an operation without creating a successful execution record', async () => {
  const operationId = randomUUID();
  await db.$executeRaw`INSERT INTO fault_scenarios (id, mode, remaining) VALUES (${randomUUID()}::uuid, 'REJECT_OPERATION', 1)`;
  await request(app.getHttpServer())
    .post('/api/operations')
    .send({
      operationId,
      attemptId: randomUUID(),
      payload,
    })
    .expect(202);
  const deadline = Date.now() + 5000;
  let status = '';
  while (Date.now() < deadline) {
    const operation = await db.externalOperation.findUniqueOrThrow({
      where: { operationId },
    });
    status = operation.status;
    if (status === 'REJECTED') break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  expect(status).toBe('REJECTED');
  expect(await db.executionRecord.count({ where: { operationId } })).toBe(0);
});

it('drops the response only after the execution is committed', async () => {
  const operationId = randomUUID();
  await db.$executeRaw`INSERT INTO fault_scenarios (id, mode, remaining) VALUES (${randomUUID()}::uuid, 'DROP_RESPONSE', 1)`;
  await expect(
    request(app.getHttpServer()).post('/api/operations').send({
      operationId,
      attemptId: randomUUID(),
      payload,
    }),
  ).rejects.toMatchObject({ code: 'ECONNRESET' });
  expect(await db.executionRecord.count({ where: { operationId } })).toBe(1);
  await request(app.getHttpServer())
    .post('/api/operations')
    .send({
      operationId,
      attemptId: randomUUID(),
      payload,
    })
    .expect(200);
  expect(await db.executionRecord.count({ where: { operationId } })).toBe(1);
});

it('does not simulate a lost response when execution cannot commit before the wait expires', async () => {
  const operationId = randomUUID();
  await db.$executeRaw`CREATE FUNCTION f04_block_execution() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF EXISTS (SELECT 1 FROM external_operations WHERE operation_id=NEW.operation_id AND title='DROP_BARRIER') THEN PERFORM pg_advisory_xact_lock(57898236); END IF; RETURN NEW; END $$`;
  await db.$executeRaw`CREATE TRIGGER f04_block_execution BEFORE INSERT ON execution_records FOR EACH ROW EXECUTE FUNCTION f04_block_execution()`;
  await db.$executeRaw`INSERT INTO fault_scenarios (id, mode, remaining) VALUES (${randomUUID()}::uuid, 'DROP_RESPONSE', 1)`;
  try {
    await db.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(57898236)`;
        await request(app.getHttpServer())
          .post('/api/operations')
          .send({
            operationId,
            attemptId: randomUUID(),
            payload: { ...payload, title: 'DROP_BARRIER' },
          })
          .expect(503);
        expect(await db.executionRecord.count({ where: { operationId } })).toBe(
          0,
        );
      },
      { timeout: 10000 },
    );
  } finally {
    await db.$executeRaw`DROP TRIGGER f04_block_execution ON execution_records`;
    await db.$executeRaw`DROP FUNCTION f04_block_execution()`;
  }
  const deadline = Date.now() + 5000;
  while (
    Date.now() < deadline &&
    (await db.executionRecord.count({ where: { operationId } })) === 0
  )
    await new Promise((resolve) => setTimeout(resolve, 50));
  expect(await db.executionRecord.count({ where: { operationId } })).toBe(1);
});
