export type WorkerConfig = { enabled: false } | { enabled: true; url: string };
export function readWorkerConfig(env: NodeJS.ProcessEnv): WorkerConfig {
  const enabled = env.WORKER_DELIVERY_ENABLED ?? 'false';
  if (enabled === 'false') return { enabled: false };
  if (enabled !== 'true' || !env.WORKER_DELIVERY_URL)
    throw new Error('Invalid worker delivery configuration');
  let url: URL;
  try {
    url = new URL(env.WORKER_DELIVERY_URL);
  } catch {
    throw new Error('Invalid worker delivery URL');
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    url.pathname !== '/api/operations'
  )
    throw new Error('Invalid worker delivery URL');
  return { enabled: true, url: url.toString() };
}
