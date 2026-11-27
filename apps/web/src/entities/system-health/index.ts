import { queryOptions } from '@tanstack/react-query';
import { livenessSchema, readinessSchema } from '@system-integration/contracts';
import { getJson } from '../../shared/api';

async function getSystemHealth(signal: AbortSignal) {
  const liveness = await getJson('/api/health/live', signal);
  if (
    liveness.status !== 200 ||
    !livenessSchema.safeParse(liveness.body).success
  ) {
    throw new Error('Unexpected liveness response');
  }

  try {
    const readiness = await getJson('/api/health/ready', signal);
    const result = readinessSchema.safeParse(readiness.body);
    if (
      result.success &&
      readiness.status === (result.data.database === 'up' ? 200 : 503)
    ) {
      return result.data.database;
    }
  } catch (error) {
    if (signal.aborted) throw error;
  }

  return 'unknown' as const;
}

export const systemHealthOptions = queryOptions({
  queryKey: ['system', 'health'],
  queryFn: ({ signal }) => getSystemHealth(signal),
  retry: false,
});
