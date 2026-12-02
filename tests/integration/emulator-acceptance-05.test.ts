import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import type { EmulatorDatabase } from '../../packages/emulator-db/dist';
import { createEmulator } from '../../apps/emulator/dist/app';
import { testCompose, testServiceEnv } from './fixtures';
import { setupEmulator } from './emulator-fixture';

const payload = { title: 'Example', description: 'Description' };
let app: INestApplication;
let db: EmulatorDatabase;
setupEmulator((nextApp, nextDb) => {
  app = nextApp;
  db = nextDb;
});

it('claims each outgoing event once across concurrent senders', async () => {
  const operationId = randomUUID();
  const received: { operationId: string; eventId: string; version: number }[] =
    [];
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
  const env = {
    ...testServiceEnv('emulator'),
    EMULATOR_EVENT_URL: `http://127.0.0.1:${address.port}/events`,
  };
  const instances = [await createEmulator(env), await createEmulator(env)];
  await Promise.all(instances.map(({ app: instance }) => instance.init()));
  try {
    await request(instances[0]!.app.getHttpServer())
      .post('/api/operations')
      .send({ operationId, attemptId: randomUUID(), payload })
      .expect(202);
    const deadline = Date.now() + 10000;
    while (
      Date.now() < deadline &&
      (await db.eventDelivery.count({
        where: { event: { operationId }, status: 'DELIVERED' },
      })) < 2
    )
      await new Promise((resolve) => setTimeout(resolve, 50));
    const matching = received.filter(
      (event) => event.operationId === operationId,
    );
    expect(matching).toHaveLength(2);
    expect(new Set(matching.map((event) => event.eventId)).size).toBe(2);
    expect(
      await db.eventDelivery.count({
        where: { event: { operationId }, status: 'DELIVERED' },
      }),
    ).toBe(2);
  } finally {
    await Promise.all(instances.map(({ app: instance }) => instance.close()));
    await new Promise<void>((resolve, reject) =>
      receiver.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

it('sends the terminal event before the acceptance event when order reversal is configured', async () => {
  const operationId = randomUUID();
  const versions: number[] = [];
  const receiver = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const event = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        operationId: string;
        version: number;
      };
      if (event.operationId === operationId) versions.push(event.version);
      res.writeHead(204).end();
    });
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  const address = receiver.address();
  if (!address || typeof address === 'string')
    throw new Error('Missing receiver port');
  await db.$executeRaw`INSERT INTO fault_scenarios (id, mode, remaining) VALUES (${randomUUID()}::uuid, 'OUT_OF_ORDER', 1)`;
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
    while (versions.length < 2 && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 50));
    expect(versions).toEqual([2, 1]);
  } finally {
    await other.app.close();
    await new Promise<void>((resolve, reject) =>
      receiver.close((err) => (err ? reject(err) : resolve())),
    );
  }
});

it('disables administration by default and protects changes with the control secret and origin', async () => {
  await request(app.getHttpServer()).get('/admin').expect(404);
  const origin = 'http://127.0.0.1:15175';
  const secret = 'test-control-secret-at-least-32-bytes';
  const other = await createEmulator({
    ...testServiceEnv('emulator'),
    EMULATOR_DEMO_ENABLED: 'true',
    EMULATOR_ADMIN_SECRET: secret,
    EMULATOR_ADMIN_ORIGIN: origin,
  });
  await other.app.init();
  try {
    const client = request(other.app.getHttpServer());
    const operationId = randomUUID();
    await client
      .post('/api/operations')
      .send({ operationId, attemptId: randomUUID(), payload })
      .expect(202);
    const deadline = Date.now() + 5000;
    while (
      Date.now() < deadline &&
      (await db.executionRecord.count({ where: { operationId } })) === 0
    )
      await new Promise((resolve) => setTimeout(resolve, 50));
    await client.get('/admin').set('Host', '127.0.0.1:15175').expect(200);
    await client
      .get('/admin/api/state')
      .set('Host', '127.0.0.1:15175')
      .expect(403);
    await client
      .post('/admin/api/scenarios')
      .set('Host', '127.0.0.1:15175')
      .set('X-Emulator-Secret', secret)
      .set('Origin', 'http://evil.invalid')
      .send({ mode: 'NORMAL', count: 1, delayMs: 0 })
      .expect(403);
    await client
      .post('/admin/api/scenarios')
      .set('Host', '127.0.0.1:15175')
      .set('X-Emulator-Secret', secret)
      .set('Origin', origin)
      .send({ mode: 'UNAVAILABLE', count: 1, delayMs: 0 })
      .expect(201);
    const state = await client
      .get('/admin/api/state')
      .set('Host', '127.0.0.1:15175')
      .set('X-Emulator-Secret', secret)
      .expect(200);
    expect(state.body.operations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ operationId, executionCount: 1 }),
      ]),
    );
    await client.get('/admin').set('Host', 'malicious.invalid').expect(403);
  } finally {
    await db.faultScenario.updateMany({
      where: { remaining: { gt: 0 } },
      data: { remaining: 0 },
    });
    await other.app.close();
  }
});

it('returns temporary unavailability during a database outage and recovers', async () => {
  testCompose('stop', 'emulator');
  try {
    await request(app.getHttpServer())
      .post('/api/operations')
      .send({ operationId: randomUUID(), attemptId: randomUUID(), payload })
      .expect(503);
  } finally {
    testCompose('up', 'emulator');
  }
  await request(app.getHttpServer())
    .post('/api/operations')
    .send({ operationId: randomUUID(), attemptId: randomUUID(), payload })
    .expect(202);
});

it('executes operations while the separate main database is unavailable', async () => {
  const operationId = randomUUID();
  testCompose('stop', 'main');
  try {
    await request(app.getHttpServer())
      .post('/api/operations')
      .send({ operationId, attemptId: randomUUID(), payload })
      .expect(202);
    const deadline = Date.now() + 5000;
    while (
      Date.now() < deadline &&
      (await db.executionRecord.count({ where: { operationId } })) === 0
    )
      await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await db.executionRecord.count({ where: { operationId } })).toBe(1);
  } finally {
    testCompose('up', 'main');
  }
});
