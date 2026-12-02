import { useState } from 'react';
import { Alert, Button, Card, Form, Input, Typography } from 'antd';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { incidentReasonSchema } from '@system-integration/contracts';
import type { AuthSession } from '@system-integration/contracts';
import {
  attemptTriggerLabels,
  closeIncident,
  IncidentError,
  incidentActionErrorMessage,
  incidentAuditLabels,
  incidentDetailQuery,
  incidentKey,
  incidentReasonLabels,
  incidentStatusLabels,
  manualRetryIncident,
} from '../../entities/incident';
import {
  deliveryLabels,
  executionLabels,
  taskAttemptsQuery,
  taskKey,
} from '../../entities/task';
import { recheckSession } from '../../entities/session';
import { ReconcileTaskPanel } from '../../features/reconcile-task';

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
  const [closeForm] = Form.useForm<{ reason: string }>();
  const [retryReason, setRetryReason] = useState('');
  const [actionError, setActionError] = useState<string | null>(null);

  const detail = useQuery(incidentDetailQuery(session, taskId));
  const attempts = useQuery(taskAttemptsQuery(session, taskId));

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
        if (!parsed.success) {
          throw new IncidentError(400);
        }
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

  const incident = detail.data?.incident;
  return (
    <Card
      title="Карточка инцидента"
      extra={<Button onClick={close}>Закрыть карточку</Button>}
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
          <Typography.Title level={4}>{incident.title}</Typography.Title>
          <p>{incident.description}</p>
          <p>Операция: {incident.operationId}</p>
          <p>Исполнение: {executionLabels[incident.executionStatus]}</p>
          <p>Доставка: {deliveryLabels[incident.deliveryStatus]}</p>
          <p>Инцидент: {incidentStatusLabels[incident.incidentStatus]}</p>
          {incident.incidentReasonCode && (
            <p>
              Причина открытия:{' '}
              {incidentReasonLabels[incident.incidentReasonCode]}
            </p>
          )}
          <p>
            Попыток: {incident.attemptCount}
            {incident.lastErrorCode && (
              <> · Последняя ошибка: {incident.lastErrorCode}</>
            )}
          </p>
          {incident.incidentCloseReason && (
            <p>Причина закрытия: {incident.incidentCloseReason}</p>
          )}

          <div>
            <Typography.Title level={5}>Ручной retry</Typography.Title>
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
                disabled={!incident.canCloseIncident || closeMutation.isPending}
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

      <Typography.Title level={5}>Аудит инцидента</Typography.Title>
      <ol>
        {detail.data?.auditLog.map((entry) => (
          <li key={entry.id}>
            {incidentAuditLabels[entry.action]} ·{' '}
            {new Date(entry.createdAt).toLocaleString()}
            {entry.actorLogin && <> · Оператор: {entry.actorLogin}</>}
            {entry.reason && <> · Причина: {entry.reason}</>}
          </li>
        ))}
      </ol>

      <Typography.Title level={5}>Попытки доставки</Typography.Title>
      {attempts.isPending && <p role="status">Загрузка попыток доставки…</p>}
      {attempts.isError && (
        <Alert
          type="error"
          title="Не удалось загрузить попытки доставки."
          action={
            <Button onClick={() => void attempts.refetch()}>Повторить</Button>
          }
        />
      )}
      <ol>
        {attempts.data?.map((attempt) => (
          <li key={attempt.id}>
            Попытка {attempt.attemptNumber} (
            {attemptTriggerLabels[attempt.trigger]}) · {attempt.status} ·{' '}
            {attempt.id}
            {attempt.httpStatus !== null && <> · HTTP {attempt.httpStatus}</>}
            {attempt.errorCode && <> · {attempt.errorCode}</>}
          </li>
        ))}
      </ol>

      {detail.data && detail.data.protocolErrors.length > 0 && (
        <>
          <Typography.Title level={5}>Ошибки протокола</Typography.Title>
          <ol>
            {detail.data.protocolErrors.map((err) => (
              <li key={err.id}>
                {err.reasonCode} · v{err.version} · {err.eventId}
              </li>
            ))}
          </ol>
        </>
      )}
    </Card>
  );
}
