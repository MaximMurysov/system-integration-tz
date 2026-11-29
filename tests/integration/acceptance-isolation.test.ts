import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

it('uses a separate compose project and volume for the acceptance overlay', () => {
  const run = (files: string[], projectName: string) => {
    const output = execFileSync(
      'docker',
      [
        'compose',
        ...files.flatMap((file) => ['-f', file]),
        '--project-name',
        projectName,
        'config',
        '--format',
        'json',
      ],
      {
        encoding: 'utf8',
        timeout: 15000,
        env: {
          ...process.env,
          MAIN_DB_PASSWORD: 'test-main-password',
          EMULATOR_DB_PASSWORD: 'test-external-password',
          COMPOSE_PROJECT_NAME: 'system-integration',
        },
      },
    );
    return JSON.parse(output) as {
      name: string;
      volumes: Record<string, { name: string }>;
    };
  };
  const ordinary = run(['compose.yaml'], 'system-integration');
  const acceptance = run(
    ['compose.yaml', 'compose.f03-acceptance.yaml'],
    'system-integration-f03-acceptance',
  );
  expect(acceptance.name).toBe('system-integration-f03-acceptance');
  expect(acceptance.volumes['main-data']?.name).not.toBe(
    ordinary.volumes['main-data']?.name,
  );
  expect(
    readFileSync('tests/fixtures/acceptance-control.mjs', 'utf8'),
  ).toContain(`'${acceptance.name}'`);
});
