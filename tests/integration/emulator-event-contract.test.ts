import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import request from 'supertest';
import { createEmulator } from '../../apps/emulator/dist/app';
import { createDatabase } from '../../packages/emulator-db/dist';
import { testDatabaseUrl, testServiceEnv } from './fixtures';
import { removeEmulatorOperations } from './emulator-fixture';

type Event = {
  operationId: string;
  version: number;
  status: string;
  result?: unknown;
};

it('echoes the original UUID in ACK but uses one canonical UUID across events', async () => {
  const inputId = randomUUID().toUpperCase();
  const db = createDatabase(testDatabaseUrl('emulator'));
  const attemptId = randomUUID().toUpperCase();
  const received: Event[] = [];
  const receiver = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      received.push(
        JSON.parse(Buffer.concat(chunks).toString('utf8')) as Event,
      );
      res.writeHead(204).end();
    });
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  const address = receiver.address();
  if (!address || typeof address === 'string')
    throw new Error('Missing receiver port');
  const emulator = await createEmulator({
    ...testServiceEnv('emulator'),
    EMULATOR_EVENT_URL: `http://127.0.0.1:${address.port}/events`,
  });
  await emulator.app.init();
  try {
    await request(emulator.app.getHttpServer())
      .post('/api/operations')
      .send({
        operationId: inputId,
        attemptId,
        payload: { title: 'Case', description: 'UUID' },
      })
      .expect(202, { operationId: inputId, attemptId, accepted: true });
    const deadline = Date.now() + 5000;
    while (
      Date.now() < deadline &&
      received.filter(
        (event) => event.operationId.toLowerCase() === inputId.toLowerCase(),
      ).length < 2
    )
      await new Promise((resolve) => setTimeout(resolve, 50));
    const matching = received.filter(
      (event) => event.operationId.toLowerCase() === inputId.toLowerCase(),
    );
    expect(matching).toHaveLength(2);
    expect(new Set(matching.map((event) => event.operationId))).toEqual(
      new Set([inputId.toLowerCase()]),
    );
    expect(new Set(matching.map((event) => event.version))).toEqual(
      new Set([1, 2]),
    );
  } finally {
    await emulator.app.close();
    await removeEmulatorOperations(db, [inputId.toLowerCase()]);
    await db.$disconnect();
    await new Promise<void>((resolve, reject) =>
      receiver.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

it('sends a stable rejection result without recording a successful effect', async () => {
  const operationId = randomUUID();
  const db = createDatabase(testDatabaseUrl('emulator'));
  const scenarioId = randomUUID();
  const received: Event[] = [];
  const receiver = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      received.push(
        JSON.parse(Buffer.concat(chunks).toString('utf8')) as Event,
      );
      res.writeHead(204).end();
    });
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  const address = receiver.address();
  if (!address || typeof address === 'string')
    throw new Error('Missing receiver port');
  await db.$executeRaw`INSERT INTO fault_scenarios (id, mode, remaining) VALUES (${scenarioId}::uuid, 'REJECT_OPERATION', 1)`;
  const emulator = await createEmulator({
    ...testServiceEnv('emulator'),
    EMULATOR_EVENT_URL: `http://127.0.0.1:${address.port}/events`,
  });
  await emulator.app.init();
  try {
    await request(emulator.app.getHttpServer())
      .post('/api/operations')
      .send({
        operationId,
        attemptId: randomUUID(),
        payload: { title: 'Reject', description: 'Test' },
      })
      .expect(202);
    const deadline = Date.now() + 5000;
    while (
      Date.now() < deadline &&
      !received.some(
        (event) => event.operationId === operationId && event.version === 2,
      )
    )
      await new Promise((resolve) => setTimeout(resolve, 50));
    expect(received).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          operationId,
          version: 2,
          status: 'REJECTED',
          result: { code: 'REJECTED_BY_SCENARIO' },
        }),
      ]),
    );
    expect(await db.executionRecord.count({ where: { operationId } })).toBe(0);
  } finally {
    await emulator.app.close();
    await removeEmulatorOperations(db, [operationId]);
    await db.faultScenario.updateMany({
      where: { id: scenarioId },
      data: { remaining: 0 },
    });
    await db.faultScenario.deleteMany({ where: { id: scenarioId } });
    await db.$disconnect();
    await new Promise<void>((resolve, reject) =>
      receiver.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
