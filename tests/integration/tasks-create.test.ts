import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request as forward } from 'node:http';
import request from 'supertest';
import { setupTasks, taskPayload as payload } from './tasks-fixture';
import { prepareDatabases, testAuthOrigin } from './fixtures';

const fixtures = setupTasks();
const { create, db, http } = fixtures;

it('creates exactly one durable operation for 20 concurrent HTTP requests', async () => {
  const key = randomUUID();
  const responses = await Promise.all(
    Array.from({ length: 20 }, () => create(key)),
  );
  expect(responses.map((response) => response.status).sort()).toEqual([
    200, 200, 200, 200, 200, 200, 200, 200, 200, 200, 200, 200, 200, 200, 200,
    200, 200, 200, 200, 201,
  ]);
  expect(new Set(responses.map((response) => response.body.id)).size).toBe(1);
  expect(
    new Set(responses.map((response) => response.body.operationId)).size,
  ).toBe(1);
  const [counts] = await db.$queryRaw<
    [{ tasks: number; history: number; outbox: number }]
  >`
    SELECT (SELECT count(*)::integer FROM tasks WHERE idempotency_key = ${key}::uuid) AS tasks,
      (SELECT count(*)::integer FROM task_history h JOIN tasks t ON t.id=h.task_id WHERE t.idempotency_key=${key}::uuid) AS history,
      (SELECT count(*)::integer FROM outbox o JOIN tasks t ON t.id=o.task_id WHERE t.idempotency_key=${key}::uuid) AS outbox`;
  expect(counts).toEqual({ tasks: 1, history: 1, outbox: 1 });
  expect(responses[0]!.body).not.toHaveProperty('payloadHash');
});

it('keeps identical payloads with different keys independent', async () => {
  const first = await create(randomUUID()).expect(201);
  const second = await create(randomUUID()).expect(201);
  expect(first.body.id).not.toBe(second.body.id);
  expect(first.body.operationId).not.toBe(second.body.operationId);
});

it('rejects a changed payload and preserves the winning operation', async () => {
  const key = randomUUID();
  const first = await create(key).expect(201);
  await create(key, { ...payload, title: 'Другое' }).expect(409);
  await create(key).expect(200, first.body);
});

it('normalizes NFC, line endings and edge whitespace, preserving inner whitespace and case', async () => {
  const key = randomUUID();
  const first = await create(key, {
    title: '  e\u0301  ',
    description: ' a\r\nb\rc ',
  }).expect(201);
  expect(first.body).toMatchObject({
    title: 'é',
    description: 'a\nb\nc',
    executionStatus: 'NOT_CONFIRMED',
    deliveryStatus: 'PENDING',
  });
  await create(key, { title: 'é', description: 'a\nb\nc' }).expect(
    200,
    first.body,
  );
  await create(key, { title: 'É', description: 'a\nb\nc' }).expect(409);
  await create(key, { title: 'é', description: 'a  b\nc' }).expect(409);
});

it('resolves concurrent different payloads without mutating the winner', async () => {
  const key = randomUUID();
  const results = await Promise.all([
    create(key),
    create(key, { ...payload, title: 'Иное' }),
  ]);
  expect(results.map((result) => result.status).sort()).toEqual([201, 409]);
  const winner = results.find((result) => result.status === 201)!;
  await http()
    .get('/api/tasks/' + winner.body.id)
    .set(fixtures.headers)
    .expect(200, winner.body);
});

it.each([
  {},
  { title: '', description: 'a' },
  { title: ' ', description: 'a' },
  { title: 'a', description: '' },
  { title: 'a'.repeat(201), description: 'a' },
  { title: 'a', description: 'a'.repeat(2001) },
  { title: 1, description: 'a' },
  { ...payload, ownerId: randomUUID() },
  { ...payload, userId: randomUUID() },
  { ...payload, executionStatus: 'NOT_CONFIRMED' },
  { ...payload, deliveryStatus: 'PENDING' },
  { ...payload, role: 'OPERATOR' },
  { title: '\u0000', description: 'a' },
  { title: '\ud800', description: 'a' },
])('rejects invalid or extra task fields: %j', async (body) => {
  await http()
    .post('/api/tasks')
    .set(fixtures.headers)
    .set('Idempotency-Key', randomUUID())
    .send(body)
    .expect(400);
});

it('validates keys, media type and body size without changing login limits', async () => {
  for (const key of ['', 'invalid', '123']) {
    await create(key).expect(400);
  }
  await http()
    .post('/api/tasks')
    .set(fixtures.headers)
    .send(payload)
    .expect(400);
  await http()
    .post('/api/tasks')
    .set(fixtures.headers)
    .set('Idempotency-Key', randomUUID())
    .type('text')
    .send('text')
    .expect(415);
  await http()
    .post('/api/tasks')
    .set(fixtures.headers)
    .set('Idempotency-Key', randomUUID())
    .send({ title: 'x', description: 'x'.repeat(33 * 1024) })
    .expect(413);
  await http()
    .post('/api/auth/login')
    .set('Origin', testAuthOrigin)
    .send({ login: 'x', password: 'x'.repeat(9 * 1024) })
    .expect(413);
});

