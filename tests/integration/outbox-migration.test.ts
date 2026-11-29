import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

it('migrates existing F02 outbox data without losing it', () => {
  const project = process.env.SI_TEST_COMPOSE_PROJECT ?? '';
  if (!/^system-integration-test-[a-f0-9]{12}$/.test(project))
    throw new Error('Expected isolated test project');
  const migrations = [
    '20261127000000_foundation',
    '20261127010000_auth',
    '20261128000000_tasks',
  ]
    .map((name) =>
      readFileSync(
        resolve('packages/main-db/prisma/migrations', name, 'migration.sql'),
        'utf8',
      ),
    )
    .join('\n');
  const latest = readFileSync(
    resolve(
      'packages/main-db/prisma/migrations/20261128010000_outbox_delivery/migration.sql',
    ),
    'utf8',
  );
  const input = `CREATE SCHEMA f03_migration_test;
SET search_path TO f03_migration_test;
${migrations}
INSERT INTO users (id, login, password_hash, role, updated_at) VALUES ('00000000-0000-4000-8000-000000000001', 'migration-test', 'hash', 'INITIATOR', now());
INSERT INTO tasks (id, operation_id, owner_id, idempotency_key, payload_hash, title, description, updated_at) VALUES ('00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000003', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000004', repeat('a', 64), 'title', 'description', now());
INSERT INTO outbox (id, task_id) VALUES ('00000000-0000-4000-8000-000000000005', '00000000-0000-4000-8000-000000000002');
${latest}
SELECT o.status::text || ':' || o.attempt_count || ':' || t.title FROM outbox o JOIN tasks t ON t.id = o.task_id;
DROP SCHEMA f03_migration_test CASCADE;`;
  const result = execFileSync(
    'docker',
    [
      'compose',
      '-f',
      resolve('compose.test.yaml'),
      '-p',
      project,
      'exec',
      '-T',
      'main-test-db',
      'psql',
      '-X',
      '-v',
      'ON_ERROR_STOP=1',
      '-U',
      'si_main_test',
      '-d',
      'si_main_test',
      '-Atq',
    ],
    { input, encoding: 'utf8', timeout: 30000 },
  );
  expect(result).toContain('PENDING:0:title');
});
