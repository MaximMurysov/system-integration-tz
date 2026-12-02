import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createEmulator } from '../../apps/emulator/dist/app';
import { createDatabase } from '../../packages/emulator-db/dist';
import { testDatabaseUrl, testServiceEnv } from './fixtures';
import { removeEmulatorOperations } from './emulator-fixture';

it('limits the stored raw text and preserves exact payload identity', async () => {
  const db = createDatabase(testDatabaseUrl('emulator'));
  const emulator = await createEmulator(testServiceEnv('emulator'));
  await emulator.app.init();
  const operationId = randomUUID();
  const invalidIds = [randomUUID(), randomUUID()];
  const payload = { title: '  exact  ', description: '  description  ' };
  const send = (id: string, input: typeof payload) =>
    request(emulator.app.getHttpServer())
      .post('/api/operations')
      .send({ operationId: id, attemptId: randomUUID(), payload: input });
  try {
    await send(invalidIds[0]!, {
      title: `${' '.repeat(200)}x`,
      description: 'valid',
    }).expect(400);
    await send(invalidIds[1]!, {
      title: 'valid',
      description: `${' '.repeat(2000)}x`,
    }).expect(400);
    await send(operationId, payload).expect(202);
    await send(operationId, payload).expect(200);
    await send(operationId, { ...payload, title: 'exact' }).expect(409);
    const deadline = Date.now() + 5000;
    let effect = await db.executionRecord.findUnique({
      where: { operationId },
    });
    while (!effect && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      effect = await db.executionRecord.findUnique({ where: { operationId } });
    }
    expect(effect?.effect).toEqual(payload);
  } finally {
    await emulator.app.close();
    await removeEmulatorOperations(db, [operationId, ...invalidIds]);
    await db.$disconnect();
  }
});
