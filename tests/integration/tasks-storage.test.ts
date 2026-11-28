import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { setupTasks, taskPayload } from './tasks-fixture';

const fixtures = setupTasks();
const { create, db } = fixtures;

it('returns 503 on a PostgreSQL timeout during task INSERT and safely retries the same key', async () => {
  const key = randomUUID();
  const where = { idempotencyKey: key };
  const counts = () =>
    db.$transaction([
      db.task.count({ where }),
      db.taskHistory.count({ where: { task: where } }),
      db.outbox.count({ where: { task: where } }),
    ]);

  // The API pool inherits the timeout on its next connection. The lock only blocks the task INSERT.
  await db.$executeRaw`ALTER ROLE si_main_test IN DATABASE si_main_test SET statement_timeout = '500ms'`;
  try {
    await fixtures.app.close();
    await fixtures.start();
    const response = await db.$transaction(
      async (tx) => {
        await tx.$executeRaw`LOCK TABLE tasks IN ACCESS EXCLUSIVE MODE`;
        async function insertIsWaiting() {
          const deadline = performance.now() + 1500;
          while (performance.now() < deadline) {
            const [row] = await tx.$queryRaw<{ waiting: boolean }[]>`
              SELECT EXISTS (
                SELECT 1 FROM pg_locks
                WHERE relation = 'tasks'::regclass
                  AND mode = 'RowExclusiveLock' AND NOT granted
              ) AS waiting`;
            if (row?.waiting) return true;
            await delay(15);
          }
          return false;
        }
        const [result, waiting] = await Promise.all([
          create(key).timeout(4000),
          insertIsWaiting(),
        ]);
        expect(waiting).toBe(true);
        return result;
      },
      { timeout: 5000 },
    );
    expect(await counts()).toEqual([0, 0, 0]);
    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      status: 503,
      title: 'Service Unavailable',
    });
  } finally {
    await db.$executeRaw`ALTER ROLE si_main_test IN DATABASE si_main_test RESET statement_timeout`;
  }

  await fixtures.app.close();
  await fixtures.start();
  const created = await create(key).expect(201);
  const saved = await db.task.findFirstOrThrow({
    where,
    include: { history: true, outbox: true },
  });
  expect(saved).toMatchObject({
    ...taskPayload,
    id: created.body.id,
    operationId: created.body.operationId,
    history: [{ eventType: 'TASK_CREATED' }],
    outbox: { status: 'PENDING' },
  });
  await create(key).expect(200, created.body);
  expect(await counts()).toEqual([1, 1, 1]);
});
