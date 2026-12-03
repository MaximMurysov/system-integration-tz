import { randomUUID } from 'node:crypto';
import { createServer as createTcpServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import type { EmulatorDatabase } from '../../packages/emulator-db/dist';

export async function reservePort(): Promise<number> {
  const srv = createTcpServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to reserve port');
  }
  const port = addr.port;
  await new Promise<void>((resolve, reject) =>
    srv.close((err) => (err ? reject(err) : resolve())),
  );
  return port;
}

export async function waitUntil<T>(
  fn: () => Promise<T | null | undefined | false>,
  label: string | (() => string),
  timeoutMs = 20_000,
  intervalMs = 40,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await delay(intervalMs);
  }
  const text = typeof label === 'function' ? label() : label;
  throw new Error(`Timed out waiting for ${text}`);
}

export async function insertFaultScenario(
  externalDb: EmulatorDatabase,
  createdScenarios: string[],
  mode: 'DROP_RESPONSE' | 'DELAYED_EVENT',
  params?: Record<string, unknown>,
) {
  const id = randomUUID();
  createdScenarios.push(id);
  await externalDb.faultScenario.create({
    data: {
      id,
      mode,
      remaining: 1,
      ...(params ? { params: params as object } : {}),
    },
  });
}
