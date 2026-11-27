import { readServiceConfig } from '../../packages/service-runtime/src/config';

describe('test database configuration', () => {
  const env = {
    NODE_ENV: 'test',
    SI_DATABASE_MODE: 'test',
    SI_TEST_DB_PORT: '55432',
    MAIN_DATABASE_URL:
      'postgresql://si_main_test:fixture@127.0.0.1:55432/si_main_test',
  };

  it('accepts only the expected local test connection', () => {
    expect(readServiceConfig(env, 'main', 3000)).toEqual({
      databaseUrl: env.MAIN_DATABASE_URL,
      port: 3000,
      host: '127.0.0.1',
    });
  });

  it.each([
    'postgresql://si_main:fixture@127.0.0.1:55432/si_main',
    'postgresql://si_emulator_test:fixture@127.0.0.1:55432/si_emulator_test',
    'postgresql://si_main_test:fixture@db.example.test:55432/si_main_test',
    'postgresql://si_main_test:fixture@127.0.0.1:5432/si_main_test',
    'postgresql://si_main_test:fixture@127.0.0.1:55432/si_main_test?host=other',
  ])('rejects an unexpected target', (url) => {
    expect(() =>
      readServiceConfig({ ...env, MAIN_DATABASE_URL: url }, 'main', 3000),
    ).toThrow();
  });

  it('requires explicit test mode', () => {
    expect(() =>
      readServiceConfig({ ...env, SI_DATABASE_MODE: 'local' }, 'main', 3000),
    ).toThrow();
  });
});
