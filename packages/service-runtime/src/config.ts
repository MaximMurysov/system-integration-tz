import { z } from 'zod';

export type DatabaseOwner = 'main' | 'emulator';

const portSchema = z
  .string()
  .regex(/^\d+$/)
  .transform(Number)
  .pipe(z.number().int().min(1).max(65535));
const modeSchema = z.enum(['local', 'test']);

export function readServiceConfig(
  env: NodeJS.ProcessEnv,
  owner: DatabaseOwner,
  defaultPort: number,
) {
  const port = portSchema.safeParse(env.PORT ?? String(defaultPort));
  if (!port.success) throw new Error('Invalid PORT');
  const host = z
    .enum(['127.0.0.1', '0.0.0.0'])
    .safeParse(env.HOST ?? '127.0.0.1');
  if (!host.success) throw new Error('Invalid HOST');

  const mode = modeSchema.safeParse(env.SI_DATABASE_MODE ?? 'local');
  if (!mode.success || (env.NODE_ENV === 'test' && mode.data !== 'test')) {
    throw new Error('Invalid SI_DATABASE_MODE');
  }

  const variable =
    owner === 'main' ? 'MAIN_DATABASE_URL' : 'EMULATOR_DATABASE_URL';
  const parsed = z
    .url({ protocol: /^postgres(ql)?$/ })
    .safeParse(env[variable]);
  if (!parsed.success) throw new Error(`Invalid ${variable}`);

  const url = new URL(parsed.data);
  const database = `si_${owner}${mode.data === 'test' ? '_test' : ''}`;
  if (url.pathname !== `/${database}` || !url.username || !url.password) {
    throw new Error(`Invalid database identity for ${variable}`);
  }

  if (mode.data === 'test') {
    const testPort = portSchema.safeParse(env.SI_TEST_DB_PORT);
    if (
      !testPort.success ||
      url.hostname !== '127.0.0.1' ||
      url.port !== String(testPort.data) ||
      url.username !== database ||
      url.search ||
      url.hash
    ) {
      throw new Error(`Unsafe test database configuration for ${variable}`);
    }
  }

  return { databaseUrl: parsed.data, port: port.data, host: host.data };
}
