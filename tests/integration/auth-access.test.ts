import { Controller, Get, Module, Param, Post } from '@nestjs/common';
import type { AuthUser } from '../../packages/contracts/dist';
import {
  createHttpApplication,
  readServiceConfig,
} from '../../packages/service-runtime/dist';
import { ApiModule, createApi } from '../../apps/api/dist/app';
import { CurrentUser, Roles } from '../../apps/api/dist/auth/auth-guards';
import { OwnershipPolicy } from '../../apps/api/dist/auth/ownership-policy';
import { createDatabase } from '../../packages/main-db/dist';
import request from 'supertest';
import {
  testAuthEnv as env,
  testAuthOrigin as origin,
  testDatabaseUrl,
} from './fixtures';

const resources: { id: string; ownerId: string; value: string }[] = [];

@Controller('test-access')
class TestAccessController {
  constructor(private readonly ownership: OwnershipPolicy) {}

  @Get('default')
  byDefault(@CurrentUser() user: AuthUser) {
    return user;
  }

  @Get('operator')
  @Roles('OPERATOR')
  operatorOnly() {
    return { allowed: true };
  }

  @Post('initiator')
  @Roles('INITIATOR')
  initiatorOnly(@CurrentUser() user: AuthUser) {
    return { ownerId: user.id };
  }

  @Get('resources/:id')
  resource(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    const { ownerId } = this.ownership.scope(user);
    const result = resources.find(
      (row) =>
        row.id === id && (ownerId === undefined || row.ownerId === ownerId),
    );
    return this.ownership.requireVisible(user, result);
  }
}

@Module({})
class AuthTestModule {}

let app: Awaited<ReturnType<typeof createHttpApplication>>;
type Credentials = { cookie: string; csrf: string };
let initiator: Credentials;
let second: Credentials;
let operator: Credentials;

function http() {
  return request(app.getHttpServer());
}

async function login(login: string): Promise<Credentials> {
  const result = await http()
    .post('/api/auth/login')
    .set('Origin', origin)
    .send({ login, password: 'demo-password' })
    .expect(200);
  const cookie = result.get('Set-Cookie')?.[0]?.split(';')[0];
  const body: unknown = result.body;
  if (
    !cookie ||
    typeof body !== 'object' ||
    !body ||
    !('csrfToken' in body) ||
    typeof body.csrfToken !== 'string'
  )
    throw new Error('Missing session details');
  return { cookie, csrf: body.csrfToken };
}

beforeAll(async () => {
  const config = readServiceConfig(env(), 'main', 3000);
  app = await createHttpApplication(
    {
      module: AuthTestModule,
      imports: [ApiModule.register(env(), config.databaseUrl)],
      controllers: [TestAccessController],
    },
    'api',
    'api',
  );
  await app.init();
  initiator = await login('initiator1');
  second = await login('initiator2');
  operator = await login('operator1');

  const db = createDatabase(testDatabaseUrl('main'));
  try {
    const users = await db.user.findMany({
      where: { role: 'INITIATOR' },
      select: { id: true, login: true },
      orderBy: { login: 'asc' },
    });
    for (const user of users)
      resources.push({
        id: user.login,
        ownerId: user.id,
        value: 'private for ' + user.login,
      });
  } finally {
    await db.$disconnect();
  }
});

afterAll(async () => app?.close());

it('protects unannotated API routes while keeping healthchecks public', async () => {
  await http().get('/api/test-access/default').expect(401);
  await http().get('/api/health/live').expect(200, { status: 'ok' });
  await http()
    .get('/api/health/ready')
    .expect(200, { status: 'ready', database: 'up' });
  const row = resources.find((resource) => resource.id === 'initiator1');
  await http()
    .get('/api/test-access/default')
    .set('Cookie', initiator.cookie)
    .expect(200, { id: row?.ownerId, login: 'initiator1', role: 'INITIATOR' });
});

it('authorizes roles from the server session and ignores claimed roles and owner IDs', async () => {
  await http()
    .get('/api/test-access/operator')
    .set('Cookie', operator.cookie)
    .expect(200);
  await http()
    .get('/api/test-access/operator?role=OPERATOR')
    .set('Cookie', initiator.cookie)
    .set('X-Role', 'OPERATOR')
    .expect(403);
  await http()
    .post('/api/test-access/initiator')
    .set('Cookie', operator.cookie)
    .set('Origin', origin)
    .set('X-CSRF-Token', operator.csrf)
    .expect(403);
  const own = resources.find((row) => row.id === 'initiator1');
  const other = resources.find((row) => row.id === 'initiator2');
  await http()
    .post('/api/test-access/initiator')
    .query({ userId: other?.ownerId })
    .set('Cookie', initiator.cookie)
    .set('Origin', origin)
    .set('X-CSRF-Token', initiator.csrf)
    .set('X-User-Id', other?.ownerId ?? '')
    .expect(201, { ownerId: own?.ownerId });
});

it('uses the current database role for an existing session', async () => {
  const db = createDatabase(testDatabaseUrl('main'));
  try {
    await db.user.update({
      where: { login: 'initiator1' },
      data: { role: 'OPERATOR' },
    });
    await http()
      .get('/api/test-access/operator')
      .set('Cookie', initiator.cookie)
      .expect(200);
  } finally {
    try {
      await db.user.update({
        where: { login: 'initiator1' },
        data: { role: 'INITIATOR' },
      });
    } finally {
      await db.$disconnect();
    }
  }
});

it('returns the same 404 for a foreign and absent test resource', async () => {
  const path = '/api/test-access/resources/';
  const own = resources.find((row) => row.id === 'initiator1');
  const other = resources.find((row) => row.id === 'initiator2');
  await http()
    .get(path + 'initiator1')
    .set('Cookie', initiator.cookie)
    .expect(200, own);
  await http()
    .get(path + 'initiator2')
    .set('Cookie', second.cookie)
    .expect(200, other);
  const missing = { status: 404, title: 'Not Found' };
  await http()
    .get(path + 'initiator2')
    .query({ userId: other?.ownerId })
    .set('Cookie', initiator.cookie)
    .expect(404, missing);
  await http()
    .get(path + 'missing')
    .set('Cookie', initiator.cookie)
    .expect(404, missing);
  await http()
    .get(path + 'initiator1')
    .set('Cookie', operator.cookie)
    .expect(200, own);
});

it('omits the test modules from the production application', async () => {
  const configured = await createApi(env());
  try {
    await configured.app.init();
    await request(configured.app.getHttpServer())
      .get('/api/test-access/default')
      .set('Cookie', initiator.cookie)
      .expect(404);
  } finally {
    await configured.app.close();
  }
});

it('keeps diagnostics available and rejects HTTP login without opting in', async () => {
  const { app: strict } = await createApi({
    ...env(),
    WEB_PORT: '15173',
    AUTH_ORIGIN: '',
    AUTH_ALLOW_INSECURE_LOCAL_HTTP: undefined,
  });
  try {
    await strict.init();
    const client = request(strict.getHttpServer());
    await client.get('/api/health/ready').expect(200);
    const denied = await client
      .post('/api/auth/login')
      .set('Origin', origin)
      .set('X-Forwarded-Proto', 'https')
      .send({ login: 'initiator1', password: 'demo-password' })
      .expect('Cache-Control', 'no-store')
      .expect(403, { status: 403, title: 'Forbidden' });
    expect(denied.get('Set-Cookie')).toBeUndefined();
  } finally {
    await strict.close();
  }
});
