import { queryOptions } from '@tanstack/react-query';
import type { QueryFunctionContext } from '@tanstack/react-query';
import {
  batchReconciliationResponseSchema,
  latestReconciliationScanSchema,
  reconcileTaskResponseSchema,
  reconciliationListSchema,
} from '@system-integration/contracts';
import type {
  AuthSession,
  AuthUser,
  BatchReconciliationInput,
  BatchReconciliationResponse,
  ReconcileTaskInput,
  ReconciliationDiscrepancyCode,
  ReconciliationExternalState,
  ReconciliationOutcome,
} from '@system-integration/contracts';
import { privateQueryKey, recheckSession } from '../session';
import { requestApi } from '../../shared/api';

export class ReconciliationError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
  ) {
    super('Reconciliation request failed');
  }
}

export const reconciliationKey = (user: AuthUser) =>
  [...privateQueryKey, user.id, user.role, 'reconciliations'] as const;

export const reconciliationExternalStateLabels: Record<
  ReconciliationExternalState,
  string
> = {
  NOT_FOUND: 'Не найдено во внешней системе',
  ACCEPTED: 'Принято внешней системой',
  SUCCEEDED: 'Выполнено во внешней системе',
  REJECTED: 'Отклонено внешней системой',
};

export const reconciliationOutcomeLabels: Record<
  ReconciliationOutcome,
  string
> = {
  RESTORED_TERMINAL: 'Восстановлен итоговый результат',
  SYNCED_ACCEPTED: 'Синхронизирован приём внешней системой',
  SYNCED_DELIVERY: 'Синхронизирован статус доставки',
  NO_CHANGE: 'Расхождений не обнаружено',
  CONFLICT: 'Обнаружен конфликт состояний',
};

export const reconciliationDiscrepancyLabels: Record<
  ReconciliationDiscrepancyCode,
  string
> = {
  LOST_TERMINAL_RESULT: 'Потерян итоговый результат',
  LOST_ACCEPTANCE: 'Потеряно подтверждение приёма',
  LOST_DELIVERY_ACK: 'Потерян ответ о доставке',
  PAYLOAD_MISMATCH: 'Несовпадение содержимого операции',
  EXTERNAL_MISSING: 'Операция исчезла во внешней системе',
  EXTERNAL_STATE_REGRESSED: 'Откат внешнего состояния',
  TERMINAL_RESULT_CONFLICT: 'Конфликт итогового результата',
  EVENT_CONFLICT: 'Конфликт событий протокола',
};

export function reconciliationErrorMessage(
  status: number,
  code?: string,
): string {
  if (status === 401) return 'Сессия истекла. Выполните вход повторно.';
  if (status === 403) return 'Недостаточно прав для выполнения сверки.';
  if (status === 404) return 'Задание не найдено.';
  if (code === 'RECONCILIATION_DISABLED') {
    return 'Сверка с внешней системой отключена в конфигурации сервера.';
  }
  if (code === 'EXTERNAL_UNAVAILABLE' || status === 503) {
    return 'Внешняя система временно недоступна. Повторите сверку позже.';
  }
  if (code === 'EXTERNAL_BAD_RESPONSE' || status === 502) {
    return 'Внешняя система вернула некорректный ответ при сверке.';
  }
  return 'Не удалось выполнить сверку с внешней системой.';
}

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
    throw new ReconciliationError(response.status, code);
  }
  return body;
}

async function readReconciliationData(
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

export function taskReconciliationsQuery(
  session: AuthSession,
  taskId: string,
  refetchInterval: number | false = false,
) {
  return queryOptions({
    queryKey: [...reconciliationKey(session.user), 'task', taskId],
    retry: false,
    refetchInterval,
    refetchIntervalInBackground: false,
    queryFn: async (context) =>
      reconciliationListSchema.parse(
        await readReconciliationData(
          session,
          `/api/operator/tasks/${taskId}/reconciliations`,
          context,
        ),
      ),
  });
}

export async function reconcileTask(
  session: AuthSession,
  taskId: string,
  input: ReconcileTaskInput,
) {
  const response = await requestApi(`/api/operator/tasks/${taskId}/reconcile`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-CSRF-Token': session.csrfToken,
    },
    body: JSON.stringify(input),
  });
  return reconcileTaskResponseSchema.parse(await parseResponseBody(response));
}

export async function runBatchReconciliation(
  session: AuthSession,
  input: BatchReconciliationInput,
) {
  const response = await requestApi('/api/operator/reconciliation/run', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-CSRF-Token': session.csrfToken,
    },
    body: JSON.stringify(input),
  });
  return batchReconciliationResponseSchema.parse(
    await parseResponseBody(response),
  );
}

export function latestReconciliationScanQuery(session: AuthSession) {
  return queryOptions<BatchReconciliationResponse | null>({
    queryKey: [
      ...privateQueryKey,
      session.user.id,
      session.user.role,
      'reconciliation-scan',
    ],
    retry: false,
    refetchInterval: (query) => {
      const scan = query.state.data;
      return scan && scan.state !== 'COMPLETED' ? 1000 : false;
    },
    queryFn: async (context) =>
      latestReconciliationScanSchema.parse(
        await readReconciliationData(
          session,
          '/api/operator/reconciliation/latest',
          context,
        ),
      ).scan,
  });
}
