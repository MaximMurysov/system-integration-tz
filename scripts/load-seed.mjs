import { createHash, randomUUID } from 'node:crypto';
import { createDatabase as createMainDatabase } from '../packages/main-db/dist/index.js';
import { hashPassword } from '../packages/main-db/dist/password.js';
import { createDatabase as createEmulatorDatabase } from '../packages/emulator-db/dist/index.js';

if (process.env.SI_LOAD_MODE !== 'true') {
  throw new Error('Refusing to run load-seed without SI_LOAD_MODE=true');
}

const mainUrl = process.env.MAIN_DATABASE_URL ?? '';
const emulatorUrl = process.env.EMULATOR_DATABASE_URL ?? '';
const password = process.env.LOAD_USER_PASSWORD ?? '';
if (!password || password.length < 8) {
  throw new Error('LOAD_USER_PASSWORD must be set (min 8 chars)');
}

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

const TOTAL_TASKS = 5000;
const BATCH_SIZE = 500;
const EMULATOR_SAMPLE = 100;
const KEYWORDS = ['payment', 'invoice', 'shipment', 'order', 'settlement'];

function payloadHash(title, description) {
  return createHash('sha256')
    .update(JSON.stringify({ description, title }))
    .digest('hex');
}

function eventHash(obj) {
  return createHash('sha256').update(JSON.stringify(obj)).digest('hex');
}

const mainDb = createMainDatabase(mainUrl);
const emulatorDb = createEmulatorDatabase(emulatorUrl);

