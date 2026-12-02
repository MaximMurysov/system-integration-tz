import { randomUUID } from 'node:crypto';
import { createEmulator } from '../../apps/emulator/dist/app';
import { createWorker } from '../../apps/worker/dist/app';
import { createDatabase as createEmulatorDatabase } from '../../packages/emulator-db/dist';
import { testDatabaseUrl, testServiceEnv } from './fixtures';
import { setupTasks } from './tasks-fixture';
import { removeEmulatorOperations } from './emulator-fixture';

const fixtures = setupTasks();

it('delivers a real worker task to the independent emulator without confirming internal execution', async () => {
  const emulator = await createEmulator(testServiceEnv('emulator'));
  const externalDb = createEmulatorDatabase(testDatabaseUrl('emulator'));
  await emulator.app.listen(0, '127.0.0.1');
  const address = await emulator.app.getUrl();
  const task = await fixtures.create(randomUUID()).expect(201);
  const worker = await createWorker({
    ...testServiceEnv('main'),
    WORKER_DELIVERY_ENABLED: 'true',
    WORKER_DELIVERY_URL: `${address}/api/operations`,
  });
  await worker.app.init();
  try {
    const deadline = Date.now() + 10000;
    let delivered = false;
    let executed = false;
    while (Date.now() < deadline) {
      const outbox = await fixtures.db.outbox.findUniqueOrThrow({
        where: { taskId: task.body.id },
      });
      delivered = outbox.status === 'DELIVERED';
      executed =
        (await externalDb.executionRecord.count({
          where: { operationId: task.body.operationId },
        })) === 1;
      if (delivered && executed) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(delivered).toBe(true);
    expect(executed).toBe(true);
    expect(
      (
        await fixtures.db.task.findUniqueOrThrow({
          where: { id: task.body.id },
        })
      ).executionStatus,
    ).toBe('NOT_CONFIRMED');
  } finally {
    await worker.app.close();
    await emulator.app.close();
    await removeEmulatorOperations(externalDb, [task.body.operationId]);
    await externalDb.$disconnect();
    await fixtures.db.deliveryAttempt.deleteMany({
      where: { outbox: { taskId: task.body.id } },
    });
  }
});

it('retries a lost acknowledgement after committed execution without a second effect', async () => {
  const externalDb = createEmulatorDatabase(testDatabaseUrl('emulator'));
  const scenarioId = randomUUID();
  await externalDb.$executeRaw`INSERT INTO fault_scenarios (id, mode, remaining) VALUES (${scenarioId}::uuid, 'DROP_RESPONSE', 1)`;
  const emulator = await createEmulator(testServiceEnv('emulator'));
  await emulator.app.listen(0, '127.0.0.1');
  const task = await fixtures.create(randomUUID()).expect(201);
  const worker = await createWorker({
    ...testServiceEnv('main'),
    WORKER_DELIVERY_ENABLED: 'true',
    WORKER_DELIVERY_URL: `${await emulator.app.getUrl()}/api/operations`,
  });
  await worker.app.init();
  try {
    let observedFailureAfterCommit = false;
    let delivered = false;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const outbox = await fixtures.db.outbox.findUniqueOrThrow({
        where: { taskId: task.body.id },
        include: { attempts: { orderBy: { attemptNumber: 'asc' } } },
      });
      if (outbox.status === 'RETRY_WAIT' && !observedFailureAfterCommit) {
        expect(
          await externalDb.executionRecord.count({
            where: { operationId: task.body.operationId },
          }),
        ).toBe(1);
        expect(outbox.attempts[0]?.status).toBe('RETRYABLE_ERROR');
        observedFailureAfterCommit = true;
        await fixtures.db
          .$executeRaw`UPDATE outbox SET next_attempt_at=now() WHERE id=${outbox.id}::uuid AND status='RETRY_WAIT'`;
      }
      if (outbox.status === 'DELIVERED') {
        expect(outbox.attempts).toHaveLength(2);
        expect(outbox.attempts[1]?.status).toBe('ACKNOWLEDGED');
        expect(outbox.attempts[0]?.id).not.toBe(outbox.attempts[1]?.id);
        delivered = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(observedFailureAfterCommit).toBe(true);
    expect(delivered).toBe(true);
    expect(
      await externalDb.executionRecord.count({
        where: { operationId: task.body.operationId },
      }),
    ).toBe(1);
    expect(
      (
        await fixtures.db.task.findUniqueOrThrow({
          where: { id: task.body.id },
        })
      ).executionStatus,
    ).toBe('NOT_CONFIRMED');
  } finally {
    await worker.app.close();
    await emulator.app.close();
    await removeEmulatorOperations(externalDb, [task.body.operationId]);
    await externalDb.faultScenario.updateMany({
      where: { id: scenarioId },
      data: { remaining: 0 },
    });
    await externalDb.faultScenario.deleteMany({ where: { id: scenarioId } });
    await externalDb.$disconnect();
    await fixtures.db.deliveryAttempt.deleteMany({
      where: { outbox: { taskId: task.body.id } },
    });
  }
});
