import { useEffect, useState } from 'react';
import { Alert, Button, Input, Typography } from 'antd';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { reconcileTaskInputSchema } from '@system-integration/contracts';
import type {
  AuthSession,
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
  latestReconciliationScanQuery,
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
  const query = latestReconciliationScanQuery(session);
  const latest = useQuery(query);
  const summary = latest.data;
  const active = summary && summary.state !== 'COMPLETED';
  const completedScanId =
    summary?.state === 'COMPLETED' ? summary.id : undefined;
  const { user } = session;

  useEffect(() => {
    if (!completedScanId) return;
    void Promise.all([
      client.invalidateQueries({ queryKey: incidentKey(user) }),
      client.invalidateQueries({ queryKey: taskKey(user) }),
      client.invalidateQueries({ queryKey: reconciliationKey(user) }),
    ]);
  }, [client, completedScanId, user]);

  const mutation = useMutation({
    mutationFn: (scanId: string) => runBatchReconciliation(session, { scanId }),
    onSuccess: async (scan) => {
      await client.cancelQueries({ queryKey: query.queryKey });
      client.setQueryData(query.queryKey, scan);
    },
    onError: (error) => {
      if (error instanceof ReconciliationError && error.status === 401) {
        recheckSession(client, session);
      }
      void latest.refetch();
    },
  });
  const startFailed = mutation.isError && summary?.id !== mutation.variables;

  return (
    <div>
      <Button
        disabled={
          latest.isPending || latest.isError || active || mutation.isPending
        }
        loading={mutation.isPending}
        onClick={() =>
          mutation.mutate(
            startFailed && mutation.variables
              ? mutation.variables
              : crypto.randomUUID(),
          )
        }
      >
        Сверить неподтверждённые
      </Button>
      {startFailed && (
        <Alert
          type="error"
          title={
            mutation.error instanceof ReconciliationError
              ? reconciliationErrorMessage(
                  mutation.error.status,
                  mutation.error.code,
                )
              : 'Не удалось получить подтверждение запуска. Повторите запрос.'
          }
        />
      )}
      {latest.isError && (
        <Alert
          type="warning"
          title="Не удалось обновить состояние сверки"
          action={
            <Button onClick={() => void latest.refetch()}>
              Обновить состояние
            </Button>
          }
        />
      )}
      {summary && (
        <Alert
          type={
            active
              ? 'info'
              : summary.conflictCount || summary.failedCount
                ? 'warning'
                : 'success'
          }
          title={
            summary.state === 'QUEUED'
              ? 'Сверка в очереди'
              : active
                ? 'Сверка выполняется'
                : 'Сверка завершена'
          }
          description={
            <>
              <div>{`Проверено: ${summary.checkedCount} · Восстановлено: ${summary.restoredCount} · Синхронизировано: ${summary.syncedCount} · Без изменений: ${summary.unchangedCount} · Конфликтов: ${summary.conflictCount} · Ошибок: ${summary.failedCount}`}</div>
              {summary.errors.map((item) => (
                <div key={item.taskId}>
                  {item.taskId}:{' '}
                  {item.errorCode === 'ITEM_FAILED'
                    ? 'Не удалось обработать запись.'
                    : item.errorCode === 'DB_TIMEOUT'
                      ? 'База данных не ответила за отведённое время. Попытки исчерпаны.'
                      : reconciliationErrorMessage(0, item.errorCode)}
                  {item.attempts && (
                    <details>
                      <summary>Попытки ({item.attempts.length})</summary>
                      <ol>
                        {item.attempts.map((attempt) => (
                          <li key={attempt}>
                            {new Date(attempt).toLocaleString()}
                          </li>
                        ))}
                      </ol>
                    </details>
                  )}
                </div>
              ))}
              {summary.failedCount > summary.errors.length && (
                <div>Показаны первые {summary.errors.length} ошибок.</div>
              )}
            </>
          }
        />
      )}
    </div>
  );
}
