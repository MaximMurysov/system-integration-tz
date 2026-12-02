import { Alert, Button, Card, Space, Tag, Typography } from 'antd';
import { useQuery } from '@tanstack/react-query';
import type { AuthSession } from '@system-integration/contracts';
import {
  buildTaskTimeline,
  deliveryLabels,
  deliveryTagColors,
  describeTaskGuidance,
  executionLabels,
  executionTagColors,
  incidentTagColors,
  isTerminalExecution,
  taskAttemptsQuery,
  taskDetailQuery,
  taskHistoryQuery,
} from '../../entities/task';
import { incidentStatusLabels } from '../../entities/incident';
import { ReconcileTaskPanel } from '../../features/reconcile-task';
import {
  ACTIVE_CARD_POLL_MS,
  TERMINAL_CARD_POLL_MS,
  usePolling,
} from '../../shared/polling';
import { TaskTimeline, type TimelineFailure } from '../task-timeline';

export { deliveryLabels, executionLabels };

export function TaskCard({
  session,
  id,
  close,
}: {
  session: AuthSession;
  id: string;
  close: () => void;
}) {
  const { intervalFor } = usePolling();
  const detail = useQuery(
    taskDetailQuery(session, id, (data) =>
      intervalFor(
        data && isTerminalExecution(data.executionStatus)
          ? TERMINAL_CARD_POLL_MS
          : ACTIVE_CARD_POLL_MS,
      ),
    ),
  );
  const cardPollMs =
    detail.data && isTerminalExecution(detail.data.executionStatus)
      ? TERMINAL_CARD_POLL_MS
      : ACTIVE_CARD_POLL_MS;
  const pollInterval = intervalFor(cardPollMs);

  const history = useQuery(taskHistoryQuery(session, id, pollInterval));
  const attempts = useQuery(taskAttemptsQuery(session, id, pollInterval));

  const guidance = detail.data ? describeTaskGuidance(detail.data) : null;
  const timelineEntries = buildTaskTimeline({
    history: history.data,
    attempts: attempts.data,
  });

  const timelineFailures: TimelineFailure[] = [];
  if (history.isError) {
    timelineFailures.push({
      key: 'history',
      message: 'История недоступна.',
      retryLabel: 'Повторить историю',
      onRetry: () => void history.refetch(),
    });
  }
  if (attempts.isError) {
    timelineFailures.push({
      key: 'attempts',
      message: 'История попыток недоступна.',
      retryLabel: 'Повторить попытки',
      onRetry: () => void attempts.refetch(),
    });
  }

  return (
    <Card
      title="Карточка задания"
      extra={<Button onClick={close}>Закрыть карточку</Button>}
    >
      <div
        style={{
          display: 'grid',
          gap: 16,
          width: '100%',
          minWidth: 0,
          overflowWrap: 'anywhere',
        }}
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
            <Typography.Title level={3} style={{ margin: 0 }}>
              {detail.data.title}
            </Typography.Title>
            <p style={{ margin: 0 }}>{detail.data.description}</p>
            <div>
              <p style={{ margin: '4px 0' }}>ID: {detail.data.id}</p>
              <p style={{ margin: '4px 0' }}>
                Операция: {detail.data.operationId}
              </p>
              <p style={{ margin: '4px 0' }}>Владелец: {detail.data.ownerId}</p>
              <Space wrap size={[8, 8]} style={{ marginTop: 8 }}>
                <Tag color={deliveryTagColors[detail.data.deliveryStatus]}>
                  Доставка: {deliveryLabels[detail.data.deliveryStatus]}
                </Tag>
                <Tag color={executionTagColors[detail.data.executionStatus]}>
                  Исполнение: {executionLabels[detail.data.executionStatus]}
                </Tag>
                <Tag color={incidentTagColors[detail.data.incidentStatus]}>
                  Инцидент: {incidentStatusLabels[detail.data.incidentStatus]}
                </Tag>
              </Space>
            </div>
            {guidance && (
              <Alert
                type={guidance.tone}
                showIcon
                title={guidance.title}
                description={guidance.description}
              />
            )}
          </>
        )}
        <div>
          <Button
            onClick={() => {
              void detail.refetch();
              void history.refetch();
              void attempts.refetch();
            }}
          >
            Обновить доставку
          </Button>
        </div>

        <TaskTimeline
          entries={timelineEntries}
          loading={history.isPending || attempts.isPending}
          failures={timelineFailures}
        />

        {session.user.role === 'OPERATOR' && (
          <ReconcileTaskPanel session={session} taskId={id} />
        )}
      </div>
    </Card>
  );
}
