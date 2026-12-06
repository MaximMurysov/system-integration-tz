import { OutboxRepository } from '../../apps/worker/dist/outbox-repository';
import { randomUUID } from 'node:crypto';
import { setupInbox } from './inbox-fixture';

const fixtures = setupInbox();

it('keeps executionStatus NOT_CONFIRMED on v1 ACCEPTED and confirms on v2 SUCCEEDED or REJECTED', async () => {
  const okTask = await fixtures.createTask('Success task').expect(201);
  const rejTask = await fixtures.createTask('Reject task').expect(201);

  const acceptedEventId = randomUUID();
  await fixtures
    .sendSigned({
      eventId: acceptedEventId,
      operationId: okTask.body.operationId,
      version: 1,
      status: 'ACCEPTED',
      occurredAt: new Date().toISOString(),
    })
    .expect(200, { status: 'applied' });

  const afterAccept = await fixtures
    .http()
    .get(`/api/tasks/${okTask.body.id}`)
    .set(fixtures.headers)
    .expect(200);
  expect(afterAccept.body.executionStatus).toBe('NOT_CONFIRMED');

  const executionId = randomUUID();
  const succeededEventId = randomUUID();
  await fixtures
    .sendSigned({
      eventId: succeededEventId,
      operationId: okTask.body.operationId,
      version: 2,
      status: 'SUCCEEDED',
      occurredAt: new Date().toISOString(),
      result: { executionId },
    })
    .expect(200, { status: 'applied' });

  const afterSuccess = await fixtures
    .http()
    .get(`/api/tasks/${okTask.body.id}`)
    .set(fixtures.headers)
    .expect(200);
  expect(afterSuccess.body.executionStatus).toBe('SUCCEEDED');

  const history = await fixtures
    .http()
    .get(`/api/tasks/${okTask.body.id}/history`)
    .set(fixtures.headers)
    .expect(200);
  expect(history.body.map((e: { eventType: string }) => e.eventType)).toEqual([
    'TASK_CREATED',
    'EXTERNAL_ACCEPTED',
    'EXECUTION_SUCCEEDED',
  ]);
  expect(history.body[2]).toMatchObject({
    externalEventId: succeededEventId,
    executionId,
    version: 2,
  });

  await fixtures
    .sendSigned({
      eventId: randomUUID(),
      operationId: rejTask.body.operationId,
      version: 2,
      status: 'REJECTED',
      occurredAt: new Date().toISOString(),
      result: { code: 'REJECTED_BY_SCENARIO' },
    })
    .expect(200, { status: 'applied' });

  const afterReject = await fixtures
    .http()
    .get(`/api/tasks/${rejTask.body.id}`)
    .set(fixtures.headers)
    .expect(200);
  expect(afterReject.body.executionStatus).toBe('REJECTED');

  const rejHistory = await fixtures
    .http()
    .get(`/api/tasks/${rejTask.body.id}/history`)
    .set(fixtures.headers)
    .expect(200);
  expect(rejHistory.body[1]).toMatchObject({
    eventType: 'EXECUTION_REJECTED',
    errorCode: 'REJECTED_BY_SCENARIO',
  });
});

it('deduplicates 20 concurrent identical deliveries including uppercase UUIDs', async () => {
  const task = await fixtures.createTask('Concurrent dup').expect(201);
  const eventId = randomUUID();
  const executionId = randomUUID();
  const occurredAt = '2026-12-02T12:00:00.000Z';

  const responses = await Promise.all(
    Array.from({ length: 20 }, (_, index) =>
      fixtures.sendSigned({
        eventId:
          index % 2 === 0 ? eventId.toLowerCase() : eventId.toUpperCase(),
        operationId: task.body.operationId,
        version: 2,
        status: 'SUCCEEDED',
        occurredAt,
        result: {
          executionId:
            index % 2 === 0
              ? executionId.toLowerCase()
              : executionId.toUpperCase(),
        },
      }),
    ),
  );

  expect(responses.every((res) => res.status === 200)).toBe(true);
  expect(responses.filter((res) => res.body.status === 'applied')).toHaveLength(
    1,
  );
  expect(
    responses.filter((res) => res.body.status === 'duplicate'),
  ).toHaveLength(19);
  expect(
    await fixtures.db.inboxEvent.count({ where: { taskId: task.body.id } }),
  ).toBe(1);
  expect(
    await fixtures.db.taskHistory.count({ where: { taskId: task.body.id } }),
  ).toBe(2);
});

it('does not roll back state when v1 ACCEPTED arrives after v2 SUCCEEDED', async () => {
  const task = await fixtures.createTask('Out of order').expect(201);
  const executionId = randomUUID();

  await fixtures
    .sendSigned({
      eventId: randomUUID(),
      operationId: task.body.operationId,
      version: 2,
      status: 'SUCCEEDED',
      occurredAt: new Date().toISOString(),
      result: { executionId },
    })
    .expect(200, { status: 'applied' });

  const staleV1Id = randomUUID();
  await fixtures
    .sendSigned({
      eventId: staleV1Id,
      operationId: task.body.operationId,
      version: 1,
      status: 'ACCEPTED',
      occurredAt: new Date().toISOString(),
    })
    .expect(200, { status: 'stale' });

  const stored = await fixtures.db.task.findUniqueOrThrow({
    where: { id: task.body.id },
  });
  expect(stored.executionStatus).toBe('SUCCEEDED');
  expect(stored.lastEventVersion).toBe(2);
  expect(stored.externalExecutionId).toBe(executionId);

  const staleRow = await fixtures.db.inboxEvent.findUniqueOrThrow({
    where: { eventId: staleV1Id },
  });
  expect(staleRow.outcome).toBe('STALE');
});

