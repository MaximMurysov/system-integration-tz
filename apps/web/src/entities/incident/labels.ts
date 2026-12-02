import type {
  DeliveryAttemptTrigger,
  IncidentAuditAction,
  IncidentProtocolError,
  IncidentReasonCode,
  IncidentStatus,
} from '@system-integration/contracts';

export const protocolErrorLabels: Record<
  IncidentProtocolError['reasonCode'],
  string
> = {
  EVENT_ID_CONFLICT: 'Конфликт идентификатора события',
  VERSION_CONFLICT: 'Конфликт версии события',
  UNKNOWN_OPERATION: 'Неизвестная операция во внешнем событии',
};

export const incidentStatusLabels: Record<IncidentStatus, string> = {
  NONE: 'Нет',
  OPEN: 'Открыт (требуется действие)',
  RESOLVED: 'Снят подтверждённым результатом',
  CLOSED: 'Закрыт оператором (без подтверждения исполнения)',
};

export const incidentReasonLabels: Record<IncidentReasonCode, string> = {
  DELIVERY_FAILED: 'Остановка доставки',
  PROTOCOL_CONFLICT: 'Конфликт протокола Inbox',
};

export const incidentAuditLabels: Record<IncidentAuditAction, string> = {
  INCIDENT_OPENED: 'Инцидент открыт',
  MANUAL_RETRY: 'Запрошен ручной retry',
  INCIDENT_CLOSED: 'Инцидент закрыт оператором',
  INCIDENT_RESOLVED: 'Инцидент снят подтверждённым результатом',
};

export const attemptTriggerLabels: Record<DeliveryAttemptTrigger, string> = {
  AUTOMATIC: 'Авто',
  MANUAL: 'Ручной',
};

export function incidentActionErrorMessage(
  status: number,
  code?: string,
): string {
  if (status === 409) {
    switch (code) {
      case 'DELIVERY_ALREADY_ACTIVE':
        return 'Доставка уже запущена или выполняется. Обновите карточку.';
      case 'EXECUTION_ALREADY_CONFIRMED':
        return 'Исполнение уже подтверждено внешней системой. Повтор не требуется.';
      case 'INCIDENT_CLOSED':
      case 'INCIDENT_ALREADY_CLOSED':
        return 'Инцидент уже закрыт оператором.';
      case 'ALREADY_DELIVERED':
        return 'Задание уже доставлено во внешнюю систему.';
      case 'INCIDENT_NOT_OPEN':
        return 'Инцидент больше не находится в статусе «Открыт».';
      default:
        return 'Состояние инцидента изменилось. Обновите карточку.';
    }
  }
  if (status === 400) return 'Проверьте корректность введённой причины.';
  if (status === 403) return 'Действие доступно только оператору.';
  return 'Не удалось выполнить операцию. Повторите попытку.';
}
