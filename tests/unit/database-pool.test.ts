import { resolveDatabasePoolMax as resolveMainPoolMax } from '../../packages/main-db/src/pool-config';
import { resolveDatabasePoolMax as resolveEmulatorPoolMax } from '../../packages/emulator-db/src/pool-config';

describe('database pool max configuration', () => {
  it.each([
    ['main-db', resolveMainPoolMax, 'MAIN_DB_POOL_MAX'],
    ['emulator-db', resolveEmulatorPoolMax, 'EMULATOR_DB_POOL_MAX'],
  ])(
    '%s defaults to 4 when env var is omitted or blank',
    (_label, resolve, envKey) => {
      expect(resolve({})).toBe(4);
      expect(resolve({ [envKey]: '' })).toBe(4);
      expect(resolve({ [envKey]: '   ' })).toBe(4);
    },
  );

  it.each([
    ['main-db', resolveMainPoolMax, 'MAIN_DB_POOL_MAX'],
    ['emulator-db', resolveEmulatorPoolMax, 'EMULATOR_DB_POOL_MAX'],
  ])('%s accepts valid integers in range 1..50', (_label, resolve, envKey) => {
    expect(resolve({ [envKey]: '1' })).toBe(1);
    expect(resolve({ [envKey]: '4' })).toBe(4);
    expect(resolve({ [envKey]: '16' })).toBe(16);
    expect(resolve({ [envKey]: ' 50 ' })).toBe(50);
  });

  it.each(['0', '-1', '51', '100', '4.5', 'abc', '16px', 'NaN', 'Infinity'])(
    'rejects invalid pool max value %s in both db packages',
    (invalidValue) => {
      expect(() =>
        resolveMainPoolMax({ MAIN_DB_POOL_MAX: invalidValue }),
      ).toThrow(/MAIN_DB_POOL_MAX/);
      expect(() =>
        resolveEmulatorPoolMax({ EMULATOR_DB_POOL_MAX: invalidValue }),
      ).toThrow(/EMULATOR_DB_POOL_MAX/);
    },
  );
});
