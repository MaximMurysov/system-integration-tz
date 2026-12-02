import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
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

describe('Operator incidents retry-vs-v2 & DROP_RESPONSE fault (F06)', () => {
  const fixtures = setupInbox();
  let operatorHeaders: Awaited<ReturnType<typeof fixtures.loginAs>>;
  let outboxRepo: OutboxRepository;

  beforeAll(async () => {
    operatorHeaders = await fixtures.loginAs('operator1');
    outboxRepo = new OutboxRepository(fixtures.db);
  });

  async function exhaustAttempts(
    taskId: string,
    operationId: string,
    count: number,
  ) {
    for (let i = 1; i <= count; i += 1) {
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
  }

  it('serializes concurrent manual retry vs Inbox v2 SUCCEEDED without corrupting state', async () => {
    const created = await fixtures.createTask('Retry vs v2 race').expect(201);
    const taskId = created.body.id as string;
    const operationId = created.body.operationId as string;
    await exhaustAttempts(taskId, operationId, 5);

    const [retryRes, v2Res] = await Promise.all([
      fixtures
        .http()
        .post(`/api/operator/incidents/${taskId}/retry`)
        .set(operatorHeaders)
        .send({ reason: 'Race with v2' }),
      fixtures.sendSigned({
        eventId: randomUUID(),
        operationId,
        version: 2,
        status: 'SUCCEEDED',
        occurredAt: new Date().toISOString(),
        result: { executionId: randomUUID() },
      }),
    ]);

    expect(v2Res.status).toBe(200);
    expect([200, 409]).toContain(retryRes.status);
    if (retryRes.status === 409) {
      expect(retryRes.body.code).toBe('EXECUTION_ALREADY_CONFIRMED');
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
    expect(detail.incident.executionStatus).toBe('SUCCEEDED');
    expect(detail.incident.incidentStatus).toBe('RESOLVED');
  });

  it('handles DROP_RESPONSE before manual retry without duplicate execution in Emulator', async () => {
    const apiServer = fixtures.app.getHttpServer();
    if (!apiServer.listening) await fixtures.app.listen(0, '127.0.0.1');
    const apiBaseUrl = await fixtures.app.getUrl();

    let gateOpen = false;
    const gateServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        if (!gateOpen) {
          res.statusCode = 503;
          res.end('gate closed');
          return;
        }
        const rawBody = Buffer.concat(chunks);
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === 'string' && k !== 'host' && k !== 'content-length') {
            headers[k] = v;
          }
        }
        void fetch(`${apiBaseUrl}/api/inbox/events`, {
          method: 'POST',
          headers,
          body: rawBody,
        })
          .then(async (upstream) => {
            res.statusCode = upstream.status;
            res.end(await upstream.text());
          })
          .catch(() => {
            res.statusCode = 502;
            res.end('proxy error');
          });
      });
    });
    await new Promise<void>((resolve) =>
      gateServer.listen(0, '127.0.0.1', resolve),
    );
    const gatePort = (gateServer.address() as AddressInfo).port;

    const emulatorDb = createEmulatorDatabase(testDatabaseUrl('emulator'));
    const { app: emulatorApp } = await createEmulator({
      ...testServiceEnv('emulator'),
      EMULATOR_EVENT_URL: `http://127.0.0.1:${gatePort}/api/inbox/events`,
      EMULATOR_EVENT_SECRET: testInboxSecret,
      EMULATOR_EVENT_POLL_MS: '50',
    });
    await emulatorApp.listen(0, '127.0.0.1');
    const emulatorBaseUrl = await emulatorApp.getUrl();

    const scenarioId = randomUUID();
    let operationId: string | undefined;
    try {
      const created = await fixtures
        .createTask('DROP_RESPONSE manual retry')
        .expect(201);
      const taskId = created.body.id as string;
      operationId = created.body.operationId as string;

      await exhaustAttempts(taskId, operationId, 4);
      await fixtures.db
        .$executeRaw`UPDATE outbox SET next_attempt_at = clock_timestamp() - interval '1 second' WHERE task_id = ${taskId}::uuid`;

      await emulatorDb.$executeRaw`INSERT INTO fault_scenarios (id, mode, remaining)
        VALUES (${scenarioId}::uuid, 'DROP_RESPONSE', 1)`;

      const claim5 = await outboxRepo.claim(30_000);
      expect(claim5?.attemptNumber).toBe(5);
      const client = new DeliveryClient(
        `${emulatorBaseUrl}/api/operations`,
        2_000,
      );
      const dropResult = await client.send({
        operationId: claim5!.operationId,
        attemptId: claim5!.attemptId,
        payload: { title: claim5!.title, description: claim5!.description },
      });
      if (dropResult.kind !== 'retryable') {
        throw new Error(
          `Expected retryable drop result, got ${dropResult.kind}`,
        );
      }
      await outboxRepo.fail(
        claim5!,
        true,
        dropResult.errorCode,
        1000,
        claim5!.maxAttempts,
        dropResult.httpStatus,
      );

      const opened = incidentDetailSchema.parse(
        (
          await fixtures
            .http()
            .get(`/api/operator/incidents/${taskId}`)
            .set(operatorHeaders)
            .expect(200)
        ).body,
      );
      expect(opened.incident.deliveryStatus).toBe('FAILED');
      expect(opened.incident.incidentStatus).toBe('OPEN');
      expect(opened.incident.executionStatus).toBe('NOT_CONFIRMED');

      await fixtures
        .http()
        .post(`/api/operator/incidents/${taskId}/retry`)
        .set(operatorHeaders)
        .send({ reason: 'Retry after dropped response' })
        .expect(200);

      const claim6 = await outboxRepo.claim(30_000);
      expect(claim6?.attemptNumber).toBe(6);
      expect(claim6?.maxAttempts).toBe(6);

      const ackResult = await client.send({
        operationId: claim6!.operationId,
        attemptId: claim6!.attemptId,
        payload: { title: claim6!.title, description: claim6!.description },
      });
      expect(ackResult.kind).toBe('ack');
      await outboxRepo.acknowledge(claim6!, ackResult.httpStatus);

      gateOpen = true;
      await emulatorDb.$executeRaw`UPDATE event_deliveries SET next_attempt_at = clock_timestamp() - interval '1 second'
        WHERE event_id IN (SELECT id FROM external_events WHERE operation_id = ${operationId}::uuid)`;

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
      await new Promise<void>((resolve) => gateServer.close(() => resolve()));
      await emulatorDb.$executeRaw`DELETE FROM fault_scenarios WHERE id = ${scenarioId}::uuid`;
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
