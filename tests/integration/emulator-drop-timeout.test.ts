import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import request from 'supertest';
import { createEmulator } from '../../apps/emulator/dist/app';
import { OperationsService } from '../../apps/emulator/dist/operations';
import { createDatabase } from '../../packages/emulator-db/dist';
import { testDatabaseUrl, testServiceEnv } from './fixtures';
import { removeEmulatorOperations } from './emulator-fixture';

it('responds with bounded 503 when the execution confirmation query blocks', async () => {
  const db = createDatabase(testDatabaseUrl('emulator'));
  const emulator = await createEmulator(testServiceEnv('emulator'));
  await emulator.app.init();
  const scenarioId = randomUUID();
  const operationId = randomUUID();
  await db.$executeRaw`INSERT INTO fault_scenarios (id, mode, remaining) VALUES (${scenarioId}::uuid, 'DROP_RESPONSE', 1)`;
  try {
    await db.$transaction(
      async (tx) => {
        await tx.$executeRaw`LOCK TABLE execution_records IN ACCESS EXCLUSIVE MODE`;
        const start = performance.now();
        const result = await request(emulator.app.getHttpServer())
          .post('/api/operations')
          .send({
            operationId,
            attemptId: randomUUID(),
            payload: { title: 'blocked confirmation', description: 'test' },
          });
        expect(result.status).toBe(503);
        expect(performance.now() - start).toBeLessThan(4800);
      },
      { timeout: 10000 },
    );
  } finally {
    await emulator.app.close();
    await removeEmulatorOperations(db, [operationId]);
    await db.faultScenario.updateMany({
      where: { id: scenarioId },
      data: { remaining: 0 },
    });
    await db.faultScenario.deleteMany({ where: { id: scenarioId } });
    await db.$disconnect();
  }
});

it('does not poll execution after the client disconnects before acceptance commits', async () => {
  const db = createDatabase(testDatabaseUrl('emulator'));
  const emulator = await createEmulator(testServiceEnv('emulator'));
  await emulator.app.listen(0, '127.0.0.1');
  const operationId = randomUUID();
  const scenarioId = randomUUID();
  const spy = jest.spyOn(emulator.app.get(OperationsService), 'executed');
  await db.$executeRaw`CREATE FUNCTION f04_block_accept_disconnect() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.title='DISCONNECT_BEFORE_COMMIT' THEN PERFORM pg_advisory_xact_lock(57898237); NEW.execute_after=now()+interval '1 hour'; END IF; RETURN NEW; END $$`;
  await db.$executeRaw`CREATE TRIGGER f04_block_accept_disconnect BEFORE INSERT ON external_operations FOR EACH ROW EXECUTE FUNCTION f04_block_accept_disconnect()`;
  await db.$executeRaw`INSERT INTO fault_scenarios (id, mode, remaining) VALUES (${scenarioId}::uuid, 'DROP_RESPONSE', 1)`;
  const abort = new AbortController();
  try {
    await db.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(57898237)`;
        const pending = fetch(`${await emulator.app.getUrl()}/api/operations`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            operationId,
            attemptId: randomUUID(),
            payload: { title: 'DISCONNECT_BEFORE_COMMIT', description: 'test' },
          }),
          signal: abort.signal,
        }).catch((error: unknown) => error);
        const deadline = Date.now() + 3000;
        let waiting = 0;
        while (Date.now() < deadline && waiting === 0) {
          const rows = await db.$queryRaw<
            { count: number }[]
          >`SELECT count(*)::integer AS count FROM pg_locks WHERE locktype='advisory' AND NOT granted`;
          waiting = rows[0]!.count;
          if (!waiting) await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(waiting).toBeGreaterThan(0);
        abort.abort();
        await pending;
      },
      { timeout: 10000 },
    );
    const deadline = Date.now() + 5000;
    while (
      Date.now() < deadline &&
      (await db.externalOperation.count({ where: { operationId } })) === 0
    )
      await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await db.externalOperation.count({ where: { operationId } })).toBe(
      1,
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(spy).not.toHaveBeenCalled();
  } finally {
    abort.abort();
    await emulator.app.close();
    spy.mockRestore();
    await db.$executeRaw`DROP TRIGGER f04_block_accept_disconnect ON external_operations`;
    await db.$executeRaw`DROP FUNCTION f04_block_accept_disconnect()`;
    await removeEmulatorOperations(db, [operationId]);
    await db.faultScenario.deleteMany({ where: { id: scenarioId } });
    await db.$disconnect();
  }
});
