import { useState } from 'react';
import type { ReactNode } from 'react';
import { Alert, Button, Card, Space, Typography } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { AuthSession, LoginInput } from '@system-integration/contracts';
import {
  AuthError,
  sessionQuery,
  signIn,
  signOut,
} from '../../entities/session';
import { SignInForm } from '../../features/sign-in';

function loginErrorMessage(cause: unknown) {
  if (cause instanceof AuthError) {
    switch (cause.status) {
      case 401:
        return 'Неверный логин или пароль.';
      case 409:
        return 'Сессия изменилась. Обновите страницу и проверьте вход.';
      case 429:
        return 'Слишком много попыток входа. Подождите немного и попробуйте снова.';
    }
  }
  return 'Вход недоступен. Повторите попытку.';
}

export function AuthPanel({
  renderPrivate,
}: {
  renderPrivate?: (session: AuthSession) => ReactNode;
}) {
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const session = useQuery(sessionQuery(client, !busy));

  async function login(input: LoginInput) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await signIn(client, input);
    } catch (cause) {
      setError(loginErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  async function logout(expected: AuthSession) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await signOut(client, expected);
    } catch {
      setError('Сервер не подтвердил выход. Повторите попытку.');
    } finally {
      setBusy(false);
    }
  }

  if (session.isPending) return <p role="status">Проверяем сессию…</p>;

  const current = session.data;
  if (current) {
    const { user } = current;
    const initiator = user.role === 'INITIATOR';
    return (
      <Card
        title={
          <Typography.Title level={2}>
            {initiator ? 'Кабинет инициатора' : 'Кабинет оператора'}
          </Typography.Title>
        }
      >
        <Space orientation="vertical" style={{ width: '100%', minWidth: 0 }}>
          <Typography.Text>
            {user.login} · {user.role}
          </Typography.Text>
          {error && <Alert type="error" title={error} showIcon />}
          <Button onClick={() => void logout(current)} loading={busy}>
            Выйти
          </Button>
          {renderPrivate?.(current)}
        </Space>
      </Card>
    );
  }

  return (
    <SignInForm
      busy={busy}
      error={
        error ?? (session.isError ? 'Сервис авторизации недоступен.' : null)
      }
      onSubmit={(input) => void login(input)}
    />
  );
}
