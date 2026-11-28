import { randomUUID } from 'node:crypto';
import { setupTasks, taskPayload as payload } from './tasks-fixture';

const fixtures = setupTasks();
const { create, db, http, loginAs } = fixtures;

it('isolates identical keys, objects, history, filtered search and count between accounts', async () => {
  const key = randomUUID();
  const title = 'Private-' + randomUUID();
  const first = await create(key, { ...payload, title }).expect(201);
  const secondHeaders = await loginAs('initiator2');
  const second = await create(key, payload, secondHeaders).expect(201);
  expect(second.body.id).not.toBe(first.body.id);
  for (const suffix of ['', '/history']) {
    const foreign = await http()
      .get('/api/tasks/' + first.body.id + suffix)
      .set(secondHeaders)
      .expect(404);
    await http()
      .get('/api/tasks/' + randomUUID() + suffix)
      .set(secondHeaders)
      .expect(404, foreign.body);
    await http()
      .get('/api/tasks/' + first.body.id + suffix)
      .set(fixtures.headers)
      .expect('Cache-Control', 'no-store')
      .expect(200);
  }
  await http()
    .get('/api/tasks')
    .query({ search: title })
    .set(secondHeaders)
    .expect(200, { items: [], total: 0, page: 1, pageSize: 20 });
  await http()
    .get('/api/tasks')
    .query({ ownerId: first.body.ownerId })
    .set(secondHeaders)
    .expect(403);
  const operator = await loginAs('operator1');
  await http()
    .post('/api/tasks')
    .set(operator)
    .set('Idempotency-Key', randomUUID())
    .send(payload)
    .expect(403);
  for (const suffix of ['', '/history'])
    await http()
      .get('/api/tasks/' + first.body.id + suffix)
      .set(operator)
      .expect(200);
  const list = await http()
    .get('/api/tasks')
    .query({
      ownerId: first.body.ownerId,
      search: title,
      executionStatus: 'NOT_CONFIRMED',
      deliveryStatus: 'PENDING',
    })
    .set(operator)
    .expect(200);
  expect(list.body.total).toBe(1);
  expect(list.body.items[0].id).toBe(first.body.id);
});

it.each([
  { page: '0' },
  { page: '-1' },
  { page: '1.5' },
  { pageSize: '101' },
  { pageSize: '0' },
  { ownerId: 'bad' },
  { executionStatus: 'DONE' },
  { deliveryStatus: 'SENT' },
  { unexpected: 'x' },
  { search: '' },
])('validates list query %j', async (query) => {
  await http().get('/api/tasks').set(fixtures.headers).query(query).expect(400);
});

it('rejects malformed resource UUIDs', async () => {
  for (const suffix of ['', '/history'])
    await http()
      .get('/api/tasks/not-a-uuid' + suffix)
      .set(fixtures.headers)
      .expect(400);
});

it.each(['initiator2', 'operator1'])(
  'rejects missing, invalid and stale session proofs before returning task data for %s',
  async (login) => {
    const previous = fixtures.headers;
    const next = await loginAs(login);
    const created = await create(randomUUID()).expect(201);
    for (const path of [
      '/api/tasks',
      '/api/tasks/' + created.body.id,
      '/api/tasks/' + created.body.id + '/history',
    ]) {
      const read = () =>
        http()
          .get(path)
          .set('Cookie', next.Cookie)
          .set('X-Expected-Role', next['X-Expected-Role']);
      await read().expect('Cache-Control', 'no-store').expect(409, {
        status: 409,
        title: 'Conflict',
      });
      for (const candidate of [
        'invalid',
        previous['X-Expected-Session'],
        next['X-Expected-Session'] + ', ' + next['X-Expected-Session'],
      ]) {
        await read().set('X-Expected-Session', candidate).expect(409, {
          status: 409,
          title: 'Conflict',
        });
      }
    }
  },
);

