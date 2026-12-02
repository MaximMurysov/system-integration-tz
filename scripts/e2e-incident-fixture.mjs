import { randomUUID } from 'node:crypto';
import { createDatabase } from '../packages/main-db/dist/index.js';
import { OutboxRepository } from '../apps/worker/dist/outbox-repository.js';

const url = process.env.MAIN_DATABASE_URL;
if (!url) throw new Error('MAIN_DATABASE_URL is required');

const db = createDatabase(url);
try {
  const initiator = await db.user.findUnique({
    where: { login: 'initiator1' },
  });
  if (!initiator) throw new Error('Demo initiator1 user not found');

  const taskId = randomUUID();
  const operationId = randomUUID();
  const outboxId = randomUUID();

  await db.$transaction(async (tx) => {
    await tx.task.create({
      data: {
        id: taskId,
        title: 'E2E-Manual-Retry-Incident',
        description: 'Fixture for Chromium manual retry E2E',
        ownerId: initiator.id,
        operationId,
        idempotencyKey: randomUUID(),
        payloadHash: '0'.repeat(64),
        deliveryStatus: 'PENDING',
        executionStatus: 'NOT_CONFIRMED',
        incidentStatus: 'NONE',
      },
    });
    await tx.outbox.create({
      data: {
        id: outboxId,
        taskId,
        status: 'PENDING',
        attemptCount: 0,
        maxAttempts: 5,
        nextAttemptTrigger: 'AUTOMATIC',
      },
    });
  });

  const outboxRepo = new OutboxRepository(db);
  const claim = await outboxRepo.claim(30_000);
  if (!claim || claim.operationId !== operationId) {
    throw new Error('Failed to claim E2E manual retry fixture');
  }
  const failed = await outboxRepo.fail(
    claim,
    false,
    'HTTP_503',
    0,
    undefined,
    503,
  );
  if (!failed)
    throw new Error('Failed to mark E2E manual retry fixture FAILED');

  process.stdout.write(operationId);
} finally {
  await db.$disconnect();
}
