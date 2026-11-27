import { withoutDatabaseEnvironment } from './database-env.mjs';
import { runNode } from './process.mjs';

const vite = 'node_modules/vite/bin/vite.js';
const commands = {
  dev: [vite],
  build: [vite, 'build'],
  typecheck: ['../../node_modules/typescript/bin/tsc', '--noEmit'],
  'test:unit': ['node_modules/vitest/vitest.mjs', 'run'],
  preview: [vite, 'preview'],
};

const [task, ...args] = process.argv.slice(2);
if (!Object.hasOwn(commands, task)) throw new Error('Unknown web task');
await runNode([...commands[task], ...args], {
  env: withoutDatabaseEnvironment(),
});
