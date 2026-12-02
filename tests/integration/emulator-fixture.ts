import { createEmulator } from '../../apps/emulator/dist/app';
import { createDatabase } from '../../packages/emulator-db/dist';
import { testDatabaseUrl, testServiceEnv } from './fixtures';

type App = Awaited<ReturnType<typeof createEmulator>>['app'];
type Database = ReturnType<typeof createDatabase>;

export async function removeEmulatorOperations(
  db: Database,
  operationIds: string[],
) {
  await db.$transaction([
    db.eventDeliveryAttempt.deleteMany({
      where: { delivery: { event: { operationId: { in: operationIds } } } },
    }),
    db.eventDelivery.deleteMany({
      where: { event: { operationId: { in: operationIds } } },
    }),
    db.externalEvent.deleteMany({
      where: { operationId: { in: operationIds } },
    }),
    db.executionRecord.deleteMany({
      where: { operationId: { in: operationIds } },
    }),
    db.externalOperation.deleteMany({
      where: { operationId: { in: operationIds } },
    }),
  ]);
}

export function setupEmulator(assign: (app: App, db: Database) => void) {
  let app: App;
  let db: Database;
  let existingOperations: Set<string>;
  let existingScenarios: Set<string>;
  beforeAll(async () => {
    db = createDatabase(testDatabaseUrl('emulator'));
    ({ app } = await createEmulator(testServiceEnv('emulator')));
    await app.init();
    assign(app, db);
  });
  beforeEach(async () => {
    existingOperations = new Set(
      (
        await db.externalOperation.findMany({ select: { operationId: true } })
      ).map((row) => row.operationId),
    );
    existingScenarios = new Set(
      (await db.faultScenario.findMany({ select: { id: true } })).map(
        (row) => row.id,
      ),
    );
  });
  afterEach(async () => {
    await app.close();
    const operationIds = (
      await db.externalOperation.findMany({ select: { operationId: true } })
    )
      .map((row) => row.operationId)
      .filter((id) => !existingOperations.has(id));
    const scenarioIds = (
      await db.faultScenario.findMany({ select: { id: true } })
    )
      .map((row) => row.id)
      .filter((id) => !existingScenarios.has(id));
    await removeEmulatorOperations(db, operationIds);
    await db.faultScenario.deleteMany({ where: { id: { in: scenarioIds } } });
    ({ app } = await createEmulator(testServiceEnv('emulator')));
    await app.init();
    assign(app, db);
  });
  afterAll(async () => {
    await app.close();
    await db.$disconnect();
  });
}