it('checks the expected role on all reads when the database changes an existing session', async () => {
  const previous = fixtures.headers;
  const second = await loginAs('initiator2');
  const title = 'Role change ' + randomUUID();
  const own = await create(randomUUID(), { ...payload, title }).expect(201);
  const foreign = await create(
    randomUUID(),
    { ...payload, title },
    second,
  ).expect(201);
  const paths = [
    '/api/tasks?search=' + encodeURIComponent(title),
    '/api/tasks/' + foreign.body.id,
    '/api/tasks/' + foreign.body.id + '/history',
  ];
  const operatorProof = { ...previous, 'X-Expected-Role': 'OPERATOR' };
  const read = (path: string) => http().get(path);
  const me = () =>
    http().get('/api/auth/me').set('Cookie', previous.Cookie).expect(200);
  const user = { id: own.body.ownerId as string };
  const conflict = { status: 409, title: 'Conflict' };
  for (const path of paths) {
    await read(path).set(operatorProof).expect(409, conflict);
  }
  const before = await me();
  await db.user.update({ where: user, data: { role: 'OPERATOR' } });
  try {
    const after = await me();
    expect(after.body).toEqual({
      ...before.body,
      user: { ...before.body.user, role: 'OPERATOR' },
    });
    for (const path of paths) {
      await read(path)
        .set(previous)
        .expect('Cache-Control', 'no-store')
        .expect(409, conflict);
      for (const role of [undefined, 'OPERATOR, INITIATOR', 'invalid']) {
        const request = read(path)
          .set('Cookie', previous.Cookie)
          .set('X-Expected-Session', previous['X-Expected-Session']);
        if (role !== undefined) request.set('X-Expected-Role', role);
        await request.expect(409, conflict);
      }
    }
    const list = await read(paths[0]!).set(operatorProof).expect(200);
    expect(list.body.total).toBe(2);
    expect(list.body.items).toContainEqual(foreign.body);
    await read(paths[1]!).set(operatorProof).expect(200, foreign.body);
    const history = await read(paths[2]!).set(operatorProof).expect(200);
    expect(history.body).toMatchObject([
      { taskId: foreign.body.id, eventType: 'TASK_CREATED' },
    ]);
  } finally {
    await db.user.update({ where: user, data: { role: 'INITIATOR' } });
  }
});

it.each(['%', '_', '\\'] as const)(
  'matches literal %s in title and count within each ownership scope',
  async (symbol) => {
    const marker = 'Literal-' + randomUUID();
    const title = marker + 'a' + symbol + 'b';
    const search = title.toLowerCase();
    const first = await create(randomUUID(), { ...payload, title }).expect(201);
    await create(randomUUID(), { ...payload, title: marker + 'aXb' }).expect(
      201,
    );
    const secondHeaders = await loginAs('initiator2');
    const second = await create(
      randomUUID(),
      { ...payload, title },
      secondHeaders,
    ).expect(201);
    const operator = await loginAs('operator1');

    for (const [headers, ids, ownerId] of [
      [fixtures.headers, [first.body.id], undefined],
      [secondHeaders, [second.body.id], undefined],
      [operator, [first.body.id, second.body.id], undefined],
      [operator, [second.body.id], second.body.ownerId],
    ] as const) {
      const result = await http()
        .get('/api/tasks')
        .set(headers)
        .query({ search, ownerId })
        .expect(200);
      expect(result.body.total).toBe(ids.length);
      expect(
        result.body.items.map((item: { id: string }) => item.id).sort(),
      ).toEqual([...ids].sort());
    }
  },
);

it('paginates with a stable ID tie breaker and the same filtered count', async () => {
  const title = 'Pagination-' + randomUUID();
  const ids: string[] = [];
  for (let index = 0; index < 3; index++)
    ids.push(
      (await create(randomUUID(), { ...payload, title }).expect(201)).body.id,
    );
  await db.task.updateMany({
    where: { id: { in: ids } },
    data: { createdAt: new Date('2026-01-01T00:00:00Z') },
  });
  const found: string[] = [];
  for (const page of [1, 2, 3]) {
    const result = await http()
      .get('/api/tasks')
      .set(fixtures.headers)
      .query({ search: title, page, pageSize: 1 })
      .expect(200);
    expect(result.body.total).toBe(3);
    expect(result.body.items).toHaveLength(1);
    found.push(result.body.items[0].id);
  }
  expect(found).toEqual(ids.sort().reverse());
});
