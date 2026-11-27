import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { run, runComposeProject } from './process.mjs';

const project = `system-integration-smoke-${randomBytes(6).toString('hex')}`;
const compose = ['compose', '-f', 'compose.yaml', '--project-name', project];
const env = {
  ...process.env,
  WEB_PORT: '0',
  API_PORT: '0',
  WORKER_PORT: '0',
  EMULATOR_PORT: '0',
  MAIN_DB_PASSWORD: randomBytes(24).toString('hex'),
  EMULATOR_DB_PASSWORD: randomBytes(24).toString('hex'),
};

async function check(service, port, path, body, signal) {
  const binding = execFileSync(
    'docker',
    [...compose, 'port', service, String(port)],
    { env, encoding: 'utf8', timeout: 10_000 },
  );
  const address = binding.trim();
  assert.match(address, /^127\.0\.0\.1:\d+$/);
  const result = await fetch(`http://${address}${path}`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
  });
  assert.equal(result.status, 200, service + path);
  assert.deepEqual(await result.json(), body);
  console.log(`${service} ${path} -> ${result.status}`);
}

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
  },
  () =>
    run('docker', [...compose, 'down', '--volumes', '--rmi', 'local'], {
      env,
      detached: true,
    }),
);
