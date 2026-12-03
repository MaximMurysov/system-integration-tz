import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createEmulator } from '../../apps/emulator/dist/app';
import { createWorker } from '../../apps/worker/dist/app';
import { createDatabase as createEmulatorDatabase } from '../../packages/emulator-db/dist';
import { removeEmulatorOperations } from './emulator-fixture';
import {
  insertFaultScenario,
  reservePort,
  waitUntil,
} from './f09-resilience-helpers';
import { testDatabaseUrl, testServiceEnv } from './fixtures';
import { setupInbox, testInboxSecret } from './inbox-fixture';

const fixtures = setupInbox();
const externalDb = createEmulatorDatabase(testDatabaseUrl('emulator'));
const createdOps: string[] = [];
const createdScenarios: string[] = [];

beforeAll(async () => {
  await fixtures.app.listen(0, '127.0.0.1');
});

afterAll(async () => {
  if (createdOps.length > 0) {
    await removeEmulatorOperations(externalDb, createdOps);
  }
  if (createdScenarios.length > 0) {
    await externalDb.faultScenario.updateMany({
      where: { id: { in: createdScenarios } },
      data: { remaining: 0 },
    });
    await externalDb.faultScenario.deleteMany({
      where: { id: { in: createdScenarios } },
    });
  }
  await externalDb.$disconnect();
});

it('T01: recovers Worker SIGKILL mid-flight during DROP_RESPONSE with single execution', async () => {
  const apiUrl = await fixtures.app.getUrl();
  const emulator = await createEmulator({
    ...testServiceEnv('emulator'),
    EMULATOR_EVENT_URL: `${apiUrl}/api/inbox/events`,
    EMULATOR_EVENT_SECRET: testInboxSecret,
  });
  await emulator.app.listen(0, '127.0.0.1');
  const emulatorUrl = await emulator.app.getUrl();

  await insertFaultScenario(externalDb, createdScenarios, 'DROP_RESPONSE');
  const taskRes = await fixtures.createTask('F09-T01-SIGKILL').expect(201);
  const taskId: string = taskRes.body.id;
  const opId: string = taskRes.body.operationId;
  createdOps.push(opId);

  const startWorkerChild = (port: number) =>
    spawn(process.execPath, ['apps/worker/dist/main.js'], {
      env: {
        ...testServiceEnv('main'),
        HOST: '127.0.0.1',
        PORT: String(port),
        WORKER_DELIVERY_ENABLED: 'true',
        WORKER_DELIVERY_URL: `${emulatorUrl}/api/operations`,
      },
      stdio: 'ignore',
    });

  let child = startWorkerChild(await reservePort());
  try {
    await waitUntil(
      async () => {
        const extOp = await externalDb.externalOperation.findUnique({
          where: { operationId: opId },
        });
        return extOp ? true : false;
      },
      'T01 operation received in emulator-db',
      20_000,
      15,
    );

    const exit = once(child, 'exit');
    child.kill('SIGKILL');
    await exit;

    const midOutbox = await fixtures.db.outbox.findUniqueOrThrow({
      where: { taskId },
    });
    expect(midOutbox.status).not.toBe('DELIVERED');

    if (midOutbox.status === 'SENDING') {
      await fixtures.db.$executeRaw`
        UPDATE outbox SET lease_until = clock_timestamp() - INTERVAL '1 second'
        WHERE task_id = ${taskId}::uuid AND status = 'SENDING'`;
    } else if (midOutbox.status === 'RETRY_WAIT') {
      await fixtures.db.$executeRaw`
        UPDATE outbox SET next_attempt_at = clock_timestamp()
        WHERE task_id = ${taskId}::uuid AND status = 'RETRY_WAIT'`;
    }

    child = startWorkerChild(await reservePort());
    let lastState = '';
    const done = await waitUntil(
      async () => {
        const t = await fixtures.db.task.findUniqueOrThrow({
          where: { id: taskId },
          include: { outbox: { include: { attempts: true } } },
        });
        lastState = `exec=${t.executionStatus},outbox=${t.outbox?.status},attempts=${t.outbox?.attempts.length}`;
        if (t.outbox?.status === 'RETRY_WAIT') {
          await fixtures.db.$executeRaw`
            UPDATE outbox SET next_attempt_at = clock_timestamp()
            WHERE task_id = ${taskId}::uuid AND status = 'RETRY_WAIT'`;
        }
        return t.executionStatus === 'SUCCEEDED' &&
          t.outbox?.status === 'DELIVERED'
          ? t
          : false;
      },
      () => `T01 SUCCEEDED + DELIVERED (last: ${lastState})`,
    );

    expect(done.lastEventVersion).toBe(2);
    expect(done.outbox!.attempts.length).toBeGreaterThanOrEqual(2);
    expect(new Set(done.outbox!.attempts.map((a) => a.id)).size).toBe(
      done.outbox!.attempts.length,
    );
    expect(
      await externalDb.executionRecord.count({ where: { operationId: opId } }),
    ).toBe(1);
  } finally {
    if (child.exitCode === null) {
      const exit = once(child, 'exit');
      child.kill('SIGTERM');
      await Promise.race([exit, delay(2000)]);
    }
    await emulator.app.close();
  }
});

