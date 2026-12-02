import { createApi } from '../../apps/api/dist/app';
import type { AuthSession } from '../../packages/contracts/dist';
import { createDatabase } from '../../packages/main-db/dist';
import request from 'supertest';
import { testAuthEnv, testAuthOrigin, testDatabaseUrl } from './fixtures';

export const taskPayload = { title: 'Задание', description: 'Описание' };

export function setupTasks() {
  const db = createDatabase(testDatabaseUrl('main'));
  let app: Awaited<ReturnType<typeof createApi>>['app'];
  let headers: Awaited<ReturnType<typeof loginAs>>;
  const keys = new Set<string>();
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
    ({ app } = await createApi(testAuthEnv()));
    await app.init();
  }

  beforeAll(async () => {
    await start();
    headers = await loginAs('initiator1');
  });
  afterEach(async () => {
    if (keys.size === 0) return;
    const where = { idempotencyKey: { in: [...keys] } };
    await db.$transaction([
      db.incidentAuditLog.deleteMany({ where: { task: where } }),
      db.taskHistory.deleteMany({ where: { task: where } }),
      db.outbox.deleteMany({ where: { task: where } }),
      db.task.deleteMany({ where }),
    ]);
    keys.clear();
  });
  afterAll(async () => {
    await app?.close();
    await db.$disconnect();
  });

  function create(
    key: string,
    body = taskPayload,
    auth = headers,
    client = http(),
  ) {
    if (/^[0-9a-f-]{36}$/i.test(key)) keys.add(key);
    return client
      .post('/api/tasks')
      .set(auth)
      .set('Idempotency-Key', key)
      .send(body);
  }

  return {
    get app() {
      return app;
    },
    get headers() {
      return headers;
    },
    create,
    db,
    http,
    loginAs,
    start,
  };
}
