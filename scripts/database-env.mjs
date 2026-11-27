import { existsSync } from 'node:fs';

export const owners = ['main', 'emulator'];

const databaseKey =
  /^(?:(?:MAIN|EMULATOR)_(?:DATABASE_URL$|(?:TEST_)?DB_)|SI_(?:(?:MAIN|EMULATOR)_)?TEST_DB_|DATABASE_URL$|PG(?:HOST(?:ADDR)?|PORT|DATABASE|USER|PASSWORD|PASSFILE|SERVICE(?:FILE)?|OPTIONS|SSLMODE|SSLROOTCERT)$)/i;

export function withoutDatabaseEnvironment(env = process.env) {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !databaseKey.test(name)),
  );
}

export function loadLocalEnv() {
  if (existsSync('.env')) process.loadEnvFile('.env');
}

export function databaseIdentity(owner, test) {
  if (!owners.includes(owner)) throw new Error('Unknown database owner');
  return `si_${owner}${test ? '_test' : ''}`;
}

export function databaseUrl(owner, password, host, port, test = false) {
  const name = databaseIdentity(owner, test);
  if (!password) throw new Error(`Missing password for ${name}`);
  const url = new URL(`postgresql://${host}:${port}/${name}`);
  url.username = name;
  url.password = password;
  return url.href;
}

export function environmentForDatabase(owner, env = process.env) {
  const upper = owner.toUpperCase();
  const key = `${upper}_DATABASE_URL`;
  const isTest = env.SI_DATABASE_MODE === 'test';
  if (env.NODE_ENV === 'test' && !isTest)
    throw new Error('Test database mode is required');

  const raw =
    env[key] ??
    (isTest
      ? undefined
      : databaseUrl(
          owner,
          env[`${upper}_DB_PASSWORD`],
          '127.0.0.1',
          env[`${upper}_DB_HOST_PORT`] ?? (owner === 'main' ? '5432' : '5433'),
        ));
  if (!raw) throw new Error(`Missing ${key}`);

  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid ${key}`);
  }
  const name = databaseIdentity(owner, isTest);
  if (
    !['postgresql:', 'postgres:'].includes(url.protocol) ||
    url.pathname !== `/${name}` ||
    !url.username ||
    !url.password
  ) {
    throw new Error(`Unexpected database identity for ${key}`);
  }

  const testPort = env[`SI_${upper}_TEST_DB_PORT`] ?? env.SI_TEST_DB_PORT;
  if (
    isTest &&
    (!testPort ||
      url.hostname !== '127.0.0.1' ||
      url.port !== testPort ||
      url.username !== name ||
      url.search ||
      url.hash)
  ) {
    throw new Error(`Unsafe test database configuration for ${key}`);
  }

  const isolated = { ...withoutDatabaseEnvironment(env), [key]: raw };
  if (isTest) isolated.SI_TEST_DB_PORT = testPort;
  return isolated;
}
