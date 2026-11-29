import { randomUUID } from 'node:crypto';
import { setupTasks } from './tasks-fixture';

const fixtures = setupTasks();
const { create, db, http, loginAs } = fixtures;

it('restricts attempt history by ownership and returns only safe fields', async () => {
  const task = await create(randomUUID()).expect(201);
  const outbox = await db.outbox.findUniqueOrThrow({
    where: { taskId: task.body.id },
  });
  await db.deliveryAttempt.create({
    data: { id: randomUUID(), outboxId: outbox.id, attemptNumber: 1 },
  });
  try {
    const path = `/api/tasks/${task.body.id}/attempts`;
    await http().get(path).expect(401);
    const other = await loginAs('initiator2');
    const foreign = await http().get(path).set(other).expect(404);
    await http()
      .get(`/api/tasks/${randomUUID()}/attempts`)
      .set(other)
      .expect(404, foreign.body);
    const own = await http().get(path).set(fixtures.headers).expect(200);
    expect(own.body).toHaveLength(1);
    expect(own.body[0]).toMatchObject({
      attemptNumber: 1,
      status: 'IN_PROGRESS',
    });
    expect(own.body[0]).not.toHaveProperty('leaseToken');
    const operator = await loginAs('operator1');
    await http().get(path).set(operator).expect(200, own.body);
  } finally {
    await db.deliveryAttempt.deleteMany({ where: { outboxId: outbox.id } });
  }
});
