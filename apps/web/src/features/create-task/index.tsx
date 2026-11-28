import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Form, Input } from 'antd';
import { useQueryClient } from '@tanstack/react-query';
import { createTaskSchema, uuidSchema } from '@system-integration/contracts';
import type {
  AuthSession,
  CreateTaskInput,
} from '@system-integration/contracts';
import { createTask, TaskError, taskKey } from '../../entities/task';

type Intent = { key: string; payload: CreateTaskInput };

function taskFieldRule(field: keyof CreateTaskInput, limit: number) {
  return {
    required: true,
    validator: async (_rule: unknown, value: unknown) => {
      if (!createTaskSchema.shape[field].safeParse(value).success) {
        throw new Error(`От 1 до ${limit} символов после нормализации.`);
      }
    },
  };
}

function readIntent(storageKey: string): Intent | null {
  const raw = sessionStorage.getItem(storageKey);
  if (!raw) return null;
  const data: unknown = JSON.parse(raw);
  if (
    !data ||
    typeof data !== 'object' ||
    !('key' in data) ||
    !('payload' in data)
  )
    throw new Error('Invalid stored intent');
  const key = uuidSchema.parse(data.key);
  return { key, payload: createTaskSchema.parse(data.payload) };
}

export function CreateTaskForm({ session }: { session: AuthSession }) {
  const client = useQueryClient();
  const storageKey =
    'si-task-intent:' + session.user.id + ':' + session.user.role;
  const [restored] = useState(() => {
    try {
      return { intent: readIntent(storageKey), error: false };
    } catch {
      return { intent: null, error: true };
    }
  });
  const [intent, setIntent] = useState<Intent | null>(restored.intent);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);
  const [form] = Form.useForm<CreateTaskInput>();
  const pending = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  async function submit(values: CreateTaskInput) {
    if (pending.current || restored.error) return;
    let current = intent;
    if (!current) {
      const parsed = createTaskSchema.safeParse(values);
      if (!parsed.success) {
        setMessage('Проверьте название и описание.');
        return;
      }
      current = { key: crypto.randomUUID(), payload: parsed.data };
    }
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(current));
    } catch {
      setMessage('Не удалось сохранить намерение. Отправка не выполнена.');
      return;
    }
    setIntent(current);
    pending.current = true;
    setBusy(true);
    setMessage(null);
    setSuccess(false);
    try {
      await createTask(session, current.key, current.payload);
      const active = client.getQueryData<AuthSession | null>(['session']);
      if (!alive.current || active?.csrfToken !== session.csrfToken) return;
      sessionStorage.removeItem(storageKey);
      setIntent(null);
      form.resetFields();
      form.setFieldsValue({ title: '', description: '' });
      setSuccess(true);
      void client.invalidateQueries({ queryKey: taskKey(session.user) });
    } catch (error) {
      if (
        !alive.current ||
        client.getQueryData<AuthSession | null>(['session'])?.csrfToken !==
          session.csrfToken
      )
        return;
      setMessage(
        error instanceof TaskError && error.status === 409
          ? 'Ключ уже использован с другим содержимым. Новое задание не создано. Исходное намерение сохранено.'
          : 'Результат отправки не подтверждён. Повторите отправку с сохранёнными данными.',
      );
    } finally {
      pending.current = false;
      if (alive.current) setBusy(false);
    }
  }
  return (
    <section aria-label="Создание задания">
      {restored.error && (
        <Alert
          type="error"
          title="Сохранённое намерение недоступно. Отправка заблокирована; восстановите доступ к sessionStorage."
        />
      )}
      {message && <Alert type="error" title={message} />}
      {success && <Alert type="success" title="Задание создано." />}
      {intent && (
        <p>
          Сохранено незавершённое намерение. Повтор использует исходные данные и
          ключ.
        </p>
      )}
      <Form
        form={form}
        layout="vertical"
        initialValues={intent?.payload}
        onFinish={(values) => void submit(values)}
      >
        <Form.Item
          name="title"
          label="Название"
          rules={[taskFieldRule('title', 200)]}
        >
          <Input.TextArea
            autoSize={{ minRows: 1, maxRows: 3 }}
            disabled={busy || !!intent}
          />
        </Form.Item>
        <Form.Item
          name="description"
          label="Описание"
          rules={[taskFieldRule('description', 2000)]}
        >
          <Input.TextArea disabled={busy || !!intent} />
        </Form.Item>
        <Button htmlType="submit" loading={busy} disabled={restored.error}>
          {intent ? 'Повторить отправку' : 'Создать задание'}
        </Button>
      </Form>
    </section>
  );
}
