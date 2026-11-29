import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { DeliveryClient } from '../../apps/worker/dist/delivery-client';
import { OutboxRepository } from '../../apps/worker/dist/outbox-repository';
import { WorkerService } from '../../apps/worker/dist/worker-service';
import { setupTasks } from './tasks-fixture';
import { testCompose, testDatabaseUrl } from './fixtures';
import { createDatabase } from '../../packages/main-db/dist';

const { create, db } = setupTasks();

it('finalizes an invalid HTTP status without waiting for lease recovery', async () => {
  const task = await create(randomUUID()).expect(201);
  const server = createServer((_req, res) => {
    res.writeHead(600);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Missing HTTP port');
  const repository = new OutboxRepository(db);
  try {
    const claim = await repository.claim();
    if (!claim) throw new Error('Expected claim');
    const result = await new DeliveryClient(
      `http://127.0.0.1:${address.port}/api/operations`,
    ).send({
      operationId: claim.operationId,
      attemptId: claim.attemptId,
      payload: { title: claim.title, description: claim.description },
    });
    expect(result).toEqual({
      kind: 'permanent',
      errorCode: 'INVALID_HTTP_STATUS',
    });
    if (result.kind === 'ack') throw new Error('Expected error');
    expect(
      await repository.fail(
        claim,
        false,
        result.errorCode,
        0,
        5,
        result.httpStatus,
      ),
    ).toBe(true);
    const outbox = await db.outbox.findUniqueOrThrow({
      where: { taskId: task.body.id },
      include: { attempts: true },
    });
    expect(outbox.status).toBe('FAILED');
    expect(outbox.attempts[0]).toMatchObject({
      status: 'PERMANENT_ERROR',
      httpStatus: null,
      errorCode: 'INVALID_HTTP_STATUS',
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await db.deliveryAttempt.deleteMany({
      where: { outbox: { taskId: task.body.id } },
    });
  }
});

it.each(['unavailable', 'lost-response'])(
  'retries %s with a stable operation and a fresh attempt',
  async (scenario) => {
    const task = await create(randomUUID()).expect(201);
    const requests: { operationId: string; attemptId: string }[] = [];
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString()) as {
        operationId: string;
        attemptId: string;
      };
      requests.push(body);
      if (requests.length === 1) {
        if (scenario === 'lost-response') {
          req.socket.destroy();
          return;
        }
        res.writeHead(503);
        res.end();
        return;
      }
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          operationId: body.operationId,
          attemptId: body.attemptId,
          accepted: true,
        }),
      );
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('Missing test server port');
    const worker = new WorkerService(
      new OutboxRepository(db),
      new DeliveryClient(`http://127.0.0.1:${address.port}/api/operations`),
      20,
    );
    worker.onModuleInit();
    try {
      const deadline = Date.now() + 5000;
      let accelerated = false;
      let delivered = false;
      while (Date.now() < deadline) {
        const outbox = await db.outbox.findUniqueOrThrow({
          where: { taskId: task.body.id },
        });
        if (outbox.status === 'RETRY_WAIT' && !accelerated) {
          expect(outbox.nextAttemptAt).not.toBeNull();
          await db.$executeRaw`UPDATE outbox SET next_attempt_at = clock_timestamp() WHERE id = ${outbox.id}::uuid AND status = 'RETRY_WAIT'`;
          accelerated = true;
        }
        if (outbox.status === 'DELIVERED') {
          delivered = true;
          break;
        }
        await delay(20);
      }
      expect(delivered).toBe(true);
      expect(requests).toHaveLength(2);
      expect(requests[0]?.operationId).toBe(requests[1]?.operationId);
      expect(requests[0]?.attemptId).not.toBe(requests[1]?.attemptId);
      const result = await db.task.findUniqueOrThrow({
        where: { id: task.body.id },
      });
      expect(result.executionStatus).toBe('NOT_CONFIRMED');
    } finally {
      await worker.onApplicationShutdown();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
      await db.deliveryAttempt.deleteMany({
        where: { outbox: { taskId: task.body.id } },
      });
    }
  },
);

it('treats an ACK lost before database finalization as an unknown result', async () => {
  const task = await create(randomUUID()).expect(201);
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const { operationId, attemptId } = JSON.parse(
      Buffer.concat(chunks).toString(),
    ) as { operationId: string; attemptId: string };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ operationId, attemptId, accepted: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Missing test server port');
  const repository = new OutboxRepository(db);
  try {
    const claim = await repository.claim();
    if (!claim) throw new Error('Expected claim');
    const result = await new DeliveryClient(
      `http://127.0.0.1:${address.port}/api/operations`,
    ).send({
      operationId: claim.operationId,
      attemptId: claim.attemptId,
      payload: { title: claim.title, description: claim.description },
    });
    expect(result.kind).toBe('ack');
    await db.$executeRaw`UPDATE outbox SET lease_until = clock_timestamp() - interval '1 second' WHERE id = ${claim.outboxId}::uuid`;
    expect(await repository.recoverExpired(5, 0)).toBe(true);
    const saved = await db.outbox.findUniqueOrThrow({
      where: { taskId: task.body.id },
      include: { attempts: true, task: true },
    });
    expect(saved.status).toBe('RETRY_WAIT');
    expect(saved.attempts[0]?.status).toBe('LEASE_EXPIRED');
    expect(saved.task.executionStatus).toBe('NOT_CONFIRMED');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
    await db.deliveryAttempt.deleteMany({
      where: { outbox: { taskId: task.body.id } },
    });
  }
});

it('continues delivery after PostgreSQL becomes available again', async () => {
  const task = await create(randomUUID()).expect(201);
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const { operationId, attemptId } = JSON.parse(
      Buffer.concat(chunks).toString(),
    ) as { operationId: string; attemptId: string };
    res.writeHead(202, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ operationId, attemptId, accepted: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Missing HTTP port');
  const workerDb = createDatabase(testDatabaseUrl('main'));
  const worker = new WorkerService(
    new OutboxRepository(workerDb),
    new DeliveryClient(`http://127.0.0.1:${address.port}/api/operations`),
    50,
  );
  let reportError!: () => void;
  const failed = new Promise<void>((resolve) => {
    reportError = resolve;
  });
  const log = jest
    .spyOn(console, 'error')
    .mockImplementation((message: unknown) => {
      if (typeof message === 'string' && message.includes('worker_cycle_error'))
        reportError();
    });
  let stopped = false;
  try {
    testCompose('stop', 'main');
    stopped = true;
    worker.onModuleInit();
    await Promise.race([
      failed,
      delay(6000).then(() => {
        throw new Error('Worker did not observe DB outage');
      }),
    ]);
    testCompose('up', 'main');
    stopped = false;
    const fresh = createDatabase(testDatabaseUrl('main'));
    try {
      const deadline = Date.now() + 10000;
      let delivered = false;
      while (Date.now() < deadline) {
        const outbox = await fresh.outbox.findUniqueOrThrow({
          where: { taskId: task.body.id },
        });
        if (outbox.status === 'DELIVERED') {
          delivered = true;
          break;
        }
        await delay(50);
      }
      expect(delivered).toBe(true);
    } finally {
      await fresh.$disconnect();
    }
  } finally {
    if (stopped) testCompose('up', 'main');
    await worker.onApplicationShutdown();
    await workerDb.$disconnect();
    await db.$disconnect();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    log.mockRestore();
    await db.deliveryAttempt.deleteMany({
      where: { outbox: { taskId: task.body.id } },
    });
  }
});
