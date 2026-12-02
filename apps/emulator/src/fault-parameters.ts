export function eventDelayMs(value: unknown): number {
  if (typeof value !== 'object' || value === null || !('delayMs' in value))
    return 10000;
  const delay = value.delayMs;
  return typeof delay === 'number' &&
    Number.isInteger(delay) &&
    delay >= 0 &&
    delay <= 3600000
    ? delay
    : 10000;
}
