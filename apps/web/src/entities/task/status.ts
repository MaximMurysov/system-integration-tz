import type {
  DeliveryAttempt,
  IncidentStatus,
  Task,
} from '@system-integration/contracts';

export type { DeliveryAttempt };

export const deliveryTagColors: Record<Task['deliveryStatus'], string> = {
  PENDING: 'default',
  SENDING: 'processing',
  RETRY_WAIT: 'warning',
  DELIVERED: 'blue',
  FAILED: 'error',
};

export const executionTagColors: Record<Task['executionStatus'], string> = {
  NOT_CONFIRMED: 'default',
  SUCCEEDED: 'success',
  REJECTED: 'error',
};

export const incidentTagColors: Record<IncidentStatus, string> = {
  NONE: 'default',
  OPEN: 'error',
  RESOLVED: 'success',
  CLOSED: 'warning',
};

export const attemptStatusLabels: Record<DeliveryAttempt['status'], string> = {
  IN_PROGRESS: 'Выполняется',
  ACKNOWLEDGED: 'Подтверждено приёмом (ACK)',
  RETRYABLE_ERROR: 'Временная ошибка',
  PERMANENT_ERROR: 'Постоянная ошибка',
  LEASE_EXPIRED: 'Истёк lease попытки',
};

export interface TaskGuidance {
  tone: 'info' | 'success' | 'warning' | 'error';
  title: string;
  description: string;
}

export function isTerminalExecution(
  executionStatus: Task['executionStatus'],
): boolean {
  return executionStatus === 'SUCCEEDED' || executionStatus === 'REJECTED';
}

export function describeTaskGuidance(task: {
  deliveryStatus: Task['deliveryStatus'];
  executionStatus: Task['executionStatus'];
  incidentStatus: IncidentStatus;
}): TaskGuidance {
  if (task.executionStatus === 'SUCCEEDED') {
    return {
      tone: 'success',
      title: 'Выполнено внешней системой',
      description:
        'Получено подтверждённое итоговое событие исполнения. Дополнительных действий не требуется.',
    };
  }
  if (task.executionStatus === 'REJECTED') {
    return {
      tone: 'error',
      title: 'Отклонено внешней системой',
      description:
        'Внешняя система вернула итоговый отказ по операции. Проверьте код ошибки в хронологии.',
    };
  }
  if (task.incidentStatus === 'OPEN') {
    return {
      tone: 'warning',
      title: 'Открыт инцидент — требуется действие оператора',
      description:
        'Исполнение не подтверждено. Оператор может выполнить сверку с внешней системой, ручной retry доставки или закрыть инцидент с указанием причины.',
    };
  }
  if (task.incidentStatus === 'CLOSED') {
    return {
      tone: 'warning',
      title: 'Инцидент закрыт оператором (исполнение не подтверждено)',
      description:
        'Инцидент закрыт без подтверждения исполнения внешней системой. При необходимости оператор может выполнить сверку.',
    };
  }
  if (task.deliveryStatus === 'DELIVERED') {
    return {
      tone: 'info',
      title: 'Доставлено во внешнюю систему, ожидается результат',
      description:
        'Факт доставки (ACK) не означает выполнение: итоговое исполнение ещё не подтверждено. Дождитесь события от внешней системы.',
    };
  }
  if (task.deliveryStatus === 'RETRY_WAIT') {
    return {
      tone: 'warning',
      title: 'Ожидается повторная попытка доставки',
      description:
        'Предыдущая попытка доставки завершилась временной ошибкой. Воркер повторит отправку автоматически.',
    };
  }
  if (task.deliveryStatus === 'FAILED') {
    return {
      tone: 'error',
      title: 'Доставка остановлена',
      description:
        'Автоматические попытки доставки исчерпаны или остановлены. Исполнение не подтверждено.',
    };
  }
  return {
    tone: 'info',
    title: 'Задание сохранено и ожидает доставки',
    description:
      'Намерение зафиксировано в системе. Воркер отправит задание во внешнюю систему в фоновом режиме.',
  };
}
