import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { createApi } from '../../apps/api/dist/app';
import { createEmulator } from '../../apps/emulator/dist/app';
import { signControlRequest } from '../../apps/emulator/dist/control-auth';
import {
  emulatorControlStateSchema,
  type AuthSession,
} from '../../packages/contracts/dist';
import { createDatabase as createEmulatorDb } from '../../packages/emulator-db/dist';
import { removeEmulatorOperations } from './emulator-fixture';
import {
  testAuthEnv,
  testAuthOrigin,
  testDatabaseUrl,
  testServiceEnv,
} from './fixtures';

const controlSecret = 'f08-shared-emulator-control-secret-32-chars!!';

function controlHeaders(
  method: 'GET' | 'POST',
  path: string,
  rawBody = '',
  overrideSecret = controlSecret,
  timestamp = String(Math.floor(Date.now() / 1000)),
) {
  return {
    'X-Control-Timestamp': timestamp,
    'X-Control-Signature': signControlRequest(
      overrideSecret,
      timestamp,
      method,
      path,
      rawBody,
    ),
  };
}

describe('Emulator control BFF proxy & HMAC API (F08)', () => {
  const emulatorDb = createEmulatorDb(testDatabaseUrl('emulator'));
  const createdOperationIds = new Set<string>();
  const createdScenarioIds = new Set<string>();

  let emulatorApp: Awaited<ReturnType<typeof createEmulator>>['app'];
  let apiApp: Awaited<ReturnType<typeof createApi>>['app'];
  let apiHttp: () => ReturnType<typeof request>;
  let emulatorHttp: () => ReturnType<typeof request>;

  async function loginAs(
    http: () => ReturnType<typeof request>,
    login: string,
  ) {
    const res = await http()
      .post('/api/auth/login')
      .set('Origin', testAuthOrigin)
      .send({ login, password: 'demo-password' })
      .expect(200);
    const body = res.body as AuthSession;
    const rawCookie = res.headers['set-cookie'];
    const cookieHeader = Array.isArray(rawCookie)
      ? rawCookie.map((c) => c.split(';')[0]).join('; ')
      : String(rawCookie).split(';')[0]!;
    return {
      Cookie: cookieHeader,
      Origin: testAuthOrigin,
      'X-CSRF-Token': body.csrfToken,
      'X-Expected-Session': body.csrfToken,
      'X-Expected-Role': body.user.role,
    };
  }

  beforeAll(async () => {
    const emu = await createEmulator({
      ...testServiceEnv('emulator'),
      EMULATOR_CONTROL_SECRET: controlSecret,
    });
    emulatorApp = emu.app;
    await emulatorApp.listen(0, '127.0.0.1');
    const emuPort = (emulatorApp.getHttpServer().address() as AddressInfo).port;
    emulatorHttp = () => request(emulatorApp.getHttpServer());

    const api = await createApi({
      ...testAuthEnv(),
      EMULATOR_CONTROL_ENABLED: 'true',
      EMULATOR_CONTROL_URL: `http://127.0.0.1:${emuPort}/api/control`,
      EMULATOR_CONTROL_SECRET: controlSecret,
    });
    apiApp = api.app;
    await apiApp.init();
    apiHttp = () => request(apiApp.getHttpServer());
  });

  afterEach(async () => {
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
    await apiApp.close();
    await emulatorApp.close();
    await emulatorDb.$disconnect();
  });

  it('allows OPERATOR to read state and set scenarios via BFF proxy, reflecting emulator-db totals and executionCount', async () => {
    const operatorHeaders = await loginAs(apiHttp, 'operator1');

    const opId = randomUUID();
    const execId = randomUUID();
    createdOperationIds.add(opId);
    await emulatorDb.externalOperation.create({
      data: {
        operationId: opId,
        title: 'F08 control op',
        description: 'Execution count check',
        status: 'SUCCEEDED',
        scenario: 'NORMAL',
      },
    });
    await emulatorDb.executionRecord.create({
      data: {
        executionId: execId,
        operationId: opId,
        effect: { ok: true },
      },
    });

    await apiHttp()
      .post('/api/operator/emulator/scenarios')
      .set(operatorHeaders)
      .send({ mode: 'DROP_RESPONSE', count: 2, delayMs: 500 })
      .expect(200, { configured: true });

    const stateRes = await apiHttp()
      .get('/api/operator/emulator/state')
      .set(operatorHeaders)
      .expect(200);

    expect(stateRes.headers['cache-control']).toBe('no-store');
    const state = emulatorControlStateSchema.parse(stateRes.body);
    expect(state.activeScenario).not.toBeNull();
    expect(state.activeScenario?.mode).toBe('DROP_RESPONSE');
    expect(state.activeScenario?.remaining).toBe(2);
    expect(state.activeScenario?.delayMs).toBe(500);
    if (state.activeScenario) createdScenarioIds.add(state.activeScenario.id);

    expect(state.totals.operations).toBeGreaterThanOrEqual(1);
    expect(state.totals.executions).toBeGreaterThanOrEqual(1);
    const op = state.recentOperations.find((item) => item.operationId === opId);
    expect(op).toBeDefined();
    expect(op?.executionCount).toBe(1);
  });

  it('enforces RBAC (401/403), CSRF/Origin (403), and strict input validation (400)', async () => {
    await apiHttp().get('/api/operator/emulator/state').expect(401);
    await apiHttp()
      .post('/api/operator/emulator/scenarios')
      .set('Origin', testAuthOrigin)
      .send({ mode: 'NORMAL', count: 1, delayMs: 0 })
      .expect(401);

    const initiatorHeaders = await loginAs(apiHttp, 'initiator1');
    await apiHttp()
      .get('/api/operator/emulator/state')
      .set(initiatorHeaders)
      .expect(403);
    await apiHttp()
      .post('/api/operator/emulator/scenarios')
      .set(initiatorHeaders)
      .send({ mode: 'NORMAL', count: 1, delayMs: 0 })
      .expect(403);

    const operatorHeaders = await loginAs(apiHttp, 'operator1');
    const withoutCsrf = { ...operatorHeaders };
    delete (withoutCsrf as Record<string, string | undefined>)['X-CSRF-Token'];
    await apiHttp()
      .post('/api/operator/emulator/scenarios')
      .set(withoutCsrf)
      .send({ mode: 'NORMAL', count: 1, delayMs: 0 })
      .expect(403);

    await apiHttp()
      .post('/api/operator/emulator/scenarios')
      .set({ ...operatorHeaders, Origin: 'http://evil.example' })
      .send({ mode: 'NORMAL', count: 1, delayMs: 0 })
      .expect(403);

    await apiHttp()
      .post('/api/operator/emulator/scenarios')
      .set(operatorHeaders)
      .send({ mode: 'NORMAL', count: 0, delayMs: 0 })
      .expect(400);

    await apiHttp()
      .post('/api/operator/emulator/scenarios')
      .set(operatorHeaders)
      .send({ mode: 'NORMAL', count: 1, delayMs: 0, extra: 1 })
      .expect(400);
  });

  it('enforces direct emulator HMAC auth (401) and returns 404 when EMULATOR_CONTROL_SECRET is absent', async () => {
    await emulatorHttp().get('/api/control/state').expect(401);
    await emulatorHttp()
      .get('/api/control/state')
      .set(
        controlHeaders(
          'GET',
          '/api/control/state',
          '',
          'wrong-secret-at-least-32-chars-long!',
        ),
      )
      .expect(401);
    await emulatorHttp()
      .get('/api/control/state')
      .set(
        controlHeaders(
          'GET',
          '/api/control/state',
          '',
          controlSecret,
          String(Math.floor(Date.now() / 1000) - 305),
        ),
      )
      .expect(401);

    const rawBody = JSON.stringify({ mode: 'NORMAL', count: 1, delayMs: 0 });
    await emulatorHttp()
      .post('/api/control/scenarios')
      .set('Content-Type', 'application/json')
      .set(
        controlHeaders(
          'POST',
          '/api/control/scenarios',
          '{"mode":"UNAVAILABLE","count":1,"delayMs":0}',
        ),
      )
      .send(rawBody)
      .expect(401);

    const noSecretEmu = await createEmulator(testServiceEnv('emulator'));
    await noSecretEmu.app.init();
    try {
      await request(noSecretEmu.app.getHttpServer())
        .get('/api/control/state')
        .set(controlHeaders('GET', '/api/control/state'))
        .expect(404);
      await request(noSecretEmu.app.getHttpServer())
        .post('/api/control/scenarios')
        .set('Content-Type', 'application/json')
        .set(controlHeaders('POST', '/api/control/scenarios', rawBody))
        .send(rawBody)
        .expect(404);
    } finally {
      await noSecretEmu.app.close();
    }
  });

  it('returns 503 EMULATOR_CONTROL_DISABLED when disabled in API config', async () => {
    const disabledApi = await createApi({
      ...testAuthEnv(),
      EMULATOR_CONTROL_ENABLED: 'false',
    });
    await disabledApi.app.init();
    const disabledHttp = () => request(disabledApi.app.getHttpServer());
    try {
      const operatorHeaders = await loginAs(disabledHttp, 'operator1');
      const res = await disabledHttp()
        .get('/api/operator/emulator/state')
        .set(operatorHeaders)
        .expect(503);
      expect(res.body).toMatchObject({ code: 'EMULATOR_CONTROL_DISABLED' });
    } finally {
      await disabledApi.app.close();
    }
  });
});
