import { useState } from 'react';
import {
  Alert,
  Button,
  Form,
  Input,
  Pagination,
  Select,
  Space,
  Tag,
  Typography,
} from 'antd';
import { useQuery } from '@tanstack/react-query';
import { taskSearchSchema, uuidSchema } from '@system-integration/contracts';
import type { AuthSession } from '@system-integration/contracts';
import {
  deliveryTagColors,
  executionTagColors,
  incidentTagColors,
  taskListQuery,
} from '../../entities/task';
import { incidentStatusLabels } from '../../entities/incident';
import { CreateTaskForm } from '../../features/create-task';
import { LIST_POLL_MS, usePolling } from '../../shared/polling';
import { deliveryLabels, executionLabels, TaskCard } from './task-card';
import styles from './tasks.module.css';

const defaultFilters: Record<string, string> = {
  page: '1',
  pageSize: '20',
};

export function Tasks({ session }: { session: AuthSession }) {
  const { intervalFor } = usePolling();
  const [searchForm] = Form.useForm<Record<string, string | undefined>>();
  const [filters, setFilters] =
    useState<Record<string, string>>(defaultFilters);
  const [selected, setSelected] = useState<string | null>(null);
  const list = useQuery(
    taskListQuery(session, filters, intervalFor(LIST_POLL_MS)),
  );
  const operator = session.user.role === 'OPERATOR';

  const hasActiveFilters = Boolean(
    filters.search ||
    filters.executionStatus ||
    filters.deliveryStatus ||
    filters.incidentStatus ||
    filters.ownerId,
  );

  function apply({
    search,
    ownerId,
    ...values
  }: Record<string, string | undefined>) {
    const next: Record<string, string> = {
      page: '1',
      pageSize: filters.pageSize ?? '20',
    };
    if (search?.trim()) {
      const parsed = taskSearchSchema.safeParse(search);
      if (!parsed.success) {
        searchForm.setFields([
          {
            name: 'search',
            errors: ['Введите до 200 символов после нормализации.'],
          },
        ]);
        return;
      }
      next.search = parsed.data;
    }
    searchForm.setFields([{ name: 'search', errors: [] }]);

    if (ownerId?.trim()) {
      const parsedOwner = uuidSchema.safeParse(ownerId.trim());
      if (!parsedOwner.success) {
        searchForm.setFields([
          {
            name: 'ownerId',
            errors: ['Введите корректный UUID владельца.'],
          },
        ]);
        return;
      }
      next.ownerId = parsedOwner.data;
    }
    searchForm.setFields([{ name: 'ownerId', errors: [] }]);

    for (const [key, value] of Object.entries(values)) {
      if (value?.trim()) next[key] = value.trim();
    }
    setFilters(next);
  }

  function resetFilters() {
    searchForm.resetFields();
    setFilters({ page: '1', pageSize: filters.pageSize ?? '20' });
  }

  return (
    <div className={styles.workspace}>
      {!operator && <CreateTaskForm session={session} />}
      <Typography.Title level={3} style={{ margin: 0 }}>
        Реестр заданий
      </Typography.Title>
      <Form form={searchForm} layout="vertical" onFinish={apply}>
        <div className={styles.filterGrid}>
          <Form.Item name="search" label="Поиск по названию">
            <Input.TextArea autoSize={{ minRows: 1, maxRows: 3 }} />
          </Form.Item>
          <Form.Item name="executionStatus" label="Исполнение">
            <Select
              allowClear
              options={Object.entries(executionLabels).map(
                ([value, label]) => ({ value, label }),
              )}
            />
          </Form.Item>
          <Form.Item name="deliveryStatus" label="Доставка">
            <Select
              allowClear
              options={Object.entries(deliveryLabels).map(([value, label]) => ({
                value,
                label,
              }))}
            />
          </Form.Item>
          <Form.Item name="incidentStatus" label="Инцидент">
            <Select
              allowClear
              options={Object.entries(incidentStatusLabels).map(
                ([value, label]) => ({ value, label }),
              )}
            />
          </Form.Item>
          {operator && (
            <Form.Item name="ownerId" label="ID владельца">
              <Input placeholder="UUID владельца" />
            </Form.Item>
          )}
        </div>
        <Space wrap>
          <Button type="primary" htmlType="submit">
            Применить фильтры
          </Button>
          <Button onClick={resetFilters}>Сбросить фильтры</Button>
        </Space>
      </Form>
      {list.isPending && <p role="status">Загрузка заданий…</p>}
      {list.isError && (
        <Alert
          type="error"
          title="Не удалось загрузить задания."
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
            <div>
              <p>Заданий нет.</p>
              {hasActiveFilters && (
                <Typography.Text type="secondary">
                  По выбранным фильтрам заданий не найдено.
                </Typography.Text>
              )}
            </div>
          )}
          <ul className={styles.taskList}>
            {list.data.items.map((task) => (
              <li key={task.id} className={styles.taskItem}>
                <div>
                  <Button
                    className={styles.taskLink}
                    type="link"
                    onClick={() => setSelected(task.id)}
                  >
                    {task.title}
                  </Button>
                </div>
                <Space wrap size={[6, 6]}>
                  <Tag color={deliveryTagColors[task.deliveryStatus]}>
                    {deliveryLabels[task.deliveryStatus]}
                  </Tag>
                  <span aria-hidden="true">{' · '}</span>
                  <Tag color={executionTagColors[task.executionStatus]}>
                    {executionLabels[task.executionStatus]}
                  </Tag>
                  {task.incidentStatus !== 'NONE' && (
                    <>
                      <span aria-hidden="true">{' · '}</span>
                      <Tag color={incidentTagColors[task.incidentStatus]}>
                        {incidentStatusLabels[task.incidentStatus]}
                      </Tag>
                    </>
                  )}
                  <Typography.Text type="secondary">
                    {' · '}
                    {new Date(task.createdAt).toLocaleString()}
                    {operator && <> · {task.ownerId}</>}
                  </Typography.Text>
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
      {selected && (
        <TaskCard
          key={selected}
          session={session}
          id={selected}
          close={() => setSelected(null)}
        />
      )}
    </div>
  );
}