try {
  const existingTasks = await mainDb.task.count();
  if (existingTasks > 0) {
    throw new Error(
      `Expected empty load main-db, found ${existingTasks} tasks`,
    );
  }

  const sharedHash = await hashPassword(password);
  const initiators = [];
  const operators = [];

  for (let i = 1; i <= 16; i += 1) {
    const login = `load-init-${String(i).padStart(2, '0')}`;
    const user = await mainDb.user.upsert({
      where: { login },
      update: { passwordHash: sharedHash, role: 'INITIATOR' },
      create: {
        id: randomUUID(),
        login,
        passwordHash: sharedHash,
        role: 'INITIATOR',
      },
    });
    initiators.push(user);
  }
  for (let i = 1; i <= 4; i += 1) {
    const login = `load-op-${String(i).padStart(2, '0')}`;
    const user = await mainDb.user.upsert({
      where: { login },
      update: { passwordHash: sharedHash, role: 'OPERATOR' },
      create: {
        id: randomUUID(),
        login,
        passwordHash: sharedHash,
        role: 'OPERATOR',
      },
    });
    operators.push(user);
  }

  const baseTime = Date.now() - TOTAL_TASKS * 1000;
  const emulatorOps = [];
  const emulatorExecs = [];

  for (let offset = 0; offset < TOTAL_TASKS; offset += BATCH_SIZE) {
    const tasks = [];
    const outboxes = [];
    const inboxEvents = [];
    const histories = [];
    const audits = [];

    for (let j = 0; j < BATCH_SIZE; j += 1) {
      const idx = offset + j;
      const owner = initiators[idx % initiators.length];
      const opActor = operators[idx % operators.length];
      const taskId = randomUUID();
      const operationId = randomUUID();
      const idempotencyKey = randomUUID();
      const kw = KEYWORDS[idx % KEYWORDS.length];
      const title = `Load ${kw} task #${String(idx + 1).padStart(4, '0')}`;
      const description = `Seeded load record ${idx + 1} for ${kw} benchmark`;
      const createdAt = new Date(baseTime + idx * 1000);
      const updatedAt = new Date(createdAt.getTime() + 500);

      // Distribution: 3500 SUCCEEDED/NONE, 500 REJECTED/NONE, 500 OPEN, 250 CLOSED, 250 RESOLVED
      let executionStatus = 'SUCCEEDED';
      let deliveryStatus = 'DELIVERED';
      let incidentStatus = 'NONE';
      let incidentReasonCode = null;
      let incidentOpenedAt = null;
      let incidentResolvedAt = null;
      let incidentClosedAt = null;
      let incidentClosedById = null;
      let incidentCloseReason = null;
      let lastEventVersion = 2;
      let externalExecutionId = null;
      let externalErrorCode = null;
      let confirmedAt = updatedAt;

      if (idx < 3500) {
        externalExecutionId = randomUUID();
      } else if (idx < 4000) {
        executionStatus = 'REJECTED';
        externalErrorCode = 'BUSINESS_REJECTED';
      } else if (idx < 4500) {
        executionStatus = 'NOT_CONFIRMED';
        deliveryStatus = 'FAILED';
        incidentStatus = 'OPEN';
        incidentReasonCode = 'DELIVERY_FAILED';
        incidentOpenedAt = updatedAt;
        lastEventVersion = 0;
        confirmedAt = null;
      } else if (idx < 4750) {
        executionStatus = 'NOT_CONFIRMED';
        deliveryStatus = 'FAILED';
        incidentStatus = 'CLOSED';
        incidentReasonCode = 'DELIVERY_FAILED';
        incidentOpenedAt = createdAt;
        incidentClosedAt = updatedAt;
        incidentClosedById = opActor.id;
        incidentCloseReason = 'Closed during seeded load baseline';
        lastEventVersion = 0;
        confirmedAt = null;
      } else {
        executionStatus = 'SUCCEEDED';
        deliveryStatus = 'DELIVERED';
        incidentStatus = 'RESOLVED';
        incidentReasonCode = 'DELIVERY_FAILED';
        incidentOpenedAt = createdAt;
        incidentResolvedAt = updatedAt;
        externalExecutionId = randomUUID();
      }

      tasks.push({
        id: taskId,
        operationId,
        ownerId: owner.id,
        idempotencyKey,
        payloadHash: payloadHash(title, description),
        title,
        description,
        executionStatus,
        deliveryStatus,
        incidentStatus,
        incidentReasonCode,
        incidentOpenedAt,
        incidentResolvedAt,
        incidentClosedAt,
        incidentClosedById,
        incidentCloseReason,
        lastEventVersion,
        externalExecutionId,
        externalErrorCode,
        confirmedAt,
        createdAt,
        updatedAt,
      });

      const isFailedOutbox = deliveryStatus === 'FAILED';
      outboxes.push({
        id: randomUUID(),
        taskId,
        status: isFailedOutbox ? 'FAILED' : 'DELIVERED',
        attemptCount: isFailedOutbox ? 5 : 1,
        maxAttempts: 5,
        nextAttemptTrigger: 'AUTOMATIC',
        lastErrorCode: isFailedOutbox ? 'HTTP_503' : null,
        deliveredAt: isFailedOutbox ? null : updatedAt,
        createdAt,
        updatedAt,
      });

      histories.push({
        id: randomUUID(),
        taskId,
        eventType: 'TASK_CREATED',
        authorId: owner.id,
        createdAt,
      });

      if (executionStatus === 'SUCCEEDED' || executionStatus === 'REJECTED') {
        const eventId = randomUUID();
        const payload =
          executionStatus === 'SUCCEEDED'
            ? { executionId: externalExecutionId }
            : { errorCode: externalErrorCode };
        inboxEvents.push({
          eventId,
          taskId,
          operationId,
          version: 2,
          status: executionStatus,
          payloadHash: eventHash({
            eventId,
            operationId,
            version: 2,
            status: executionStatus,
          }),
          payload,
          outcome: 'APPLIED',
          occurredAt: updatedAt,
          receivedAt: updatedAt,
        });
        histories.push({
          id: randomUUID(),
          taskId,
          eventType:
            executionStatus === 'SUCCEEDED'
              ? 'EXECUTION_SUCCEEDED'
              : 'EXECUTION_REJECTED',
          externalEventId: eventId,
          eventVersion: 2,
          occurredAt: updatedAt,
          executionId: externalExecutionId,
          errorCode: externalErrorCode,
          createdAt: updatedAt,
        });
      }

      if (incidentStatus !== 'NONE') {
        audits.push({
          id: randomUUID(),
          taskId,
          action: 'INCIDENT_OPENED',
          actorId: null,
          reason: 'HTTP_503',
          deliveryStatusBefore: 'RETRY_WAIT',
          deliveryStatusAfter: 'FAILED',
          executionStatusSnapshot: 'NOT_CONFIRMED',
          incidentStatusBefore: 'NONE',
          incidentStatusAfter: 'OPEN',
          createdAt,
        });
      }
      if (incidentStatus === 'CLOSED') {
        audits.push({
          id: randomUUID(),
          taskId,
          action: 'INCIDENT_CLOSED',
          actorId: opActor.id,
          reason: incidentCloseReason,
          deliveryStatusBefore: 'FAILED',
          deliveryStatusAfter: 'FAILED',
          executionStatusSnapshot: 'NOT_CONFIRMED',
          incidentStatusBefore: 'OPEN',
          incidentStatusAfter: 'CLOSED',
          createdAt: updatedAt,
        });
      } else if (incidentStatus === 'RESOLVED') {
        audits.push({
          id: randomUUID(),
          taskId,
          action: 'INCIDENT_RESOLVED',
          actorId: null,
          reason: 'EXECUTION_SUCCEEDED',
          deliveryStatusBefore: 'FAILED',
          deliveryStatusAfter: 'DELIVERED',
          executionStatusSnapshot: 'SUCCEEDED',
          incidentStatusBefore: 'OPEN',
          incidentStatusAfter: 'RESOLVED',
          createdAt: updatedAt,
        });
      }

      if (idx < EMULATOR_SAMPLE && externalExecutionId) {
        emulatorOps.push({
          operationId,
          title,
          description,
          status: 'SUCCEEDED',
          scenario: 'NORMAL',
          createdAt,
          executeAfter: createdAt,
        });
        emulatorExecs.push({
          executionId: externalExecutionId,
          operationId,
          effect: { seeded: true, index: idx + 1 },
          executedAt: updatedAt,
        });
      }
    }

    await mainDb.task.createMany({ data: tasks });
    await mainDb.outbox.createMany({ data: outboxes });
    if (inboxEvents.length > 0) {
      await mainDb.inboxEvent.createMany({ data: inboxEvents });
    }
    await mainDb.taskHistory.createMany({ data: histories });
    if (audits.length > 0) {
      await mainDb.incidentAuditLog.createMany({ data: audits });
    }
  }

  await emulatorDb.externalOperation.createMany({ data: emulatorOps });
  await emulatorDb.executionRecord.createMany({ data: emulatorExecs });

  console.log(
    JSON.stringify({
      event: 'load_seed_complete',
      tasks: TOTAL_TASKS,
      users: initiators.length + operators.length,
      emulatorSample: emulatorOps.length,
    }),
  );
} finally {
  await mainDb.$disconnect();
  await emulatorDb.$disconnect();
}
