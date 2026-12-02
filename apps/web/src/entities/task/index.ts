import { queryOptions } from '@tanstack/react-query';
import type { QueryFunctionContext } from '@tanstack/react-query';
import {
  taskSchema,
  taskListSchema,
  taskHistorySchema,
  deliveryAttemptsSchema,
} from '@system-integration/contracts';
import type {
  AuthSession,
  AuthUser,
  CreateTaskInput,
  Task,
} from '@system-integration/contracts';
import { privateQueryKey, recheckSession } from '../session';
import { requestApi } from '../../shared/api';

export const deliveryLabels: Record<Task['deliveryStatus'], string> = {
  PENDING: 'Ожидает доставки',
  SENDING: 'Отправляется',
  RETRY_WAIT: 'Ожидает повтора',
  DELIVERED: 'Доставлено',
  FAILED: 'Доставка остановлена',
};

export const executionLabels: Record<Task['executionStatus'], string> = {
  NOT_CONFIRMED: 'Не подтверждено',
  SUCCEEDED: 'Выполнено',
  REJECTED: 'Отклонено внешней системой',
};

export class TaskError extends Error {
  constructor(readonly status: number) {
    super('Task request failed');
  }
}
export const taskKey = (user: AuthUser) =>
  [...privateQueryKey, user.id, user.role, 'tasks'] as const;
async function responseBody(response: Response) {
  if (!response.ok) throw new TaskError(response.status);
  return (await response.json()) as unknown;
}
async function readTaskData(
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
  const body = await responseBody(response);
  signal.throwIfAborted();
  return body;
}

export {
  attemptStatusLabels,
  deliveryTagColors,
  describeTaskGuidance,
  executionTagColors,
  incidentTagColors,
  isTerminalExecution,
  type DeliveryAttempt,
  type TaskGuidance,
} from './status';
export {
  buildTaskTimeline,
  type TimelineEntry,
  type TimelineSource,
} from './timeline';

export function taskListQuery(
  session: AuthSession,
  filters: Record<string, string>,
  refetchInterval: number | false = false,
) {
  return queryOptions({
    queryKey: [...taskKey(session.user), 'list', filters],
    retry: false,
    refetchInterval,
    refetchIntervalInBackground: false,
    queryFn: async (context) =>
      taskListSchema.parse(
        await readTaskData(
          session,
          '/api/tasks?' + new URLSearchParams(filters),
          context,
        ),
      ),
  });
}
export function taskDetailQuery(
  session: AuthSession,
  id: string,
  refetchInterval:
    number | false | ((data: Task | undefined) => number | false) = false,
) {
  return queryOptions<Task>({
    queryKey: [...taskKey(session.user), 'detail', id],
    retry: false,
    refetchInterval:
      typeof refetchInterval === 'function'
        ? (query) => refetchInterval(query.state.data)
        : refetchInterval,
    refetchIntervalInBackground: false,
    queryFn: async (context) =>
      taskSchema.parse(
        await readTaskData(session, '/api/tasks/' + id, context),
      ),
  });
}
export function taskHistoryQuery(
  session: AuthSession,
  id: string,
  refetchInterval: number | false = false,
) {
  return queryOptions({
    queryKey: [...taskKey(session.user), 'history', id],
    retry: false,
    refetchInterval,
    refetchIntervalInBackground: false,
    queryFn: async (context) =>
      taskHistorySchema.parse(
        await readTaskData(session, '/api/tasks/' + id + '/history', context),
      ),
  });
}
export function taskAttemptsQuery(
  session: AuthSession,
  id: string,
  refetchInterval: number | false = false,
) {
  return queryOptions({
    queryKey: [...taskKey(session.user), 'attempts', id],
    retry: false,
    refetchInterval,
    refetchIntervalInBackground: false,
    queryFn: async (context) =>
      deliveryAttemptsSchema.parse(
        await readTaskData(session, '/api/tasks/' + id + '/attempts', context),
      ),
  });
}
export async function createTask(
  session: AuthSession,
  key: string,
  payload: CreateTaskInput,
) {
  const response = await requestApi('/api/tasks', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-CSRF-Token': session.csrfToken,
      'Idempotency-Key': key,
    },
    body: JSON.stringify(payload),
  });
  return taskSchema.parse(await responseBody(response));
}
