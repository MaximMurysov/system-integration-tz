import { Alert, Button, Card, Typography } from 'antd';
import { useQuery } from '@tanstack/react-query';
import type {
  AuthSession,
  Task,
  TaskHistoryEvent,
} from '@system-integration/contracts';
import {
  taskAttemptsQuery,
  taskDetailQuery,
  taskHistoryQuery,
} from '../../entities/task';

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

function renderHistoryEntry(event: TaskHistoryEvent) {
  if (event.eventType === 'TASK_CREATED') {
    return (
      <>
        Задание создано · {new Date(event.createdAt).toLocaleString()} · Автор:{' '}
        {event.authorId}
      </>
    );
  }
  if (event.eventType === 'EXTERNAL_ACCEPTED') {
    return (
      <>
        Принято внешней системой · {new Date(event.occurredAt).toLocaleString()}
      </>
    );
  }
  if (event.eventType === 'EXECUTION_SUCCEEDED') {
    return (
      <>
        Выполнено · {new Date(event.occurredAt).toLocaleString()} · ID
        исполнения: {event.executionId}
      </>
    );
  }
  return (
    <>
      Отклонено внешней системой · {new Date(event.occurredAt).toLocaleString()}{' '}
      · Код: {event.errorCode}
    </>
  );
}

export function TaskCard({
  session,
  id,
  close,
}: {
  session: AuthSession;
  id: string;
  close: () => void;
}) {
  const detail = useQuery(taskDetailQuery(session, id));
  const history = useQuery(taskHistoryQuery(session, id));
  const attempts = useQuery(taskAttemptsQuery(session, id));
  return (
    <Card
      title="Карточка задания"
      extra={<Button onClick={close}>Закрыть карточку</Button>}
    >
      {detail.isPending && <p role="status">Загрузка карточки…</p>}
      {detail.isError && (
        <Alert
          type="error"
          title="Карточка недоступна."
          action={
            <Button onClick={() => void detail.refetch()}>
              Повторить чтение
            </Button>
          }
        />
      )}
      {detail.data && (
        <>
          <Typography.Title level={3}>{detail.data.title}</Typography.Title>
          <p>{detail.data.description}</p>
          <p>ID: {detail.data.id}</p>
          <p>Операция: {detail.data.operationId}</p>
          <p>Владелец: {detail.data.ownerId}</p>
          <p>Доставка: {deliveryLabels[detail.data.deliveryStatus]}</p>
          <p>Исполнение: {executionLabels[detail.data.executionStatus]}</p>
        </>
      )}
      <Button
        onClick={() => {
          void detail.refetch();
          void history.refetch();
          void attempts.refetch();
        }}
      >
        Обновить доставку
      </Button>
      <Typography.Title level={4}>История</Typography.Title>
      {history.isPending && <p role="status">Загрузка истории…</p>}
      {history.isError && (
        <Alert
          type="error"
          title="История недоступна."
          action={
            <Button onClick={() => void history.refetch()}>
              Повторить историю
            </Button>
          }
        />
      )}
      <ol>
        {history.data?.map((event) => (
          <li key={event.id}>{renderHistoryEntry(event)}</li>
        ))}
      </ol>
      <Typography.Title level={4}>Попытки доставки</Typography.Title>
      {attempts.isPending && <p role="status">Загрузка попыток…</p>}
      {attempts.isError && (
        <Alert
          type="error"
          title="История попыток недоступна."
          action={
            <Button onClick={() => void attempts.refetch()}>
              Повторить попытки
            </Button>
          }
        />
      )}
      <ol>
        {attempts.data?.map((attempt) => (
          <li key={attempt.id}>
            Попытка {attempt.attemptNumber} · {attempt.status} · {attempt.id}
            {attempt.httpStatus !== null && <> · HTTP {attempt.httpStatus}</>}
          </li>
        ))}
      </ol>
    </Card>
  );
}
