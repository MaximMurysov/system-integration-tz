import { useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Form,
  Input,
  Pagination,
  Select,
  Typography,
} from 'antd';
import { useQuery } from '@tanstack/react-query';
import { taskSearchSchema } from '@system-integration/contracts';
import type { AuthSession, Task } from '@system-integration/contracts';
import {
  taskDetailQuery,
  taskAttemptsQuery,
  taskHistoryQuery,
  taskListQuery,
} from '../../entities/task';
import { CreateTaskForm } from '../../features/create-task';
import styles from './tasks.module.css';

const deliveryLabels: Record<Task['deliveryStatus'], string> = {
  PENDING: 'Ожидает доставки',
  SENDING: 'Отправляется',
  RETRY_WAIT: 'Ожидает повтора',
  DELIVERED: 'Доставлено',
  FAILED: 'Доставка остановлена',
};

function TaskCard({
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
          <p>Исполнение: Не подтверждено</p>
        </>
      )}
      <Button
        onClick={() => {
          void detail.refetch();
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
          <li key={event.id}>
            Задание создано · {new Date(event.createdAt).toLocaleString()} ·
            Автор: {event.authorId}
          </li>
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
            options={[{ value: 'NOT_CONFIRMED', label: 'Не подтверждено' }]}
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
                · {deliveryLabels[task.deliveryStatus]} · Не подтверждено ·{' '}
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
