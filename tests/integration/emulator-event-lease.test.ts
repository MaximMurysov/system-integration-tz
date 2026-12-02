import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import request from 'supertest';
import { createEmulator } from '../../apps/emulator/dist/app';
import { createDatabase } from '../../packages/emulator-db/dist';
import { testDatabaseUrl, testServiceEnv } from './fixtures';
import { removeEmulatorOperations } from './emulator-fixture';

it('rejects stale finalization after a row lock delays it beyond lease expiry', async () => {
  const operationId = randomUUID();
  const db = createDatabase(testDatabaseUrl('emulator'));
  const producer = await createEmulator(testServiceEnv('emulator'));
  await producer.app.init();
  let signalFirst!: (value: {
    eventId: string;
    response: ServerResponse;
  }) => void;
  const first = new Promise<{ eventId: string; response: ServerResponse }>(
    (resolve) => {
      signalFirst = resolve;
    },
  );
  let targetId = '';
  let targetRequests = 0;
  const receiver = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const event = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        operationId: string;
        eventId: string;
      };
      if (event.operationId === operationId && !targetId) {
        targetId = event.eventId;
        targetRequests++;
        signalFirst({ eventId: event.eventId, response: res });
      } else {
        if (event.eventId === targetId) targetRequests++;
        res.writeHead(204).end();
      }
    });
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  const address = receiver.address();
  if (!address || typeof address === 'string')
    throw new Error('Missing receiver port');
  const sender = await createEmulator({
    ...testServiceEnv('emulator'),
    EMULATOR_EVENT_URL: `http://127.0.0.1:${address.port}/events`,
  });
  await sender.app.init();
  try {
    await request(producer.app.getHttpServer())
      .post('/api/operations')
      .send({
        operationId,
        attemptId: randomUUID(),
        payload: { title: 'Lease', description: 'Fence' },
      })
      .expect(202);
    const arrived = await Promise.race([
      first,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('No first event')), 5000),
      ),
    ]);
    const delivery = await db.eventDelivery.findFirstOrThrow({
      where: { eventId: arrived.eventId },
    });
    await db.$transaction(
      async (tx) => {
        await tx.$executeRaw`UPDATE event_deliveries SET lease_until=clock_timestamp()+interval '400 milliseconds' WHERE id=${delivery.id}::uuid`;
        arrived.response.writeHead(204).end();
        await new Promise((resolve) => setTimeout(resolve, 800));
      },
      { timeout: 10000 },
    );
    const deadline = Date.now() + 5000;
    let saved = await db.eventDelivery.findUniqueOrThrow({
      where: { id: delivery.id },
      include: { history: { orderBy: { attemptNumber: 'asc' } } },
    });
    while (
      Date.now() < deadline &&
      (targetRequests < 2 || saved.status !== 'DELIVERED')
    ) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      saved = await db.eventDelivery.findUniqueOrThrow({
        where: { id: delivery.id },
        include: { history: { orderBy: { attemptNumber: 'asc' } } },
      });
    }
    expect(targetRequests).toBe(2);
    expect(saved.status).toBe('DELIVERED');
    expect(saved.history.map((attempt) => attempt.status)).toEqual([
      'LEASE_EXPIRED',
      'DELIVERED',
    ]);
  } finally {
    await sender.app.close();
    await producer.app.close();
    await removeEmulatorOperations(db, [operationId]);
    await db.$disconnect();
    receiver.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      receiver.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

it('marks the final expired lease and its attempt as failed without deleting the event', async () => {
  const operationId = randomUUID();
  const db = createDatabase(testDatabaseUrl('emulator'));
  const producer = await createEmulator(testServiceEnv('emulator'));
  await producer.app.init();
  try {
    await request(producer.app.getHttpServer())
      .post('/api/operations')
      .send({
        operationId,
        attemptId: randomUUID(),
        payload: { title: 'Final lease', description: 'Recovery' },
      })
      .expect(202);
    const event = await db.externalEvent.findUniqueOrThrow({
      where: { operationId_version: { operationId, version: 1 } },
      include: { deliveries: true },
    });
    const delivery = event.deliveries[0]!;
    const token = randomUUID();
    await db.$transaction([
      db.eventDelivery.update({
        where: { id: delivery.id },
        data: {
          status: 'SENDING',
          attempts: 8,
          leaseToken: token,
          leaseUntil: new Date(0),
        },
      }),
      db.eventDeliveryAttempt.create({
        data: {
          id: token,
          deliveryId: delivery.id,
          attemptNumber: 8,
          status: 'IN_PROGRESS',
        },
      }),
    ]);
    const sender = await createEmulator({
      ...testServiceEnv('emulator'),
      EMULATOR_EVENT_URL: 'http://127.0.0.1:9/events',
    });
    await sender.app.init();
    try {
      const deadline = Date.now() + 5000;
      let saved = await db.eventDelivery.findUniqueOrThrow({
        where: { id: delivery.id },
        include: { history: true },
      });
      while (Date.now() < deadline && saved.status !== 'FAILED') {
        await new Promise((resolve) => setTimeout(resolve, 50));
        saved = await db.eventDelivery.findUniqueOrThrow({
          where: { id: delivery.id },
          include: { history: true },
        });
      }
      expect(saved.status).toBe('FAILED');
      expect(saved.history[0]?.status).toBe('LEASE_EXPIRED');
      expect(
        await db.externalEvent.findUnique({
          where: { eventId: event.eventId },
        }),
      ).not.toBeNull();
    } finally {
      await sender.app.close();
    }
  } finally {
    await producer.app.close();
    await removeEmulatorOperations(db, [operationId]);
    await db.$disconnect();
  }
});
