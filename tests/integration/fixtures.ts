import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { readServiceConfig } from '../../packages/service-runtime/dist';

export type Owner = 'main' | 'emulator';

export function testServiceEnv(owner: Owner): NodeJS.ProcessEnv {
  const key = owner.toUpperCase();
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    SI_DATABASE_MODE: process.env.SI_DATABASE_MODE,
    SI_TEST_DB_PORT: process.env[`SI_${key}_TEST_DB_PORT`],
    [`${key}_DATABASE_URL`]: process.env[`${key}_DATABASE_URL`],
  };
  if (env.SI_DATABASE_MODE !== 'test')
    throw new Error('Expected the test environment launcher');
  readServiceConfig(env, owner, 3000);
  return env;
}

export function testDatabaseUrl(owner: Owner): string {
  return readServiceConfig(testServiceEnv(owner), owner, 3000).databaseUrl;
}

export const testAuthOrigin = 'http://127.0.0.1:15173';

export function testAuthEnv(): NodeJS.ProcessEnv {
  return {
    ...testServiceEnv('main'),
    AUTH_ORIGIN: testAuthOrigin,
    AUTH_ALLOW_INSECURE_LOCAL_HTTP: 'true',
  };
}

export function testCompose(command: 'stop' | 'up', owner: Owner): void {
  testServiceEnv(owner);
  const project = process.env.SI_TEST_COMPOSE_PROJECT ?? '';
  if (!/^system-integration-test-[a-f0-9]{12}$/.test(project)) {
    throw new Error('Expected an isolated Compose test project');
  }

  const args =
    command === 'up'
      ? ['up', '-d', '--wait', '--wait-timeout', '30']
      : ['stop', '--timeout', '2'];

  execFileSync(
    'docker',
    [
      'compose',
      '-f',
      resolve('compose.test.yaml'),
      '-p',
      project,
      ...args,
      `${owner}-test-db`,
    ],
    { stdio: 'pipe', timeout: 40_000 },
  );
}

export function prepareDatabases(action: 'migrate' | 'seed'): void {
  for (const owner of ['main', 'emulator'] as const) testServiceEnv(owner);
  execFileSync(process.execPath, ['scripts/db-task.mjs', action], {
    stdio: 'pipe',
    timeout: 20_000,
  });
}
