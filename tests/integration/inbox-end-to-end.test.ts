import { randomUUID } from 'node:crypto';
import { createEmulator } from '../../apps/emulator/dist/app';
import { createWorker } from '../../apps/worker/dist/app';
import { createDatabase as createEmulatorDatabase } from '../../packages/emulator-db/dist';
import { testDatabaseUrl, testServiceEnv } from './fixtures';
import { removeEmulatorOperations } from './emulator-fixture';
import { setupInbox, testInboxSecret } from './inbox-fixture';

const fixtures = setupInbox();

beforeAll(async () => {
  await fixtures.app.listen(0, '127.0.0.1');
});

async function waitForExecution(
  taskId: string,
  expectedStatus: 'SUCCEEDED' | 'REJECTED',
  timeoutMs = 15_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const task = await fixtures.db.task.findUniqueOrThrow({
      where: { id: taskId },
    });
    if (task.executionStatus === expectedStatus) return task;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  throw new Error(`Timed out waiting for ${expectedStatus}`);
}

it('completes real Worker -> Emulator -> API Inbox loops for NORMAL, DUPLICATE, OUT_OF_ORDER, DROP_RESPONSE, and REJECT', async () => {
  const apiUrl = await fixtures.app.getUrl();
  const externalDb = createEmulatorDatabase(testDatabaseUrl('emulator'));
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

  const createdOperationIds: string[] = [];
  const scenarioIds: string[] = [];

  try {
    const runScenario = async (
      mode:
        | 'NORMAL'
        | 'DUPLICATE_EVENT'
        | 'OUT_OF_ORDER'
        | 'DROP_RESPONSE'
        | 'REJECT_OPERATION',
      expected: 'SUCCEEDED' | 'REJECTED',
    ) => {
      const scenarioId = randomUUID();
      scenarioIds.push(scenarioId);
      await externalDb.$executeRaw`
        INSERT INTO fault_scenarios (id, mode, remaining)
        VALUES (${scenarioId}::uuid, ${mode}, 1)`;
      const task = await fixtures.createTask(`E2E-${mode}`).expect(201);
      createdOperationIds.push(task.body.operationId);
      const confirmed = await waitForExecution(task.body.id, expected);
      expect(confirmed.lastEventVersion).toBe(2);
      const execCount = await externalDb.executionRecord.count({
        where: { operationId: task.body.operationId },
      });
      expect(execCount).toBe(expected === 'SUCCEEDED' ? 1 : 0);
      if (mode === 'OUT_OF_ORDER') {
        let staleVerified = false;
        const deadline = Date.now() + 8000;
        while (Date.now() < deadline) {
          const events = await fixtures.db.inboxEvent.findMany({
            where: { taskId: task.body.id },
          });
          if (events.length === 2) {
            expect(events.find((e) => e.version === 1)?.outcome).toBe('STALE');
            expect(events.find((e) => e.version === 2)?.outcome).toBe(
              'APPLIED',
            );
            staleVerified = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 60));
        }
        expect(staleVerified).toBe(true);
      }
      return confirmed;
    };

    await runScenario('NORMAL', 'SUCCEEDED');
    await runScenario('DUPLICATE_EVENT', 'SUCCEEDED');
    await runScenario('OUT_OF_ORDER', 'SUCCEEDED');
    await runScenario('DROP_RESPONSE', 'SUCCEEDED');
    await runScenario('REJECT_OPERATION', 'REJECTED');
  } finally {
    await worker.app.close();
    await emulator.app.close();
    if (createdOperationIds.length > 0) {
      await removeEmulatorOperations(externalDb, createdOperationIds);
    }
    if (scenarioIds.length > 0) {
      await externalDb.faultScenario.updateMany({
        where: { id: { in: scenarioIds } },
        data: { remaining: 0 },
      });
      await externalDb.faultScenario.deleteMany({
        where: { id: { in: scenarioIds } },
      });
    }
    await externalDb.$disconnect();
  }
});

it('fails fast on invalid EMULATOR_EVENT_SECRET and stops retrying on 401 mismatch', async () => {
  await expect(
    createEmulator({
      ...testServiceEnv('emulator'),
      EMULATOR_EVENT_URL: 'http://127.0.0.1:3000/api/inbox/events',
      EMULATOR_EVENT_SECRET: 'too-short',
    }),
  ).rejects.toThrow('Invalid emulator event secret');

  const apiUrl = await fixtures.app.getUrl();
  const externalDb = createEmulatorDatabase(testDatabaseUrl('emulator'));
  const emulator = await createEmulator({
    ...testServiceEnv('emulator'),
    EMULATOR_EVENT_URL: `${apiUrl}/api/inbox/events`,
    EMULATOR_EVENT_SECRET: 'mismatched-valid-secret-at-least-32-chars!!',
  });
  await emulator.app.listen(0, '127.0.0.1');
  const emulatorUrl = await emulator.app.getUrl();
  const worker = await createWorker({
    ...testServiceEnv('main'),
    WORKER_DELIVERY_ENABLED: 'true',
    WORKER_DELIVERY_URL: `${emulatorUrl}/api/operations`,
  });
  await worker.app.init();

  const task = await fixtures.createTask('Secret mismatch').expect(201);
  try {
    let failedOn401 = false;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const deliveries = await externalDb.eventDelivery.findMany({
        where: { event: { operationId: task.body.operationId } },
        include: { history: true },
      });
      if (
        deliveries.length >= 1 &&
        deliveries.every((d) => d.status === 'FAILED')
      ) {
        expect(deliveries.every((d) => d.attempts === 1)).toBe(true);
        expect(
          deliveries.every(
            (d) => d.history.length === 1 && d.history[0]?.httpStatus === 401,
          ),
        ).toBe(true);
        failedOn401 = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    expect(failedOn401).toBe(true);
    expect(
      await fixtures.db.inboxEvent.count({ where: { taskId: task.body.id } }),
    ).toBe(0);
  } finally {
    await worker.app.close();
    await emulator.app.close();
    await removeEmulatorOperations(externalDb, [task.body.operationId]);
    await externalDb.$disconnect();
  }
});
