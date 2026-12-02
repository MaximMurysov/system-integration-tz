import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { run, runComposeProject } from './process.mjs';

const project = `system-integration-smoke-${randomBytes(6).toString('hex')}`;
const compose = ['compose', '-f', 'compose.yaml', '--project-name', project];
const env = {
  ...process.env,
  API_PORT: '0',
  WORKER_PORT: '0',
  EMULATOR_PORT: '0',
  MAIN_DB_PASSWORD: randomBytes(24).toString('hex'),
  EMULATOR_DB_PASSWORD: randomBytes(24).toString('hex'),
  AUTH_ALLOW_INSECURE_LOCAL_HTTP: 'true',
  AUTH_SEED_DEMO: 'true',
};

async function configureWebOrigin() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  assert.notEqual(port, 15173, 'Expected a non-default smoke test port');
  env.WEB_PORT = String(port);
  env.AUTH_ORIGIN = '';
}

function serviceUrl(service, port) {
  const binding = execFileSync(
    'docker',
    [...compose, 'port', service, String(port)],
    { env, encoding: 'utf8', timeout: 10_000 },
  );
  const address = binding.trim();
  assert.match(address, /^127\.0\.0\.1:\d+$/);
  return new URL(`http://${address}`).origin;
}

async function check(service, port, path, body, signal) {
  const result = await fetch(serviceUrl(service, port) + path, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
  });
  assert.equal(result.status, 200, service + path);
  assert.deepEqual(await result.json(), body);
  console.log(`${service} ${path} -> ${result.status}`);
}

async function checkAuthProxy(signal) {
  const origin = serviceUrl('web', 8080);
  assert.equal(origin, new URL(`http://127.0.0.1:${env.WEB_PORT}`).origin);
  const base = origin + '/api/auth';
  const call = (path, options) =>
    fetch(base + path, {
      ...options,
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    });
  const credentials = JSON.stringify({
    login: 'initiator1',
    password: 'demo-password',
  });
  const postLogin = (body, candidateOrigin = origin) =>
    call('/login', {
      method: 'POST',
      headers: { Origin: candidateOrigin, 'Content-Type': 'application/json' },
      body,
    });
  const wrongOrigin = new URL(origin);
  wrongOrigin.port = '15173';
  const rejected = await postLogin(credentials, wrongOrigin.origin);
  assert.equal(rejected.status, 403, 'Origin from a different port');
  assert.equal(rejected.headers.get('Cache-Control'), 'no-store');
  assert.equal(rejected.headers.get('Set-Cookie'), null);
  assert.deepEqual(await rejected.json(), { status: 403, title: 'Forbidden' });

  const boundary = credentials.padEnd(8 * 1024);
  for (const size of [8 * 1024 + 1, 1024 * 1024 + 1]) {
    const oversized = await postLogin(boundary.padEnd(size));
    assert.equal(oversized.status, 413, `Login body of ${size} bytes`);
    assert.equal(oversized.headers.get('Cache-Control'), 'no-store');
    assert.equal(oversized.headers.get('Set-Cookie'), null);
    assert.match(
      oversized.headers.get('Content-Type') ?? '',
      /^application\/json\b/,
    );
    assert.deepEqual(await oversized.json(), {
      status: 413,
      title: 'Payload Too Large',
    });
  }

  const login = await postLogin(boundary);
  assert.equal(login.status, 200);
  const session = await login.json();
  assert.equal(session.user.login, 'initiator1');
  assert.equal(session.user.role, 'INITIATOR');
  assert.equal(typeof session.csrfToken, 'string');
  const cookie = login.headers.get('Set-Cookie')?.split(';')[0];
  assert.ok(cookie, 'Login must set a session cookie');

  const me = await call('/me', { headers: { Cookie: cookie } });
  assert.equal(me.status, 200);
  assert.equal((await me.json()).user.login, session.user.login);
  const logout = await call('/logout', {
    method: 'POST',
    headers: {
      Cookie: cookie,
      Origin: origin,
      'X-CSRF-Token': session.csrfToken,
    },
  });
  assert.equal(logout.status, 204);
  assert.equal(
    (await call('/me', { headers: { Cookie: cookie } })).status,
    401,
  );
  for (const path of ['/api/inbox/events', '/api/INBOX/events']) {
    const blocked = await fetch(origin + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    });
    assert.equal(blocked.status, 404, `Nginx must block ${path}`);
    assert.equal(blocked.headers.get('Cache-Control'), 'no-store');
    assert.deepEqual(await blocked.json(), { status: 404, title: 'Not Found' });
  }
  console.log(
    `web auth proxy at ${origin} -> login at 8192 bytes, different-port 403, oversized JSON 413, me, logout, revoked session, inbox proxy 404`,
  );
}

await configureWebOrigin();
await runComposeProject(
  async (signal) => {
    await run(
      'docker',
      [...compose, 'up', '--build', '-d', '--wait', '--wait-timeout', '90'],
      { env, signal },
    );
    await run('docker', [...compose, 'ps', '--all'], { env, signal });

    const ready = { status: 'ready', database: 'up' };
    const live = { status: 'ok' };
    for (const [service, port, prefix] of [
      ['api', 3000, '/api'],
      ['worker', 3002, ''],
      ['emulator', 3001, ''],
      ['web', 8080, '/api'],
    ]) {
      await check(service, port, prefix + '/health/live', live, signal);
      await check(service, port, prefix + '/health/ready', ready, signal);
    }
    await checkAuthProxy(signal);
  },
  () =>
    run('docker', [...compose, 'down', '--volumes', '--rmi', 'local'], {
      env,
      detached: true,
    }),
);
