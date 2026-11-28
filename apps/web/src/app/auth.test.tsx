import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw/http';
import { expect, it } from 'vitest';
import { privateQueryKey } from '../entities/session';
import { HomePage } from '../pages/home';
import { server } from './test-server';

const auth = 'http://status.test/api/auth';
const initiator = {
  user: {
    id: '74d05c4a-b3d4-4837-8442-c7f35affd3c8',
    login: 'initiator1',
    role: 'INITIATOR',
  },
  csrfToken: 'A'.repeat(43),
} as const;
const operator = {
  user: {
    id: '08aa540a-5ca4-4742-b7e2-173eb25d8712',
    login: 'operator1',
    role: 'OPERATOR',
  },
  csrfToken: 'B'.repeat(43),
} as const;
const privateData = [...privateQueryKey, 'example'];

function renderHome() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  render(
    <QueryClientProvider client={client}>
      <HomePage />
    </QueryClientProvider>,
  );
  return client;
}

it('shows the sign-in form when there is no session', async () => {
  server.use(
    http.get(auth + '/me', () => new HttpResponse(null, { status: 401 })),
  );
  renderHome();
  expect(await screen.findByRole('button', { name: 'Войти' })).toBeEnabled();
  expect(screen.getByLabelText('Логин')).toBeVisible();
  expect(screen.getByLabelText('Пароль')).toBeVisible();
});

it('restores the operator cabinet after confirming the session', async () => {
  server.use(http.get(auth + '/me', () => HttpResponse.json(operator)));
  renderHome();
  expect(
    screen.queryByRole('heading', { name: 'Кабинет оператора' }),
  ).toBeNull();
  expect(
    await screen.findByRole('heading', { name: 'Кабинет оператора' }),
  ).toBeVisible();
  expect(
    screen.queryByRole('heading', { name: 'Кабинет инициатора' }),
  ).toBeNull();
});

async function enter(login: string, password = 'demo-password') {
  await screen.findByRole('button', { name: 'Войти' });
  const user = userEvent.setup();
  await user.type(screen.getByLabelText('Логин'), login);
  await user.type(screen.getByLabelText('Пароль'), password);
  await user.click(screen.getByRole('button', { name: 'Войти' }));
}

it('signs in both roles and cancels private requests before switching accounts', async () => {
  let session: typeof initiator | typeof operator | null = null;
  server.use(
    http.get(auth + '/me', () =>
      session
        ? HttpResponse.json(session)
        : new HttpResponse(null, { status: 401 }),
    ),
    http.post(auth + '/login', async ({ request }) => {
      const input: unknown = await request.json();
      if (typeof input !== 'object' || !input || !('login' in input)) {
        return new HttpResponse(null, { status: 400 });
      }
      session = input.login === 'initiator1' ? initiator : operator;
      return HttpResponse.json(session);
    }),
    http.post(auth + '/logout', ({ request }) => {
      if (request.headers.get('X-CSRF-Token') !== session?.csrfToken) {
        return new HttpResponse(null, { status: 403 });
      }
      session = null;
      return new HttpResponse(null, { status: 204 });
    }),
  );

  const client = renderHome();
  await enter('initiator1');
  expect(
    await screen.findByRole('heading', { name: 'Кабинет инициатора' }),
  ).toBeVisible();
  expect(
    screen.queryByRole('heading', { name: 'Кабинет оператора' }),
  ).toBeNull();
  client.setQueryData(privateData, 'initiator data');
  let aborted = false;
  const pending = client
    .fetchQuery({
      queryKey: [...privateQueryKey, 'pending'],
      queryFn: ({ signal }) =>
        new Promise<string>((resolve) => {
          signal.addEventListener(
            'abort',
            () => {
              aborted = true;
              resolve('private response');
            },
            { once: true },
          );
        }),
    })
    .catch(() => undefined);

  await userEvent.click(screen.getByRole('button', { name: 'Выйти' }));
  expect(await screen.findByRole('button', { name: 'Войти' })).toBeVisible();
  expect(aborted).toBe(true);
  await pending;
  expect(client.getQueryData(privateData)).toBeUndefined();
  expect(client.getQueryData([...privateQueryKey, 'pending'])).toBeUndefined();
  expect(
    JSON.stringify(
      client
        .getQueryCache()
        .getAll()
        .map((query) => query.state.data),
    ),
  ).not.toContain(initiator.csrfToken);

  await enter('operator1');
  expect(
    await screen.findByRole('heading', { name: 'Кабинет оператора' }),
  ).toBeVisible();
  expect(screen.queryByText(/initiator1/)).toBeNull();
  expect(client.getQueryData(privateData)).toBeUndefined();
});

it.each([
  [401, 'Неверный логин или пароль.'],
  [429, 'Слишком много попыток входа. Подождите немного и попробуйте снова.'],
  [503, 'Вход недоступен. Повторите попытку.'],
])('explains a failed login with status %s', async (status, message) => {
  server.use(
    http.post(auth + '/login', () => new HttpResponse(null, { status })),
  );
  renderHome();
  await enter('initiator1', 'wrong');
  expect(await screen.findByText(message)).toBeVisible();
  expect(
    screen.queryByRole('heading', { name: 'Кабинет инициатора' }),
  ).toBeNull();
});

