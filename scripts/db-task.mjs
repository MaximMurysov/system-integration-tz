import { resolve } from 'node:path';
import {
  environmentForDatabase,
  loadLocalEnv,
  owners,
} from './database-env.mjs';
import { runNode } from './process.mjs';

const [action, selected] = process.argv.slice(2);
if (
  !['migrate', 'seed', 'prepare'].includes(action) ||
  (selected && !owners.includes(selected))
) {
  throw new Error(
    'Usage: node scripts/db-task.mjs migrate|seed|prepare [main|emulator]',
  );
}

loadLocalEnv();
const tasks = (selected ? [selected] : owners).map((owner) => ({
  cwd: resolve('packages', `${owner}-db`),
  env: environmentForDatabase(owner),
}));

for (const options of tasks) {
  if (action !== 'seed')
    await runNode(
      ['node_modules/prisma/build/index.js', 'migrate', 'deploy'],
      options,
    );
  if (action !== 'migrate') await runNode(['dist/seed.js'], options);
}
