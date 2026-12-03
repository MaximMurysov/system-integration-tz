import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  databaseUrl,
  environmentForDatabase,
  loadLocalEnv,
  owners,
  withoutDatabaseEnvironment,
} from './database-env.mjs';
import { run, runComposeProject, runNode } from './process.mjs';

const suite = process.argv[2];
if (!['integration', 'e2e', 'e2e-fullstack', 'all'].includes(suite))
  throw new Error('Unknown test suite');

loadLocalEnv();
const project = `system-integration-test-${randomBytes(6).toString('hex')}`;
const compose = [
  'compose',
  '-f',
  'compose.test.yaml',
  '--project-name',
  project,
];
const env = {
  ...process.env,
  NODE_ENV: 'test',
  SI_DATABASE_MODE: 'test',
  SI_TEST_COMPOSE_PROJECT: project,
  AUTH_SEED_DEMO: 'true',
  MAIN_TEST_DB_PASSWORD: randomBytes(24).toString('hex'),
  EMULATOR_TEST_DB_PASSWORD: randomBytes(24).toString('hex'),
};

for (const key of ['MAIN_TEST_DB_PORT', 'EMULATOR_TEST_DB_PORT']) {
  const port = env[key];
  if (port && (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535)) {
    throw new Error(`Invalid ${key}`);
  }
}

async function runPlaywright(signal) {
  const lifecycle = new AbortController();
  const childSignal = AbortSignal.any([lifecycle.signal, signal]);
  const inboxSecret = randomBytes(24).toString('hex');
  const reconciliationSecret = randomBytes(24).toString('hex');
  const controlSecret = randomBytes(24).toString('hex');
  const emulatorPort = env.SI_E2E_EMULATOR_PORT ?? '13081';
  const apiEnv = {
    ...environmentForDatabase('main', env),
    HOST: '127.0.0.1',
    PORT: env.SI_E2E_API_PORT ?? '13080',
    AUTH_ORIGIN: '',
    WEB_PORT: env.SI_E2E_WEB_PORT ?? '15180',
    AUTH_ALLOW_INSECURE_LOCAL_HTTP: 'true',
    INBOX_ENABLED: 'true',
    INBOX_WEBHOOK_SECRET: inboxSecret,
    RECONCILIATION_ENABLED: 'true',
    RECONCILIATION_URL: `http://127.0.0.1:${emulatorPort}/api/operations`,
    RECONCILIATION_SECRET: reconciliationSecret,
    EMULATOR_CONTROL_ENABLED: 'true',
    EMULATOR_CONTROL_URL: `http://127.0.0.1:${emulatorPort}/api/control`,
    EMULATOR_CONTROL_SECRET: controlSecret,
  };
  const emulatorEnv = {
    ...environmentForDatabase('emulator', env),
    HOST: '127.0.0.1',
    PORT: emulatorPort,
    EMULATOR_RECONCILIATION_SECRET: reconciliationSecret,
    EMULATOR_CONTROL_SECRET: controlSecret,
  };
  const retryOperationId = execFileSync(
    process.execPath,
    ['scripts/e2e-incident-fixture.mjs'],
    {
      env: environmentForDatabase('main', env),
      encoding: 'utf8',
      timeout: 15_000,
    },
  ).trim();
  const emulator = runNode(['apps/emulator/dist/main.js'], {
    env: emulatorEnv,
    signal: childSignal,
  });
  const api = runNode(['apps/api/dist/main.js'], {
    env: apiEnv,
    signal: childSignal,
  });
  const tests = runNode(['node_modules/@playwright/test/cli.js', 'test'], {
    env: {
      ...withoutDatabaseEnvironment(env),
      SI_E2E_INBOX_SECRET: inboxSecret,
      SI_E2E_RECONCILIATION_SECRET: reconciliationSecret,
      SI_E2E_EMULATOR_PORT: emulatorPort,
      SI_E2E_RETRY_OPERATION_ID: retryOperationId,
    },
    signal: childSignal,
  });
  try {
    await Promise.race([
      tests,
      api.then(() => {
        throw new Error('Playwright API exited before the tests completed');
      }),
      emulator.then(() => {
        throw new Error(
          'Playwright Emulator exited before the tests completed',
        );
      }),
    ]);
  } finally {
    lifecycle.abort();
    await Promise.allSettled([api, emulator, tests]);
  }
}

