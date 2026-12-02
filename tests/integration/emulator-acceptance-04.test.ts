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

it('sends delayed events only after their stored deadline', async () => {
  const operationId = randomUUID();
  const received: { operationId: string }[] = [];
  const receiver = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      received.push(
        JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          operationId: string;
        },
      );
      res.writeHead(204).end();
    });
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  const address = receiver.address();
  if (!address || typeof address === 'string')
    throw new Error('Missing receiver port');
  await db.$executeRaw`INSERT INTO fault_scenarios (id, mode, remaining, params) VALUES (${randomUUID()}::uuid, 'DELAYED_EVENT', 1, '{"delayMs":1200}'::jsonb)`;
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
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(
      received.filter((event) => event.operationId === operationId),
    ).toHaveLength(0);
    const deadline = Date.now() + 5000;
    while (
      Date.now() < deadline &&
      received.filter((event) => event.operationId === operationId).length < 2
    )
      await new Promise((resolve) => setTimeout(resolve, 50));
    expect(
      received.filter((event) => event.operationId === operationId),
    ).toHaveLength(2);
  } finally {
    await other.app.close();
    await new Promise<void>((resolve, reject) =>
      receiver.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

it('retries the same event after a receiver failure and emulator restart', async () => {
  const operationId = randomUUID();
  const received: { operationId: string; eventId: string; version: number }[] =
    [];
  let available = false;
  const receiver = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      received.push(
        JSON.parse(
          Buffer.concat(chunks).toString('utf8'),
        ) as (typeof received)[number],
      );
      res.writeHead(available ? 204 : 503).end();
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
  let instance = await createEmulator(env);
  await instance.app.init();
  try {
    await request(instance.app.getHttpServer())
      .post('/api/operations')
      .send({ operationId, attemptId: randomUUID(), payload })
      .expect(202);
    let pending = await db.eventDelivery.findFirst({
      where: { event: { operationId, version: 1 }, status: 'RETRY_WAIT' },
    });
    const deadline = Date.now() + 10000;
    while (!pending && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      pending = await db.eventDelivery.findFirst({
        where: { event: { operationId, version: 1 }, status: 'RETRY_WAIT' },
      });
    }
    expect(pending).not.toBeNull();
    await instance.app.close();
    available = true;
    await db.$executeRaw`UPDATE event_deliveries SET next_attempt_at=now() WHERE id=${pending!.id}::uuid`;
    instance = await createEmulator(env);
    await instance.app.init();
    const retryDeadline = Date.now() + 10000;
    while (
      (await db.eventDelivery.findUniqueOrThrow({ where: { id: pending!.id } }))
        .status !== 'DELIVERED' &&
      Date.now() < retryDeadline
    )
      await new Promise((resolve) => setTimeout(resolve, 50));
    expect(
      (await db.eventDelivery.findUniqueOrThrow({ where: { id: pending!.id } }))
        .status,
    ).toBe('DELIVERED');
    const replayed = received.filter(
      (event) => event.operationId === operationId && event.version === 1,
    );
    expect(replayed.length).toBeGreaterThanOrEqual(2);
    expect(new Set(replayed.map((event) => event.eventId)).size).toBe(1);
  } finally {
    await instance.app.close();
    await new Promise<void>((resolve, reject) =>
      receiver.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

it('does not retry a permanently rejected event delivery', async () => {
  const operationId = randomUUID();
  const receiver = createServer((_req, res) => res.writeHead(400).end());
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
    let delivery = await db.eventDelivery.findFirst({
      where: { event: { operationId, version: 1 } },
    });
    while (delivery?.status !== 'FAILED' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      delivery = await db.eventDelivery.findFirst({
        where: { event: { operationId, version: 1 } },
      });
    }
    expect(delivery).toMatchObject({ status: 'FAILED', attempts: 1 });
  } finally {
    await other.app.close();
    await new Promise<void>((resolve, reject) =>
      receiver.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

it('retains a failed event after the final automatic delivery attempt', async () => {
  const operationId = randomUUID();
  await request(app.getHttpServer())
    .post('/api/operations')
    .send({ operationId, attemptId: randomUUID(), payload })
    .expect(202);
  const event = await db.externalEvent.findUniqueOrThrow({
    where: { operationId_version: { operationId, version: 1 } },
  });
  await db.eventDelivery.updateMany({
    where: { eventId: event.eventId },
    data: { attempts: 7 },
  });
  const receiver = createServer((_req, res) => res.writeHead(503).end());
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
    const deadline = Date.now() + 5000;
    let delivery = await db.eventDelivery.findFirstOrThrow({
      where: { eventId: event.eventId },
    });
    while (delivery.status !== 'FAILED' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      delivery = await db.eventDelivery.findUniqueOrThrow({
        where: { id: delivery.id },
      });
    }
    expect(delivery).toMatchObject({ status: 'FAILED', attempts: 8 });
    expect(
      await db.externalEvent.findUnique({ where: { eventId: event.eventId } }),
    ).not.toBeNull();
    expect(
      await db.eventDeliveryAttempt.count({
        where: { deliveryId: delivery.id, status: 'ERROR' },
      }),
    ).toBe(1);
  } finally {
    await other.app.close();
    await new Promise<void>((resolve, reject) =>
      receiver.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
