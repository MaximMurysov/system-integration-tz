import request from 'supertest';
import { createApi } from '../../apps/api/dist/app';
import { AuthRepository } from '../../apps/api/dist/auth/auth-repository';
import { createDatabase } from '../../packages/main-db/dist';
import {
  testAuthEnv as env,
  testAuthOrigin as origin,
  testDatabaseUrl,
} from './fixtures';

const credentials = { login: 'initiator1', password: 'demo-password' };
let app: Awaited<ReturnType<typeof createApi>>['app'];

beforeAll(async () => {
  ({ app } = await createApi({
    ...env(),
    AUTH_TRUSTED_PROXY_HOST: '127.0.0.1',
  }));
  await app.init();
});

afterAll(async () => app?.close());

function client() {
  return request(app.getHttpServer());
}

function loginRequest(
  login = credentials.login,
  password = credentials.password,
) {
  return client()
    .post('/api/auth/login')
    .set('Origin', origin)
    .send({ login, password });
}

function cookieHeader(result: request.Response) {
  const cookie = result.get('Set-Cookie')?.[0]?.split(';')[0];
  if (!cookie) throw new Error('Missing session cookie');
  return cookie;
}

async function login(login = credentials.login) {
  const result = await loginRequest(login).expect(200);
  const cookie = cookieHeader(result);
  const body: unknown = result.body;
  if (
    typeof body !== 'object' ||
    !body ||
    !('csrfToken' in body) ||
    typeof body.csrfToken !== 'string'
  )
    throw new Error('Missing CSRF token');
  return { result, cookie, csrfToken: body.csrfToken };
}

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

it('creates only one successor when two logins present the same cookie', async () => {
  const db = createDatabase(testDatabaseUrl('main'));
  try {
    const originalCount = await db.session.count();
    const first = await login();
    const attempts = await Promise.all([
      loginRequest('initiator2').set('Cookie', first.cookie),
      loginRequest('operator1').set('Cookie', first.cookie),
    ]);
    expect(attempts.map(({ status }) => status).sort()).toEqual([200, 409]);
    const [winner, stale] = attempts.sort(
      (left, right) => left.status - right.status,
    );
    expect(stale.get('Set-Cookie')).toBeUndefined();
    expect(stale.get('Cache-Control')).toBe('no-store');
    expect(stale.body).toEqual({ status: 409, title: 'Conflict' });
    await client().get('/api/auth/me').set('Cookie', first.cookie).expect(401);
    await client()
      .get('/api/auth/me')
      .set('Cookie', cookieHeader(winner))
      .expect(200, winner.body);
    expect(await db.session.count()).toBe(originalCount + 1);
  } finally {
    await db.$disconnect();
  }
});

it('does not clear the cookie when rotation wins after logout authentication', async () => {
  const first = await login();
  const revoke = AuthRepository.prototype.revokeSession;
  const entered = gate();
  const resume = gate();
  const hook = jest
    .spyOn(AuthRepository.prototype, 'revokeSession')
    .mockImplementation(async function (this: AuthRepository, hash) {
      entered.open();
      await resume.promise;
      return revoke.call(this, hash);
    });
  const logout = client()
    .post('/api/auth/logout')
    .set('Origin', origin)
    .set('Cookie', first.cookie)
    .set('X-CSRF-Token', first.csrfToken)
    .timeout(10_000)
    .then((result) => result);
  try {
    await Promise.race([
      entered.promise,
      logout.then(() => {
        throw new Error('Logout did not reach the repository');
      }),
    ]);
    const successor = await loginRequest('operator1')
      .set('Cookie', first.cookie)
      .expect(200);
    resume.open();
    const stale = await logout;
    expect(stale.status).toBe(204);
    expect(stale.get('Set-Cookie')).toBeUndefined();
    expect(stale.get('Cache-Control')).toBe('no-store');
    await client()
      .get('/api/auth/me')
      .set('Cookie', cookieHeader(successor))
      .expect(200, successor.body);
  } finally {
    resume.open();
    await logout.catch(() => undefined);
    hook.mockRestore();
  }
});

