import { useState } from 'react';
import { Alert, Button, Form, InputNumber, Select, Space } from 'antd';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  setEmulatorScenarioInputSchema,
  type AuthSession,
  type EmulatorFaultMode,
  type SetEmulatorScenarioInput,
} from '@system-integration/contracts';
import {
  EmulatorControlError,
  emulatorControlErrorMessage,
  emulatorFaultModeLabels,
  emulatorKey,
  setEmulatorScenario,
} from '../../entities/emulator';
import { recheckSession } from '../../entities/session';

const modeOptions = (
  Object.entries(emulatorFaultModeLabels) as [EmulatorFaultMode, string][]
).map(([value, label]) => ({ value, label }));

export function EmulatorScenarioForm({
  session,
  disabled = false,
}: {
  session: AuthSession;
  disabled?: boolean;
}) {
  const client = useQueryClient();
  const [form] = Form.useForm<SetEmulatorScenarioInput>();
  const [feedback, setFeedback] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  const mutation = useMutation({
    mutationFn: (input: SetEmulatorScenarioInput) =>
      setEmulatorScenario(session, input),
    onMutate: () => setFeedback(null),
    onSuccess: async (_data, variables) => {
      setFeedback({
        type: 'success',
        text: `Сценарий ${variables.mode} применён (срабатываний: ${variables.count}, задержка: ${variables.delayMs} мс).`,
      });
      await client.invalidateQueries({ queryKey: emulatorKey(session.user) });
    },
    onError: (error) => {
      if (error instanceof EmulatorControlError) {
        setFeedback({
          type: 'error',
          text: emulatorControlErrorMessage(error.status, error.code),
        });
        if (error.status === 401) recheckSession(client, session);
      } else {
        setFeedback({
          type: 'error',
          text: 'Не удалось применить сценарий эмулятора.',
        });
      }
    },
  });

  function handleSubmit(values: Partial<SetEmulatorScenarioInput>) {
    const parsed = setEmulatorScenarioInputSchema.safeParse({
      mode: values.mode ?? 'NORMAL',
      count: Number(values.count ?? 1),
      delayMs: Number(values.delayMs ?? 0),
    });
    if (!parsed.success) {
      setFeedback({
        type: 'error',
        text: 'Проверьте параметры сценария: срабатываний от 1 до 100, задержка от 0 до 3600000 мс.',
      });
      return;
    }
    mutation.mutate(parsed.data);
  }

  function resetNormal() {
    form.setFieldsValue({ mode: 'NORMAL', count: 1, delayMs: 0 });
    mutation.mutate({ mode: 'NORMAL', count: 1, delayMs: 0 });
  }

  return (
    <Space
      orientation="vertical"
      size="small"
      style={{ width: '100%', minWidth: 0 }}
    >
      {feedback && (
        <Alert type={feedback.type} title={feedback.text} showIcon />
      )}
      <Form
        form={form}
        layout="vertical"
        initialValues={{ mode: 'NORMAL', count: 1, delayMs: 0 }}
        onFinish={handleSubmit}
      >
        <Form.Item name="mode" label="Режим эмулятора">
          <Select
            aria-label="Режим эмулятора"
            options={modeOptions}
            disabled={disabled || mutation.isPending}
          />
        </Form.Item>
        <Space wrap style={{ width: '100%' }}>
          <Form.Item name="count" label="Число срабатываний">
            <InputNumber
              aria-label="Число срабатываний"
              min={1}
              max={100}
              precision={0}
              disabled={disabled || mutation.isPending}
            />
          </Form.Item>
          <Form.Item name="delayMs" label="Задержка события (мс)">
            <InputNumber
              aria-label="Задержка события (мс)"
              min={0}
              max={3_600_000}
              precision={0}
              disabled={disabled || mutation.isPending}
            />
          </Form.Item>
        </Space>
        <Space wrap>
          <Button
            type="primary"
            htmlType="submit"
            disabled={disabled}
            loading={mutation.isPending}
          >
            Применить сценарий
          </Button>
          <Button
            onClick={resetNormal}
            disabled={disabled || mutation.isPending}
          >
            Сбросить в NORMAL
          </Button>
        </Space>
      </Form>
    </Space>
  );
}
