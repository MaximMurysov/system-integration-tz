import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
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

it('releases the waiting handler when the client disconnects', async () => {
  const operationId = randomUUID();
  await db.$executeRaw`CREATE FUNCTION f04_delay_disconnected() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.title='DISCONNECT_BARRIER' THEN NEW.execute_after=now()+interval '1 hour'; END IF; RETURN NEW; END $$`;
  await db.$executeRaw`CREATE TRIGGER f04_delay_disconnected BEFORE INSERT ON external_operations FOR EACH ROW EXECUTE FUNCTION f04_delay_disconnected()`;
  await db.$executeRaw`INSERT INTO fault_scenarios (id, mode, remaining) VALUES (${randomUUID()}::uuid, 'DROP_RESPONSE', 1)`;
  const other = await createEmulator(testServiceEnv('emulator'));
  await other.app.listen(0, '127.0.0.1');
  const abort = new AbortController();
  let closed = false;
  try {
    const pending = fetch(`${await other.app.getUrl()}/api/operations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationId,
        attemptId: randomUUID(),
        payload: { ...payload, title: 'DISCONNECT_BARRIER' },
      }),
      signal: abort.signal,
    }).catch((error: unknown) => error);
    const deadline = Date.now() + 5000;
    while (
      Date.now() < deadline &&
      (await db.externalOperation.count({ where: { operationId } })) === 0
    )
      await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await db.externalOperation.count({ where: { operationId } })).toBe(
      1,
    );
    abort.abort();
    await pending;
    await Promise.race([
      other.app.close(),
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error('Application did not stop after disconnect')),
          2000,
        ),
      ),
    ]);
    closed = true;
    expect(await db.executionRecord.count({ where: { operationId } })).toBe(0);
  } finally {
    abort.abort();
    if (!closed) await other.app.close();
    await db.$executeRaw`DROP TRIGGER f04_delay_disconnected ON external_operations`;
    await db.$executeRaw`DROP FUNCTION f04_delay_disconnected()`;
  }
});

it('delivers persisted result events to an independent HTTP receiver', async () => {
  const operationId = randomUUID();
  const received: unknown[] = [];
  const receiver = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(204).end();
    });
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  const address = receiver.address();
  if (!address || typeof address === 'string')
    throw new Error('Missing receiver port');
  const other = await createEmulator({
    ...testServiceEnv('emulator'),
    EMULATOR_EVENT_URL: `http://127.0.0.1:${address.port}/events`,
  });
  await other.app.init();
  try {
    await request(other.app.getHttpServer())
      .post('/api/operations')
      .send({ operationId, attemptId: randomUUID(), payload })
      .expect(202);
    const deadline = Date.now() + 5000;
    while (
      received.filter(
        (event) =>
          typeof event === 'object' &&
          event !== null &&
          'operationId' in event &&
          event.operationId === operationId,
      ).length < 2 &&
      Date.now() < deadline
    )
      await new Promise((resolve) => setTimeout(resolve, 50));
    const events = received.filter(
      (event) =>
        typeof event === 'object' &&
        event !== null &&
        'operationId' in event &&
        event.operationId === operationId,
    );
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          operationId,
          version: 1,
          status: 'ACCEPTED',
        }),
        expect.objectContaining({
          operationId,
          version: 2,
          status: 'SUCCEEDED',
          result: { executionId: expect.any(String) },
        }),
      ]),
    );
  } finally {
    await other.app.close();
    await new Promise<void>((resolve, reject) =>
      receiver.close((err) => (err ? reject(err) : resolve())),
    );
  }
});

it('creates two delivery jobs for the same immutable result event when duplication is configured', async () => {
  const operationId = randomUUID();
  await db.$executeRaw`INSERT INTO fault_scenarios (id, mode, remaining) VALUES (${randomUUID()}::uuid, 'DUPLICATE_EVENT', 1)`;
  await request(app.getHttpServer())
    .post('/api/operations')
    .send({ operationId, attemptId: randomUUID(), payload })
    .expect(202);
  const deadline = Date.now() + 5000;
  let jobs = 0;
  while (Date.now() < deadline) {
    jobs = await db.eventDelivery.count({
      where: { event: { operationId, version: 2 } },
    });
    if (jobs === 2) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  expect(jobs).toBe(2);
  expect(
    await db.externalEvent.count({ where: { operationId, version: 2 } }),
  ).toBe(1);
});

it('delivers an identical result event twice to the receiver', async () => {
  const operationId = randomUUID();
  const received: { operationId: string; version: number }[] = [];
  const receiver = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      received.push(
        JSON.parse(
          Buffer.concat(chunks).toString('utf8'),
        ) as (typeof received)[number],
      );
      res.writeHead(204).end();
    });
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  const address = receiver.address();
  if (!address || typeof address === 'string')
    throw new Error('Missing receiver port');
  await db.$executeRaw`INSERT INTO fault_scenarios (id, mode, remaining) VALUES (${randomUUID()}::uuid, 'DUPLICATE_EVENT', 1)`;
  const other = await createEmulator({
    ...testServiceEnv('emulator'),
    EMULATOR_EVENT_URL: `http://127.0.0.1:${address.port}/events`,
  });
  await other.app.init();
  try {
    await request(other.app.getHttpServer())
      .post('/api/operations')
      .send({ operationId, attemptId: randomUUID(), payload })
      .expect(202);
    const deadline = Date.now() + 10000;
    let matching = received.filter(
      (event) => event.operationId === operationId && event.version === 2,
    );
    while (matching.length < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      matching = received.filter(
        (event) => event.operationId === operationId && event.version === 2,
      );
    }
    expect(matching).toHaveLength(2);
    expect(matching[0]).toEqual(matching[1]);
  } finally {
    await other.app.close();
    await new Promise<void>((resolve, reject) =>
      receiver.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

it('persists a delayed delivery deadline and does not dispatch it early', async () => {
  const operationId = randomUUID();
  await db.$executeRaw`INSERT INTO fault_scenarios (id, mode, remaining, params) VALUES (${randomUUID()}::uuid, 'DELAYED_EVENT', 1, '{"delayMs":60000}'::jsonb)`;
  await request(app.getHttpServer())
    .post('/api/operations')
    .send({ operationId, attemptId: randomUUID(), payload })
    .expect(202);
  const event = await db.externalEvent.findUniqueOrThrow({
    where: { operationId_version: { operationId, version: 1 } },
    include: { deliveries: true },
  });
  expect(
    event.deliveries[0]!.nextAttemptAt.getTime() - event.occurredAt.getTime(),
  ).toBeGreaterThanOrEqual(59000);
});
