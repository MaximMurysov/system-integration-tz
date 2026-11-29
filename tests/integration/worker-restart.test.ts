import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { setupTasks } from './tasks-fixture';
import { testServiceEnv } from './fixtures';

const { create, db } = setupTasks();

it.each(['before ACK', 'after ACK'])(
  'recovers a process terminated %s',
  async (timing) => {
    const task = await create(randomUUID()).expect(201);
    let signalRequest!: () => void;
    const firstRequest = new Promise<void>((resolve) => {
      signalRequest = resolve;
    });
    let count = 0;
    const requests: { operationId: string; attemptId: string }[] = [];
    let sendFirstAck!: () => void;
    const http = createHttpServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString()) as {
        operationId: string;
        attemptId: string;
      };
      count++;
      requests.push(body);
      if (count === 1) {
        sendFirstAck = () => {
          res.writeHead(202, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              operationId: body.operationId,
              attemptId: body.attemptId,
              accepted: true,
            }),
          );
        };
        signalRequest();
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
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    const httpAddress = http.address();
    if (!httpAddress || typeof httpAddress === 'string')
      throw new Error('Missing HTTP port');
    const reserve = createTcpServer();
    await new Promise<void>((resolve) =>
      reserve.listen(0, '127.0.0.1', resolve),
    );
    const address = reserve.address();
    if (!address || typeof address === 'string')
      throw new Error('Missing worker port');
    const port = address.port;
    await new Promise<void>((resolve, reject) =>
      reserve.close((error) => (error ? reject(error) : resolve())),
    );
    const start = () =>
      spawn(process.execPath, ['apps/worker/dist/main.js'], {
        env: {
          ...testServiceEnv('main'),
          HOST: '127.0.0.1',
          PORT: String(port),
          WORKER_DELIVERY_ENABLED: 'true',
          WORKER_DELIVERY_URL: `http://127.0.0.1:${httpAddress.port}/api/operations`,
        },
        stdio: 'ignore',
      });
    let child = start();
    try {
      await Promise.race([
        firstRequest,
        delay(8000).then(() => {
          throw new Error('Worker did not send');
        }),
      ]);
      const outbox = await db.outbox.findUniqueOrThrow({
        where: { taskId: task.body.id },
      });
      if (timing === 'after ACK') {
        await db.$transaction(
          async (tx) => {
            await tx.$queryRaw`SELECT id FROM outbox WHERE id = ${outbox.id}::uuid FOR UPDATE`;
            sendFirstAck();
            const deadline = Date.now() + 4000;
            let waiting = false;
            while (Date.now() < deadline) {
              const rows = await tx.$queryRaw<
                { waiting: boolean }[]
              >`SELECT EXISTS (SELECT 1 FROM pg_locks WHERE NOT granted) AS waiting`;
              if (rows[0]?.waiting) {
                waiting = true;
                break;
              }
              await delay(15);
            }
            expect(waiting).toBe(true);
            const exit = once(child, 'exit');
            child.kill('SIGKILL');
            await exit;
          },
          { timeout: 8000 },
        );
      } else {
        const exit = once(child, 'exit');
        child.kill('SIGKILL');
        await exit;
      }
      await db.$executeRaw`UPDATE outbox SET lease_until = clock_timestamp() - interval '1 second' WHERE id = ${outbox.id}::uuid`;
      child = start();
      let delivered = false;
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const current = await db.outbox.findUniqueOrThrow({
          where: { id: outbox.id },
        });
        if (current.status === 'RETRY_WAIT')
          await db.$executeRaw`UPDATE outbox SET next_attempt_at = clock_timestamp() WHERE id = ${outbox.id}::uuid AND status = 'RETRY_WAIT'`;
        if (current.status === 'DELIVERED') {
          delivered = true;
          break;
        }
        await delay(30);
      }
      expect(delivered).toBe(true);
      const result = await db.outbox.findUniqueOrThrow({
        where: { id: outbox.id },
        include: { attempts: { orderBy: { attemptNumber: 'asc' } } },
      });
      expect(result.attempts.map((a) => a.status)).toEqual([
        'LEASE_EXPIRED',
        'ACKNOWLEDGED',
      ]);
      expect(requests).toHaveLength(2);
      expect(requests[0]?.operationId).toBe(requests[1]?.operationId);
      expect(requests[0]?.attemptId).not.toBe(requests[1]?.attemptId);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exit = once(child, 'exit');
        child.kill('SIGKILL');
        await exit;
      }
      http.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        http.close((error) => (error ? reject(error) : resolve())),
      );
      await db.deliveryAttempt.deleteMany({
        where: { outbox: { taskId: task.body.id } },
      });
    }
  },
);
