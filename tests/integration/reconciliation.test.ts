import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { createApi } from '../../apps/api/dist/app';
import {
  ReconciliationClient,
  ReconciliationClientError,
} from '../../apps/api/dist/reconciliation/reconciliation-client';
import { createEmulator } from '../../apps/emulator/dist/app';
import { OutboxRepository } from '../../apps/worker/dist/outbox-repository';
import {
  batchReconciliationResponseSchema,
  reconcileTaskResponseSchema,
  reconciliationListSchema,
  type AuthSession,
} from '../../packages/contracts/dist';
import { createDatabase as createEmulatorDb } from '../../packages/emulator-db/dist';
import { createDatabase as createMainDb } from '../../packages/main-db/dist';
import { removeEmulatorOperations } from './emulator-fixture';
import {
  testAuthEnv,
  testAuthOrigin,
  testDatabaseUrl,
  testServiceEnv,
} from './fixtures';
import { signPayload, testInboxSecret } from './inbox-fixture';

const reconciliationSecret = 'f07-shared-reconciliation-secret-32-chars!!';

async function waitForEmulatorStatus(
  emulatorDb: ReturnType<typeof createEmulatorDb>,
  operationId: string,
  expected: 'SUCCEEDED' | 'REJECTED',
) {
  for (let i = 0; i < 50; i += 1) {
    const row = await emulatorDb.externalOperation.findUnique({
      where: { operationId },
      select: { status: true },
    });
    if (row?.status === expected) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(
    `Emulator operation ${operationId} did not reach ${expected}`,
  );
}

describe('Reconciliation end-to-end, concurrency, D04/D06, conflicts & RBAC (F07)', () => {
  const mainDb = createMainDb(testDatabaseUrl('main'));
  const emulatorDb = createEmulatorDb(testDatabaseUrl('emulator'));
  const outboxRepo = new OutboxRepository(mainDb);

  let emulatorApp: Awaited<ReturnType<typeof createEmulator>>['app'];
  let apiApp: Awaited<ReturnType<typeof createApi>>['app'];
  let emulatorHttp: () => ReturnType<typeof request>;
  let apiHttp: () => ReturnType<typeof request>;
  let initiatorHeaders: Record<string, string>;
  let operatorHeaders: Record<string, string>;

  const createdKeys = new Set<string>();
  const createdOperationIds = new Set<string>();
  const createdScenarioIds = new Set<string>();

  async function loginAs(login: string) {
    const res = await apiHttp()
      .post('/api/auth/login')
      .set('Origin', testAuthOrigin)
      .send({ login, password: 'demo-password' })
      .expect(200);
    const cookie = res.get('Set-Cookie')?.[0]?.split(';')[0];
    if (!cookie) throw new Error('Missing session cookie');
    const session = res.body as AuthSession;
    return {
      Cookie: cookie,
      Origin: testAuthOrigin,
      'X-CSRF-Token': session.csrfToken,
      'X-Expected-Session': session.csrfToken,
      'X-Expected-Role': session.user.role,
    };
  }

  async function createTask(title: string, description = 'F07 task') {
    const key = randomUUID();
    createdKeys.add(key);
    const res = await apiHttp()
      .post('/api/tasks')
      .set(initiatorHeaders)
      .set('Idempotency-Key', key)
      .send({ title, description })
      .expect(201);
    const taskId = res.body.id as string;
    const operationId = res.body.operationId as string;
    createdOperationIds.add(operationId);
    return { taskId, operationId, title, description };
  }

  async function runInEmulator(
    operationId: string,
    title: string,
    description: string,
    expected: 'SUCCEEDED' | 'REJECTED' = 'SUCCEEDED',
  ) {
    if (expected === 'REJECTED') {
      const scenario = await emulatorDb.faultScenario.create({
        data: { id: randomUUID(), mode: 'REJECT_OPERATION', remaining: 1 },
      });
      createdScenarioIds.add(scenario.id);
    }
    await emulatorHttp()
      .post('/api/operations')
      .send({
        operationId,
        attemptId: randomUUID(),
        payload: { title, description },
      })
      .expect(202);
    await waitForEmulatorStatus(emulatorDb, operationId, expected);
  }

  beforeAll(async () => {
    ({ app: emulatorApp } = await createEmulator({
      ...testServiceEnv('emulator'),
      EMULATOR_RECONCILIATION_SECRET: reconciliationSecret,
    }));
    await emulatorApp.listen(0, '127.0.0.1');
    const emulatorPort = (emulatorApp.getHttpServer().address() as AddressInfo)
      .port;

    ({ app: apiApp } = await createApi({
      ...testAuthEnv(),
      INBOX_ENABLED: 'true',
      INBOX_WEBHOOK_SECRET: testInboxSecret,
      RECONCILIATION_ENABLED: 'true',
      RECONCILIATION_URL: `http://127.0.0.1:${emulatorPort}/api/operations`,
      RECONCILIATION_SECRET: reconciliationSecret,
    }));
    await apiApp.init();

    emulatorHttp = () => request(emulatorApp.getHttpServer());
    apiHttp = () => request(apiApp.getHttpServer());
    initiatorHeaders = await loginAs('initiator1');
    operatorHeaders = await loginAs('operator1');
  });

  afterEach(async () => {
    if (createdKeys.size > 0) {
      const where = { idempotencyKey: { in: [...createdKeys] } };
      await mainDb.$transaction([
        mainDb.reconciliationRun.deleteMany({ where: { task: where } }),
        mainDb.incidentAuditLog.deleteMany({ where: { task: where } }),
        mainDb.inboxProtocolError.deleteMany({ where: { task: where } }),
        mainDb.taskHistory.deleteMany({ where: { task: where } }),
        mainDb.inboxEvent.deleteMany({ where: { task: where } }),
        mainDb.deliveryAttempt.deleteMany({
          where: { outbox: { task: where } },
        }),
        mainDb.outbox.deleteMany({ where: { task: where } }),
        mainDb.task.deleteMany({ where }),
      ]);
      createdKeys.clear();
    }
    if (createdOperationIds.size > 0) {
      await removeEmulatorOperations(emulatorDb, [...createdOperationIds]);
      createdOperationIds.clear();
    }
    if (createdScenarioIds.size > 0) {
      await emulatorDb.faultScenario.deleteMany({
        where: { id: { in: [...createdScenarioIds] } },
      });
      createdScenarioIds.clear();
    }
  });

  afterAll(async () => {
    await apiApp?.close();
    await emulatorApp?.close();
    await mainDb.$disconnect();
    await emulatorDb.$disconnect();
  });

  it('restores lost SUCCEEDED and REJECTED results across FAILED (OPEN->RESOLVED), RETRY_WAIT, and CLOSED (D06)', async () => {
    // 1. FAILED + OPEN -> RESTORED_TERMINAL (SUCCEEDED), DELIVERED, RESOLVED
    const failedTask = await createTask('Lost after FAILED');
    const claim1 = await outboxRepo.claim(30_000);
    expect(claim1?.operationId).toBe(failedTask.operationId);
    await outboxRepo.fail(claim1!, false, 'DROP_RESPONSE', 0);
    await runInEmulator(
      failedTask.operationId,
      failedTask.title,
      failedTask.description,
      'SUCCEEDED',
    );

    const rec1 = reconcileTaskResponseSchema.parse(
      (
        await apiHttp()
          .post(`/api/operator/tasks/${failedTask.taskId}/reconcile`)
          .set(operatorHeaders)
          .send({ reason: 'Check after drop' })
          .expect(200)
      ).body,
    );
    expect(rec1.record.outcome).toBe('RESTORED_TERMINAL');
    expect(rec1.record.discrepancyCode).toBe('LOST_TERMINAL_RESULT');
    expect(rec1.detail.incident.executionStatus).toBe('SUCCEEDED');
    expect(rec1.detail.incident.deliveryStatus).toBe('DELIVERED');
    expect(rec1.detail.incident.incidentStatus).toBe('RESOLVED');
    expect(
      await emulatorDb.executionRecord.count({
        where: { operationId: failedTask.operationId },
      }),
    ).toBe(1);

    // Delayed webhook for v1 and v2 after reconciliation returns 200 duplicate
    const extEvents = await emulatorDb.externalEvent.findMany({
      where: { operationId: failedTask.operationId },
      orderBy: { version: 'asc' },
    });
    for (const ev of extEvents) {
      const raw = JSON.stringify(ev.content);
      const res = await apiHttp()
        .post('/api/inbox/events')
        .set(signPayload(raw))
        .send(raw)
        .expect(200);
      expect(res.body.status).toBe('duplicate');
    }

    // 2. CLOSED incident (D06) -> restores REJECTED while preserving CLOSED & close metadata
    const closedTask = await createTask('Closed incident reconcile');
    const claim2 = await outboxRepo.claim(30_000);
    expect(claim2?.operationId).toBe(closedTask.operationId);
    await outboxRepo.fail(claim2!, false, 'HTTP_503', 0, undefined, 503);
    await apiHttp()
      .post(`/api/operator/incidents/${closedTask.taskId}/close`)
      .set(operatorHeaders)
      .send({ reason: 'Closed before reconcile' })
      .expect(200);
    await runInEmulator(
      closedTask.operationId,
      closedTask.title,
      closedTask.description,
      'REJECTED',
    );

    const rec2 = reconcileTaskResponseSchema.parse(
      (
        await apiHttp()
          .post(`/api/operator/tasks/${closedTask.taskId}/reconcile`)
          .set(operatorHeaders)
          .send({})
          .expect(200)
      ).body,
    );
    expect(rec2.record.outcome).toBe('RESTORED_TERMINAL');
    expect(rec2.detail.incident.executionStatus).toBe('REJECTED');
    expect(rec2.detail.incident.deliveryStatus).toBe('DELIVERED');
    expect(rec2.detail.incident.incidentStatus).toBe('CLOSED');
    expect(rec2.detail.incident.incidentCloseReason).toBe(
      'Closed before reconcile',
    );

    // 3. RETRY_WAIT -> stops Worker retries by transitioning outbox to DELIVERED
    const retryWaitTask = await createTask('Retry wait stop');
    const claim3 = await outboxRepo.claim(30_000);
    expect(claim3?.operationId).toBe(retryWaitTask.operationId);
    await outboxRepo.fail(claim3!, true, 'HTTP_503', 0, 5, 503);
    await runInEmulator(
      retryWaitTask.operationId,
      retryWaitTask.title,
      retryWaitTask.description,
      'SUCCEEDED',
    );
    const rec3 = reconcileTaskResponseSchema.parse(
      (
        await apiHttp()
          .post(`/api/operator/tasks/${retryWaitTask.taskId}/reconcile`)
          .set(operatorHeaders)
          .send({})
          .expect(200)
      ).body,
    );
    expect(rec3.record.outcome).toBe('RESTORED_TERMINAL');
    expect(rec3.detail.incident.deliveryStatus).toBe('DELIVERED');
    expect(await outboxRepo.claim(30_000)).toBeNull();
  });

  it('handles 20 concurrent reconciles idempotently and preserves active SENDING lease', async () => {
    const task = await createTask('Concurrent reconcile');
    const claim = await outboxRepo.claim(30_000);
    expect(claim?.operationId).toBe(task.operationId);
    // Outbox is currently SENDING with active lease
    await runInEmulator(
      task.operationId,
      task.title,
      task.description,
      'SUCCEEDED',
    );

    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        apiHttp()
          .post(`/api/operator/tasks/${task.taskId}/reconcile`)
          .set(operatorHeaders)
          .send({}),
      ),
    );
    expect(responses.every((r) => r.status === 200)).toBe(true);
    const outcomes = responses.map((r) => r.body.record.outcome as string);
    expect(outcomes.filter((o) => o === 'RESTORED_TERMINAL')).toHaveLength(1);
    expect(outcomes.filter((o) => o === 'NO_CHANGE')).toHaveLength(19);

    // Active SENDING lease was not broken
    const outboxRow = await mainDb.outbox.findUniqueOrThrow({
      where: { taskId: task.taskId },
    });
    expect(outboxRow.status).toBe('SENDING');
    expect(outboxRow.leaseToken).not.toBeNull();

    const history = await mainDb.taskHistory.findMany({
      where: { taskId: task.taskId },
    });
    expect(
      history.filter((h) => h.eventType === 'EXECUTION_SUCCEEDED'),
    ).toHaveLength(1);
    expect(
      await mainDb.reconciliationRun.count({ where: { taskId: task.taskId } }),
    ).toBe(20);

    // Race reconcile vs manualRetry on a FAILED incident
    const raceTask = await createTask('Race reconcile vs manualRetry');
    const raceClaim = await outboxRepo.claim(30_000);
    expect(raceClaim?.operationId).toBe(raceTask.operationId);
    await outboxRepo.fail(raceClaim!, false, 'DROP_RESPONSE', 0);
    await runInEmulator(
      raceTask.operationId,
      raceTask.title,
      raceTask.description,
      'SUCCEEDED',
    );

    const [reconcileRes, retryRes] = await Promise.all([
      apiHttp()
        .post(`/api/operator/tasks/${raceTask.taskId}/reconcile`)
        .set(operatorHeaders)
        .send({}),
      apiHttp()
        .post(`/api/operator/incidents/${raceTask.taskId}/retry`)
        .set(operatorHeaders)
        .send({}),
    ]);
    expect(reconcileRes.status).toBe(200);
    expect([200, 409]).toContain(retryRes.status);
    const finalRaceTask = await mainDb.task.findUniqueOrThrow({
      where: { id: raceTask.taskId },
    });
    expect(finalRaceTask.executionStatus).toBe('SUCCEEDED');
    expect(finalRaceTask.deliveryStatus).toBe('DELIVERED');
  });

  it.each(['ACCEPTED', 'NOT_FOUND'] as const)(
    'refreshes a %s snapshot when Inbox or the delivery ACK advances local state',
    async (staleState) => {
      const task = await createTask(`Stale ${staleState} reconciliation`);
      const claim = await outboxRepo.claim(30_000);
      if (!claim || claim.operationId !== task.operationId) {
        throw new Error('Expected to claim the test task');
      }

      const client = apiApp.get(ReconciliationClient);
      const fetchState = client.fetchOperationState.bind(client);
      const refresh = jest
        .spyOn(client, 'fetchOperationState')
        .mockImplementationOnce(async (operationId) => {
          expect(operationId).toBe(task.operationId);
          await runInEmulator(operationId, task.title, task.description);
          const terminal = await fetchState(operationId);
          if (terminal.state !== 'SUCCEEDED') {
            throw new Error('Expected an executed test operation');
          }
          if (staleState === 'NOT_FOUND') {
            expect(await outboxRepo.acknowledge(claim, 202)).toBe(true);
            return { state: 'NOT_FOUND', operationId };
          }
          const raw = JSON.stringify(terminal.terminalEvent);
          await apiHttp()
            .post('/api/inbox/events')
            .set(signPayload(raw))
            .send(raw)
            .expect(200);
          return {
            state: 'ACCEPTED',
            operationId,
            payloadHash: terminal.payloadHash,
            acceptedEvent: terminal.acceptedEvent,
          };
        });

      try {
        const response = await apiHttp()
          .post(`/api/operator/tasks/${task.taskId}/reconcile`)
          .set(operatorHeaders)
          .send({})
          .expect(200);
        const { detail, record } = reconcileTaskResponseSchema.parse(
          response.body,
        );
        expect(record.outcome).not.toBe('CONFLICT');
        expect(record.externalState).toBe('SUCCEEDED');
        expect(detail.incident.executionStatus).toBe('SUCCEEDED');
        expect(detail.incident.incidentStatus).toBe('NONE');
        expect(refresh).toHaveBeenCalledTimes(2);
      } finally {
        refresh.mockRestore();
      }
    },
  );

  it('expires a reconciliation waiting for a row lock without a late audit write', async () => {
    const task = await createTask('Budget while waiting for lock');
    let unlock!: () => void;
    let locked!: () => void;
    const lockReady = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const released = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    const holding = mainDb.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM outbox WHERE task_id = ${task.taskId}::uuid FOR UPDATE`;
        locked();
        await released;
      },
      { timeout: 10000 },
    );
    await lockReady;
    const client = apiApp.get(ReconciliationClient);
    const fetchState = client.fetchOperationState.bind(client);
    const delayed = jest
      .spyOn(client, 'fetchOperationState')
      .mockImplementationOnce(async (operationId) => {
        const state = await fetchState(operationId);
        await new Promise((resolve) => setTimeout(resolve, 2000));
        return state;
      });
    const safety = setTimeout(unlock, 6500);
    try {
      const start = Date.now();
      await apiHttp()
        .post(`/api/operator/tasks/${task.taskId}/reconcile`)
        .set(operatorHeaders)
        .send({})
        .expect(503);
      expect(Date.now() - start).toBeLessThan(4500);
    } finally {
      clearTimeout(safety);
      unlock();
      await holding;
      delayed.mockRestore();
    }
    expect(
      await mainDb.reconciliationRun.count({ where: { taskId: task.taskId } }),
    ).toBe(0);
    expect(
      await mainDb.incidentAuditLog.count({ where: { taskId: task.taskId } }),
    ).toBe(0);
  });

  it('detects PAYLOAD_MISMATCH, EXTERNAL_MISSING, and TERMINAL_RESULT_CONFLICT without overwriting state', async () => {
    // 1. PAYLOAD_MISMATCH
    const mismatchTask = await createTask('Original title', 'Original desc');
    await runInEmulator(
      mismatchTask.operationId,
      'Tampered title',
      'Original desc',
      'SUCCEEDED',
    );
    const mismatchRes = reconcileTaskResponseSchema.parse(
      (
        await apiHttp()
          .post(`/api/operator/tasks/${mismatchTask.taskId}/reconcile`)
          .set(operatorHeaders)
          .send({})
          .expect(200)
      ).body,
    );
    expect(mismatchRes.record.outcome).toBe('CONFLICT');
    expect(mismatchRes.record.discrepancyCode).toBe('PAYLOAD_MISMATCH');
    expect(mismatchRes.detail.incident.executionStatus).toBe('NOT_CONFIRMED');
    expect(mismatchRes.detail.incident.incidentStatus).toBe('OPEN');
    expect(mismatchRes.detail.incident.incidentReasonCode).toBe(
      'PROTOCOL_CONFLICT',
    );

    // 2. EXTERNAL_MISSING (task delivered locally, missing in emulator)
    const missingTask = await createTask('Missing externally');
    let claim = await outboxRepo.claim(30_000);
    while (claim && claim.operationId !== missingTask.operationId) {
      claim = await outboxRepo.claim(30_000);
    }
    expect(claim?.operationId).toBe(missingTask.operationId);
    await outboxRepo.acknowledge(claim!, 202);
    const missingRes = reconcileTaskResponseSchema.parse(
      (
        await apiHttp()
          .post(`/api/operator/tasks/${missingTask.taskId}/reconcile`)
          .set(operatorHeaders)
          .send({})
          .expect(200)
      ).body,
    );
    expect(missingRes.record.outcome).toBe('CONFLICT');
    expect(missingRes.record.discrepancyCode).toBe('EXTERNAL_MISSING');
    expect(missingRes.detail.incident.incidentStatus).toBe('OPEN');
    expect(missingRes.detail.incident.incidentReasonCode).toBe(
      'PROTOCOL_CONFLICT',
    );

    // 3. TERMINAL_RESULT_CONFLICT (local SUCCEEDED with one executionId vs emulator REJECTED)
    const conflictTask = await createTask('Terminal conflict');
    const v2Local = {
      eventId: randomUUID(),
      operationId: conflictTask.operationId,
      version: 2,
      status: 'SUCCEEDED',
      occurredAt: new Date().toISOString(),
      result: { executionId: randomUUID() },
    };
    const rawV2 = JSON.stringify(v2Local);
    await apiHttp()
      .post('/api/inbox/events')
      .set(signPayload(rawV2))
      .send(rawV2)
      .expect(200);
    await runInEmulator(
      conflictTask.operationId,
      conflictTask.title,
      conflictTask.description,
      'REJECTED',
    );
    const conflictRes = reconcileTaskResponseSchema.parse(
      (
        await apiHttp()
          .post(`/api/operator/tasks/${conflictTask.taskId}/reconcile`)
          .set(operatorHeaders)
          .send({})
          .expect(200)
      ).body,
    );
    expect(conflictRes.record.outcome).toBe('CONFLICT');
    expect(conflictRes.record.discrepancyCode).toBe('TERMINAL_RESULT_CONFLICT');
    expect(conflictRes.detail.incident.executionStatus).toBe('SUCCEEDED');
    expect(conflictRes.detail.incident.incidentStatus).toBe('OPEN');
    expect(conflictRes.detail.incident.incidentReasonCode).toBe(
      'PROTOCOL_CONFLICT',
    );

    // 4. EVENT_CONFLICT (different v1 eventId already in inbox_events)
    const eventConflictTask = await createTask('Event conflict');
    const v1Fake = JSON.stringify({
      eventId: randomUUID(),
      operationId: eventConflictTask.operationId,
      version: 1,
      status: 'ACCEPTED',
      occurredAt: new Date().toISOString(),
    });
    await apiHttp()
      .post('/api/inbox/events')
      .set(signPayload(v1Fake))
      .send(v1Fake)
      .expect(200);
    await runInEmulator(
      eventConflictTask.operationId,
      eventConflictTask.title,
      eventConflictTask.description,
      'SUCCEEDED',
    );
    const eventConflictRes = reconcileTaskResponseSchema.parse(
      (
        await apiHttp()
          .post(`/api/operator/tasks/${eventConflictTask.taskId}/reconcile`)
          .set(operatorHeaders)
          .send({})
          .expect(200)
      ).body,
    );
    expect(eventConflictRes.record.outcome).toBe('CONFLICT');
    expect(eventConflictRes.record.discrepancyCode).toBe('EVENT_CONFLICT');
    expect(eventConflictRes.detail.incident.executionStatus).toBe(
      'NOT_CONFIRMED',
    );
    expect(eventConflictRes.detail.incident.incidentStatus).toBe('OPEN');
    expect(eventConflictRes.detail.incident.incidentReasonCode).toBe(
      'PROTOCOL_CONFLICT',
    );
  });

  it('returns a partial batch without later writes after the shared deadline', async () => {
    const tasks = [
      await createTask('Batch budget first'),
      await createTask('Batch budget second'),
      await createTask('Batch budget third'),
    ] as const;
    const client = apiApp.get(ReconciliationClient);
    const delayed = jest
      .spyOn(client, 'fetchOperationState')
      .mockImplementation(
        (operationId, signal) =>
          new Promise((resolve, reject) => {
            const timer = setTimeout(
              () => resolve({ state: 'NOT_FOUND', operationId }),
              2200,
            );
            signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                reject(new ReconciliationClientError('EXTERNAL_UNAVAILABLE'));
              },
              { once: true },
            );
          }),
      );
    try {
      const start = Date.now();
      const response = await apiHttp()
        .post('/api/operator/reconciliation/run')
        .set(operatorHeaders)
        .send({ limit: 3 })
        .expect(200);
      const batch = batchReconciliationResponseSchema.parse(response.body);
      expect(Date.now() - start).toBeLessThan(4500);
      expect(batch).toMatchObject({
        checkedCount: 2,
        skippedCount: 1,
        failedCount: 1,
      });
      expect(batch.items.map((item) => item.status)).toEqual([
        'ok',
        'error',
        'skipped',
      ]);
      expect(delayed).toHaveBeenCalledTimes(2);
      expect(
        await mainDb.reconciliationRun.count({
          where: { taskId: tasks[0].taskId },
        }),
      ).toBe(1);
      expect(
        await mainDb.reconciliationRun.count({
          where: { taskId: { in: tasks.slice(1).map((task) => task.taskId) } },
        }),
      ).toBe(0);
      delayed.mockRestore();
      await apiHttp()
        .post(`/api/operator/tasks/${tasks[2].taskId}/reconcile`)
        .set(operatorHeaders)
        .send({})
        .expect(200);
      expect(
        await mainDb.reconciliationRun.count({
          where: { taskId: tasks[2].taskId },
        }),
      ).toBe(1);
    } finally {
      delayed.mockRestore();
    }
  });

  it('runs batch reconciliation and enforces RBAC, CSRF, Origin, and expected-session', async () => {
    const restoredCandidate = await createTask('Batch restore');
    await runInEmulator(
      restoredCandidate.operationId,
      restoredCandidate.title,
      restoredCandidate.description,
      'SUCCEEDED',
    );
    const unchangedCandidate = await createTask('Batch unchanged');

    // RBAC & security checks
    await apiHttp()
      .post(`/api/operator/tasks/${restoredCandidate.taskId}/reconcile`)
      .send({})
      .expect(401);
    await apiHttp()
      .post(`/api/operator/tasks/${restoredCandidate.taskId}/reconcile`)
      .set(initiatorHeaders)
      .send({})
      .expect(403);
    await apiHttp()
      .post('/api/operator/reconciliation/run')
      .set(initiatorHeaders)
      .send({})
      .expect(403);
    await apiHttp()
      .post('/api/operator/reconciliation/run')
      .set({ Cookie: operatorHeaders.Cookie, Origin: testAuthOrigin })
      .send({})
      .expect(403);
    await apiHttp()
      .get(`/api/operator/tasks/${restoredCandidate.taskId}/reconciliations`)
      .set({ Cookie: operatorHeaders.Cookie })
      .expect(409);

    const batch = batchReconciliationResponseSchema.parse(
      (
        await apiHttp()
          .post('/api/operator/reconciliation/run')
          .set(operatorHeaders)
          .send({ limit: 50 })
          .expect(200)
      ).body,
    );
    expect(batch.restoredCount).toBeGreaterThanOrEqual(1);
    expect(batch.unchangedCount).toBeGreaterThanOrEqual(1);
    expect(
      batch.items.some(
        (item) =>
          item.taskId === restoredCandidate.taskId &&
          item.status === 'ok' &&
          item.record.outcome === 'RESTORED_TERMINAL',
      ),
    ).toBe(true);
    expect(
      batch.items.some(
        (item) =>
          item.taskId === unchangedCandidate.taskId &&
          item.status === 'ok' &&
          item.record.outcome === 'NO_CHANGE',
      ),
    ).toBe(true);

    const history = reconciliationListSchema.parse(
      (
        await apiHttp()
          .get(
            `/api/operator/tasks/${restoredCandidate.taskId}/reconciliations`,
          )
          .set(operatorHeaders)
          .expect(200)
      ).body,
    );
    expect(history).toHaveLength(1);
    expect(history[0]?.outcome).toBe('RESTORED_TERMINAL');
  });
});
