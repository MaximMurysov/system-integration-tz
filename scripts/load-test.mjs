import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createTcpServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { run, runComposeProject } from './process.mjs';

const K6_IMAGE = 'grafana/k6:0.56.0';
const SEEDED_TASKS = 5000;

async function reservePort() {
  const srv = createTcpServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  await new Promise((resolve, reject) =>
    srv.close((err) => (err ? reject(err) : resolve())),
  );
  if (!port) throw new Error('Failed to reserve local port');
  return String(port);
}

function detectLocalK6() {
  const bin = process.env.SI_K6_BIN || 'k6';
  try {
    execFileSync(bin, ['version'], { stdio: 'ignore', timeout: 5_000 });
    return bin;
  } catch {
    return null;
  }
}

const project = `system-integration-load-${randomBytes(5).toString('hex')}`;
const composeArgs = [
  'compose',
  '-f',
  'compose.yaml',
  '-f',
  'compose.load.yaml',
  '--project-name',
  project,
];

const [apiPort, emulatorPort, workerPort, webPort] = await Promise.all([
  reservePort(),
  reservePort(),
  reservePort(),
  reservePort(),
]);

const mainDbPassword = randomBytes(20).toString('hex');
const emulatorDbPassword = randomBytes(20).toString('hex');
const loadUserPassword = randomBytes(16).toString('hex');
const inboxSecret = randomBytes(24).toString('hex');
const reconciliationSecret = randomBytes(24).toString('hex');
const controlSecret = randomBytes(24).toString('hex');
const mainDbPoolMax = process.env.MAIN_DB_POOL_MAX ?? '4';
const emulatorDbPoolMax = process.env.EMULATOR_DB_POOL_MAX ?? '4';
const steadyDuration = process.env.LOAD_STEADY_DURATION ?? '90s';
const rampDuration = process.env.LOAD_RAMP_DURATION ?? '15s';

const env = {
  ...process.env,
  AUTH_ORIGIN: '',
  MAIN_DB_PASSWORD: mainDbPassword,
  EMULATOR_DB_PASSWORD: emulatorDbPassword,
  LOAD_USER_PASSWORD: loadUserPassword,
  AUTH_SEED_DEMO: 'true',
  API_PORT: apiPort,
  EMULATOR_PORT: emulatorPort,
  WORKER_PORT: workerPort,
  WEB_PORT: webPort,
  MAIN_DB_POOL_MAX: mainDbPoolMax,
  EMULATOR_DB_POOL_MAX: emulatorDbPoolMax,
  INBOX_WEBHOOK_SECRET: inboxSecret,
  RECONCILIATION_SECRET: reconciliationSecret,
  EMULATOR_CONTROL_SECRET: controlSecret,
};

const resultsDir = mkdtempSync(path.join(os.tmpdir(), 'si-load-'));
const summaryFile = path.join(resultsDir, 'summary.json');
const localK6 =
  process.env.SI_LOAD_FORCE_DOCKER === 'true' ? null : detectLocalK6();

try {
  await runComposeProject(
    async (signal) => {
      console.log(
        JSON.stringify({
          event: 'load_stack_starting',
          project,
          runner: localK6 ? `local:${localK6}` : `docker:${K6_IMAGE}`,
          mainDbPoolMax,
          emulatorDbPoolMax,
          steadyDuration,
          rampDuration,
        }),
      );
      await run(
        'docker',
        [
          ...composeArgs,
          'up',
          '-d',
          '--build',
          '--wait',
          '--wait-timeout',
          '180',
        ],
        { env, signal },
      );

      await run(
        'docker',
        [
          ...composeArgs,
          'run',
          '--rm',
          '--no-deps',
          'load-tools',
          'node',
          'scripts/load-seed.mjs',
        ],
        { env, signal },
      );

      const scriptsDir = path.resolve('tests/load');
      const originHeader = `http://127.0.0.1:${webPort}`;
      if (localK6) {
        await run(localK6, ['run', path.join(scriptsDir, 'k6-load.js')], {
          env: {
            ...env,
            BASE_URL: originHeader,
            ORIGIN_HEADER: originHeader,
            LOAD_USER_PASSWORD: loadUserPassword,
            LOAD_STEADY_DURATION: steadyDuration,
            LOAD_RAMP_DURATION: rampDuration,
            SUMMARY_PATH: summaryFile,
          },
          signal,
        });
      } else {
        await run(
          'docker',
          [
            'run',
            '--rm',
            '--network',
            `${project}_edge`,
            '-v',
            `${scriptsDir}:/scripts:ro`,
            '-v',
            `${resultsDir}:/results`,
            '-e',
            'BASE_URL=http://web:8080',
            '-e',
            `ORIGIN_HEADER=${originHeader}`,
            '-e',
            `LOAD_USER_PASSWORD=${loadUserPassword}`,
            '-e',
            `LOAD_STEADY_DURATION=${steadyDuration}`,
            '-e',
            `LOAD_RAMP_DURATION=${rampDuration}`,
            '-e',
            'SUMMARY_PATH=/results/summary.json',
            K6_IMAGE,
            'run',
            '/scripts/k6-load.js',
          ],
          { env, signal },
        );
      }

      const summary = JSON.parse(readFileSync(summaryFile, 'utf8'));
      await delay(3000);

      const verifyOut = execFileSync(
        'docker',
        [
          ...composeArgs,
          'run',
          '--rm',
          '--no-deps',
          '-e',
          `LOAD_SEEDED_TASKS=${SEEDED_TASKS}`,
          '-e',
          `LOAD_UNIQUE_CREATED=${summary.si_unique_tasks_created}`,
          '-e',
          `LOAD_IDEMPOTENT_REPLAYS=${summary.si_idempotent_replays}`,
          'load-tools',
          'node',
          'scripts/load-verify.mjs',
        ],
        { env, encoding: 'utf8', timeout: 30_000 },
      ).trim();

      const lastLine = verifyOut.split(/\r?\n/).filter(Boolean).pop() ?? '{}';
      const invariants = JSON.parse(lastLine);

      console.log(
        JSON.stringify(
          {
            event: 'load_test_report',
            config: {
              mainDbPoolMax: Number(mainDbPoolMax),
              emulatorDbPoolMax: Number(emulatorDbPoolMax),
              steadyDuration,
              rampDuration,
              k6Runner: localK6 ? `local:${localK6}` : K6_IMAGE,
            },
            host: {
              platform: os.platform(),
              release: os.release(),
              arch: os.arch(),
              cpus: os.cpus().length,
              cpuModel: os.cpus()[0]?.model ?? 'unknown',
              totalMemGb: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
              nodeVersion: process.version,
            },
            summary,
            invariants,
          },
          null,
          2,
        ),
      );

      if (
        summary.si_status_2xx === 0 ||
        summary.si_unexpected_errors > 0 ||
        summary.si_status_4xx > 0 ||
        summary.si_status_5xx > 0
      ) {
        throw new Error(
          `Load test failed HTTP error checks: 2xx=${summary.si_status_2xx}, 4xx=${summary.si_status_4xx}, 5xx=${summary.si_status_5xx}, unexpected=${summary.si_unexpected_errors}`,
        );
      }
    },
    () =>
      run(
        'docker',
        [
          ...composeArgs,
          '--profile',
          'tools',
          'down',
          '--volumes',
          '--rmi',
          'local',
        ],
        { env, detached: true },
      ),
  );
} finally {
  rmSync(resultsDir, { recursive: true, force: true });
}
