import { queryOptions } from '@tanstack/react-query';
import type { QueryFunctionContext } from '@tanstack/react-query';
import {
  incidentDetailSchema,
  incidentListSchema,
} from '@system-integration/contracts';
import type {
  AuthSession,
  AuthUser,
  CloseIncidentInput,
  IncidentDetail,
  ManualRetryInput,
} from '@system-integration/contracts';
import { privateQueryKey, recheckSession } from '../session';
import { requestApi } from '../../shared/api';

export {
  attemptTriggerLabels,
  incidentActionErrorMessage,
  incidentAuditLabels,
  incidentReasonLabels,
  incidentStatusLabels,
  protocolErrorLabels,
} from './labels';

export class IncidentError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
  ) {
    super('Incident request failed');
  }
}

export const incidentKey = (user: AuthUser) =>
  [...privateQueryKey, user.id, user.role, 'incidents'] as const;

async function parseResponseBody(response: Response) {
  let body: unknown = null;
  try {
    body = (await response.json()) as unknown;
  } catch {
    // non-JSON response body
  }
  if (!response.ok) {
    const code =
      typeof body === 'object' &&
      body !== null &&
      'code' in body &&
      typeof body.code === 'string'
        ? body.code
        : undefined;
    throw new IncidentError(response.status, code);
  }
  return body;
}

async function readIncidentData(
  session: AuthSession,
  path: string,
  { client, signal }: QueryFunctionContext,
) {
  const response = await requestApi(path, {
    signal,
    headers: {
      'X-Expected-Session': session.csrfToken,
      'X-Expected-Role': session.user.role,
    },
  });
  signal.throwIfAborted();
  if (response.status === 401 || response.status === 409) {
    recheckSession(client, session);
  }
  const body = await parseResponseBody(response);
  signal.throwIfAborted();
  return body;
}

export function incidentListQuery(
  session: AuthSession,
  filters: Record<string, string>,
  refetchInterval: number | false = false,
) {
  return queryOptions({
    queryKey: [...incidentKey(session.user), 'list', filters],
    retry: false,
    refetchInterval,
    refetchIntervalInBackground: false,
    queryFn: async (context) =>
      incidentListSchema.parse(
        await readIncidentData(
          session,
          '/api/operator/incidents?' + new URLSearchParams(filters),
          context,
        ),
      ),
  });
}

export function incidentDetailQuery(
  session: AuthSession,
  taskId: string,
  refetchInterval:
    | number
    | false
    | ((data: IncidentDetail | undefined) => number | false) = false,
) {
  return queryOptions<IncidentDetail>({
    queryKey: [...incidentKey(session.user), 'detail', taskId],
    retry: false,
    refetchInterval:
      typeof refetchInterval === 'function'
        ? (query) => refetchInterval(query.state.data)
        : refetchInterval,
    refetchIntervalInBackground: false,
    queryFn: async (context) =>
      incidentDetailSchema.parse(
        await readIncidentData(
          session,
          '/api/operator/incidents/' + taskId,
          context,
        ),
      ),
  });
}

export async function manualRetryIncident(
  session: AuthSession,
  taskId: string,
  input: ManualRetryInput,
) {
  const response = await requestApi(`/api/operator/incidents/${taskId}/retry`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-CSRF-Token': session.csrfToken,
    },
    body: JSON.stringify(input),
  });
  return incidentDetailSchema.parse(await parseResponseBody(response));
}

export async function closeIncident(
  session: AuthSession,
  taskId: string,
  input: CloseIncidentInput,
) {
  const response = await requestApi(`/api/operator/incidents/${taskId}/close`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-CSRF-Token': session.csrfToken,
    },
    body: JSON.stringify(input),
  });
  return incidentDetailSchema.parse(await parseResponseBody(response));
}