async function runPlaywrightFullStack(signal) {
  const lifecycle = new AbortController();
  const childSignal = AbortSignal.any([lifecycle.signal, signal]);
  const inboxSecret = randomBytes(24).toString('hex');
  const reconciliationSecret = randomBytes(24).toString('hex');
  const controlSecret = randomBytes(24).toString('hex');
  const apiPort = env.SI_E2E_API_PORT ?? '13080';
  const emulatorPort = env.SI_E2E_EMULATOR_PORT ?? '13081';
  const workerPort = env.SI_E2E_WORKER_PORT ?? '13082';
  const apiEnv = {
    ...environmentForDatabase('main', env),
    HOST: '127.0.0.1',
    PORT: apiPort,
    AUTH_ORIGIN: '',
    WEB_PORT: env.SI_E2E_WEB_PORT ?? '15180',
    AUTH_ALLOW_INSECURE_LOCAL_HTTP: 'true',
    INBOX_ENABLED: 'true',
    INBOX_WEBHOOK_SECRET: inboxSecret,
    RECONCILIATION_ENABLED: 'true',
    RECONCILIATION_URL: `http://127.0.0.1:${emulatorPort}/api/operations`,
    RECONCILIATION_SECRET: reconciliationSecret,
    EMULATOR_CONTROL_ENABLED: 'true',
    EMULATOR_CONTROL_URL: `http://127.0.0.1:${emulatorPort}/api/control`,
    EMULATOR_CONTROL_SECRET: controlSecret,
  };
  const emulatorEnv = {
    ...environmentForDatabase('emulator', env),
    HOST: '127.0.0.1',
    PORT: emulatorPort,
    EMULATOR_EVENT_URL: `http://127.0.0.1:${apiPort}/api/inbox/events`,
    EMULATOR_EVENT_SECRET: inboxSecret,
    EMULATOR_RECONCILIATION_SECRET: reconciliationSecret,
    EMULATOR_CONTROL_SECRET: controlSecret,
  };
  const workerEnv = {
    ...environmentForDatabase('main', env),
    HOST: '127.0.0.1',
    PORT: workerPort,
    WORKER_DELIVERY_ENABLED: 'true',
    WORKER_DELIVERY_URL: `http://127.0.0.1:${emulatorPort}/api/operations`,
  };
  const emulator = runNode(['apps/emulator/dist/main.js'], {
    env: emulatorEnv,
    signal: childSignal,
  });
  const api = runNode(['apps/api/dist/main.js'], {
    env: apiEnv,
    signal: childSignal,
  });
  const worker = runNode(['apps/worker/dist/main.js'], {
    env: workerEnv,
    signal: childSignal,
  });
  const tests = runNode(['node_modules/@playwright/test/cli.js', 'test'], {
    env: {
      ...withoutDatabaseEnvironment(env),
      SI_E2E_SUITE: 'fullstack',
      SI_E2E_EMULATOR_PORT: emulatorPort,
    },
    signal: childSignal,
  });
  try {
    await Promise.race([
      tests,
      api.then(() => {
        throw new Error('Full-stack API exited before the tests completed');
      }),
      emulator.then(() => {
        throw new Error(
          'Full-stack Emulator exited before the tests completed',
        );
      }),
      worker.then(() => {
        throw new Error('Full-stack Worker exited before the tests completed');
      }),
    ]);
  } finally {
    lifecycle.abort();
    await Promise.allSettled([worker, api, emulator, tests]);
  }
}

await runComposeProject(
  async (signal) => {
    await run(
      'docker',
      [...compose, 'up', '-d', '--wait', '--wait-timeout', '60'],
      { env, signal },
    );
    for (const owner of owners) {
      const service = `${owner}-test-db`;
      const output = execFileSync(
        'docker',
        [...compose, 'port', service, '5432'],
        { env, encoding: 'utf8', timeout: 10_000 },
      );
      const port = /^127\.0\.0\.1:(\d+)\s*$/.exec(output)?.[1];
      if (!port) throw new Error(`No local test port found for ${service}`);

      const key = owner.toUpperCase();
      env[`SI_${key}_TEST_DB_PORT`] = port;
      env[`${key}_DATABASE_URL`] = databaseUrl(
        owner,
        env[`${key}_TEST_DB_PASSWORD`],
        '127.0.0.1',
        port,
        true,
      );
    }

    await runNode(['scripts/db-task.mjs', 'prepare'], { env, signal });
    if (suite === 'integration' || suite === 'all') {
      await runNode(
        [
          '--experimental-vm-modules',
          'node_modules/jest/bin/jest.js',
          '--selectProjects',
          'integration',
          '--runInBand',
          '--testTimeout',
          '60000',
          ...process.argv.slice(3),
        ],
        { env, signal },
      );
    }
    if (suite === 'e2e' || suite === 'e2e-fullstack' || suite === 'all') {
      await runPlaywrightFullStack(signal);
    }
    if (suite === 'e2e' || suite === 'all') {
      await runPlaywright(signal);
    }
  },
  () =>
    run('docker', [...compose, 'down', '--volumes'], { env, detached: true }),
);
