import { randomUUID } from 'node:crypto';
import { createApi } from '../../apps/api/dist/app';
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

it('T02: delivers Emulator events after API restart during delivery attempt', async () => {
  const apiPort = await reservePort();
  const apiEnv = {
    ...testServiceEnv('main'),
    INBOX_ENABLED: 'true',
    INBOX_WEBHOOK_SECRET: testInboxSecret,
  };
  const api1 = await createApi(apiEnv);
  await api1.app.listen(apiPort, '127.0.0.1');
  let api1Open = true;

  const emulator = await createEmulator({
    ...testServiceEnv('emulator'),
    EMULATOR_EVENT_URL: `http://127.0.0.1:${apiPort}/api/inbox/events`,
    EMULATOR_EVENT_SECRET: testInboxSecret,
  });
  await emulator.app.listen(0, '127.0.0.1');
  const emulatorUrl = await emulator.app.getUrl();

  let api2: Awaited<ReturnType<typeof createApi>> | undefined;
  try {
    const taskRes = await fixtures
      .createTask('F09-T02-API-RESTART')
      .expect(201);
    const taskId: string = taskRes.body.id;
    const opId: string = taskRes.body.operationId;
    createdOps.push(opId);

    await api1.app.close();
    api1Open = false;

    const resp = await fetch(`${emulatorUrl}/api/operations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationId: opId,
        attemptId: randomUUID(),
        payload: { title: 'F09-T02-API-RESTART', description: 'T02 restart' },
      }),
    });
    expect(resp.status).toBe(202);

    await waitUntil(async () => {
      const delivery = await externalDb.eventDelivery.findFirst({
        where: { event: { operationId: opId, version: 2 } },
      });
      return delivery &&
        delivery.attempts >= 1 &&
        delivery.status !== 'DELIVERED'
        ? delivery
        : false;
    }, 'T02 failed event delivery attempt while API is down');

    api2 = await createApi(apiEnv);
    await api2.app.listen(apiPort, '127.0.0.1');

    const done = await waitUntil(async () => {
      const t = await fixtures.db.task.findUniqueOrThrow({
        where: { id: taskId },
      });
      return t.executionStatus === 'SUCCEEDED' ? t : false;
    }, 'T02 SUCCEEDED after API restart');

    expect(done.lastEventVersion).toBe(2);
    expect(
      await externalDb.executionRecord.count({ where: { operationId: opId } }),
    ).toBe(1);
  } finally {
    await emulator.app.close();
    if (api1Open) await api1.app.close();
    if (api2) await api2.app.close();
  }
});

it('T03: persists Emulator operation across Emulator restart during DELAYED_EVENT', async () => {
  const apiUrl = await fixtures.app.getUrl();
  const emuPort = await reservePort();
  const emuEnv = {
    ...testServiceEnv('emulator'),
    EMULATOR_EVENT_URL: `${apiUrl}/api/inbox/events`,
    EMULATOR_EVENT_SECRET: testInboxSecret,
  };
  const emu1 = await createEmulator(emuEnv);
  await emu1.app.listen(emuPort, '127.0.0.1');
  let emu1Open = true;

  let emu2: Awaited<ReturnType<typeof createEmulator>> | undefined;
  const worker = await createWorker({
    ...testServiceEnv('main'),
    WORKER_DELIVERY_ENABLED: 'true',
    WORKER_DELIVERY_URL: `http://127.0.0.1:${emuPort}/api/operations`,
  });
  await worker.app.init();

  try {
    await insertFaultScenario(externalDb, createdScenarios, 'DELAYED_EVENT', {
      delayMs: 2500,
    });
    const taskRes = await fixtures
      .createTask('F09-T03-EMU-RESTART')
      .expect(201);
    const taskId: string = taskRes.body.id;
    const opId: string = taskRes.body.operationId;
    createdOps.push(opId);

    await waitUntil(async () => {
      const op = await externalDb.externalOperation.findUnique({
        where: { operationId: opId },
      });
      return op ?? false;
    }, 'T03 operation accepted in emulator-db');

    await emu1.app.close();
    emu1Open = false;

    emu2 = await createEmulator(emuEnv);
    await emu2.app.listen(emuPort, '127.0.0.1');

    const done = await waitUntil(async () => {
      const t = await fixtures.db.task.findUniqueOrThrow({
        where: { id: taskId },
      });
      return t.executionStatus === 'SUCCEEDED' ? t : false;
    }, 'T03 SUCCEEDED after Emulator restart');

    expect(done.lastEventVersion).toBe(2);
    expect(
      await externalDb.executionRecord.count({ where: { operationId: opId } }),
    ).toBe(1);
  } finally {
    await worker.app.close();
    if (emu1Open) await emu1.app.close();
    if (emu2) await emu2.app.close();
  }
});