it('T04: preserves SUCCEEDED when v2 result arrives at Inbox before Worker receives HTTP ACK', async () => {
  const apiUrl = await fixtures.app.getUrl();
  const emulator = await createEmulator({
    ...testServiceEnv('emulator'),
    EMULATOR_EVENT_URL: `${apiUrl}/api/inbox/events`,
    EMULATOR_EVENT_SECRET: testInboxSecret,
  });
  await emulator.app.listen(0, '127.0.0.1');
  const emulatorUrl = await emulator.app.getUrl();
  const worker = await createWorker({
    ...testServiceEnv('main'),
    WORKER_DELIVERY_ENABLED: 'true',
    WORKER_DELIVERY_URL: `${emulatorUrl}/api/operations`,
  });
  await worker.app.init();

  try {
    await insertFaultScenario(externalDb, createdScenarios, 'DROP_RESPONSE');
    const taskRes = await fixtures
      .createTask('F09-T04-V2-BEFORE-ACK')
      .expect(201);
    const taskId: string = taskRes.body.id;
    const opId: string = taskRes.body.operationId;
    createdOps.push(opId);

    const seenResultBeforeAck = await waitUntil(
      async () => {
        const t = await fixtures.db.task.findUniqueOrThrow({
          where: { id: taskId },
          include: { outbox: true },
        });
        return t.executionStatus === 'SUCCEEDED' &&
          t.outbox?.status !== 'DELIVERED'
          ? true
          : false;
      },
      'T04 SUCCEEDED before outbox DELIVERED',
      20_000,
      15,
    );
    expect(seenResultBeforeAck).toBe(true);

    const finalTask = await waitUntil(async () => {
      const t = await fixtures.db.task.findUniqueOrThrow({
        where: { id: taskId },
        include: { outbox: { include: { attempts: true } } },
      });
      return t.outbox?.status === 'DELIVERED' ? t : false;
    }, 'T04 outbox DELIVERED after retry');

    expect(finalTask.executionStatus).toBe('SUCCEEDED');
    expect(finalTask.lastEventVersion).toBe(2);
    expect(finalTask.outbox!.attempts.length).toBeGreaterThanOrEqual(2);
    expect(finalTask.confirmedAt!.getTime()).toBeLessThanOrEqual(
      finalTask.outbox!.deliveredAt!.getTime(),
    );
    expect(
      await externalDb.executionRecord.count({ where: { operationId: opId } }),
    ).toBe(1);
  } finally {
    await worker.app.close();
    await emulator.app.close();
  }
});
