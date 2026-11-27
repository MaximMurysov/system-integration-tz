import { spawnSync } from 'node:child_process';

function launch(script: string) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 10_000,
  });
}

it('gives a service only the connection for its own database', () => {
  const result = launch(`
    import { environmentForDatabase, withoutDatabaseEnvironment } from './scripts/database-env.mjs';
    import { runNode } from './scripts/process.mjs';
    const source = {
      MAIN_DATABASE_URL: 'postgresql://dev:example@127.0.0.1:5432/si_main',
      MAIN_DB_PASSWORD: 'example',
      EMULATOR_DATABASE_URL: 'postgresql://dev:example@127.0.0.1:5433/si_emulator',
      emulator_db_password: 'example',
      PGUSER: 'example',
      KEEP: 'yes',
    };
    const names = 'console.log(JSON.stringify(Object.keys(process.env).filter(name => /^(?:MAIN_|EMULATOR_|PGUSER|KEEP)/i.test(name)).sort()))';
    await runNode(['-e', names], { env: environmentForDatabase('main', source) });
    await runNode(['-e', names], { env: withoutDatabaseEnvironment(source) });
  `);
  expect(result.status).toBe(0);
  expect(result.stdout.trim().split(/\r?\n/)).toEqual([
    '["KEEP","MAIN_DATABASE_URL"]',
    '["KEEP"]',
  ]);
});

it('terminates active work and runs cleanup when interrupted', () => {
  const result = launch(`
    import { runComposeProject, runNode } from './scripts/process.mjs';
    await runComposeProject(
      async (signal) => {
        setTimeout(() => process.emit('SIGINT'), 100);
        await runNode(['-e', 'setInterval(() => {}, 1000)'], { signal });
        console.log('work finished');
      },
      async () => console.log('cleanup completed'),
    );
  `);
  expect(result.status).toBe(130);
  expect(result.stdout.trim()).toBe('cleanup completed');
});

it('waits for POSIX group escalation after the leader closes', () => {
  const result = launch(`
    import cp from 'node:child_process';
    import { EventEmitter } from 'node:events';
    import { syncBuiltinESMExports } from 'node:module';
    Object.defineProperty(process, 'platform', { value: 'linux' });
    const child = Object.assign(new EventEmitter(), { pid: 42, exitCode: null, signalCode: null });
    const signals = [];
    cp.spawn = () => child;
    syncBuiltinESMExports();
    process.kill = (_pid, signal) => {
      if (signal !== 0) signals.push(signal);
      if (signal === 'SIGTERM') queueMicrotask(() => child.emit('close', null, signal));
      return true;
    };
    const { runComposeProject, runNode } = await import('./scripts/process.mjs');
    await runComposeProject(
      async (signal) => {
        queueMicrotask(() => process.emit('SIGTERM'));
        await runNode(['anything'], { signal });
      },
      async () => { console.log(JSON.stringify(signals)); },
    );
  `);
  expect(result.status).toBe(143);
  expect(JSON.parse(result.stdout)).toEqual(['SIGTERM', 'SIGKILL']);
});

it('launches Vite build without externally supplied database credentials', () => {
  const result = launch(`
    import { runNode } from './scripts/process.mjs';
    const probe = "if (process.argv[1]?.endsWith('vite.js')) { console.log(JSON.stringify(Object.keys(process.env).filter(key => /DATABASE_URL$/i.test(key)))); process.exit(0); }";
    await runNode(['../../scripts/web-task.mjs', 'build'], {
      cwd: 'apps/web',
      env: {
        ...process.env,
        MAIN_DATABASE_URL: 'fixture',
        EMULATOR_DATABASE_URL: 'fixture',
        NODE_OPTIONS: '--import=data:text/javascript,' + encodeURIComponent(probe),
      },
    });
  `);
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual([]);
});
