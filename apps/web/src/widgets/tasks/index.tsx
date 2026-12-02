import { useState } from 'react';
import {
  Alert,
  Button,
  Form,
  Input,
  Pagination,
  Select,
  Typography,
} from 'antd';
import { useQuery } from '@tanstack/react-query';
import { taskSearchSchema } from '@system-integration/contracts';
import type { AuthSession } from '@system-integration/contracts';
import { taskListQuery } from '../../entities/task';
import { CreateTaskForm } from '../../features/create-task';
import { deliveryLabels, executionLabels, TaskCard } from './task-card';
import styles from './tasks.module.css';

export function Tasks({ session }: { session: AuthSession }) {
  const [searchForm] = Form.useForm<Record<string, string | undefined>>();
  const [filters, setFilters] = useState<Record<string, string>>({
    page: '1',
    pageSize: '20',
  });
  const [selected, setSelected] = useState<string | null>(null);
  const list = useQuery(taskListQuery(session, filters));
  const operator = session.user.role === 'OPERATOR';
  function apply({ search, ...values }: Record<string, string | undefined>) {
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
    for (const [key, value] of Object.entries(values))
      if (value?.trim()) next[key] = value.trim();
    setFilters(next);
  }
  return (
    <div className={styles.workspace}>
      {!operator && <CreateTaskForm session={session} />}
      <Typography.Title level={3}>Реестр заданий</Typography.Title>
      <Form form={searchForm} layout="vertical" onFinish={apply}>
        <Form.Item name="search" label="Поиск по названию">
          <Input.TextArea autoSize={{ minRows: 1, maxRows: 3 }} />
        </Form.Item>
        <Form.Item name="executionStatus" label="Исполнение">
          <Select
            allowClear
            options={Object.entries(executionLabels).map(([value, label]) => ({
              value,
              label,
            }))}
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
        {operator && (
          <Form.Item name="ownerId" label="ID владельца">
            <Input />
          </Form.Item>
        )}
        <Button htmlType="submit">Применить фильтры</Button>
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
          {!list.data.items.length && <p>Заданий нет.</p>}
          <ul>
            {list.data.items.map((task) => (
              <li key={task.id}>
                <Button
                  className={styles.taskLink}
                  type="link"
                  onClick={() => setSelected(task.id)}
                >
                  {task.title}
                </Button>{' '}
                · {deliveryLabels[task.deliveryStatus]} ·{' '}
                {executionLabels[task.executionStatus]} ·{' '}
                {new Date(task.createdAt).toLocaleString()}
                {operator && <> · {task.ownerId}</>}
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
