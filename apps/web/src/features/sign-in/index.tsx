import { Alert, Button, Card, Form, Input, Typography } from 'antd';
import type { LoginInput } from '@system-integration/contracts';

interface SignInFormProps {
  busy: boolean;
  error: string | null;
  onSubmit: (input: LoginInput) => void;
}

export function SignInForm({ busy, error, onSubmit }: SignInFormProps) {
  return (
    <Card title={<Typography.Title level={2}>Вход</Typography.Title>}>
      <Form<LoginInput>
        name="sign-in"
        layout="vertical"
        onFinish={onSubmit}
        disabled={busy}
      >
        <Form.Item
          label="Логин"
          name="login"
          rules={[{ required: true, message: 'Введите логин' }]}
        >
          <Input autoComplete="username" maxLength={128} />
        </Form.Item>
        <Form.Item
          label="Пароль"
          name="password"
          rules={[{ required: true, message: 'Введите пароль' }]}
        >
          <Input.Password autoComplete="current-password" maxLength={1024} />
        </Form.Item>
        {error && (
          <Form.Item>
            <Alert type="error" title={error} showIcon />
          </Form.Item>
        )}
        <Button type="primary" htmlType="submit" loading={busy}>
          Войти
        </Button>
      </Form>
    </Card>
  );
}
