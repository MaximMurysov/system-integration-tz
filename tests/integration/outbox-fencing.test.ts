import { randomUUID } from 'node:crypto';
import { createDatabase } from '../../packages/main-db/dist';
import { OutboxRepository } from '../../apps/worker/dist/outbox-repository';
import { setupTasks } from './tasks-fixture';
import { testDatabaseUrl } from './fixtures';

const { create, db } = setupTasks();

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntilBlocked(): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const rows = await db.$queryRaw<{ blocked: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM pg_stat_activity
      WHERE datname = current_database() AND state = 'active'
        AND wait_event_type = 'Lock') AS blocked`;
    if (rows[0]?.blocked) return;
    await pause(20);
  }
  throw new Error('Finalizer did not block on the locked outbox row');
}

it.each(['acknowledge', 'fail'] as const)(
  'fences a %s that waited on a row lock until after lease expiry',
  async (finalize) => {
    const task = await create(randomUUID()).expect(201);
    const repository = new OutboxRepository(db);
    const claim = await repository.claim(1000);
    if (!claim) throw new Error('Expected claim');
    const other = createDatabase(testDatabaseUrl('main'));
    let releaseLock!: () => void;
    let lockReady!: () => void;
    const release = new Promise<void>((resolve) => (releaseLock = resolve));
    const locked = new Promise<void>((resolve) => (lockReady = resolve));
    const lockTransaction = other.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM outbox WHERE task_id = ${task.body.id}::uuid FOR UPDATE`;
      lockReady();
      await release;
    });
    try {
      await locked;
      const finalization =
        finalize === 'acknowledge'
          ? repository.acknowledge(claim, 202)
          : repository.fail(claim, true, 'HTTP_503', 0, 5, 503);
      await waitUntilBlocked();
      await pause(1100);
      releaseLock();
      await lockTransaction;
      expect(await finalization).toBe(false);
      const result = await db.outbox.findUniqueOrThrow({
        where: { taskId: task.body.id },
        include: { attempts: true, task: true },
      });
      expect(result.status).toBe('SENDING');
      expect(result.task.deliveryStatus).toBe('SENDING');
      expect(result.attempts[0]).toMatchObject({
        status: 'IN_PROGRESS',
        finishedAt: null,
      });
      expect(result.deliveredAt).toBeNull();
    } finally {
      releaseLock();
      await lockTransaction.catch(() => undefined);
      await other.$disconnect();
      await db.deliveryAttempt.deleteMany({
        where: { outbox: { taskId: task.body.id } },
      });
    }
  },
);
