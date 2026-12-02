import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createApi } from '../../apps/api/dist/app';
import { signInboxEvent } from '../../apps/api/dist/inbox/inbox-signature';
import type { AuthSession } from '../../packages/contracts/dist';
import { createDatabase } from '../../packages/main-db/dist';
import { testAuthEnv, testAuthOrigin, testDatabaseUrl } from './fixtures';

export const testInboxSecret = 'f05-test-webhook-secret-32-bytes-minimum!!';

export function signPayload(
  rawBody: string | Buffer,
  secret = testInboxSecret,
  timestamp = String(Math.floor(Date.now() / 1000)),
) {
  const buffer = Buffer.isBuffer(rawBody)
    ? rawBody
    : Buffer.from(rawBody, 'utf8');
  return {
    'Content-Type': 'application/json',
    'X-Event-Timestamp': timestamp,
    'X-Event-Signature': signInboxEvent(secret, timestamp, buffer),
  };
}

export function setupInbox() {
  const db = createDatabase(testDatabaseUrl('main'));
  let app: Awaited<ReturnType<typeof createApi>>['app'];
  let headers: Awaited<ReturnType<typeof loginAs>>;
  const keys = new Set<string>();
  const unknownEventIds = new Set<string>();
  const http = () => request(app.getHttpServer());

  async function loginAs(login: string) {
    const response = await http()
      .post('/api/auth/login')
      .set('Origin', testAuthOrigin)
      .send({ login, password: 'demo-password' })
      .expect(200);
    const cookie = response.get('Set-Cookie')?.[0]?.split(';')[0];
    if (!cookie) throw new Error('Missing session cookie');
    const session = response.body as AuthSession;
    return {
      Cookie: cookie,
      Origin: testAuthOrigin,
      'X-CSRF-Token': session.csrfToken,
      'X-Expected-Session': session.csrfToken,
      'X-Expected-Role': session.user.role,
    };
  }

  async function start() {
    ({ app } = await createApi({
      ...testAuthEnv(),
      INBOX_ENABLED: 'true',
      INBOX_WEBHOOK_SECRET: testInboxSecret,
    }));
    await app.init();
  }

  beforeAll(async () => {
    await start();
    headers = await loginAs('initiator1');
  });

  afterEach(async () => {
    if (unknownEventIds.size > 0) {
      await db.inboxProtocolError.deleteMany({
        where: { eventId: { in: [...unknownEventIds] } },
      });
      unknownEventIds.clear();
    }
    if (keys.size === 0) return;
    const where = { idempotencyKey: { in: [...keys] } };
    await db.$transaction([
      db.reconciliationRun.deleteMany({ where: { task: where } }),
      db.incidentAuditLog.deleteMany({ where: { task: where } }),
      db.inboxProtocolError.deleteMany({ where: { task: where } }),
      db.taskHistory.deleteMany({ where: { task: where } }),
      db.inboxEvent.deleteMany({ where: { task: where } }),
      db.deliveryAttempt.deleteMany({ where: { outbox: { task: where } } }),
      db.outbox.deleteMany({ where: { task: where } }),
      db.task.deleteMany({ where }),
    ]);
    keys.clear();
  });

  afterAll(async () => {
    await app?.close();
    await db.$disconnect();
  });

  function createTask(
    title = 'Inbox Task',
    description = 'Inbox Description',
    auth = headers,
  ) {
    const key = randomUUID();
    keys.add(key);
    return http()
      .post('/api/tasks')
      .set(auth)
      .set('Idempotency-Key', key)
      .send({ title, description });
  }

  function sendSigned(event: object, secret = testInboxSecret) {
    const raw = JSON.stringify(event);
    return http()
      .post('/api/inbox/events')
      .set(signPayload(raw, secret))
      .send(raw);
  }

  return {
    get app() {
      return app;
    },
    get headers() {
      return headers;
    },
    db,
    http,
    loginAs,
    start,
    createTask,
    sendSigned,
    trackUnknownEventId(id: string) {
      unknownEventIds.add(id.toLowerCase());
    },
  };
}
