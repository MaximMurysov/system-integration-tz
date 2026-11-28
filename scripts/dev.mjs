import {
  environmentForDatabase,
  loadLocalEnv,
  withoutDatabaseEnvironment,
} from './database-env.mjs';
import { runNode, start } from './process.mjs';

loadLocalEnv();
const buildEnv = withoutDatabaseEnvironment();
const service = (app, owner, port, config = {}) => ({
  env: { ...environmentForDatabase(owner), PORT: port, ...config },
  args: ['--watch', `apps/${app}/dist/main.js`],
});
const apiPort = process.env.API_PORT ?? '3000';
const webPort = process.env.WEB_PORT ?? '15173';
const targets = [
  service('api', 'main', apiPort, { WEB_PORT: webPort }),
  service('worker', 'main', process.env.WORKER_PORT ?? '3002'),
  service('emulator', 'emulator', process.env.EMULATOR_PORT ?? '3001'),
  {
    args: ['node_modules/vite/bin/vite.js', '--port', webPort],
    cwd: 'apps/web',
    env: { ...buildEnv, WEB_API_TARGET: `http://127.0.0.1:${apiPort}` },
  },
  {
    args: [
      'node_modules/typescript/bin/tsc',
      '-b',
      '--watch',
      '--preserveWatchOutput',
    ],
    env: buildEnv,
  },
];
await runNode(['node_modules/typescript/bin/tsc', '-b'], { env: buildEnv });

const children = targets.map(({ args, ...options }) =>
  start(process.execPath, args, options),
);
let stopping = false;
function stop(code) {
  if (stopping) return;
  stopping = true;
  process.exitCode = code;
  for (const child of children) child.kill();
}

process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
for (const child of children) {
  child.on('error', () => stop(1));
  child.on('exit', (code) => stop(code || 1));
}
