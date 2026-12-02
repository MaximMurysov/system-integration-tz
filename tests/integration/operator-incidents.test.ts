import { randomUUID } from 'node:crypto';
import { OutboxRepository } from '../../apps/worker/dist/outbox-repository';
import {
  incidentDetailSchema,
  incidentListSchema,
} from '../../packages/contracts/dist';
import { setupInbox } from './inbox-fixture';

describe('Operator incidents API & lifecycle (F06)', () => {
  const fixtures = setupInbox();
  let operatorHeaders: Awaited<ReturnType<typeof fixtures.loginAs>>;
  let outboxRepo: OutboxRepository;

  beforeAll(async () => {
    operatorHeaders = await fixtures.loginAs('operator1');
    outboxRepo = new OutboxRepository(fixtures.db);
  });

  async function createFailedTask(title = 'Failed delivery task') {
    const created = await fixtures
      .createTask(title, 'Needs operator')
      .expect(201);
    const taskId = created.body.id as string;
    const operationId = created.body.operationId as string;
    const claim = await outboxRepo.claim(30_000);
    expect(claim?.operationId).toBe(operationId);
    const failed = await outboxRepo.fail(
      claim!,
      false,
      'HTTP_400',
      0,
      undefined,
      400,
    );
    expect(failed).toBe(true);
    return { taskId, operationId };
  }

  it('enforces RBAC, CSRF, Origin, and expected-session headers on /api/operator/incidents', async () => {
    const { taskId } = await createFailedTask('RBAC incident');

    await fixtures.http().get('/api/operator/incidents').expect(401);
    await fixtures
      .http()
      .get('/api/operator/incidents')
      .set(fixtures.headers)
      .expect(403);
    await fixtures
      .http()
      .post(`/api/operator/incidents/${taskId}/retry`)
      .set(fixtures.headers)
      .send({})
      .expect(403);
    await fixtures
      .http()
      .post(`/api/operator/incidents/${taskId}/close`)
      .set(fixtures.headers)
      .send({ reason: 'Not allowed' })
      .expect(403);

    await fixtures
      .http()
      .get('/api/operator/incidents')
      .set({ Cookie: operatorHeaders.Cookie })
      .expect(409);
    await fixtures
      .http()
      .post(`/api/operator/incidents/${taskId}/close`)
      .set({ Cookie: operatorHeaders.Cookie, Origin: operatorHeaders.Origin })
      .send({ reason: 'Missing CSRF' })
      .expect(403);
    await fixtures
      .http()
      .post(`/api/operator/incidents/${taskId}/close`)
      .set(operatorHeaders)
      .set('Content-Type', 'text/plain')
      .send('reason')
      .expect(415);
    await fixtures
      .http()
      .get('/api/operator/incidents/not-a-uuid')
      .set(operatorHeaders)
      .expect(400);
  });

  it('auto-opens incident on FAILED delivery, lists in queue, and resolves on v2 SUCCEEDED', async () => {
    const { taskId, operationId } = await createFailedTask(
      'Auto-open queue item',
    );

    const listRes = await fixtures
      .http()
      .get('/api/operator/incidents')
      .set(operatorHeaders)
      .query({ search: 'Auto-open queue item' })
      .expect(200);
    const list = incidentListSchema.parse(listRes.body);
    expect(list.items.some((item) => item.taskId === taskId)).toBe(true);

    const detailRes = await fixtures
      .http()
      .get(`/api/operator/incidents/${taskId}`)
      .set(operatorHeaders)
      .expect(200);
    const detail = incidentDetailSchema.parse(detailRes.body);
    expect(detail.incident.incidentStatus).toBe('OPEN');
    expect(detail.incident.incidentReasonCode).toBe('DELIVERY_FAILED');
    expect(detail.incident.executionStatus).toBe('NOT_CONFIRMED');
    expect(detail.incident.canManualRetry).toBe(true);
    expect(detail.incident.canCloseIncident).toBe(true);
    expect(detail.auditLog.map((a) => a.action)).toEqual(['INCIDENT_OPENED']);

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

    const resolvedRes = await fixtures
      .http()
      .get(`/api/operator/incidents/${taskId}`)
      .set(operatorHeaders)
      .expect(200);
    const resolved = incidentDetailSchema.parse(resolvedRes.body);
    expect(resolved.incident.executionStatus).toBe('SUCCEEDED');
    expect(resolved.incident.incidentStatus).toBe('RESOLVED');
    expect(resolved.incident.canManualRetry).toBe(false);
    expect(resolved.auditLog.map((a) => a.action)).toEqual([
      'INCIDENT_OPENED',
      'INCIDENT_RESOLVED',
    ]);
  });

  it('closes incident without confirming execution, blocks retry, and accepts late v2 SUCCEEDED', async () => {
    const { taskId, operationId } = await createFailedTask(
      'Close without confirm',
    );

    await fixtures
      .http()
      .post(`/api/operator/incidents/${taskId}/close`)
      .set(operatorHeaders)
      .send({ reason: '   ' })
      .expect(400);

    const closedRes = await fixtures
      .http()
      .post(`/api/operator/incidents/${taskId}/close`)
      .set(operatorHeaders)
      .send({ reason: '  External system escalated  ' })
      .expect(200);
    const closed = incidentDetailSchema.parse(closedRes.body);
    expect(closed.incident.incidentStatus).toBe('CLOSED');
    expect(closed.incident.executionStatus).toBe('NOT_CONFIRMED');
    expect(closed.incident.deliveryStatus).toBe('FAILED');
    expect(closed.incident.incidentCloseReason).toBe(
      'External system escalated',
    );
    expect(closed.incident.incidentClosedById).not.toBeNull();
    expect(closed.auditLog.at(-1)?.action).toBe('INCIDENT_CLOSED');
    expect(closed.auditLog.at(-1)?.actorLogin).toBe('operator1');

    const dupClose = await fixtures
      .http()
      .post(`/api/operator/incidents/${taskId}/close`)
      .set(operatorHeaders)
      .send({ reason: 'Second close' })
      .expect(409);
    expect(dupClose.body.code).toBe('INCIDENT_ALREADY_CLOSED');

    const retryAfterClose = await fixtures
      .http()
      .post(`/api/operator/incidents/${taskId}/retry`)
      .set(operatorHeaders)
      .send({})
      .expect(409);
    expect(retryAfterClose.body.code).toBe('INCIDENT_CLOSED');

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

    const afterLate = incidentDetailSchema.parse(
      (
        await fixtures
          .http()
          .get(`/api/operator/incidents/${taskId}`)
          .set(operatorHeaders)
          .expect(200)
      ).body,
    );
    expect(afterLate.incident.executionStatus).toBe('SUCCEEDED');
    expect(afterLate.incident.incidentStatus).toBe('CLOSED');
    expect(afterLate.incident.incidentCloseReason).toBe(
      'External system escalated',
    );
  });

  it('opens PROTOCOL_CONFLICT incident on Inbox conflict and keeps it OPEN until operator closes', async () => {
    const created = await fixtures
      .createTask('Protocol conflict task')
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

    const detail = incidentDetailSchema.parse(
      (
        await fixtures
          .http()
          .get(`/api/operator/incidents/${taskId}`)
          .set(operatorHeaders)
          .expect(200)
      ).body,
    );
    expect(detail.incident.incidentStatus).toBe('OPEN');
    expect(detail.incident.incidentReasonCode).toBe('PROTOCOL_CONFLICT');
    expect(detail.protocolErrors).toHaveLength(1);
    expect(detail.protocolErrors[0]?.reasonCode).toBe('VERSION_CONFLICT');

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
  });
});
