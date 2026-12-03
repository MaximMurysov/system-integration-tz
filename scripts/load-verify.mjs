import { createDatabase as createMainDatabase } from '../packages/main-db/dist/index.js';
import { createDatabase as createEmulatorDatabase } from '../packages/emulator-db/dist/index.js';

if (process.env.SI_LOAD_MODE !== 'true') {
  throw new Error('Refusing to run load-verify without SI_LOAD_MODE=true');
}

const mainUrl = process.env.MAIN_DATABASE_URL ?? '';
const emulatorUrl = process.env.EMULATOR_DATABASE_URL ?? '';

function assertIsolatedLoadDb(rawUrl, expectedHost, expectedDb) {
  const parsed = new URL(rawUrl);
  if (
    parsed.hostname !== expectedHost ||
    parsed.pathname !== `/${expectedDb}`
  ) {
    throw new Error(
      `Refusing non-isolated DB target: ${parsed.hostname}${parsed.pathname}`,
    );
  }
}

assertIsolatedLoadDb(mainUrl, 'main-db', 'si_main');
assertIsolatedLoadDb(emulatorUrl, 'emulator-db', 'si_emulator');

const seededTasks = Number(process.env.LOAD_SEEDED_TASKS ?? '5000');
const uniqueCreated = Number(process.env.LOAD_UNIQUE_CREATED ?? '0');
const idempotentReplays = Number(process.env.LOAD_IDEMPOTENT_REPLAYS ?? '0');

const mainDb = createMainDatabase(mainUrl);
const emulatorDb = createEmulatorDatabase(emulatorUrl);

try {
  const totalTasks = await mainDb.task.count();
  const dupOps = await mainDb.$queryRaw`
    SELECT COUNT(*)::int AS cnt FROM (
      SELECT operation_id FROM tasks GROUP BY operation_id HAVING COUNT(*) > 1
    ) d`;
  const dupKeys = await mainDb.$queryRaw`
    SELECT COUNT(*)::int AS cnt FROM (
      SELECT owner_id, idempotency_key FROM tasks
      GROUP BY owner_id, idempotency_key HAVING COUNT(*) > 1
    ) d`;
  const liveSucceeded = await mainDb.task.findMany({
    where: {
      title: { startsWith: 'Load live ' },
      executionStatus: 'SUCCEEDED',
    },
    select: { operationId: true },
  });
  const livePending = await mainDb.task.count({
    where: {
      title: { startsWith: 'Load live ' },
      executionStatus: 'NOT_CONFIRMED',
    },
  });
  const dupExecs = await emulatorDb.$queryRaw`
    SELECT COUNT(*)::int AS cnt FROM (
      SELECT operation_id FROM execution_records GROUP BY operation_id HAVING COUNT(*) > 1
    ) d`;
  const liveOpIds = liveSucceeded.map((t) => t.operationId);
  const liveExecCount =
    liveOpIds.length > 0
      ? await emulatorDb.executionRecord.count({
          where: { operationId: { in: liveOpIds } },
        })
      : 0;

  const invariants = {
    seededTasks,
    uniqueCreatedByK6: uniqueCreated,
    idempotentReplaysByK6: idempotentReplays,
    totalTasksInDb: totalTasks,
    tasksCountMatches: totalTasks === seededTasks + uniqueCreated,
    duplicateOperationIds: dupOps[0]?.cnt ?? 0,
    duplicateIdempotencyKeys: dupKeys[0]?.cnt ?? 0,
    duplicateExecutionRecords: dupExecs[0]?.cnt ?? 0,
    liveSucceededTasks: liveOpIds.length,
    livePendingTasks: livePending,
    liveSucceededExecutionRecords: liveExecCount,
    liveExecutionExactOnce: liveExecCount === liveOpIds.length,
  };

  console.log(JSON.stringify(invariants));

  if (
    !invariants.tasksCountMatches ||
    invariants.duplicateOperationIds !== 0 ||
    invariants.duplicateIdempotencyKeys !== 0 ||
    invariants.duplicateExecutionRecords !== 0 ||
    !invariants.liveExecutionExactOnce
  ) {
    process.exitCode = 1;
  }
} finally {
  await mainDb.$disconnect();
  await emulatorDb.$disconnect();
}
