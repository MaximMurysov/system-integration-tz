import { performance } from 'node:perf_hooks';

type Outcome = 'committed' | 'expired' | 'disconnected';

export async function waitForCommittedExecution(
  check: () => Promise<boolean>,
  disconnected: AbortSignal,
  timeoutMs: number,
): Promise<Outcome> {
  if (disconnected.aborted) return 'disconnected';
  const deadline = performance.now() + timeoutMs;
  let deadlineTimer: NodeJS.Timeout | undefined;
  let delayTimer: NodeJS.Timeout | undefined;
  let onDisconnect: (() => void) | undefined;
  const expired = new Promise<'expired'>((resolve) => {
    deadlineTimer = setTimeout(() => resolve('expired'), timeoutMs);
  });
  const closed = new Promise<'disconnected'>((resolve) => {
    onDisconnect = () => resolve('disconnected');
    disconnected.addEventListener('abort', onDisconnect, { once: true });
  });
  try {
    while (true) {
      const result = await Promise.race([
        Promise.resolve().then(check),
        expired,
        closed,
      ]);
      if (result === 'disconnected') return result;
      if (result === 'expired' || performance.now() >= deadline)
        return 'expired';
      if (result) return 'committed';
      const delay = new Promise<'continue'>((resolve) => {
        delayTimer = setTimeout(() => resolve('continue'), 50);
      });
      const next = await Promise.race([delay, expired, closed]);
      if (delayTimer) clearTimeout(delayTimer);
      delayTimer = undefined;
      if (next !== 'continue') return next;
    }
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
    if (delayTimer) clearTimeout(delayTimer);
    if (onDisconnect) disconnected.removeEventListener('abort', onDisconnect);
  }
}
