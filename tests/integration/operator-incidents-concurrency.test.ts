import { createEmulator } from '../../apps/emulator/dist/app';
import { DeliveryClient } from '../../apps/worker/dist/delivery-client';
import { OutboxRepository } from '../../apps/worker/dist/outbox-repository';
import { createDatabase as createEmulatorDatabase } from '../../packages/emulator-db/dist';
import {
  deliveryAttemptsSchema,
  incidentDetailSchema,
} from '../../packages/contracts/dist';
import { testDatabaseUrl, testServiceEnv } from './fixtures';
import { setupInbox, testInboxSecret } from './inbox-fixture';

describe('Operator incidents concurrency & Worker+Emulator retry (F06)', () => {
  const fixtures = setupInbox();
  let operatorHeaders: Awaited<ReturnType<typeof fixtures.loginAs>>;
  let outboxRepo: OutboxRepository;

  beforeAll(async () => {
    operatorHeaders = await fixtures.loginAs('operator1');
    outboxRepo = new OutboxRepository(fixtures.db);
  });

  async function createExhaustedFailedTask(title: string) {
    const created = await fixtures.createTask(title, 'Retry race').expect(201);
    const taskId = created.body.id as string;
    const operationId = created.body.operationId as string;
    for (let i = 1; i <= 5; i += 1) {
      if (i > 1) {
        await fixtures.db
          .$executeRaw`UPDATE outbox SET next_attempt_at = clock_timestamp() - interval '1 second' WHERE task_id = ${taskId}::uuid`;
      }
      const claim = await outboxRepo.claim(30_000);
      expect(claim?.operationId).toBe(operationId);
      expect(claim?.attemptNumber).toBe(i);
      await outboxRepo.fail(
        claim!,
        true,
        'HTTP_503',
        1000,
        claim!.maxAttempts,
        503,
      );
    }
    return { taskId, operationId };
  }

  it('serializes 20 concurrent manual retries: exactly 1 succeeds and 19 return 409', async () => {
    const { taskId, operationId } = await createExhaustedFailedTask(
      'Concurrent 20 retries',
    );

    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        fixtures
          .http()
          .post(`/api/operator/incidents/${taskId}/retry`)
          .set(operatorHeaders)
          .send({ reason: `Retry wave ${i + 1}` }),
      ),
    );

    const ok = responses.filter((r) => r.status === 200);
    const conflicts = responses.filter((r) => r.status === 409);
    expect(ok).toHaveLength(1);
    expect(conflicts).toHaveLength(19);
    for (const conflict of conflicts) {
      expect(conflict.body.code).toBe('DELIVERY_ALREADY_ACTIVE');
    }

    const detail = incidentDetailSchema.parse(
      (
        await fixtures
          .http()
          .get(`/api/operator/incidents/${taskId}`)
          .set(operatorHeaders)
          .expect(200)
      ).body,
    );
    expect(detail.incident.operationId).toBe(operationId);
    expect(detail.incident.deliveryStatus).toBe('PENDING');
    expect(detail.incident.incidentStatus).toBe('OPEN');
    expect(
      detail.auditLog.filter((entry) => entry.action === 'MANUAL_RETRY'),
    ).toHaveLength(1);
  });

  it('serializes concurrent retry vs close: exactly one wins', async () => {
    const { taskId } = await createExhaustedFailedTask('Retry vs close race');

    const [retryRes, closeRes] = await Promise.all([
      fixtures
        .http()
        .post(`/api/operator/incidents/${taskId}/retry`)
        .set(operatorHeaders)
        .send({ reason: 'Try again' }),
      fixtures
        .http()
        .post(`/api/operator/incidents/${taskId}/close`)
        .set(operatorHeaders)
        .send({ reason: 'Close race' }),
    ]);

    const statuses = [retryRes.status, closeRes.status].sort();
    expect(statuses).toEqual([200, 409]);
    if (retryRes.status === 200) {
      expect(closeRes.body.code).toBe('DELIVERY_ALREADY_ACTIVE');
    } else {
      expect(retryRes.body.code).toBe('INCIDENT_CLOSED');
    }
  });

  it('completes manual retry through Worker + Emulator with attemptNumber=6, trigger=MANUAL, and 1 execution effect', async () => {
    const apiServer = fixtures.app.getHttpServer();
    if (!apiServer.listening) await fixtures.app.listen(0, '127.0.0.1');
    const apiBaseUrl = await fixtures.app.getUrl();

    const emulatorDb = createEmulatorDatabase(testDatabaseUrl('emulator'));
    const { app: emulatorApp } = await createEmulator({
      ...testServiceEnv('emulator'),
      EMULATOR_EVENT_URL: `${apiBaseUrl}/api/inbox/events`,
      EMULATOR_EVENT_SECRET: testInboxSecret,
    });
    await emulatorApp.listen(0, '127.0.0.1');
    const emulatorBaseUrl = await emulatorApp.getUrl();

    let operationId: string | undefined;
    try {
      const { taskId, operationId: opId } = await createExhaustedFailedTask(
        'Worker manual retry E2E',
      );
      operationId = opId;

      await fixtures
        .http()
        .post(`/api/operator/incidents/${taskId}/retry`)
        .set(operatorHeaders)
        .send({ reason: 'Emulator recovered' })
        .expect(200);

      const claim = await outboxRepo.claim(30_000);
      expect(claim?.operationId).toBe(operationId);
      expect(claim?.attemptNumber).toBe(6);
      expect(claim?.maxAttempts).toBe(6);

      const client = new DeliveryClient(
        `${emulatorBaseUrl}/api/operations`,
        5_000,
      );
      const delivery = await client.send({
        operationId: claim!.operationId,
        attemptId: claim!.attemptId,
        payload: { title: claim!.title, description: claim!.description },
      });
      expect(delivery.kind).toBe('ack');
      await outboxRepo.acknowledge(claim!, delivery.httpStatus);

      const deadline = Date.now() + 8_000;
      let resolved = false;
      while (Date.now() < deadline) {
        const res = await fixtures
          .http()
          .get(`/api/operator/incidents/${taskId}`)
          .set(operatorHeaders)
          .expect(200);
        if (
          res.body.incident.executionStatus === 'SUCCEEDED' &&
          res.body.incident.incidentStatus === 'RESOLVED'
        ) {
          resolved = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(resolved).toBe(true);

      const attempts = deliveryAttemptsSchema.parse(
        (
          await fixtures
            .http()
            .get(`/api/tasks/${taskId}/attempts`)
            .set(operatorHeaders)
            .expect(200)
        ).body,
      );
      expect(attempts).toHaveLength(6);
      expect(attempts[5]?.attemptNumber).toBe(6);
      expect(attempts[5]?.trigger).toBe('MANUAL');
      expect(attempts[5]?.status).toBe('ACKNOWLEDGED');

      const executions = await emulatorDb.executionRecord.findMany({
        where: { operationId },
      });
      expect(executions).toHaveLength(1);
    } finally {
      await emulatorApp.close();
      if (operationId) {
        await emulatorDb.$transaction([
          emulatorDb.eventDeliveryAttempt.deleteMany({
            where: { delivery: { event: { operationId } } },
          }),
          emulatorDb.eventDelivery.deleteMany({
            where: { event: { operationId } },
          }),
          emulatorDb.externalEvent.deleteMany({ where: { operationId } }),
          emulatorDb.executionRecord.deleteMany({ where: { operationId } }),
          emulatorDb.externalOperation.deleteMany({ where: { operationId } }),
        ]);
      }
      await emulatorDb.$disconnect();
    }
  });
});
