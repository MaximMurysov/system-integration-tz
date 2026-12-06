import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { resolve } from 'node:path';
import { ReconciliationScanRepository } from '../../apps/api/dist/reconciliation/reconciliation-scan-repository';
import { ReconciliationScanService } from '../../apps/api/dist/reconciliation/reconciliation-scan-service';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { createApi } from '../../apps/api/dist/app';
import { AuthService } from '../../apps/api/dist/auth/auth-service';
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

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((ready) => {
    resolve = ready;
  });
  return { promise, resolve };
}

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

  const scanIds = new Set<string>();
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

  async function bootApi() {
    const emulatorPort = (emulatorApp.getHttpServer().address() as AddressInfo)
      .port;
    const { app } = await createApi({
      ...testAuthEnv(),
      INBOX_ENABLED: 'true',
      INBOX_WEBHOOK_SECRET: testInboxSecret,
      RECONCILIATION_ENABLED: 'true',
      RECONCILIATION_URL: `http://127.0.0.1:${emulatorPort}/api/operations`,
      RECONCILIATION_SECRET: reconciliationSecret,
    });
    await app.init();
    return app;
  }

  beforeAll(async () => {
    ({ app: emulatorApp } = await createEmulator({
      ...testServiceEnv('emulator'),
      EMULATOR_RECONCILIATION_SECRET: reconciliationSecret,
    }));
    await emulatorApp.listen(0, '127.0.0.1');
    apiApp = await bootApi();

    emulatorHttp = () => request(emulatorApp.getHttpServer());
    apiHttp = () => request(apiApp.getHttpServer());
    initiatorHeaders = await loginAs('initiator1');
    operatorHeaders = await loginAs('operator1');
  });

  afterEach(async () => {
    if (scanIds.size > 0) {
      await mainDb.reconciliationScan.deleteMany({
        where: { id: { in: [...scanIds] } },
      });
      scanIds.clear();
    }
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

  async function waitForLock(query: string) {
    for (let attempt = 0; attempt < 150; attempt += 1) {
      const [row] = await mainDb.$queryRaw<{ waiting: boolean }[]>`
        SELECT EXISTS (
          SELECT 1 FROM pg_stat_activity
          WHERE pid <> pg_backend_pid() AND wait_event_type = 'Lock'
            AND strpos(query, ${query}) > 0
        ) AS waiting`;
      if (row?.waiting) return;
      await delay(15);
    }
    throw new Error(`No PostgreSQL lock wait observed for ${query}`);
  }

  it('bounds two sequential PostgreSQL lock waits through the production Nginx timeout', async () => {
    const task = await createTask('Budget through Nginx');
    await apiApp.listen(0, '0.0.0.0');
    const apiPort = (apiApp.getHttpServer().address() as AddressInfo).port;
    const container = `si-nginx-lock-test-${randomUUID()}`;
    const image =
      'nginx:1.28-alpine@sha256:a8b39bd9cf0f83869a2162827a0caf6137ddf759d50a171451b335cecc87d236';
    const docker = (...args: string[]) =>
      execFileSync('docker', args, {
        encoding: 'utf8',
        timeout: 30_000,
      }).trim();
    const outboxLocked = gate();
    const taskLocked = gate();
    const freeOutbox = gate();
    const freeTask = gate();
    const client = apiApp.get(ReconciliationClient);
    const fetchState = client.fetchOperationState.bind(client);
    const delayed = jest
      .spyOn(client, 'fetchOperationState')
      .mockImplementationOnce(async (operationId, signal) => {
        await delay(650);
        return fetchState(operationId, signal);
      });
    const auth = apiApp.get(AuthService);
    const authenticate = auth.authenticate.bind(auth);
    const slowAuth = jest
      .spyOn(auth, 'authenticate')
      .mockImplementation(async (token) => {
        await delay(700);
        return authenticate(token);
      });
    let locks: Promise<unknown>[] = [];
    let releaseFirst: Promise<void> | undefined;
    let reconcile: Promise<request.Response> | undefined;
    try {
      docker(
        'run',
        '-d',
        '--name',
        container,
        '-p',
        '127.0.0.1::8080',
        '--add-host',
        'si-test-host:host-gateway',
        '--mount',
        `type=bind,source=${resolve('apps/web/nginx.conf')},target=/tmp/si-nginx.conf,readonly`,
        '--entrypoint',
        '/bin/sh',
        image,
        '-ec',
        'host=$(getent ahostsv4 host.docker.internal | head -n 1 | cut -d " " -f 1); if [ -z "$host" ]; then host=$(getent hosts si-test-host | cut -d " " -f 1); fi; touch /etc/nginx/si-trusted-ingress.conf; sed "s@http://api:3000@http://$host:$1@" /tmp/si-nginx.conf > /etc/nginx/conf.d/default.conf; exec nginx -g "daemon off;"',
        '--',
        String(apiPort),
      );
      const address = docker('port', container, '8080/tcp');
      const proxy = request(`http://${address}`);
      let ready = false;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        try {
          const health = await proxy.get('/api/health/live').timeout(500);
          if (health.status === 200) {
            ready = true;
            break;
          }
        } catch {
          // The container may still be starting.
        }
        await delay(50);
      }
      if (!ready) throw new Error(docker('logs', '--tail', '8', container));
      locks = [
        mainDb.$transaction(
          async (tx) => {
            await tx.$queryRaw`SELECT id FROM outbox WHERE task_id = ${task.taskId}::uuid FOR UPDATE OF outbox`;
            outboxLocked.resolve();
            await freeOutbox.promise;
          },
          { timeout: 10_000 },
        ),
        mainDb.$transaction(
          async (tx) => {
            await tx.$queryRaw`SELECT id FROM tasks WHERE id = ${task.taskId}::uuid FOR UPDATE OF tasks`;
            taskLocked.resolve();
            await freeTask.promise;
          },
          { timeout: 10_000 },
        ),
      ];
      await Promise.race([
        Promise.all([outboxLocked.promise, taskLocked.promise]),
        Promise.race(locks),
      ]);
      const started = Date.now();
      reconcile = proxy
        .post(`/api/operator/tasks/${task.taskId}/reconcile`)
        .set(operatorHeaders)
        .send({})
        .then((response) => response);
      await waitForLock('SELECT id, status FROM outbox');
      releaseFirst = delay(1750).then(() => freeOutbox.resolve());
      await waitForLock('FROM tasks WHERE id');
      const response = await reconcile;
      expect(response.status).toBe(503);
      expect(Date.now() - started).toBeLessThan(4000);
      expect(
        await mainDb.reconciliationRun.count({
          where: { taskId: task.taskId },
        }),
      ).toBe(0);
      freeTask.resolve();
      await Promise.all(locks);
      await proxy
        .post(`/api/operator/tasks/${task.taskId}/reconcile`)
        .set(operatorHeaders)
        .send({})
        .expect(200);
      expect(
        await mainDb.reconciliationRun.count({
          where: { taskId: task.taskId },
        }),
      ).toBe(1);
    } finally {
      freeOutbox.resolve();
      freeTask.resolve();
      await Promise.allSettled([...locks, releaseFirst, reconcile]);
      delayed.mockRestore();
      slowAuth.mockRestore();
      docker('rm', '-f', container);
    }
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

  async function startScan(scanId: string, limit?: number) {
    scanIds.add(scanId);
    return apiHttp()
      .post('/api/operator/reconciliation/run')
      .set(operatorHeaders)
      .send({ scanId, limit })
      .expect(202);
  }

  async function waitForScan(scanId: string) {
    for (let attempt = 0; attempt < 160; attempt += 1) {
      const response = await apiHttp()
        .get(`/api/operator/reconciliation/${scanId}`)
        .set(operatorHeaders)
        .expect(200);
      const scan = batchReconciliationResponseSchema.parse(response.body);
      if (scan.state === 'COMPLETED') return scan;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`Reconciliation scan ${scanId} did not complete`);
  }

  it('persists an idempotent scan and advances past 20 pending tasks with equal creation times', async () => {
    const tasks = [];
    for (let index = 0; index < 21; index += 1) {
      tasks.push(await createTask(`Durable scan ${index}`));
    }
    await mainDb.task.updateMany({
      where: { id: { in: tasks.map((task) => task.taskId) } },
      data: { createdAt: new Date('2020-01-01T00:00:00Z') },
    });
    tasks.sort((left, right) => left.taskId.localeCompare(right.taskId));
    const last = tasks[20]!;
    await runInEmulator(last.operationId, last.title, last.description);

    const scanId = randomUUID();
    const starts = await Promise.all([startScan(scanId), startScan(scanId)]);
    for (const response of starts) expect(response.body.id).toBe(scanId);
    const scan = await waitForScan(scanId);
    expect(scan).toMatchObject({
      id: scanId,
      state: 'COMPLETED',
      restoredCount: 1,
    });
    expect(scan.checkedCount).toBeGreaterThanOrEqual(21);
    expect(
      await mainDb.task.count({
        where: {
          id: { in: tasks.slice(0, 20).map((task) => task.taskId) },
          executionStatus: 'NOT_CONFIRMED',
        },
      }),
    ).toBe(20);
    expect(
      await mainDb.taskHistory.count({
        where: { taskId: last.taskId, eventType: 'EXECUTION_SUCCEEDED' },
      }),
    ).toBe(1);
  });

  it('saves prior outcomes and continues in a fresh segment after one candidate exceeds the deadline', async () => {
    const first = await createTask('Batch budget first');
    const blocked = await createTask('Batch budget blocked');
    const last = await createTask('Batch budget after blocked');
    for (const [index, task] of [first, blocked, last].entries()) {
      await mainDb.task.update({
        where: { id: task.taskId },
        data: { createdAt: new Date(Date.UTC(2020, 0, index + 1)) },
      });
    }
    let priorResults = 0;
    let blockedCalls = 0;
    const client = apiApp.get(ReconciliationClient);
    const delayed = jest
      .spyOn(client, 'fetchOperationState')
      .mockImplementation(async (operationId, signal) => {
        if (operationId !== blocked.operationId)
          return { state: 'NOT_FOUND', operationId };
        blockedCalls += 1;
        priorResults = await mainDb.reconciliationRun.count({
          where: { taskId: first.taskId },
        });
        return await new Promise((_, reject) => {
          signal?.addEventListener(
            'abort',
            () => reject(new ReconciliationClientError('EXTERNAL_UNAVAILABLE')),
            { once: true },
          );
        });
      });
    try {
      const scanId = randomUUID();
      const started = Date.now();
      await startScan(scanId, 3);
      expect(Date.now() - started).toBeLessThan(1500);
      const batch = await waitForScan(scanId);
      expect(batch).toMatchObject({
        checkedCount: 3,
        unchangedCount: 2,
        failedCount: 1,
        errors: [{ taskId: blocked.taskId, errorCode: 'EXTERNAL_UNAVAILABLE' }],
      });
      expect(priorResults).toBe(1);
      expect(blockedCalls).toBe(1);
      expect(
        await mainDb.reconciliationRun.count({
          where: { taskId: last.taskId },
        }),
      ).toBe(1);
      expect(
        await mainDb.reconciliationRun.count({
          where: { taskId: blocked.taskId },
        }),
      ).toBe(0);
    } finally {
      delayed.mockRestore();
    }
  });

  it('retries a rolled-back database item from the last saved cursor after its deadline', async () => {
    const first = await createTask('Before blocked database item');
    const blocked = await createTask('Blocked database item');
    for (const [index, task] of [first, blocked].entries()) {
      await mainDb.task.update({
        where: { id: task.taskId },
        data: { createdAt: new Date(Date.UTC(2020, 0, index + 1)) },
      });
    }
    const locked = gate();
    const unlock = gate();
    const holding = mainDb.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM outbox WHERE task_id = ${blocked.taskId}::uuid FOR UPDATE OF outbox`;
        locked.resolve();
        await unlock.promise;
      },
      { timeout: 10_000 },
    );

    try {
      await Promise.race([locked.promise, holding]);
      const scanId = randomUUID();
      await startScan(scanId, 3);
      await waitForLock('SELECT id, status FROM outbox');
      const readScan = () =>
        mainDb.reconciliationScan.findUniqueOrThrow({ where: { id: scanId } });
      const starting = await readScan();
      let resumed = false;
      for (let attempt = 0; attempt < 160; attempt += 1) {
        const scan = await readScan();
        if (scan.leaseToken && scan.leaseToken !== starting.leaseToken) {
          expect(scan).toMatchObject({
            checkedCount: 1,
            failedCount: 0,
            cursorId: first.taskId,
          });
          resumed = true;
          break;
        }
        await delay(30);
      }
      expect(resumed).toBe(true);
      expect(
        await mainDb.reconciliationRun.count({
          where: { taskId: blocked.taskId },
        }),
      ).toBe(0);
      unlock.resolve();
      await holding;
      expect(await waitForScan(scanId)).toMatchObject({
        checkedCount: 2,
        unchangedCount: 2,
        failedCount: 0,
      });
      const results = await mainDb.reconciliationScanItem.findMany({
        where: { scanId },
      });
      expect(results.map((item) => item.taskId).sort()).toEqual(
        [first.taskId, blocked.taskId].sort(),
      );
      expect(results.every((item) => item.recordId !== null)).toBe(true);
    } finally {
      unlock.resolve();
      await holding;
    }
  });

  it('exhausts persisted database retries in a 31-task scan across API restart', async () => {
    const blocked = await createTask('Permanently blocked first candidate');
    const following = [];
    for (let index = 0; index < 30; index += 1) {
      following.push(await createTask(`Task after retry exhaustion ${index}`));
    }
    await mainDb.task.update({
      where: { id: blocked.taskId },
      data: { createdAt: new Date('2020-01-01T00:00:00Z') },
    });
    const locked = gate();
    const unlock = gate();
    const holding = mainDb.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM outbox WHERE task_id = ${blocked.taskId}::uuid FOR UPDATE OF outbox`;
        locked.resolve();
        await unlock.promise;
      },
      { timeout: 40_000 },
    );
    const scanId = randomUUID();
    const followingReached = gate();
    const continueFollowing = gate();
    const repo = new ReconciliationScanRepository(mainDb);
    const deadline = () => Date.now() + 2000;
    async function readScan() {
      return mainDb.reconciliationScan.findUniqueOrThrow({
        where: { id: scanId },
      });
    }
    async function waitForReschedule(previous: Date) {
      for (let attempt = 0; attempt < 140; attempt += 1) {
        const scan = await readScan();
        if (
          !scan.leaseToken &&
          scan.availableAt.getTime() > previous.getTime() &&
          scan.availableAt.getTime() > Date.now() + 500
        )
          return scan;
        await delay(25);
      }
      throw new Error(
        'Expected the timed-out candidate to be durably deferred',
      );
    }
    async function attempts() {
      return mainDb.reconciliationScanAttempt.findMany({
        where: { scanId, taskId: blocked.taskId },
        orderBy: { attempt: 'asc' },
      });
    }
    let observeFollowing:
      | jest.SpiedFunction<ReconciliationClient['fetchOperationState']>
      | undefined;
    try {
      await Promise.race([locked.promise, holding]);
      await startScan(scanId);
      await waitForLock('SELECT id, status FROM outbox');
      const active = await readScan();
      if (!active.leaseToken) throw new Error('Missing active lease');
      const staleClaim = { ...active, leaseToken: active.leaseToken };
      const [candidate] = await repo.candidates(staleClaim, deadline());
      if (!candidate) throw new Error('Missing blocked candidate');

      let scheduled = await waitForReschedule(active.availableAt);
      expect(await attempts()).toHaveLength(1);
      expect(scheduled).toMatchObject({
        checkedCount: 0,
        failedCount: 0,
        cursorId: null,
      });
      expect(await repo.claim(deadline())).toBeNull();
      const scheduledAcrossRestart = new Date(Date.now() + 60_000);
      await mainDb.reconciliationScan.update({
        where: { id: scanId },
        data: { availableAt: scheduledAcrossRestart },
      });
      await apiApp.close();
      apiApp = await bootApi();
      expect(await readScan()).toMatchObject({
        availableAt: scheduledAcrossRestart,
      });
      expect(await repo.claim(deadline())).toBeNull();
      await expect(
        repo.recordBudgetFailure(staleClaim, candidate, deadline()),
      ).rejects.toThrow();
      const client = apiApp.get(ReconciliationClient);
      const realFetch = client.fetchOperationState.bind(client);
      observeFollowing = jest
        .spyOn(client, 'fetchOperationState')
        .mockImplementation(async (operationId, signal) => {
          if (operationId !== blocked.operationId) {
            followingReached.resolve();
            await continueFollowing.promise;
          }
          return realFetch(operationId, signal);
        });
      expect(await attempts()).toHaveLength(1);
      for (let number = 2; number <= 5; number += 1) {
        const readyAt = new Date();
        await mainDb.reconciliationScan.update({
          where: { id: scanId },
          data: { availableAt: readyAt },
        });
        if (number < 5) {
          scheduled = await waitForReschedule(readyAt);
          expect(await attempts()).toHaveLength(number);
          expect(scheduled).toMatchObject({
            checkedCount: 0,
            failedCount: 0,
            cursorId: null,
          });
        }
      }
      await Promise.race([
        followingReached.promise,
        delay(7000, undefined, { ref: false }).then(() => {
          throw new Error('The task after the exhausted retries did not run');
        }),
      ]);
      expect(await readScan()).toMatchObject({
        checkedCount: 1,
        failedCount: 1,
        cursorId: blocked.taskId,
      });
      const status = await repo.status(await actorId(), scanId);
      expect(status?.errors[0]).toMatchObject({
        taskId: blocked.taskId,
        errorCode: 'DB_TIMEOUT',
      });
      expect(status?.errors[0]?.attempts).toHaveLength(5);
      continueFollowing.resolve();
      const result = await waitForScan(scanId);
      expect(result).toMatchObject({
        checkedCount: 31,
        unchangedCount: 30,
        failedCount: 1,
        errors: [{ taskId: blocked.taskId, errorCode: 'DB_TIMEOUT' }],
      });
      const history = await attempts();
      expect(history.map((entry) => entry.attempt)).toEqual([1, 2, 3, 4, 5]);
      expect(history.every((entry) => entry.attemptedAt instanceof Date)).toBe(
        true,
      );
      const rows = await mainDb.reconciliationScanItem.findMany({
        where: { scanId },
      });
      expect(rows).toHaveLength(31);
      expect(rows.filter((item) => item.errorCode)).toMatchObject([
        { taskId: blocked.taskId, recordId: null, errorCode: 'DB_TIMEOUT' },
      ]);
      expect(
        rows
          .filter((item) => item.recordId)
          .map((item) => item.taskId)
          .sort(),
      ).toEqual(following.map((task) => task.taskId).sort());
      await expect(
        repo.recordFailure(staleClaim, candidate, 'ITEM_FAILED', deadline()),
      ).rejects.toThrow();
      expect(await readScan()).toMatchObject({
        checkedCount: 31,
        failedCount: 1,
      });
    } finally {
      continueFollowing.resolve();
      observeFollowing?.mockRestore();
      unlock.resolve();
      await holding;
    }
  });

  it('recovers an expired lease after API restart and leaves later tasks for the next scan', async () => {
    const original = await createTask('Before restart');
    await mainDb.task.update({
      where: { id: original.taskId },
      data: { createdAt: new Date('2020-01-01T00:00:00Z') },
    });
    const runner = apiApp.get(ReconciliationScanService);
    await runner.onModuleDestroy();
    const scanId = randomUUID();
    await startScan(scanId);
    await mainDb.reconciliationScan.update({
      where: { id: scanId },
      data: {
        startedAt: new Date(),
        leaseToken: randomUUID(),
        leaseUntil: new Date(Date.now() - 1000),
      },
    });
    const later = await createTask('After scan creation');
    await apiApp.close();

    apiApp = await bootApi();
    const replica = await bootApi();
    try {
      const completed = await waitForScan(scanId);
      expect(completed.checkedCount).toBe(1);
      expect(
        await mainDb.reconciliationScanItem.findMany({
          where: { scanId },
          select: { taskId: true },
        }),
      ).toEqual([{ taskId: original.taskId }]);

      const nextId = randomUUID();
      await startScan(nextId);
      await waitForScan(nextId);
      expect(
        await mainDb.reconciliationScanItem.count({
          where: { scanId: nextId, taskId: later.taskId },
        }),
      ).toBe(1);
    } finally {
      await replica.close();
    }
  });

  async function actorId() {
    return (
      await mainDb.user.findUniqueOrThrow({ where: { login: 'operator1' } })
    ).id;
  }

  it('redistributes released segments and recovers expired leases ahead of new arrivals', async () => {
    const tasks = await Promise.all([
      createTask('Fair scheduling first task'),
      createTask('Fair scheduling second task'),
      createTask('Fair scheduling third task'),
    ]);
    for (const [index, task] of tasks.entries()) {
      await mainDb.task.update({
        where: { id: task.taskId },
        data: { createdAt: new Date(Date.UTC(2020, 0, index + 1)) },
      });
    }
    const task = tasks[0]!;
    await apiApp.get(ReconciliationScanService).onModuleDestroy();
    const repo = new ReconciliationScanRepository(mainDb);
    const owner = await actorId();
    const runIds: string[] = [];
    const secondaryOwners: string[] = [];
    const deadline = () => Date.now() + 2000;
    async function queue(actor?: string) {
      const id = randomUUID();
      if (!actor) {
        const user = await mainDb.user.create({
          data: {
            login: `fair-${id}`,
            role: 'OPERATOR',
            passwordHash: 'unused',
          },
        });
        actor = user.id;
        secondaryOwners.push(actor);
      }
      runIds.push(id);
      await repo.start(actor, { scanId: id, limit: 1 });
      return id;
    }
    try {
      const long = await queue(owner);
      const simultaneous = await Promise.all([
        repo.claim(deadline()),
        repo.claim(deadline()),
      ]);
      expect(simultaneous.filter(Boolean)).toHaveLength(1);
      const acquired = simultaneous.find((claim) => claim !== null);
      expect(acquired?.id).toBe(long);
      if (!acquired) throw new Error('Missing first claim');
      const second = await queue();
      const secondClaim = await repo.claim(deadline());
      expect(secondClaim?.id).toBe(second);
      if (!secondClaim) throw new Error('Missing second claim');
      expect(await repo.claim(deadline())).toBeNull();

      const [firstTask] = await repo.candidates(acquired, deadline());
      expect(firstTask?.id).toBe(task.taskId);
      if (!firstTask) throw new Error('Missing first task');
      await repo.recordFailure(acquired, firstTask, 'ITEM_FAILED', deadline());

      const waiting = await queue();
      await repo.release(acquired, false, deadline());
      const waitingClaim = await repo.claim(deadline());
      expect(waitingClaim?.id).toBe(waiting);
      if (!waitingClaim) throw new Error('Missing waiting claim');
      await repo.release(waitingClaim, true, deadline());

      await mainDb.$executeRaw`
        UPDATE reconciliation_scans
        SET lease_until = clock_timestamp() - interval '1 second'
        WHERE id = ${second}::uuid`;
      const newcomer = await queue();
      const recovered = await repo.claim(deadline());
      expect(recovered?.id).toBe(second);
      if (!recovered) throw new Error('Missing recovered claim');
      expect(recovered.leaseToken).not.toBe(secondClaim.leaseToken);
      await expect(
        repo.recordFailure(secondClaim, firstTask, 'ITEM_FAILED', deadline()),
      ).rejects.toThrow();
      await repo.recordFailure(recovered, firstTask, 'ITEM_FAILED', deadline());
      await repo.release(recovered, true, deadline());

      const resumed = await repo.claim(deadline());
      expect(resumed?.id).toBe(long);
      if (!resumed) throw new Error('Missing resumed claim');
      expect(resumed.cursorId).toBe(task.taskId);
      let current = resumed;
      let nextWaiting = newcomer;
      for (const task of tasks.slice(1)) {
        const [candidate] = await repo.candidates(current, deadline());
        expect(candidate?.id).toBe(task.taskId);
        if (!candidate) throw new Error('Missing resumed task');
        await repo.recordFailure(current, candidate, 'ITEM_FAILED', deadline());
        await repo.release(current, false, deadline());

        const newArrival = await queue();
        const other = await repo.claim(deadline());
        expect(other?.id).toBe(nextWaiting);
        if (!other) throw new Error('Missing waiting operator');
        await repo.release(other, true, deadline());

        const continuing = await repo.claim(deadline());
        expect(continuing?.id).toBe(long);
        if (!continuing) throw new Error('Missing long operation');
        current = continuing;
        nextWaiting = newArrival;
      }
      expect(await repo.candidates(current, deadline())).toEqual([]);
      await repo.release(current, true, deadline());
      expect((await repo.claim(deadline()))?.id).toBe(nextWaiting);
      const saved = await mainDb.reconciliationScanItem.findMany({
        where: { scanId: { in: [long, second] } },
      });
      expect(
        saved
          .filter((item) => item.scanId === long)
          .map((item) => item.taskId)
          .sort(),
      ).toEqual(tasks.map((task) => task.taskId).sort());
      expect(
        saved
          .filter((item) => item.scanId === second)
          .map((item) => item.taskId),
      ).toEqual([task.taskId]);
    } finally {
      await mainDb.reconciliationScan.deleteMany({
        where: { id: { in: runIds } },
      });
      await mainDb.user.deleteMany({ where: { id: { in: secondaryOwners } } });
      await apiApp.close();
      apiApp = await bootApi();
    }
  });

  it('reads the error count and error entries from the same snapshot during a commit', async () => {
    const task = await createTask('Concurrent status snapshot');
    await apiApp.get(ReconciliationScanService).onModuleDestroy();
    const repo = new ReconciliationScanRepository(mainDb);
    const owner = await actorId();
    const scanId = randomUUID();
    scanIds.add(scanId);
    await repo.start(owner, { scanId });
    const writing = gate();
    const commit = gate();
    const writer = mainDb.$transaction(async (tx) => {
      await tx.$executeRaw`LOCK TABLE reconciliation_scan_items IN ACCESS EXCLUSIVE MODE`;
      await tx.reconciliationScan.update({
        where: { id: scanId },
        data: { checkedCount: 1, failedCount: 1 },
      });
      await tx.reconciliationScanItem.create({
        data: { scanId, taskId: task.taskId, errorCode: 'ITEM_FAILED' },
      });
      writing.resolve();
      await commit.promise;
    });
    let reading: ReturnType<typeof repo.status> | undefined;
    try {
      await Promise.race([writing.promise, writer]);
      reading = repo.status(owner, scanId);
      void reading.catch(() => undefined);
      await waitForLock('/* reconciliation scan status */');
      commit.resolve();
      await writer;
      const snapshot = await reading;
      expect(snapshot).not.toBeNull();
      expect(snapshot?.checkedCount).toBe(snapshot?.failedCount);
      expect(snapshot?.errors.length).toBe(snapshot?.failedCount);
      const fresh = await repo.status(owner, scanId);
      expect(fresh).toMatchObject({
        failedCount: 1,
        errors: [{ taskId: task.taskId, errorCode: 'ITEM_FAILED' }],
      });
    } finally {
      commit.resolve();
      await Promise.allSettled([writer, reading]);
      await mainDb.reconciliationScan.delete({ where: { id: scanId } });
      scanIds.delete(scanId);
      await apiApp.close();
      apiApp = await bootApi();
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

    const scanId = randomUUID();
    await startScan(scanId, 50);
    const batch = await waitForScan(scanId);
    expect(batch.restoredCount).toBeGreaterThanOrEqual(1);
    expect(batch.unchangedCount).toBeGreaterThanOrEqual(1);
    await apiHttp()
      .get(`/api/operator/reconciliation/${scanId}`)
      .set(initiatorHeaders)
      .expect(403);
    await apiHttp()
      .get('/api/operator/reconciliation/latest')
      .set({ Cookie: operatorHeaders.Cookie })
      .expect(409);
    await apiHttp()
      .get('/api/operator/reconciliation/latest')
      .set(operatorHeaders)
      .expect(200, { scan: batch });
    expect(
      await mainDb.reconciliationScanItem.count({
        where: {
          scanId,
          taskId: { in: [restoredCandidate.taskId, unchangedCandidate.taskId] },
          recordId: { not: null },
        },
      }),
    ).toBe(2);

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
