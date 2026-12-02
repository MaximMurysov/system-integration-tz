import { useState } from 'react';
import { Alert, Button, Card, Form, Input, Space, Tag, Typography } from 'antd';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { incidentReasonSchema } from '@system-integration/contracts';
import type { AuthSession } from '@system-integration/contracts';
import {
  closeIncident,
  IncidentError,
  incidentActionErrorMessage,
  incidentDetailQuery,
  incidentKey,
  incidentReasonLabels,
  incidentStatusLabels,
  manualRetryIncident,
} from '../../entities/incident';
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
  taskHistoryQuery,
  taskKey,
} from '../../entities/task';
import { recheckSession } from '../../entities/session';
import { ReconcileTaskPanel } from '../../features/reconcile-task';
import {
  ACTIVE_CARD_POLL_MS,
  TERMINAL_CARD_POLL_MS,
  usePolling,
} from '../../shared/polling';
import { TaskTimeline, type TimelineFailure } from '../task-timeline';

export function IncidentCard({
  session,
  taskId,
  close,
}: {
  session: AuthSession;
  taskId: string;
  close: () => void;
}) {
  const client = useQueryClient();
  const { intervalFor } = usePolling();
  const [closeForm] = Form.useForm<{ reason: string }>();
  const [retryReason, setRetryReason] = useState('');
  const [actionError, setActionError] = useState<string | null>(null);

  const detail = useQuery(
    incidentDetailQuery(session, taskId, (data) =>
      intervalFor(
        data && isTerminalExecution(data.incident.executionStatus)
          ? TERMINAL_CARD_POLL_MS
          : ACTIVE_CARD_POLL_MS,
      ),
    ),
  );
  const incident = detail.data?.incident;
  const pollInterval = intervalFor(
    incident && isTerminalExecution(incident.executionStatus)
      ? TERMINAL_CARD_POLL_MS
      : ACTIVE_CARD_POLL_MS,
  );
  const history = useQuery(taskHistoryQuery(session, taskId, pollInterval));
  const attempts = useQuery(taskAttemptsQuery(session, taskId, pollInterval));

  async function invalidateAll() {
    await Promise.all([
      client.invalidateQueries({ queryKey: incidentKey(session.user) }),
      client.invalidateQueries({ queryKey: taskKey(session.user) }),
    ]);
  }

  const retryMutation = useMutation({
    mutationFn: () => {
      const trimmed = retryReason.trim();
      if (trimmed) {
        const parsed = incidentReasonSchema.safeParse(trimmed);
        if (!parsed.success) throw new IncidentError(400);
        return manualRetryIncident(session, taskId, { reason: parsed.data });
      }
      return manualRetryIncident(session, taskId, {});
    },
    onMutate: () => setActionError(null),
    onSuccess: async () => {
      setRetryReason('');
      await invalidateAll();
    },
    onError: (error) => {
      if (error instanceof IncidentError) {
        setActionError(incidentActionErrorMessage(error.status, error.code));
        if (error.status === 401) recheckSession(client, session);
        if (error.status === 409) void invalidateAll();
      } else {
        setActionError('Не удалось запросить повтор доставки.');
      }
    },
  });

  const closeMutation = useMutation({
    mutationFn: (reason: string) => closeIncident(session, taskId, { reason }),
    onMutate: () => setActionError(null),
    onSuccess: async () => {
      closeForm.resetFields();
      await invalidateAll();
    },
    onError: (error) => {
      if (error instanceof IncidentError) {
        setActionError(incidentActionErrorMessage(error.status, error.code));
        if (error.status === 401) recheckSession(client, session);
        if (error.status === 409) void invalidateAll();
      } else {
        setActionError('Не удалось закрыть инцидент.');
      }
    },
  });

  function submitClose(values: { reason?: string }) {
    const parsed = incidentReasonSchema.safeParse(values.reason ?? '');
    if (!parsed.success) {
      closeForm.setFields([
        {
          name: 'reason',
          errors: ['Укажите причину закрытия (от 1 до 500 символов).'],
        },
      ]);
      return;
    }
    closeForm.setFields([{ name: 'reason', errors: [] }]);
    closeMutation.mutate(parsed.data);
  }

  const guidance = incident ? describeTaskGuidance(incident) : null;
  const timelineEntries = buildTaskTimeline({
    history: history.data,
    attempts: attempts.data,
    auditLog: detail.data?.auditLog,
    protocolErrors: detail.data?.protocolErrors,
    reconciliations: detail.data?.reconciliations,
  });

  const timelineFailures: TimelineFailure[] = [];
  if (history.isError) {
    timelineFailures.push({
      key: 'history',
      message: 'Не удалось загрузить историю задания.',
      retryLabel: 'Повторить историю',
      onRetry: () => void history.refetch(),
    });
  }
  if (attempts.isError) {
    timelineFailures.push({
      key: 'attempts',
      message: 'Не удалось загрузить попытки доставки.',
      retryLabel: 'Повторить',
      onRetry: () => void attempts.refetch(),
    });
  }

  return (
    <Card
      title="Карточка инцидента"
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
        {detail.isPending && <p role="status">Загрузка инцидента…</p>}
        {detail.isError && (
          <Alert
            type="error"
            title="Не удалось загрузить инцидент."
            action={
              <Button onClick={() => void detail.refetch()}>Повторить</Button>
            }
          />
        )}
        {actionError && <Alert type="error" title={actionError} />}
        {incident && (
          <>
            <Typography.Title level={4} style={{ margin: 0 }}>
              {incident.title}
            </Typography.Title>
            <p style={{ margin: 0 }}>{incident.description}</p>
            <div>
              <p style={{ margin: '4px 0' }}>
                Операция: {incident.operationId}
              </p>
              <Space wrap size={[8, 8]} style={{ margin: '8px 0' }}>
                <Tag color={executionTagColors[incident.executionStatus]}>
                  Исполнение: {executionLabels[incident.executionStatus]}
                </Tag>
                <Tag color={deliveryTagColors[incident.deliveryStatus]}>
                  Доставка: {deliveryLabels[incident.deliveryStatus]}
                </Tag>
                <Tag color={incidentTagColors[incident.incidentStatus]}>
                  Инцидент: {incidentStatusLabels[incident.incidentStatus]}
                </Tag>
              </Space>
              {incident.incidentReasonCode && (
                <p style={{ margin: '4px 0' }}>
                  Причина открытия:{' '}
                  {incidentReasonLabels[incident.incidentReasonCode]}
                </p>
              )}
              <p style={{ margin: '4px 0' }}>
                Попыток: {incident.attemptCount}
                {incident.lastErrorCode && (
                  <> · Последняя ошибка: {incident.lastErrorCode}</>
                )}
              </p>
              {incident.incidentCloseReason && (
                <p style={{ margin: '4px 0' }}>
                  Причина закрытия: {incident.incidentCloseReason}
                </p>
              )}
            </div>

            {guidance && (
              <Alert
                type={guidance.tone}
                showIcon
                title={guidance.title}
                description={guidance.description}
              />
            )}

            <div>
              <Typography.Title level={5}>Ручной retry</Typography.Title>
              <Space wrap style={{ width: '100%' }}>
                <Input
                  aria-label="Комментарий к ручному retry"
                  placeholder="Комментарий (необязательно)"
                  value={retryReason}
                  onChange={(event) => setRetryReason(event.target.value)}
                  disabled={!incident.canManualRetry || retryMutation.isPending}
                />
                <Button
                  type="primary"
                  disabled={!incident.canManualRetry || retryMutation.isPending}
                  loading={retryMutation.isPending}
                  onClick={() => retryMutation.mutate()}
                >
                  Повторить доставку
                </Button>
              </Space>
            </div>

            <div>
              <Typography.Title level={5}>Закрытие инцидента</Typography.Title>
              <p>Закрытие инцидента не подтверждает выполнение задания.</p>
              <Form form={closeForm} layout="vertical" onFinish={submitClose}>
                <Form.Item name="reason" label="Причина закрытия инцидента">
                  <Input.TextArea
                    rows={2}
                    disabled={
                      !incident.canCloseIncident || closeMutation.isPending
                    }
                  />
                </Form.Item>
                <Button
                  danger
                  htmlType="submit"
                  disabled={
                    !incident.canCloseIncident || closeMutation.isPending
                  }
                  loading={closeMutation.isPending}
                >
                  Закрыть инцидент
                </Button>
              </Form>
            </div>

            <ReconcileTaskPanel
              session={session}
              taskId={taskId}
              initialRecords={detail.data?.reconciliations}
            />
          </>
        )}

        <TaskTimeline
          entries={timelineEntries}
          loading={history.isPending || attempts.isPending}
          failures={timelineFailures}
        />
      </div>
    </Card>
  );
}
