import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createEmulator } from '../../apps/emulator/dist/app';
import { createDatabase } from '../../packages/emulator-db/dist';
import { testDatabaseUrl, testServiceEnv } from './fixtures';
import { removeEmulatorOperations } from './emulator-fixture';

it('retains operations, execution, events and remaining fault limits across restart', async () => {
  const db = createDatabase(testDatabaseUrl('emulator'));
  const operationId = randomUUID();
  const scenarioId = randomUUID();
  await db.$executeRaw`INSERT INTO fault_scenarios (id, mode, remaining, params) VALUES (${scenarioId}::uuid, 'DELAYED_EVENT', 2, '{"delayMs":60000}'::jsonb)`;
  let instance = await createEmulator(testServiceEnv('emulator'));
  await instance.app.init();
  try {
    await request(instance.app.getHttpServer())
      .post('/api/operations')
      .send({
        operationId,
        attemptId: randomUUID(),
        payload: { title: 'Restart', description: 'Persistence' },
      })
      .expect(202);
    const deadline = Date.now() + 5000;
    while (
      Date.now() < deadline &&
      (await db.executionRecord.count({ where: { operationId } })) === 0
    )
      await new Promise((resolve) => setTimeout(resolve, 50));
    const before = await db.externalOperation.findUniqueOrThrow({
      where: { operationId },
      include: {
        execution: true,
        events: { include: { deliveries: true }, orderBy: { version: 'asc' } },
      },
    });
    expect(before.execution).not.toBeNull();
    expect(before.events).toHaveLength(2);
    expect(
      (await db.faultScenario.findUniqueOrThrow({ where: { id: scenarioId } }))
        .remaining,
    ).toBe(1);
    await instance.app.close();
    instance = await createEmulator(testServiceEnv('emulator'));
    await instance.app.init();
    expect(
      await db.externalOperation.findUniqueOrThrow({
        where: { operationId },
        include: {
          execution: true,
          events: {
            include: { deliveries: true },
            orderBy: { version: 'asc' },
          },
        },
      }),
    ).toEqual(before);
    expect(
      (await db.faultScenario.findUniqueOrThrow({ where: { id: scenarioId } }))
        .remaining,
    ).toBe(1);
    await request(instance.app.getHttpServer())
      .post('/api/operations')
      .send({
        operationId,
        attemptId: randomUUID(),
        payload: { title: 'Restart', description: 'Persistence' },
      })
      .expect(200);
    expect(await db.executionRecord.count({ where: { operationId } })).toBe(1);
  } finally {
    await db.faultScenario.updateMany({
      where: { id: scenarioId },
      data: { remaining: 0 },
    });
    await instance.app.close();
    await removeEmulatorOperations(db, [operationId]);
    await db.faultScenario.deleteMany({ where: { id: scenarioId } });
    await db.$disconnect();
  }
});
