import { queryOptions } from '@tanstack/react-query';
import type { QueryFunctionContext } from '@tanstack/react-query';
import {
  emulatorControlStateSchema,
  setEmulatorScenarioResponseSchema,
} from '@system-integration/contracts';
import type {
  AuthSession,
  AuthUser,
  EmulatorControlState,
  EmulatorFaultMode,
  EmulatorOperationStatus,
  SetEmulatorScenarioInput,
} from '@system-integration/contracts';
import { privateQueryKey, recheckSession } from '../session';
import { requestApi } from '../../shared/api';

export class EmulatorControlError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
  ) {
    super('Emulator control request failed');
  }
}

export const emulatorKey = (user: AuthUser) =>
  [...privateQueryKey, user.id, user.role, 'emulator'] as const;

export const emulatorFaultModeLabels: Record<EmulatorFaultMode, string> = {
  NORMAL: 'NORMAL — штатный режим',
  UNAVAILABLE: 'UNAVAILABLE — временная недоступность (HTTP 503)',
  DROP_RESPONSE: 'DROP_RESPONSE — обрыв ответа после приёма',
  DUPLICATE_EVENT: 'DUPLICATE_EVENT — дублирование событий результата',
  DELAYED_EVENT: 'DELAYED_EVENT — задержка события результата',
  OUT_OF_ORDER: 'OUT_OF_ORDER — нарушение порядка событий (v2 до v1)',
  REJECT_OPERATION: 'REJECT_OPERATION — отказ исполнения (REJECTED)',
};

export const emulatorOperationStatusLabels: Record<
  EmulatorOperationStatus,
  string
> = {
  ACCEPTED: 'Принята',
  SUCCEEDED: 'Выполнена',
  REJECTED: 'Отклонена',
};

export function emulatorControlErrorMessage(
  status: number,
  code?: string,
): string {
  if (status === 401) return 'Сессия истекла. Выполните вход повторно.';
  if (status === 403) return 'Управление эмулятором доступно только оператору.';
  if (status === 400) return 'Проверьте корректность параметров сценария.';
  if (code === 'EMULATOR_CONTROL_DISABLED') {
    return 'Управление эмулятором отключено в конфигурации сервера (EMULATOR_CONTROL_ENABLED=false).';
  }
  if (code === 'EXTERNAL_UNAVAILABLE' || status === 503) {
    return 'Эмулятор внешней системы временно недоступен. Повторите запрос позже.';
  }
  if (code === 'EXTERNAL_BAD_RESPONSE' || status === 502) {
    return 'Эмулятор вернул некорректный ответ.';
  }
  return 'Не удалось обратиться к панели управления эмулятором.';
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
    throw new EmulatorControlError(response.status, code);
  }
  return body;
}

async function readEmulatorData(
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

export function emulatorStateQuery(
  session: AuthSession,
  refetchInterval: number | false = false,
) {
  return queryOptions<EmulatorControlState>({
    queryKey: [...emulatorKey(session.user), 'state'],
    retry: false,
    refetchInterval:
      refetchInterval === false
        ? false
        : (query) => {
            const err = query.state.error;
            if (
              err instanceof EmulatorControlError &&
              (err.code === 'EMULATOR_CONTROL_DISABLED' ||
                err.status === 401 ||
                err.status === 403)
            ) {
              return false;
            }
            return refetchInterval;
          },
    refetchIntervalInBackground: false,
    queryFn: async (context) =>
      emulatorControlStateSchema.parse(
        await readEmulatorData(
          session,
          '/api/operator/emulator/state',
          context,
        ),
      ),
  });
}

export async function setEmulatorScenario(
  session: AuthSession,
  input: SetEmulatorScenarioInput,
) {
  const response = await requestApi('/api/operator/emulator/scenarios', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-CSRF-Token': session.csrfToken,
    },
    body: JSON.stringify(input),
  });
  return setEmulatorScenarioResponseSchema.parse(
    await parseResponseBody(response),
  );
}
