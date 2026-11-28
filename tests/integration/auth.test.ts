import { createHash, randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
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
  ({ app } = await createApi(env()));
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
  const cookie = result.get('Set-Cookie')?.[0];
  if (!cookie) throw new Error('Missing session cookie');
  return cookie;
}

async function login(login = credentials.login) {
  const result = await loginRequest(login).expect(200);
  const cookie = cookieHeader(result).split(';')[0] ?? '';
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

it('creates an initiator session and restores it through the cookie', async () => {
  const { result, cookie } = await login();
  expect(result.get('Set-Cookie')).toHaveLength(1);
  expect(result.get('Cache-Control')).toBe('no-store');
  expect(cookieHeader(result)).toMatch(
    /^si_session=[A-Za-z0-9_-]{43}; Path=\/api; HttpOnly; SameSite=Strict; Max-Age=28\d{3}; Expires=/,
  );
  expect(cookieHeader(result)).not.toMatch(/Secure|Domain=/i);
  expect(result.body).toEqual({
    user: { id: expect.any(String), login: 'initiator1', role: 'INITIATOR' },
    csrfToken: expect.any(String),
  });
  await client()
    .get('/api/auth/me')
    .set('Cookie', cookie)
    .expect('Cache-Control', 'no-store')
    .expect(200, result.body);
});

it('issues a Secure host-only cookie for the configured HTTPS origin', async () => {
  const secured = await createApi({
    ...env(),
    AUTH_ORIGIN: 'https://app.example',
  });
  try {
    await secured.app.init();
    const result = await request(secured.app.getHttpServer())
      .post('/api/auth/login')
      .set('Origin', 'https://app.example')
      .set('X-Forwarded-Proto', 'http')
      .send(credentials)
      .expect(200);
    expect(cookieHeader(result)).toContain('; Secure');
    expect(cookieHeader(result)).not.toContain('Domain=');
  } finally {
    await secured.app.close();
  }
});

it.each([undefined, 'null', 'http://127.0.0.1:15174', origin + '.invalid'])(
  'rejects login Origin %s',
  async (candidate) => {
    const attempt = client().post('/api/auth/login').send(credentials);
    if (candidate !== undefined) attempt.set('Origin', candidate);
    await attempt
      .expect('Cache-Control', 'no-store')
      .expect(403, { status: 403, title: 'Forbidden' });
  },
);

it('signs in the operator and returns the same error for invalid credentials', async () => {
  const { result } = await login('operator1');
  expect(result.body).toMatchObject({
    user: { login: 'operator1', role: 'OPERATOR' },
  });
  const error = { status: 401, title: 'Unauthorized' };
  await loginRequest('initiator1', 'incorrect').expect(401, error);
  await loginRequest('unknown-account').expect(401, error);
});

it.each(['', 'si_session=invalid', 'si_session=' + 'A'.repeat(43)])(
  'rejects an absent or forged session',
  async (cookie) => {
    await client()
      .get('/api/auth/me')
      .set('Cookie', cookie)
      .expect('Cache-Control', 'no-store')
      .expect(401, { status: 401, title: 'Unauthorized' });
  },
);

it('stores the session token hash, survives an API restart and rejects expiry', async () => {
  const { result, cookie } = await login();
  const raw = cookie.slice('si_session='.length);
  const hash = createHash('sha256').update(raw).digest('hex');
  const db = createDatabase(testDatabaseUrl('main'));
  try {
    const row = await db.session.findUniqueOrThrow({
      where: { tokenHash: hash },
    });
    expect(JSON.stringify(row)).not.toContain(raw);
    expect(result.text).not.toContain(raw);
    expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBeGreaterThan(
      28_795_000,
    );
    expect(
      row.expiresAt.getTime() - row.createdAt.getTime(),
    ).toBeLessThanOrEqual(28_800_000);

    await app.close();
    ({ app } = await createApi(env()));
    await app.init();
    await client()
      .get('/api/auth/me')
      .set('Cookie', cookie)
      .expect(200, result.body);
    await db.session.update({
      where: { tokenHash: hash },
      data: { expiresAt: new Date(0) },
    });
    await client().get('/api/auth/me').set('Cookie', cookie).expect(401);
    const replacement = await loginRequest().set('Cookie', cookie).expect(200);
    expect(cookieHeader(replacement)).not.toContain(cookie + ';');
    expect(
      await db.session.findUnique({ where: { tokenHash: hash } }),
    ).toBeNull();
  } finally {
    await db.$disconnect();
  }
});

it('rotates only the presented session and rolls back rotation on insert failure', async () => {
  const first = await login();
  const otherDevice = await login();
  const replace = AuthRepository.prototype.replaceSession;
  const hook = jest
    .spyOn(AuthRepository.prototype, 'replaceSession')
    .mockImplementationOnce(function (
      this: AuthRepository,
      session,
      predecessor,
    ) {
      return replace.call(
        this,
        { ...session, userId: randomUUID() },
        predecessor,
      );
    });
  try {
    const rejected = await loginRequest('initiator2')
      .set('Cookie', first.cookie)
      .expect('Cache-Control', 'no-store')
      .expect(500, { status: 500, title: 'Internal Server Error' });
    expect(rejected.get('Set-Cookie')).toBeUndefined();
    await client().get('/api/auth/me').set('Cookie', first.cookie).expect(200);
  } finally {
    hook.mockRestore();
  }
  const rotated = await loginRequest('initiator2')
    .set('Cookie', first.cookie)
    .expect(200);
  const newCookie = cookieHeader(rotated).split(';')[0] ?? '';
  expect(newCookie).not.toBe(first.cookie);
  expect(rotated.body).toMatchObject({ user: { login: 'initiator2' } });
  expect(rotated.body).not.toMatchObject({ csrfToken: first.csrfToken });
  await client().get('/api/auth/me').set('Cookie', first.cookie).expect(401);
  await client()
    .get('/api/auth/me')
    .set('Cookie', newCookie)
    .expect(200, rotated.body);
  await client()
    .get('/api/auth/me')
    .set('Cookie', otherDevice.cookie)
    .expect(200);
});

it('validates CSRF, then revokes the current session and clears its cookie', async () => {
  const session = await login();
  const other = await login('initiator2');
  const logout = () =>
    client().post('/api/auth/logout').set('Cookie', session.cookie);
  await logout().set('Origin', origin).expect(403);
  await logout()
    .set('Origin', origin)
    .set('X-CSRF-Token', 'invalid')
    .expect(403);
  await logout()
    .set('Origin', origin)
    .set('X-CSRF-Token', other.csrfToken)
    .expect(403);
  await logout()
    .set('Origin', 'https://untrusted.example')
    .set('X-CSRF-Token', session.csrfToken)
    .expect(403);
  await logout().set('X-CSRF-Token', session.csrfToken).expect(403);
  const result = await logout()
    .set('Origin', origin)
    .set('X-CSRF-Token', session.csrfToken)
    .expect('Cache-Control', 'no-store')
    .expect(204);
  expect(cookieHeader(result)).toBe(
    'si_session=; Path=/api; HttpOnly; SameSite=Strict; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT',
  );
  await client().get('/api/auth/me').set('Cookie', session.cookie).expect(401);
  const repeated = await logout()
    .set('Origin', origin)
    .set('X-CSRF-Token', session.csrfToken)
    .expect('Cache-Control', 'no-store')
    .expect(401);
  expect(repeated.get('Set-Cookie')).toBeUndefined();
  await client().get('/api/auth/me').set('Cookie', other.cookie).expect(200);
});

it.each([
  ['{', 400, 'Bad Request'],
  ['{}', 400, 'Bad Request'],
  ['{"login":1,"password":"demo-password"}', 400, 'Bad Request'],
  [
    JSON.stringify({ login: 'invalid\u0000', password: 'demo-password' }),
    400,
    'Bad Request',
  ],
  [
    '{"login":"initiator1","password":"demo-password","role":"OPERATOR"}',
    400,
    'Bad Request',
  ],
  ['null', 400, 'Bad Request'],
  ['x'.repeat(8193), 413, 'Payload Too Large'],
] as const)(
  'validates JSON with a bounded body and safe errors %#',
  async (body, status, title) => {
    await client()
      .post('/api/auth/login')
      .set('Origin', origin)
      .set('Content-Type', 'application/json')
      .send(body)
      .expect('Cache-Control', 'no-store')
      .expect(status, { status, title });
  },
);

it('requires JSON and rejects compressed login bodies', async () => {
  const attempt = () => client().post('/api/auth/login').set('Origin', origin);
  const error = { status: 415, title: 'Unsupported Media Type' };
  await attempt().type('form').send(credentials).expect(415, error);
  await attempt()
    .set('Content-Type', 'application/json')
    .set('Content-Encoding', 'gzip')
    .send(gzipSync(JSON.stringify(credentials)))
    .expect(415, error);
});
