import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createApi } from '../../apps/api/dist/app';
import { testAuthEnv } from './fixtures';
import { setupInbox, signPayload } from './inbox-fixture';

const fixtures = setupInbox();

it('returns 404 when INBOX_ENABLED is not true', async () => {
  const disabled = await createApi(testAuthEnv());
  await disabled.app.init();
  try {
    const raw = JSON.stringify({
      eventId: randomUUID(),
      operationId: randomUUID(),
      version: 1,
      status: 'ACCEPTED',
      occurredAt: new Date().toISOString(),
    });
    await request(disabled.app.getHttpServer())
      .post('/api/inbox/events')
      .set(signPayload(raw))
      .send(raw)
      .expect('Cache-Control', 'no-store')
      .expect(404);
  } finally {
    await disabled.app.close();
  }
});

it('rejects missing, invalid, tampered, and expired HMAC signatures with 401', async () => {
  const task = await fixtures.createTask().expect(201);
  const event = {
    eventId: randomUUID(),
    operationId: task.body.operationId,
    version: 1,
    status: 'ACCEPTED',
    occurredAt: new Date().toISOString(),
  };
  const raw = JSON.stringify(event);

  await fixtures.http().post('/api/inbox/events').send(event).expect(401);
  await fixtures
    .sendSigned(event, 'wrong-secret-with-at-least-32-chars!!')
    .expect(401);

  const validHeaders = signPayload(raw);
  await fixtures
    .http()
    .post('/api/inbox/events')
    .set(validHeaders)
    .send(`${raw} `)
    .expect(401);

  const staleTs = String(Math.floor(Date.now() / 1000) - 301);
  await fixtures
    .http()
    .post('/api/inbox/events')
    .set(signPayload(raw, undefined, staleTs))
    .send(raw)
    .expect(401);

  const futureTs = String(Math.floor(Date.now() / 1000) + 301);
  await fixtures
    .http()
    .post('/api/inbox/events')
    .set(signPayload(raw, undefined, futureTs))
    .send(raw)
    .expect(401);

  expect(
    await fixtures.db.inboxEvent.count({ where: { taskId: task.body.id } }),
  ).toBe(0);
});

it('rejects malformed media types, oversized bodies, broken JSON, and invalid event schemas', async () => {
  const task = await fixtures.createTask().expect(201);
  const base = {
    eventId: randomUUID(),
    operationId: task.body.operationId,
    occurredAt: new Date().toISOString(),
  };

  const validRaw = JSON.stringify({ ...base, version: 1, status: 'ACCEPTED' });
  const sig = signPayload(validRaw);
  await fixtures
    .http()
    .post('/api/inbox/events')
    .set({
      'Content-Type': 'text/plain',
      'X-Event-Timestamp': sig['X-Event-Timestamp'],
      'X-Event-Signature': 'sha256=not-64-hex',
    })
    .send(validRaw)
    .expect(401);

  await fixtures
    .http()
    .post('/api/inbox/events')
    .set({ ...sig, 'Content-Type': 'text/plain' })
    .send(validRaw)
    .expect(415);

  await fixtures
    .http()
    .post('/api/inbox/events')
    .set({ ...sig, 'Content-Encoding': 'gzip' })
    .send(validRaw)
    .expect(415);

  const badUtf8 = Buffer.from([0xff, 0xfe, 0xfd]);
  await fixtures.app.listen(0, '127.0.0.1');
  const badUtf8Response = await fetch(
    `${await fixtures.app.getUrl()}/api/inbox/events`,
    {
      method: 'POST',
      headers: signPayload(badUtf8),
      body: badUtf8,
    },
  );
  expect(badUtf8Response.status).toBe(400);

  const oversized = JSON.stringify({ padding: 'x'.repeat(17_000) });
  await fixtures
    .http()
    .post('/api/inbox/events')
    .set(signPayload(oversized))
    .send(oversized)
    .expect(413);

  const brokenJson = '{"eventId":';
  await fixtures
    .http()
    .post('/api/inbox/events')
    .set(signPayload(brokenJson))
    .send(brokenJson)
    .expect(400);

  for (const invalid of [
    { ...base, version: 2, status: 'ACCEPTED' },
    { ...base, version: 1, status: 'ACCEPTED', extra: true },
    { ...base, version: 2, status: 'SUCCEEDED' },
    {
      ...base,
      version: 1,
      status: 'SUCCEEDED',
      result: { executionId: randomUUID() },
    },
    { ...base, version: 2, status: 'REJECTED', result: { code: 'OTHER' } },
  ]) {
    await fixtures.sendSigned(invalid).expect(400);
  }

  expect(
    await fixtures.db.inboxEvent.count({ where: { taskId: task.body.id } }),
  ).toBe(0);
});

it('returns 404 and records UNKNOWN_OPERATION for an authentic event with an unknown operationId', async () => {
  const eventId = randomUUID();
  fixtures.trackUnknownEventId(eventId);
  const operationId = randomUUID();
  await fixtures
    .sendSigned({
      eventId,
      operationId,
      version: 2,
      status: 'SUCCEEDED',
      occurredAt: new Date().toISOString(),
      result: { executionId: randomUUID() },
    })
    .expect(404);

  const recorded = await fixtures.db.inboxProtocolError.findMany({
    where: { eventId },
  });
  expect(recorded).toHaveLength(1);
  expect(recorded[0]).toMatchObject({
    taskId: null,
    operationId,
    reasonCode: 'UNKNOWN_OPERATION',
    version: 2,
  });
});

it('returns 503 and rolls back atomically on PostgreSQL lock timeout, then succeeds on retry', async () => {
  const task = await fixtures.createTask('Lock timeout task').expect(201);
  const event = {
    eventId: randomUUID(),
    operationId: task.body.operationId,
    version: 2,
    status: 'SUCCEEDED',
    occurredAt: new Date().toISOString(),
    result: { executionId: randomUUID() },
  };

  await fixtures.db
    .$executeRaw`ALTER ROLE si_main_test IN DATABASE si_main_test SET statement_timeout = '400ms'`;
  try {
    await fixtures.app.close();
    await fixtures.start();
    const response = await fixtures.db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM tasks WHERE id = ${task.body.id}::uuid FOR UPDATE`;
        return fixtures.sendSigned(event).timeout(4000);
      },
      { timeout: 5000 },
    );
    expect(response.status).toBe(503);
    expect(
      await fixtures.db.inboxEvent.count({ where: { taskId: task.body.id } }),
    ).toBe(0);
    expect(
      await fixtures.db.taskHistory.count({ where: { taskId: task.body.id } }),
    ).toBe(1);
  } finally {
    await fixtures.db
      .$executeRaw`ALTER ROLE si_main_test IN DATABASE si_main_test RESET statement_timeout`;
    await fixtures.app.close();
    await fixtures.start();
  }

  await fixtures.sendSigned(event).expect(200, { status: 'applied' });
  const confirmed = await fixtures.db.task.findUniqueOrThrow({
    where: { id: task.body.id },
  });
  expect(confirmed.executionStatus).toBe('SUCCEEDED');
});
