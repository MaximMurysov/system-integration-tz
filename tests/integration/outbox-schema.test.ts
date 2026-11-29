import { randomUUID } from 'node:crypto';
import { setupTasks } from './tasks-fixture';
import { testCompose, testDatabaseUrl } from './fixtures';
import { createDatabase } from '../../packages/main-db/dist';

const { create, db } = setupTasks();

it('initializes a durable delivery record for a newly accepted task', async () => {
  const response = await create(randomUUID()).expect(201);
  const rows = await db.$queryRaw<
    { status: string; attempt_count: number; next_attempt_at: Date | null }[]
  >`SELECT o.status::text, o.attempt_count, o.next_attempt_at
    FROM outbox o JOIN tasks t ON t.id = o.task_id
    WHERE t.id = ${response.body.id}::uuid`;
  expect(rows).toEqual([
    { status: 'PENDING', attempt_count: 0, next_attempt_at: null },
  ]);
});

it('preserves accepted task and outbox after PostgreSQL restart', async () => {
  const response = await create(randomUUID()).expect(201);
  try {
    testCompose('stop', 'main');
  } finally {
    testCompose('up', 'main');
  }
  const fresh = createDatabase(testDatabaseUrl('main'));
  try {
    const task = await fresh.task.findUniqueOrThrow({
      where: { id: response.body.id },
      include: { history: true, outbox: true },
    });
    expect(task.history).toHaveLength(1);
    expect(task.outbox?.status).toBe('PENDING');
  } finally {
    await fresh.$disconnect();
    await db.$disconnect();
  }
});

it('rejects a sending record without its lease', async () => {
  const response = await create(randomUUID()).expect(201);
  await expect(
    db.$executeRaw`UPDATE outbox SET status = 'SENDING' WHERE task_id = ${response.body.id}::uuid`,
  ).rejects.toThrow();
});
