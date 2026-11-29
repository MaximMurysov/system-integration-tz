import { randomUUID } from 'node:crypto';
import { createDatabase } from '../../packages/main-db/dist';
import { OutboxRepository } from '../../apps/worker/dist/outbox-repository';
import { setupTasks } from './tasks-fixture';
import { testDatabaseUrl } from './fixtures';

const { create, db } = setupTasks();

it('allows only one of two workers to claim a pending record', async () => {
  const response = await create(randomUUID()).expect(201);
  const other = createDatabase(testDatabaseUrl('main'));
  try {
    const claims = await Promise.all([
      new OutboxRepository(db).claim(),
      new OutboxRepository(other).claim(),
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    const outbox = await db.outbox.findUniqueOrThrow({
      where: { taskId: response.body.id },
      include: { attempts: true },
    });
    expect(outbox.status).toBe('SENDING');
    expect(outbox.attempts).toHaveLength(1);
  } finally {
    await db.deliveryAttempt.deleteMany({
      where: { outbox: { taskId: response.body.id } },
    });
    await other.$disconnect();
  }
});

it('recovers an expired lease and fences the stale worker', async () => {
  const response = await create(randomUUID()).expect(201);
  const repository = new OutboxRepository(db);
  try {
    const stale = await repository.claim();
    if (!stale) throw new Error('Expected first claim');
    await db.$executeRaw`UPDATE outbox SET lease_until = clock_timestamp() - interval '1 second' WHERE id = ${stale.outboxId}::uuid`;
    expect(await repository.acknowledge(stale)).toBe(false);
    expect(await repository.recoverExpired(5, 0)).toBe(true);
    const active = await repository.claim();
    if (!active) throw new Error('Expected recovered claim');
    expect(active.attemptId).not.toBe(stale.attemptId);
    expect(active.operationId).toBe(stale.operationId);
    expect(await repository.acknowledge(active)).toBe(true);
    expect(await repository.acknowledge(stale)).toBe(false);
    const outbox = await db.outbox.findUniqueOrThrow({
      where: { taskId: response.body.id },
      include: { attempts: { orderBy: { attemptNumber: 'asc' } }, task: true },
    });
    expect(outbox.status).toBe('DELIVERED');
    expect(outbox.task.deliveryStatus).toBe('DELIVERED');
    expect(outbox.task.executionStatus).toBe('NOT_CONFIRMED');
    expect(outbox.attempts.map((attempt) => attempt.status)).toEqual([
      'LEASE_EXPIRED',
      'ACKNOWLEDGED',
    ]);
  } finally {
    await db.deliveryAttempt.deleteMany({
      where: { outbox: { taskId: response.body.id } },
    });
  }
});

it('preserves attempts and fails delivery after the allowed attempts', async () => {
  const response = await create(randomUUID()).expect(201);
  const repository = new OutboxRepository(db);
  try {
    for (let attempt = 1; attempt <= 5; attempt++) {
      const claim = await repository.claim();
      if (!claim) throw new Error('Expected claim');
      expect(claim.attemptNumber).toBe(attempt);
      expect(await repository.fail(claim, true, 'HTTP_503', 0, 5, 503)).toBe(
        true,
      );
    }
    expect(await repository.claim()).toBeNull();
    const result = await db.outbox.findUniqueOrThrow({
      where: { taskId: response.body.id },
      include: { attempts: { orderBy: { attemptNumber: 'asc' } }, task: true },
    });
    expect(result.status).toBe('FAILED');
    expect(result.task.deliveryStatus).toBe('FAILED');
    expect(result.task.executionStatus).toBe('NOT_CONFIRMED');
    expect(result.attempts.map((a) => a.status)).toEqual(
      Array(5).fill('RETRYABLE_ERROR'),
    );
  } finally {
    await db.deliveryAttempt.deleteMany({
      where: { outbox: { taskId: response.body.id } },
    });
  }
});

it('recovers an expired final attempt only once under competing workers', async () => {
  const task = await create(randomUUID()).expect(201);
  const other = createDatabase(testDatabaseUrl('main'));
  const repository = new OutboxRepository(db);
  try {
    const claim = await repository.claim();
    if (!claim) throw new Error('Expected claim');
    await db.$executeRaw`UPDATE outbox SET lease_until = clock_timestamp() - interval '1 second' WHERE id = ${claim.outboxId}::uuid`;
    const results = await Promise.all([
      repository.recoverExpired(1, 0),
      new OutboxRepository(other).recoverExpired(1, 0),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const outbox = await db.outbox.findUniqueOrThrow({
      where: { taskId: task.body.id },
      include: { attempts: true, task: true },
    });
    expect(outbox.status).toBe('FAILED');
    expect(outbox.task.deliveryStatus).toBe('FAILED');
    expect(outbox.attempts.map((a) => a.status)).toEqual(['LEASE_EXPIRED']);
    expect(await repository.claim()).toBeNull();
  } finally {
    await db.deliveryAttempt.deleteMany({
      where: { outbox: { taskId: task.body.id } },
    });
    await other.$disconnect();
  }
});

it('rolls back task and outbox changes when attempt finalization fails', async () => {
  const task = await create(randomUUID()).expect(201);
  const repository = new OutboxRepository(db);
  const claim = await repository.claim();
  if (!claim) throw new Error('Expected claim');
  await db.$executeRaw`CREATE FUNCTION f03_reject_finish() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test finalization failure'; END $$`;
  await db.$executeRaw`CREATE TRIGGER f03_reject_finish BEFORE UPDATE ON delivery_attempts FOR EACH ROW EXECUTE FUNCTION f03_reject_finish()`;
  try {
    await expect(repository.acknowledge(claim)).rejects.toThrow();
    const outbox = await db.outbox.findUniqueOrThrow({
      where: { taskId: task.body.id },
      include: { attempts: true, task: true },
    });
    expect(outbox.status).toBe('SENDING');
    expect(outbox.task.deliveryStatus).toBe('SENDING');
    expect(outbox.attempts[0]?.status).toBe('IN_PROGRESS');
  } finally {
    await db.$executeRaw`DROP TRIGGER f03_reject_finish ON delivery_attempts`;
    await db.$executeRaw`DROP FUNCTION f03_reject_finish()`;
    await db.deliveryAttempt.deleteMany({
      where: { outbox: { taskId: task.body.id } },
    });
  }
});

it('persists retry schedule across repository restart and does not claim it early', async () => {
  const task = await create(randomUUID()).expect(201);
  const repository = new OutboxRepository(db);
  const other = createDatabase(testDatabaseUrl('main'));
  try {
    const claim = await repository.claim();
    if (!claim) throw new Error('Expected claim');
    expect(await repository.fail(claim, true, 'NETWORK_ERROR', 60_000)).toBe(
      true,
    );
    const before = await db.outbox.findUniqueOrThrow({
      where: { taskId: task.body.id },
    });
    expect(before.nextAttemptAt).not.toBeNull();
    expect(await new OutboxRepository(other).claim()).toBeNull();
    const after = await other.outbox.findUniqueOrThrow({
      where: { taskId: task.body.id },
    });
    expect(after.nextAttemptAt).toEqual(before.nextAttemptAt);
    expect(after.attemptCount).toBe(1);
  } finally {
    await db.deliveryAttempt.deleteMany({
      where: { outbox: { taskId: task.body.id } },
    });
    await other.$disconnect();
  }
});

it('does not retry a permanent delivery error', async () => {
  const task = await create(randomUUID()).expect(201);
  const repository = new OutboxRepository(db);
  try {
    const claim = await repository.claim();
    if (!claim) throw new Error('Expected claim');
    expect(await repository.fail(claim, false, 'HTTP_422', 0, 5, 422)).toBe(
      true,
    );
    expect(await repository.claim()).toBeNull();
    const outbox = await db.outbox.findUniqueOrThrow({
      where: { taskId: task.body.id },
      include: { attempts: true, task: true },
    });
    expect(outbox.status).toBe('FAILED');
    expect(outbox.attempts[0]).toMatchObject({
      status: 'PERMANENT_ERROR',
      httpStatus: 422,
    });
    expect(outbox.task.executionStatus).toBe('NOT_CONFIRMED');
  } finally {
    await db.deliveryAttempt.deleteMany({
      where: { outbox: { taskId: task.body.id } },
    });
  }
});

it('uses PostgreSQL time when the worker clock is behind', async () => {
  const task = await create(randomUUID()).expect(201);
  const repository = new OutboxRepository(db);
  try {
    const claim = await repository.claim();
    if (!claim) throw new Error('Expected claim');
    jest.useFakeTimers({
      now: new Date('2000-01-01T00:00:00Z'),
      doNotFake: [
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'setImmediate',
        'clearImmediate',
        'nextTick',
        'performance',
        'queueMicrotask',
      ],
    });
    try {
      expect(await repository.acknowledge(claim, 202)).toBe(true);
    } finally {
      jest.useRealTimers();
    }
    const outbox = await db.outbox.findUniqueOrThrow({
      where: { taskId: task.body.id },
      include: { attempts: true, task: true },
    });
    const attempt = outbox.attempts[0];
    expect(attempt?.finishedAt?.getTime()).toBeGreaterThanOrEqual(
      attempt?.startedAt.getTime() ?? 0,
    );
    expect(outbox.task.updatedAt.getTime()).toBeGreaterThanOrEqual(
      outbox.task.createdAt.getTime(),
    );
  } finally {
    jest.useRealTimers();
    await db.deliveryAttempt.deleteMany({
      where: { outbox: { taskId: task.body.id } },
    });
  }
});
