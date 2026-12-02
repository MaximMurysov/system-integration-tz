import { useState } from 'react';
import {
  Alert,
  Button,
  Input,
  Pagination,
  Select,
  Space,
  Tag,
  Typography,
} from 'antd';
import { useQuery } from '@tanstack/react-query';
import { taskSearchSchema } from '@system-integration/contracts';
import type { AuthSession } from '@system-integration/contracts';
import {
  incidentListQuery,
  incidentReasonLabels,
  incidentStatusLabels,
} from '../../entities/incident';
import {
  deliveryLabels,
  deliveryTagColors,
  executionLabels,
  executionTagColors,
  incidentTagColors,
} from '../../entities/task';
import { BatchReconcileButton } from '../../features/reconcile-task';
import { LIST_POLL_MS, usePolling } from '../../shared/polling';
import { IncidentCard } from './incident-card';

const queueStatusOptions = [
  { value: 'OPEN', label: incidentStatusLabels.OPEN },
  { value: 'CLOSED', label: incidentStatusLabels.CLOSED },
  { value: 'RESOLVED', label: incidentStatusLabels.RESOLVED },
];

const defaultFilters: Record<string, string> = {
  page: '1',
  pageSize: '20',
  incidentStatus: 'OPEN',
};

export function OperatorIncidents({ session }: { session: AuthSession }) {
  const { intervalFor } = usePolling();
  const [filters, setFilters] =
    useState<Record<string, string>>(defaultFilters);
  const [searchDraft, setSearchDraft] = useState('');
  const [searchError, setSearchError] = useState<string | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const list = useQuery(
    incidentListQuery(session, filters, intervalFor(LIST_POLL_MS)),
  );

  const hasExtraFilters = Boolean(
    filters.search ||
    filters.reasonCode ||
    filters.executionStatus ||
    filters.deliveryStatus ||
    filters.incidentStatus !== 'OPEN',
  );

  function updateFilter(key: string, value: string | undefined) {
    const next: Record<string, string> = { ...filters, page: '1' };
    if (value) next[key] = value;
    else delete next[key];
    setFilters(next);
  }

  function applySearch(value: string) {
    const trimmed = value.trim();
    if (!trimmed) {
      setSearchError(null);
      updateFilter('search', undefined);
      return;
    }
    const parsed = taskSearchSchema.safeParse(trimmed);
    if (!parsed.success) {
      setSearchError('Введите до 200 символов после нормализации.');
      return;
    }
    setSearchError(null);
    updateFilter('search', parsed.data);
  }

  function resetFilters() {
    setSearchDraft('');
    setSearchError(null);
    setFilters({
      page: '1',
      pageSize: filters.pageSize ?? '20',
      incidentStatus: 'OPEN',
    });
  }

  return (
    <section
      aria-label="Кабинет оператора: очередь проблем"
      style={{
        display: 'grid',
        gap: 12,
        minWidth: 0,
        overflowWrap: 'anywhere',
      }}
    >
      <Typography.Title level={3} style={{ margin: 0 }}>
        Очередь проблем
      </Typography.Title>
      <Space wrap size={[8, 8]}>
        <Input.Search
          aria-label="Поиск по инцидентам"
          placeholder="Поиск по названию инцидента"
          allowClear
          style={{ width: 240, maxWidth: '100%' }}
          value={searchDraft}
          onChange={(event) => setSearchDraft(event.target.value)}
          onSearch={applySearch}
        />
        <Select
          aria-label="Статус инцидента"
          style={{ minWidth: 200 }}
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
          style={{ minWidth: 180 }}
          value={filters.reasonCode}
          options={Object.entries(incidentReasonLabels).map(
            ([value, label]) => ({ value, label }),
          )}
          onChange={(reasonCode) => updateFilter('reasonCode', reasonCode)}
        />
        <Select
          allowClear
          aria-label="Исполнение инцидента"
          placeholder="Любое исполнение"
          style={{ minWidth: 180 }}
          value={filters.executionStatus}
          options={Object.entries(executionLabels).map(([value, label]) => ({
            value,
            label,
          }))}
          onChange={(executionStatus) =>
            updateFilter('executionStatus', executionStatus)
          }
        />
        <Select
          allowClear
          aria-label="Доставка инцидента"
          placeholder="Любая доставка"
          style={{ minWidth: 180 }}
          value={filters.deliveryStatus}
          options={Object.entries(deliveryLabels).map(([value, label]) => ({
            value,
            label,
          }))}
          onChange={(deliveryStatus) =>
            updateFilter('deliveryStatus', deliveryStatus)
          }
        />
        <Button onClick={resetFilters}>Сбросить фильтры очереди</Button>
        <Button onClick={() => void list.refetch()}>Обновить очередь</Button>
        <BatchReconcileButton session={session} />
      </Space>

      {searchError && <Alert type="error" title={searchError} />}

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
          {!list.data.items.length && (
            <p>
              {hasExtraFilters
                ? 'По выбранным фильтрам инцидентов не найдено.'
                : 'Инцидентов нет.'}
            </p>
          )}
          <ul
            style={{
              listStyle: 'none',
              margin: 0,
              padding: 0,
              display: 'grid',
              gap: 8,
            }}
          >
            {list.data.items.map((item) => (
              <li
                key={item.taskId}
                style={{
                  border: '1px solid #e6ecf5',
                  borderRadius: 8,
                  padding: '10px 12px',
                  background: '#ffffff',
                }}
              >
                <div>
                  <Button
                    type="link"
                    style={{
                      paddingInline: 0,
                      height: 'auto',
                      whiteSpace: 'normal',
                      textAlign: 'left',
                      fontWeight: 600,
                    }}
                    onClick={() => setSelectedTaskId(item.taskId)}
                  >
                    {item.title}
                  </Button>
                </div>
                <Space wrap size={[6, 6]}>
                  <Tag color={incidentTagColors[item.incidentStatus]}>
                    {incidentStatusLabels[item.incidentStatus]}
                  </Tag>
                  <Tag color={deliveryTagColors[item.deliveryStatus]}>
                    {deliveryLabels[item.deliveryStatus]}
                  </Tag>
                  <Tag color={executionTagColors[item.executionStatus]}>
                    {executionLabels[item.executionStatus]}
                  </Tag>
                  <span>
                    Попыток: {item.attemptCount}
                    {item.lastErrorCode && <> · {item.lastErrorCode}</>}
                  </span>
                </Space>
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
