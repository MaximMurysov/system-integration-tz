import { useState } from 'react';
import { Alert, Button, Input, Typography } from 'antd';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { reconcileTaskInputSchema } from '@system-integration/contracts';
import type {
  AuthSession,
  BatchReconciliationResponse,
  ReconciliationRecord,
} from '@system-integration/contracts';
import { incidentKey } from '../../entities/incident';
import {
  ReconciliationError,
  reconcileTask,
  reconciliationDiscrepancyLabels,
  reconciliationErrorMessage,
  reconciliationExternalStateLabels,
  reconciliationKey,
  reconciliationOutcomeLabels,
  runBatchReconciliation,
  taskReconciliationsQuery,
} from '../../entities/reconciliation';
import { recheckSession } from '../../entities/session';
import { taskKey } from '../../entities/task';

export function ReconcileTaskPanel({
  session,
  taskId,
  initialRecords,
}: {
  session: AuthSession;
  taskId: string;
  initialRecords?: ReconciliationRecord[];
}) {
  const client = useQueryClient();
  const [reason, setReason] = useState('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [lastRecord, setLastRecord] = useState<ReconciliationRecord | null>(
    null,
  );

  const historyQuery = useQuery({
    ...taskReconciliationsQuery(session, taskId),
    enabled: initialRecords === undefined,
  });
  const records = initialRecords ?? historyQuery.data ?? [];

  async function invalidateAll() {
    await Promise.all([
      client.invalidateQueries({ queryKey: incidentKey(session.user) }),
      client.invalidateQueries({ queryKey: taskKey(session.user) }),
      client.invalidateQueries({ queryKey: reconciliationKey(session.user) }),
    ]);
  }

  const mutation = useMutation({
    mutationFn: () => {
      const trimmed = reason.trim();
      if (trimmed) {
        const parsed = reconcileTaskInputSchema.safeParse({ reason: trimmed });
        if (!parsed.success) {
          throw new ReconciliationError(400);
        }
        return reconcileTask(session, taskId, parsed.data);
      }
      return reconcileTask(session, taskId, {});
    },
    onMutate: () => setErrorMessage(null),
    onSuccess: async (result) => {
      setReason('');
      setLastRecord(result.record);
      await invalidateAll();
    },
    onError: (error) => {
      if (error instanceof ReconciliationError) {
        setErrorMessage(reconciliationErrorMessage(error.status, error.code));
        if (error.status === 401) recheckSession(client, session);
      } else {
        setErrorMessage('Не удалось выполнить сверку с внешней системой.');
      }
    },
  });

  return (
    <div>
      <Typography.Title level={5}>Сверка с внешней системой</Typography.Title>
      <Input
        aria-label="Комментарий к сверке"
        placeholder="Комментарий к сверке (необязательно)"
        value={reason}
        onChange={(event) => setReason(event.target.value)}
        disabled={mutation.isPending}
      />
      <Button
        disabled={mutation.isPending}
        loading={mutation.isPending}
        onClick={() => mutation.mutate()}
      >
        Сверить с внешней системой
      </Button>

      {errorMessage && <Alert type="error" title={errorMessage} />}
      {lastRecord && (
        <Alert
          type={
            lastRecord.outcome === 'CONFLICT'
              ? 'warning'
              : lastRecord.outcome === 'NO_CHANGE'
                ? 'info'
                : 'success'
          }
          title={`${reconciliationOutcomeLabels[lastRecord.outcome]} (${reconciliationExternalStateLabels[lastRecord.externalState]})`}
        />
      )}

      <Typography.Title level={5}>Журнал сверок</Typography.Title>
      {initialRecords === undefined && historyQuery.isPending ? (
        <p role="status">Загрузка журнала сверок…</p>
      ) : initialRecords === undefined && historyQuery.isError ? (
        <Alert
          type="error"
          title="Не удалось загрузить журнал сверок."
          action={
            <Button onClick={() => void historyQuery.refetch()}>
              Повторить
            </Button>
          }
        />
      ) : records.length === 0 ? (
        <p>Сверок ещё не проводилось.</p>
      ) : (
        <ol>
          {records.map((entry) => (
            <li key={entry.id}>
              {reconciliationOutcomeLabels[entry.outcome]} ·{' '}
              {reconciliationExternalStateLabels[entry.externalState]} ·{' '}
              {new Date(entry.createdAt).toLocaleString()}
              {entry.actorLogin && <> · Оператор: {entry.actorLogin}</>}
              {entry.discrepancyCode && (
                <> · {reconciliationDiscrepancyLabels[entry.discrepancyCode]}</>
              )}
              {entry.reason && <> · Комментарий: {entry.reason}</>}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

export function BatchReconcileButton({ session }: { session: AuthSession }) {
  const client = useQueryClient();
  const [summary, setSummary] = useState<BatchReconciliationResponse | null>(
    null,
  );
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const mutation = useMutation({
    mutationFn: () => runBatchReconciliation(session, {}),
    onMutate: () => setErrorMessage(null),
    onSuccess: async (result) => {
      setSummary(result);
      await Promise.all([
        client.invalidateQueries({ queryKey: incidentKey(session.user) }),
        client.invalidateQueries({ queryKey: taskKey(session.user) }),
        client.invalidateQueries({ queryKey: reconciliationKey(session.user) }),
      ]);
    },
    onError: (error) => {
      if (error instanceof ReconciliationError) {
        setErrorMessage(reconciliationErrorMessage(error.status, error.code));
        if (error.status === 401) recheckSession(client, session);
      } else {
        setErrorMessage('Не удалось выполнить пакетную сверку.');
      }
    },
  });

  return (
    <div>
      <Button
        disabled={mutation.isPending}
        loading={mutation.isPending}
        onClick={() => mutation.mutate()}
      >
        Сверить неподтверждённые
      </Button>
      {errorMessage && <Alert type="error" title={errorMessage} />}
      {summary && (
        <Alert
          type={
            summary.conflictCount > 0 ||
            summary.failedCount > 0 ||
            summary.skippedCount > 0
              ? 'warning'
              : 'success'
          }
          title={`Проверено: ${summary.checkedCount} · Восстановлено: ${summary.restoredCount} · Синхронизировано: ${summary.syncedCount} · Без изменений: ${summary.unchangedCount} · Конфликтов: ${summary.conflictCount} · Ошибок: ${summary.failedCount} · Пропущено: ${summary.skippedCount}`}
          description={
            <>
              {summary.items.map((item) =>
                item.status === 'error' ? (
                  <div key={item.taskId}>
                    {item.taskId}:{' '}
                    {reconciliationErrorMessage(0, item.errorCode)}
                  </div>
                ) : null,
              )}
              {summary.skippedCount > 0 && (
                <div>
                  Пропущенные задания:{' '}
                  {summary.items
                    .filter((item) => item.status === 'skipped')
                    .map((item) => item.taskId)
                    .join(', ')}
                  . Их можно сверить отдельно.
                </div>
              )}
            </>
          }
        />
      )}
    </div>
  );
}
