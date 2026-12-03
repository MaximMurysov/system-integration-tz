const DEFAULT_POOL_MAX = 4;
const MIN_POOL_MAX = 1;
const MAX_POOL_MAX = 50;
const ENV_KEY = 'EMULATOR_DB_POOL_MAX';

export function resolveDatabasePoolMax(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env[ENV_KEY];
  if (raw === undefined || raw.trim() === '') return DEFAULT_POOL_MAX;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `${ENV_KEY} must be an integer between ${MIN_POOL_MAX} and ${MAX_POOL_MAX}`,
    );
  }
  const value = Number(trimmed);
  if (
    !Number.isSafeInteger(value) ||
    value < MIN_POOL_MAX ||
    value > MAX_POOL_MAX
  ) {
    throw new Error(
      `${ENV_KEY} must be an integer between ${MIN_POOL_MAX} and ${MAX_POOL_MAX}`,
    );
  }
  return value;
}
