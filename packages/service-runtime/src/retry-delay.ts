export function retryDelay(
  attemptNumber: number,
  random = Math.random,
): number {
  const base = Math.min(60_000, 2_000 * 2 ** (attemptNumber - 1));
  return Math.round(base * (0.8 + 0.4 * random()));
}
