import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createEmulator } from '../../apps/emulator/dist/app';
import { createDatabase } from '../../packages/emulator-db/dist';
import { testDatabaseUrl, testServiceEnv } from './fixtures';
import { removeEmulatorOperations } from './emulator-fixture';

const payload = { title: 'Scenario race', description: 'Independent request' };
const db = createDatabase(testDatabaseUrl('emulator'));
const operationIds: string[] = [];
const scenarioIds: string[] = [];
let app: Awaited<ReturnType<typeof createEmulator>>['app'];
beforeAll(async () => {
  ({ app } = await createEmulator(testServiceEnv('emulator')));
  await app.init();
});
afterAll(async () => {
  await app.close();
  await removeEmulatorOperations(db, operationIds);
  await db.faultScenario.deleteMany({ where: { id: { in: scenarioIds } } });
  await db.$disconnect();
});

it('does not bypass a locked scenario with two remaining failures', async () => {
  const scenarioId = randomUUID();
  scenarioIds.push(scenarioId);
  const ids = [randomUUID(), randomUUID()];
  operationIds.push(...ids);
  await db.$executeRaw`INSERT INTO fault_scenarios (id, mode, remaining) VALUES (${scenarioId}::uuid, 'UNAVAILABLE', 2)`;
  let pending: Promise<number[]> | undefined;
  try {
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM fault_scenarios WHERE id=${scenarioId}::uuid FOR UPDATE`;
      pending = Promise.all(
        ids.map((operationId) =>
          request(app.getHttpServer())
            .post('/api/operations')
            .send({
              operationId,
              attemptId: randomUUID(),
              payload,
            })
            .then((r) => r.status),
        ),
      );
      const result = await Promise.race([
        pending,
        new Promise<'blocked'>((resolve) =>
          setTimeout(() => resolve('blocked'), 500),
        ),
      ]);
      expect(result).toBe('blocked');
    });
    expect(await pending).toEqual([503, 503]);
    expect(
      (await db.faultScenario.findUniqueOrThrow({ where: { id: scenarioId } }))
        .remaining,
    ).toBe(0);
  } finally {
    await db.faultScenario.updateMany({
      where: { id: scenarioId },
      data: { remaining: 0 },
    });
  }
});

it('waits for an in-progress scenario replacement instead of using NORMAL', async () => {
  const oldId = randomUUID();
  const newId = randomUUID();
  const operationId = randomUUID();
  scenarioIds.push(oldId, newId);
  operationIds.push(operationId);
  await db.$executeRaw`INSERT INTO fault_scenarios (id, mode, remaining) VALUES (${oldId}::uuid, 'NORMAL', 1)`;
  let pending: Promise<number> | undefined;
  try {
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(57898234)`;
      await tx.faultScenario.update({
        where: { id: oldId },
        data: { remaining: 0 },
      });
      await tx.faultScenario.create({
        data: { id: newId, mode: 'UNAVAILABLE', remaining: 1 },
      });
      pending = request(app.getHttpServer())
        .post('/api/operations')
        .send({ operationId, attemptId: randomUUID(), payload })
        .then((r) => r.status);
      const result = await Promise.race([
        pending,
        new Promise<'blocked'>((resolve) =>
          setTimeout(() => resolve('blocked'), 500),
        ),
      ]);
      expect(result).toBe('blocked');
    });
    expect(await pending).toBe(503);
    expect(
      (await db.faultScenario.findUniqueOrThrow({ where: { id: newId } }))
        .remaining,
    ).toBe(0);
  } finally {
    await db.faultScenario.updateMany({
      where: { id: { in: [oldId, newId] } },
      data: { remaining: 0 },
    });
  }
});
