import { useState } from 'react';
import { Alert, Button, Pagination, Select, Typography } from 'antd';
import { useQuery } from '@tanstack/react-query';
import type { AuthSession } from '@system-integration/contracts';
import {
  incidentListQuery,
  incidentReasonLabels,
  incidentStatusLabels,
} from '../../entities/incident';
import { deliveryLabels, executionLabels } from '../../entities/task';
import { BatchReconcileButton } from '../../features/reconcile-task';
import { IncidentCard } from './incident-card';

const queueStatusOptions = [
  { value: 'OPEN', label: incidentStatusLabels.OPEN },
  { value: 'CLOSED', label: incidentStatusLabels.CLOSED },
  { value: 'RESOLVED', label: incidentStatusLabels.RESOLVED },
];

export function OperatorIncidents({ session }: { session: AuthSession }) {
  const [filters, setFilters] = useState<Record<string, string>>({
    page: '1',
    pageSize: '20',
    incidentStatus: 'OPEN',
  });
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const list = useQuery(incidentListQuery(session, filters));

  return (
    <section aria-label="Кабинет оператора: очередь проблем">
      <Typography.Title level={3}>Очередь проблем</Typography.Title>
      <div>
        <Select
          aria-label="Статус инцидента"
          value={filters.incidentStatus}
          options={queueStatusOptions}
          onChange={(incidentStatus) =>
            setFilters({ ...filters, page: '1', incidentStatus })
          }
        />
        <Select
          allowClear
          aria-label="Причина инцидента"
          placeholder="Все причины"
          value={filters.reasonCode}
          options={Object.entries(incidentReasonLabels).map(
            ([value, label]) => ({
              value,
              label,
            }),
          )}
          onChange={(reasonCode) => {
            const next: Record<string, string> = { ...filters, page: '1' };
            if (reasonCode) next.reasonCode = reasonCode;
            else delete next.reasonCode;
            setFilters(next);
          }}
        />
        <Button onClick={() => void list.refetch()}>Обновить очередь</Button>
        <BatchReconcileButton session={session} />
      </div>

      {list.isPending && <p role="status">Загрузка очереди проблем…</p>}
      {list.isError && (
        <Alert
          type="error"
          title="Не удалось загрузить очередь проблем."
          action={
            <Button onClick={() => void list.refetch()}>
              Повторить чтение
            </Button>
          }
        />
      )}
      {list.data && (
        <>
          {!list.data.items.length && <p>Инцидентов нет.</p>}
          <ul>
            {list.data.items.map((item) => (
              <li key={item.taskId}>
                <Button
                  type="link"
                  onClick={() => setSelectedTaskId(item.taskId)}
                >
                  {item.title}
                </Button>{' '}
                · {incidentStatusLabels[item.incidentStatus]} ·{' '}
                {deliveryLabels[item.deliveryStatus]} ·{' '}
                {executionLabels[item.executionStatus]} · Попыток:{' '}
                {item.attemptCount}
                {item.lastErrorCode && <> · {item.lastErrorCode}</>}
              </li>
            ))}
          </ul>
          <Pagination
            current={list.data.page}
            pageSize={list.data.pageSize}
            total={list.data.total}
            showSizeChanger
            pageSizeOptions={[20, 50, 100]}
            onChange={(page, pageSize) =>
              setFilters({
                ...filters,
                page: String(page),
                pageSize: String(pageSize),
              })
            }
          />
        </>
      )}

      {selectedTaskId && (
        <IncidentCard
          key={selectedTaskId}
          session={session}
          taskId={selectedTaskId}
          close={() => setSelectedTaskId(null)}
        />
      )}
    </section>
  );
}
