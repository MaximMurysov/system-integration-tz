import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createEmulator } from '../../apps/emulator/dist/app';
import { signReconciliationPath } from '../../apps/emulator/dist/reconciliation-auth';
import { externalOperationStateSchema } from '../../packages/contracts/dist';
import { createDatabase } from '../../packages/emulator-db/dist';
import { removeEmulatorOperations } from './emulator-fixture';
import { testDatabaseUrl, testServiceEnv } from './fixtures';

const secret = 'f07-emulator-reconciliation-secret-32-chars!!';

function authHeaders(
  operationId: string,
  overrideSecret = secret,
  timestamp = String(Math.floor(Date.now() / 1000)),
) {
  return {
    'X-Reconciliation-Timestamp': timestamp,
    'X-Reconciliation-Signature': signReconciliationPath(
      overrideSecret,
      timestamp,
      operationId,
    ),
  };
}

describe('Emulator read-only reconciliation API (F07)', () => {
  const db = createDatabase(testDatabaseUrl('emulator'));
  const createdOperationIds: string[] = [];
  const createdScenarioIds: string[] = [];

  afterEach(async () => {
    if (createdOperationIds.length > 0) {
      await removeEmulatorOperations(db, createdOperationIds);
      createdOperationIds.length = 0;
    }
    if (createdScenarioIds.length > 0) {
      await db.faultScenario.deleteMany({
        where: { id: { in: createdScenarioIds } },
      });
      createdScenarioIds.length = 0;
    }
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  it('returns 404 when EMULATOR_RECONCILIATION_SECRET is not configured', async () => {
    const { app } = await createEmulator(testServiceEnv('emulator'));
    await app.init();
    try {
      const opId = randomUUID();
      await request(app.getHttpServer())
        .get(`/api/operations/${opId}`)
        .set(authHeaders(opId))
        .expect(404);
    } finally {
      await app.close();
    }
  });

  it('enforces HMAC auth, timestamp window, UUID validation, and read-only snapshots', async () => {
    const { app } = await createEmulator({
      ...testServiceEnv('emulator'),
      EMULATOR_RECONCILIATION_SECRET: secret,
    });
    await app.init();
    const http = () => request(app.getHttpServer());

    try {
      const missingId = randomUUID();
      await http().get(`/api/operations/${missingId}`).expect(401);
      await http()
        .get(`/api/operations/${missingId}`)
        .set(authHeaders(missingId, 'wrong-secret-at-least-32-chars-long!'))
        .expect(401);
      await http()
        .get(`/api/operations/${missingId}`)
        .set(
          authHeaders(
            missingId,
            secret,
            String(Math.floor(Date.now() / 1000) - 305),
          ),
        )
        .expect(401);
      await http()
        .get('/api/operations/not-a-uuid')
        .set(authHeaders('not-a-uuid'))
        .expect(400);

      const notFoundRes = await http()
        .get(`/api/operations/${missingId}`)
        .set(authHeaders(missingId))
        .expect(200);
      expect(notFoundRes.headers['cache-control']).toBe('no-store');
      expect(externalOperationStateSchema.parse(notFoundRes.body)).toEqual({
        operationId: missingId,
        state: 'NOT_FOUND',
      });

      const succeededId = randomUUID();
      createdOperationIds.push(succeededId);
      await http()
        .post('/api/operations')
        .send({
          operationId: succeededId,
          attemptId: randomUUID(),
          payload: { title: 'F07 OK', description: 'Success path' },
        })
        .expect(202);

      let stateRes = await http()
        .get(`/api/operations/${succeededId}`)
        .set(authHeaders(succeededId))
        .expect(200);
      for (let i = 0; i < 40 && stateRes.body.state !== 'SUCCEEDED'; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        stateRes = await http()
          .get(`/api/operations/${succeededId}`)
          .set(authHeaders(succeededId))
          .expect(200);
      }
      const parsedSucceeded = externalOperationStateSchema.parse(stateRes.body);
      expect(parsedSucceeded.state).toBe('SUCCEEDED');

      // Read-only guarantee: repeated reads never increment execution_records
      await http()
        .get(`/api/operations/${succeededId}`)
        .set(authHeaders(succeededId))
        .expect(200);
      expect(
        await db.executionRecord.count({ where: { operationId: succeededId } }),
      ).toBe(1);

      const rejectedId = randomUUID();
      createdOperationIds.push(rejectedId);
      const scenario = await db.faultScenario.create({
        data: {
          id: randomUUID(),
          mode: 'REJECT_OPERATION',
          remaining: 1,
        },
      });
      createdScenarioIds.push(scenario.id);
      await http()
        .post('/api/operations')
        .send({
          operationId: rejectedId,
          attemptId: randomUUID(),
          payload: { title: 'F07 Reject', description: 'Reject path' },
        })
        .expect(202);

      let rejectRes = await http()
        .get(`/api/operations/${rejectedId}`)
        .set(authHeaders(rejectedId))
        .expect(200);
      for (let i = 0; i < 40 && rejectRes.body.state !== 'REJECTED'; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        rejectRes = await http()
          .get(`/api/operations/${rejectedId}`)
          .set(authHeaders(rejectedId))
          .expect(200);
      }
      const parsedRejected = externalOperationStateSchema.parse(rejectRes.body);
      expect(parsedRejected.state).toBe('REJECTED');
      expect(
        await db.executionRecord.count({ where: { operationId: rejectedId } }),
      ).toBe(0);
    } finally {
      await app.close();
    }
  });
});
