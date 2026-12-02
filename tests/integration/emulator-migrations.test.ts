import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { testServiceEnv } from './fixtures';

it('applies emulator migrations without drift from the Prisma schema', () => {
  const env = { ...process.env, ...testServiceEnv('emulator') };
  expect(() =>
    execFileSync(
      process.execPath,
      [
        'node_modules/prisma/build/index.js',
        'migrate',
        'diff',
        '--from-config-datasource',
        '--to-schema',
        'prisma/schema.prisma',
        '--exit-code',
      ],
      {
        cwd: resolve('packages/emulator-db'),
        env,
        stdio: 'pipe',
        timeout: 30000,
      },
    ),
  ).not.toThrow();
});