it('records observable protocol conflicts (409) without overwriting state', async () => {
  const task = await fixtures.createTask('Conflict task').expect(201);
  const eventId = randomUUID();
  const executionId = randomUUID();

  await fixtures
    .sendSigned({
      eventId,
      operationId: task.body.operationId,
      version: 2,
      status: 'SUCCEEDED',
      occurredAt: new Date().toISOString(),
      result: { executionId },
    })
    .expect(200, { status: 'applied' });

  await fixtures
    .sendSigned({
      eventId,
      operationId: task.body.operationId,
      version: 2,
      status: 'SUCCEEDED',
      occurredAt: new Date().toISOString(),
      result: { executionId: randomUUID() },
    })
    .expect(409);

  await fixtures
    .sendSigned({
      eventId: randomUUID(),
      operationId: task.body.operationId,
      version: 2,
      status: 'REJECTED',
      occurredAt: new Date().toISOString(),
      result: { code: 'REJECTED_BY_SCENARIO' },
    })
    .expect(409);

  const stored = await fixtures.db.task.findUniqueOrThrow({
    where: { id: task.body.id },
  });
  expect(stored.executionStatus).toBe('SUCCEEDED');
  expect(stored.externalExecutionId).toBe(executionId);

  const errors = await fixtures.db.inboxProtocolError.findMany({
    where: { taskId: task.body.id },
    orderBy: { receivedAt: 'asc' },
  });
  expect(errors.map((e) => e.reasonCode)).toEqual([
    'EVENT_ID_CONFLICT',
    'VERSION_CONFLICT',
  ]);
});

it('accepts result before worker ACK and enforces RBAC filters', async () => {
  const title = `Filter-${randomUUID()}`;
  const task = await fixtures.createTask(title).expect(201);
  expect(task.body.deliveryStatus).toBe('PENDING');

  await fixtures
    .sendSigned({
      eventId: randomUUID(),
      operationId: task.body.operationId,
      version: 2,
      status: 'SUCCEEDED',
      occurredAt: new Date().toISOString(),
      result: { executionId: randomUUID() },
    })
    .expect(200, { status: 'applied' });

  const list = await fixtures
    .http()
    .get('/api/tasks')
    .query({ search: title, executionStatus: 'SUCCEEDED' })
    .set(fixtures.headers)
    .expect(200);
  expect(list.body.total).toBe(1);
  expect(list.body.items[0].id).toBe(task.body.id);

  const initiator2 = await fixtures.loginAs('initiator2');
  await fixtures
    .http()
    .get(`/api/tasks/${task.body.id}/history`)
    .set(initiator2)
    .expect(404);
  const operator = await fixtures.loginAs('operator1');
  await fixtures
    .http()
    .get(`/api/tasks/${task.body.id}/history`)
    .set(operator)
    .expect(200);
});

it('D02 confirmed execution registry excludes delivery acknowledgement and includes the actual result', async () => {
  const title = `D02-${randomUUID()}`;
  const task = await fixtures.createTask(title).expect(201);
  const operator = await fixtures.loginAs('operator1');
  const unrelated = await fixtures.loginAs('initiator2');
  const confirmed = (headers: Record<string, string>) =>
    fixtures
      .http()
      .get('/api/tasks')
      .set(headers)
      .query({ search: title, executionStatus: 'SUCCEEDED' })
      .expect(200);

  expect((await confirmed(operator)).body).toMatchObject({
    total: 0,
    items: [],
  });
  const outbox = new OutboxRepository(fixtures.db);
  const claim = await outbox.claim();
  expect(claim?.operationId).toBe(task.body.operationId);
  expect(await outbox.acknowledge(claim!, 202)).toBe(true);
  expect(
    (await fixtures.db.task.findUniqueOrThrow({ where: { id: task.body.id } }))
      .deliveryStatus,
  ).toBe('DELIVERED');
  expect((await confirmed(operator)).body).toMatchObject({
    total: 0,
    items: [],
  });
  await fixtures
    .sendSigned({
      eventId: randomUUID(),
      operationId: task.body.operationId,
      version: 1,
      status: 'ACCEPTED',
      occurredAt: new Date().toISOString(),
    })
    .expect(200, { status: 'applied' });
  expect((await confirmed(operator)).body).toMatchObject({
    total: 0,
    items: [],
  });
  expect((await confirmed(fixtures.headers)).body).toMatchObject({
    total: 0,
    items: [],
  });

  const executionId = randomUUID();
  await fixtures
    .sendSigned({
      eventId: randomUUID(),
      operationId: task.body.operationId,
      version: 2,
      status: 'SUCCEEDED',
      occurredAt: new Date().toISOString(),
      result: { executionId },
    })
    .expect(200, { status: 'applied' });
  for (const headers of [fixtures.headers, operator]) {
    expect((await confirmed(headers)).body).toMatchObject({
      total: 1,
      items: [{ id: task.body.id, executionStatus: 'SUCCEEDED' }],
    });
  }
  expect((await confirmed(unrelated)).body).toMatchObject({
    total: 0,
    items: [],
  });
});
