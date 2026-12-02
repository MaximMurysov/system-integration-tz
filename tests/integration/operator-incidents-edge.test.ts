import { randomUUID } from 'node:crypto';
import { OutboxRepository } from '../../apps/worker/dist/outbox-repository';
import { incidentDetailSchema } from '../../packages/contracts/dist';
import { setupInbox } from './inbox-fixture';

describe('Operator incidents edge cases & security guards (F06)', () => {
  const fixtures = setupInbox();
  let operatorHeaders: Awaited<ReturnType<typeof fixtures.loginAs>>;
  let outboxRepo: OutboxRepository;

  beforeAll(async () => {
    operatorHeaders = await fixtures.loginAs('operator1');
    outboxRepo = new OutboxRepository(fixtures.db);
  });

  it('preserves PROTOCOL_CONFLICT when delivery subsequently reaches FAILED, so v2 SUCCEEDED does not auto-resolve', async () => {
    const created = await fixtures
      .createTask('Conflict then failed delivery')
      .expect(201);
    const taskId = created.body.id as string;
    const operationId = created.body.operationId as string;

    await fixtures
      .sendSigned({
        eventId: randomUUID(),
        operationId,
        version: 1,
        status: 'ACCEPTED',
        occurredAt: new Date().toISOString(),
      })
      .expect(200);
    await fixtures
      .sendSigned({
        eventId: randomUUID(),
        operationId,
        version: 1,
        status: 'ACCEPTED',
        occurredAt: new Date().toISOString(),
      })
      .expect(409);

    const claim = await outboxRepo.claim(30_000);
    expect(claim?.operationId).toBe(operationId);
    await outboxRepo.fail(claim!, false, 'HTTP_400', 0, undefined, 400);

    const afterFail = incidentDetailSchema.parse(
      (
        await fixtures
          .http()
          .get(`/api/operator/incidents/${taskId}`)
          .set(operatorHeaders)
          .expect(200)
      ).body,
    );
    expect(afterFail.incident.deliveryStatus).toBe('FAILED');
    expect(afterFail.incident.incidentStatus).toBe('OPEN');
    expect(afterFail.incident.incidentReasonCode).toBe('PROTOCOL_CONFLICT');

    await fixtures
      .sendSigned({
        eventId: randomUUID(),
        operationId,
        version: 2,
        status: 'SUCCEEDED',
        occurredAt: new Date().toISOString(),
        result: { executionId: randomUUID() },
      })
      .expect(200);

    const afterV2 = incidentDetailSchema.parse(
      (
        await fixtures
          .http()
          .get(`/api/operator/incidents/${taskId}`)
          .set(operatorHeaders)
          .expect(200)
      ).body,
    );
    expect(afterV2.incident.executionStatus).toBe('SUCCEEDED');
    expect(afterV2.incident.incidentStatus).toBe('OPEN');
    expect(afterV2.incident.incidentReasonCode).toBe('PROTOCOL_CONFLICT');
  });

  it('opens PROTOCOL_CONFLICT on EVENT_ID_CONFLICT and allows closing it while deliveryStatus is PENDING', async () => {
    const created = await fixtures
      .createTask('Event ID conflict while pending')
      .expect(201);
    const taskId = created.body.id as string;
    const operationId = created.body.operationId as string;
    const sharedEventId = randomUUID();

    await fixtures
      .sendSigned({
        eventId: sharedEventId,
        operationId,
        version: 1,
        status: 'ACCEPTED',
        occurredAt: new Date().toISOString(),
      })
      .expect(200);
    await fixtures
      .sendSigned({
        eventId: sharedEventId,
        operationId,
        version: 2,
        status: 'SUCCEEDED',
        occurredAt: new Date().toISOString(),
        result: { executionId: randomUUID() },
      })
      .expect(409);

    const openDetail = incidentDetailSchema.parse(
      (
        await fixtures
          .http()
          .get(`/api/operator/incidents/${taskId}`)
          .set(operatorHeaders)
          .expect(200)
      ).body,
    );
    expect(openDetail.incident.deliveryStatus).toBe('PENDING');
    expect(openDetail.incident.incidentStatus).toBe('OPEN');
    expect(openDetail.incident.incidentReasonCode).toBe('PROTOCOL_CONFLICT');
    expect(openDetail.incident.canCloseIncident).toBe(true);
    expect(openDetail.protocolErrors[0]?.reasonCode).toBe('EVENT_ID_CONFLICT');

    const closed = incidentDetailSchema.parse(
      (
        await fixtures
          .http()
          .post(`/api/operator/incidents/${taskId}/close`)
          .set(operatorHeaders)
          .send({ reason: 'Investigated protocol conflict while pending' })
          .expect(200)
      ).body,
    );
    expect(closed.incident.incidentStatus).toBe('CLOSED');
    expect(closed.incident.deliveryStatus).toBe('PENDING');
  });

  it('does not auto-open incident when FAILED happens on SUCCEEDED task, and auto-opens via recoverExpired on last attempt', async () => {
    const confirmed = await fixtures
      .createTask('Confirmed before delivery fail')
      .expect(201);
    const confirmedTaskId = confirmed.body.id as string;
    const confirmedOpId = confirmed.body.operationId as string;

    await fixtures
      .sendSigned({
        eventId: randomUUID(),
        operationId: confirmedOpId,
        version: 2,
        status: 'SUCCEEDED',
        occurredAt: new Date().toISOString(),
        result: { executionId: randomUUID() },
      })
      .expect(200);

    const claimConfirmed = await outboxRepo.claim(30_000);
    expect(claimConfirmed?.operationId).toBe(confirmedOpId);
    await outboxRepo.fail(
      claimConfirmed!,
      false,
      'HTTP_400',
      0,
      undefined,
      400,
    );

    const confirmedDetail = incidentDetailSchema.parse(
      (
        await fixtures
          .http()
          .get(`/api/operator/incidents/${confirmedTaskId}`)
          .set(operatorHeaders)
          .expect(200)
      ).body,
    );
    expect(confirmedDetail.incident.deliveryStatus).toBe('FAILED');
    expect(confirmedDetail.incident.executionStatus).toBe('SUCCEEDED');
    expect(confirmedDetail.incident.incidentStatus).toBe('NONE');

    const leaseTask = await fixtures
      .createTask('Lease expired on last attempt')
      .expect(201);
    const leaseTaskId = leaseTask.body.id as string;
    const leaseOpId = leaseTask.body.operationId as string;

    await fixtures.db
      .$executeRaw`UPDATE outbox SET max_attempts = 1 WHERE task_id = ${leaseTaskId}::uuid`;
    const claimLease = await outboxRepo.claim(10);
    expect(claimLease?.operationId).toBe(leaseOpId);
    await fixtures.db
      .$executeRaw`UPDATE outbox SET lease_until = clock_timestamp() - interval '1 second' WHERE task_id = ${leaseTaskId}::uuid`;

    const recovered = await outboxRepo.recoverExpired();
    expect(recovered).toBe(true);

    const leaseDetail = incidentDetailSchema.parse(
      (
        await fixtures
          .http()
          .get(`/api/operator/incidents/${leaseTaskId}`)
          .set(operatorHeaders)
          .expect(200)
      ).body,
    );
    expect(leaseDetail.incident.deliveryStatus).toBe('FAILED');
    expect(leaseDetail.incident.incidentStatus).toBe('OPEN');
    expect(leaseDetail.incident.incidentReasonCode).toBe('DELIVERY_FAILED');
  });

  it('rejects untrusted Origin with 403 and body > 16 KiB with 413 on /api/operator/incidents', async () => {
    const created = await fixtures
      .createTask('Body and origin check')
      .expect(201);
    const taskId = created.body.id as string;

    await fixtures
      .http()
      .post(`/api/operator/incidents/${taskId}/close`)
      .set({
        ...operatorHeaders,
        Origin: 'https://evil.example',
      })
      .send({ reason: 'Blocked origin' })
      .expect(403);

    const oversized = JSON.stringify({ reason: 'x'.repeat(17 * 1024) });
    await fixtures
      .http()
      .post(`/api/operator/incidents/${taskId}/close`)
      .set(operatorHeaders)
      .set('Content-Type', 'application/json')
      .send(oversized)
      .expect(413);
  });
});
