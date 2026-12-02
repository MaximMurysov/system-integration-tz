import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createEmulator } from '../../apps/emulator/dist/app';
import { createDatabase } from '../../packages/emulator-db/dist';
import { testDatabaseUrl, testServiceEnv } from './fixtures';

it('returns one consistent administrative snapshot across a concurrent execution commit', async () => {
  const db = createDatabase(testDatabaseUrl('emulator'));
  const secret = 'test-control-secret-at-least-32-bytes';
  const emulator = await createEmulator({
    ...testServiceEnv('emulator'),
    EMULATOR_DEMO_ENABLED: 'true',
    EMULATOR_ADMIN_SECRET: secret,
    EMULATOR_ADMIN_ORIGIN: 'http://127.0.0.1:15175',
  });
  await emulator.app.init();
  const operationId = randomUUID();
  await db.$executeRaw`INSERT INTO external_operations (operation_id, title, description, execute_after) VALUES (${operationId}::uuid, 'Snapshot', 'Test', now()+interval '1 hour')`;
  let pending: Promise<request.Response> | undefined;
  try {
    await db.$transaction(
      async (tx) => {
        await tx.$executeRaw`LOCK TABLE execution_records IN ACCESS EXCLUSIVE MODE`;
        pending = request(emulator.app.getHttpServer())
          .get('/admin/api/state')
          .set('Host', '127.0.0.1:15175')
          .set('X-Emulator-Secret', secret)
          .then((response) => response);
        const deadline = Date.now() + 3000;
        let waiting = 0;
        while (Date.now() < deadline && waiting === 0) {
          const rows = await db.$queryRaw<
            { count: number }[]
          >`SELECT count(*)::integer AS count FROM pg_locks WHERE locktype='relation' AND NOT granted`;
          waiting = rows[0]!.count;
          if (!waiting) await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(waiting).toBeGreaterThan(0);
        await new Promise((resolve) => setTimeout(resolve, 100));
        await tx.executionRecord.create({
          data: {
            executionId: randomUUID(),
            operationId,
            effect: { title: 'Snapshot', description: 'Test' },
          },
        });
        await tx.externalOperation.update({
          where: { operationId },
          data: { status: 'SUCCEEDED' },
        });
      },
      { timeout: 10000 },
    );
    const response = await pending!;
    expect(response.status).toBe(200);
    const operation = (
      response.body.operations as {
        operationId: string;
        status: string;
        executionCount: number;
      }[]
    ).find((item) => item.operationId === operationId);
    expect(operation).toMatchObject({ status: 'ACCEPTED', executionCount: 0 });
    expect(
      (response.body.executions as { operationId: string }[]).some(
        (item) => item.operationId === operationId,
      ),
    ).toBe(false);
  } finally {
    await emulator.app.close();
    await db.executionRecord.deleteMany({ where: { operationId } });
    await db.externalOperation.deleteMany({ where: { operationId } });
    await db.$disconnect();
  }
});