it('reconciles a login conflict with the currently authenticated browser session', async () => {
  let session: typeof operator | null = null;
  let posts = 0;
  server.use(
    http.get(auth + '/me', () =>
      session
        ? HttpResponse.json(session)
        : new HttpResponse(null, { status: 401 }),
    ),
    http.post(auth + '/login', () => {
      posts += 1;
      session = operator;
      return new HttpResponse(null, { status: 409 });
    }),
  );
  renderHome();
  await enter('initiator1');
  expect(await screen.findByText('operator1 · OPERATOR')).toBeVisible();
  expect(posts).toBe(1);
  expect(screen.queryByRole('alert')).toBeNull();
});

it.each([401, 503])('handles a re-entry check returning %s', async (status) => {
  let posts = 0;
  let restored = false;
  server.use(
    http.get(auth + '/me', () =>
      restored
        ? HttpResponse.json(initiator)
        : new HttpResponse(null, { status: posts ? status : 401 }),
    ),
    http.post(auth + '/login', ({ request }) => {
      posts += 1;
      restored = request.headers.get('X-Session-Reentry') === 'true';
      return restored
        ? HttpResponse.json(initiator)
        : new HttpResponse(null, { status: 409 });
    }),
  );
  renderHome();
  await enter('initiator1');
  if (status === 401) {
    expect(await screen.findByText('initiator1 · INITIATOR')).toBeVisible();
    expect(posts).toBe(2);
  } else {
    expect(
      await screen.findByText('Вход недоступен. Повторите попытку.'),
    ).toBeVisible();
    expect(posts).toBe(1);
  }
});

it('drops private data and cancels pending work when the same session loses its role', async () => {
  server.use(http.get(auth + '/me', () => HttpResponse.json(operator)));
  const client = renderHome();
  await screen.findByRole('heading', { name: 'Кабинет оператора' });

  client.setQueryDefaults(privateQueryKey, { gcTime: Infinity });
  client.setQueryData(privateData, 'operator data');
  expect(client.getQueryData(privateData)).toBe('operator data');
  const pendingKey = [...privateQueryKey, 'pending'];
  let finish!: (value: string) => void;
  const reply = new Promise<string>((resolve) => {
    finish = resolve;
  });
  let requestSignal: AbortSignal | undefined;
  const pending = client
    .fetchQuery({
      queryKey: pendingKey,
      queryFn: ({ signal }) => {
        requestSignal = signal;
        return reply;
      },
    })
    .catch(() => undefined);
  server.use(
    http.get(auth + '/me', () =>
      HttpResponse.json({
        ...operator,
        user: { ...operator.user, role: 'INITIATOR' },
      }),
    ),
  );

  try {
    await act(() => client.refetchQueries({ queryKey: ['session'] }));
    await screen.findByRole('heading', { name: 'Кабинет инициатора' });
    expect(requestSignal?.aborted).toBe(true);
    expect(client.getQueryState(privateData)).toBeUndefined();
  } finally {
    finish('late operator response');
    await pending;
  }
  expect(client.getQueryState(pendingKey)).toBeUndefined();
});

it('returns to sign-in and clears private data when me reports expiry', async () => {
  server.use(http.get(auth + '/me', () => HttpResponse.json(initiator)));
  const client = renderHome();
  expect(
    await screen.findByRole('heading', { name: 'Кабинет инициатора' }),
  ).toBeVisible();
  client.setQueryData(privateData, 'old data');
  server.use(
    http.get(auth + '/me', () => new HttpResponse(null, { status: 401 })),
  );
  await act(() => client.refetchQueries({ queryKey: ['session'] }));
  expect(await screen.findByRole('button', { name: 'Войти' })).toBeVisible();
  expect(client.getQueryData(privateData)).toBeUndefined();
});

it('shows initial auth unavailability and keeps an unconfirmed logout recoverable', async () => {
  server.use(http.get(auth + '/me', () => HttpResponse.error()));
  const client = renderHome();
  expect(
    await screen.findByText('Сервис авторизации недоступен.'),
  ).toBeVisible();
  server.use(
    http.get(auth + '/me', () => HttpResponse.json(operator)),
    http.post(auth + '/logout', () => new HttpResponse(null, { status: 503 })),
  );
  await act(() => client.refetchQueries({ queryKey: ['session'] }));
  expect(
    await screen.findByRole('heading', { name: 'Кабинет оператора' }),
  ).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: 'Выйти' }));
  expect(
    await screen.findByText('Сервер не подтвердил выход. Повторите попытку.'),
  ).toBeVisible();
  expect(
    screen.getByRole('heading', { name: 'Кабинет оператора' }),
  ).toBeVisible();
});