it('enforces session, Origin and CSRF on task writes', async () => {
  await http().post('/api/tasks').send(payload).expect(401);
  await http().get('/api/tasks').expect(401);
  await http()
    .post('/api/tasks')
    .set(fixtures.headers)
    .set('Origin', 'https://invalid.test')
    .set('Idempotency-Key', randomUUID())
    .send(payload)
    .expect(403);
  await http()
    .post('/api/tasks')
    .set('Cookie', fixtures.headers.Cookie)
    .set('Origin', testAuthOrigin)
    .set('Idempotency-Key', randomUUID())
    .send(payload)
    .expect(403);
});

it.each(['task_history', 'outbox'] as const)(
  'rolls back the entire operation when %s insert fails',
  async (table) => {
    const key = randomUUID();
    await db.$executeRaw`CREATE FUNCTION f02_reject_creation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF EXISTS (SELECT 1 FROM tasks WHERE id=NEW.task_id AND title='ROLLBACK_TEST') THEN RAISE EXCEPTION 'fixture failure'; END IF; RETURN NEW; END $$`;
    try {
      if (table === 'task_history')
        await db.$executeRaw`CREATE TRIGGER f02_fail BEFORE INSERT ON task_history FOR EACH ROW EXECUTE FUNCTION f02_reject_creation()`;
      else
        await db.$executeRaw`CREATE TRIGGER f02_fail BEFORE INSERT ON outbox FOR EACH ROW EXECUTE FUNCTION f02_reject_creation()`;
      await create(key, { title: 'ROLLBACK_TEST', description: 'test' }).expect(
        500,
        { status: 500, title: 'Internal Server Error' },
      );
      expect(await db.task.count({ where: { idempotencyKey: key } })).toBe(0);
      expect(
        await db.taskHistory.count({
          where: { task: { idempotencyKey: key } },
        }),
      ).toBe(0);
      expect(
        await db.outbox.count({ where: { task: { idempotencyKey: key } } }),
      ).toBe(0);
    } finally {
      if (table === 'task_history')
        await db.$executeRaw`DROP TRIGGER IF EXISTS f02_fail ON task_history`;
      else await db.$executeRaw`DROP TRIGGER IF EXISTS f02_fail ON outbox`;
      await db.$executeRaw`DROP FUNCTION f02_reject_creation()`;
    }
    await create(key).expect(201);
  },
);

it('replays after API restart and migration reapplication without losing stored data', async () => {
  const key = randomUUID();
  const original = await create(key).expect(201);
  await fixtures.app.close();
  prepareDatabases('migrate');
  await fixtures.start();
  await create(key).expect(200, original.body);
});

it('replays the durable operation after the HTTP connection drops its committed response', async () => {
  const key = randomUUID();
  await fixtures.app.listen(0, '127.0.0.1');
  const upstream = await fixtures.app.getUrl();
  let upstreamStatus: number | undefined;
  const proxy = createServer((incoming, downstream) => {
    const api = forward(upstream + incoming.url, {
      method: incoming.method,
      headers: incoming.headers,
    });
    api.on('error', (error) => downstream.destroy(error));
    api.on('response', (response) => {
      response.on('end', () => {
        upstreamStatus = response.statusCode;
        downstream.destroy();
      });
      response.resume();
    });
    incoming.pipe(api);
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  try {
    await expect(
      create(key, payload, fixtures.headers, request(proxy)),
    ).rejects.toMatchObject({
      code: 'ECONNRESET',
    });
    expect(upstreamStatus).toBe(201);
    const where = { idempotencyKey: key };
    const committed = await db.task.findFirstOrThrow({
      where,
      include: { history: true, outbox: true },
    });
    expect(committed).toMatchObject({
      ...payload,
      history: [{ eventType: 'TASK_CREATED' }],
      outbox: { status: 'PENDING' },
    });

    await fixtures.app.close();
    await fixtures.start();
    const replay = await create(key).expect(200);
    expect(replay.body).toMatchObject({
      ...payload,
      id: committed.id,
      operationId: committed.operationId,
    });
    expect(await db.task.count({ where })).toBe(1);
    expect(await db.taskHistory.count({ where: { task: where } })).toBe(1);
    expect(await db.outbox.count({ where: { task: where } })).toBe(1);
    expect(
      await db.task.findFirstOrThrow({
        where,
        include: { history: true, outbox: true },
      }),
    ).toEqual(committed);
  } finally {
    await new Promise<void>((resolve, reject) =>
      proxy.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