it.each(['logout', 'rotation'])(
  'accepts deliberate re-entry after a lost %s response and leaves live cookies alone',
  async (change) => {
    const first = await login();
    const recover = (cookie: string) =>
      loginRequest('initiator2')
        .set('Cookie', cookie)
        .set('X-Session-Reentry', 'true');
    const liveRecovery = await recover(first.cookie).expect(409);
    expect(liveRecovery.get('Set-Cookie')).toBeUndefined();

    if (change === 'logout') {
      await client()
        .post('/api/auth/logout')
        .set('Origin', origin)
        .set('Cookie', first.cookie)
        .set('X-CSRF-Token', first.csrfToken)
        .expect(204);
    } else {
      await loginRequest('operator1').set('Cookie', first.cookie).expect(200);
    }
    const stale = await loginRequest('initiator2')
      .set('Cookie', first.cookie)
      .expect(409);
    expect(stale.get('Set-Cookie')).toBeUndefined();
    const check = await client()
      .get('/api/auth/me')
      .set('Cookie', first.cookie)
      .expect(401);
    expect(check.get('Set-Cookie')).toBeUndefined();

    const denied = await recover(first.cookie)
      .set('Origin', 'http://127.0.0.1:1')
      .expect(403);
    expect(denied.get('Set-Cookie')).toBeUndefined();
    const reentered = await recover(first.cookie).expect(200);
    await client()
      .get('/api/auth/me')
      .set('Cookie', cookieHeader(reentered))
      .expect(200, reentered.body);
    expect(reentered.body).toMatchObject({ user: { login: 'initiator2' } });
    await client().get('/api/auth/me').set('Cookie', first.cookie).expect(401);
  },
);

it('bounds work before credential lookup and accepts requests after a slot is freed', async () => {
  const find = AuthRepository.prototype.findCredentials;
  const entered = gate();
  const resume = gate();
  let started = 0;
  const hook = jest
    .spyOn(AuthRepository.prototype, 'findCredentials')
    .mockImplementation(async function (this: AuthRepository, login) {
      started += 1;
      if (started === 2) entered.open();
      await resume.promise;
      return find.call(this, login);
    });
  const unauthorized = { status: 401, title: 'Unauthorized' };
  const running = Promise.all([
    loginRequest('initiator1', 'incorrect')
      .set('X-SI-Client-IP', '192.0.2.1')
      .timeout(10_000)
      .expect(401, unauthorized),
    loginRequest('unknown-account')
      .set('X-SI-Client-IP', '192.0.2.2')
      .timeout(10_000)
      .expect(401, unauthorized),
  ]);
  try {
    await Promise.race([
      entered.promise,
      running.then(() => {
        throw new Error(
          'Credential requests completed before the overload check',
        );
      }),
    ]);
    const overloaded = await loginRequest('another-account')
      .set('X-SI-Client-IP', '192.0.2.3')
      .set('X-Forwarded-For', '203.0.113.1')
      .expect('Cache-Control', 'no-store')
      .expect('Retry-After', '1')
      .expect(429, { status: 429, title: 'Too Many Requests' });
    expect(overloaded.get('Set-Cookie')).toBeUndefined();
    expect(hook).toHaveBeenCalledTimes(2);

    resume.open();
    await running;
    await loginRequest().expect(200);
  } finally {
    resume.open();
    await running.catch(() => undefined);
    hook.mockRestore();
  }
});

it('limits login independently for two client addresses supplied by the configured gateway', async () => {
  const clock = jest.spyOn(performance, 'now').mockReturnValue(0);
  const denied = (source: string) =>
    loginRequest('unknown-account').set('X-SI-Client-IP', source);
  try {
    const first = '192.0.2.10';
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await denied(first).expect(401, { status: 401, title: 'Unauthorized' });
    }
    await denied(first)
      .expect('Retry-After', '3')
      .expect(429, { status: 429, title: 'Too Many Requests' });
    await denied('192.0.2.11').expect(401, {
      status: 401,
      title: 'Unauthorized',
    });
  } finally {
    clock.mockRestore();
  }
});
