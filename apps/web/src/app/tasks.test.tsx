import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw/http';
import { beforeEach, expect, it } from 'vitest';
import type { AuthSession } from '@system-integration/contracts';
import { server } from './test-server';

import { session, show, task, userId } from './tasks-test-fixture';

beforeEach(() => sessionStorage.clear());

it('preserves a failed intent across remount and retries the original key and payload', async () => {
  sessionStorage.clear();
  const received: { key: string | null; body: unknown }[] = [];
  server.use(
    http.post('http://status.test/api/tasks', async ({ request }) => {
      received.push({
        key: request.headers.get('Idempotency-Key'),
        body: await request.json(),
      });
      if (received.length === 1) return HttpResponse.error();
      return HttpResponse.json(task, { status: 200 });
    }),
  );
  const view = show();
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText('Название'), 'Проверка');
  await user.type(screen.getByLabelText('Описание'), 'Описание');
  await user.click(screen.getByRole('button', { name: 'Создать задание' }));
  await screen.findByText(/Результат отправки не подтверждён/);
  view.unmount();
  show();
  await user.click(
    await screen.findByRole('button', { name: 'Повторить отправку' }),
  );
  await screen.findByText('Задание создано.');
  expect(received).toHaveLength(2);
  expect(received[1]).toEqual(received[0]);
});

it('rejects empty form fields and submits one key for a double click, then a new key after success', async () => {
  const keys: (string | null)[] = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  server.use(
    http.post('http://status.test/api/tasks', async ({ request }) => {
      keys.push(request.headers.get('Idempotency-Key'));
      if (keys.length === 1) await held;
      return HttpResponse.json(task, { status: 201 });
    }),
  );
  show();
  const user = userEvent.setup();
  await user.click(
    await screen.findByRole('button', { name: 'Создать задание' }),
  );
  expect(keys).toHaveLength(0);
  await user.type(screen.getByLabelText('Название'), task.title);
  await user.type(screen.getByLabelText('Описание'), task.description);
  await user.dblClick(screen.getByRole('button', { name: 'Создать задание' }));
  await waitFor(() => expect(keys).toHaveLength(1));
  release();
  await screen.findByText('Задание создано.');
  await user.type(screen.getByLabelText('Название'), task.title);
  await user.type(screen.getByLabelText('Описание'), task.description);
  await user.click(
    await screen.findByRole('button', { name: /Создать задание/ }),
  );
  await waitFor(() => expect(keys).toHaveLength(2));
  expect(keys[0]).not.toBe(keys[1]);
});

it('keeps conflict intent unchanged and isolates it from another account', async () => {
  const saved = {
    key: crypto.randomUUID(),
    payload: { title: 'Исходное', description: 'Содержание' },
  };
  const storageKey = 'si-task-intent:' + userId + ':INITIATOR';
  sessionStorage.setItem(storageKey, JSON.stringify(saved));
  server.use(
    http.post(
      'http://status.test/api/tasks',
      () => new HttpResponse(null, { status: 409 }),
    ),
  );
  const view = show();
  const user = userEvent.setup();
  await user.click(
    await screen.findByRole('button', { name: 'Повторить отправку' }),
  );
  await screen.findByText(/Ключ уже использован с другим содержимым/);
  expect(JSON.parse(sessionStorage.getItem(storageKey)!)).toEqual(saved);
  view.unmount();
  show({ ...session, user: { ...session.user, id: crypto.randomUUID() } });
  await screen.findByRole('button', { name: 'Создать задание' });
  expect(screen.getByLabelText('Название')).toHaveValue('');
});

it('shows operator reads without creation and opens actual detail and history', async () => {
  show({ ...session, user: { ...session.user, role: 'OPERATOR' } });
  server.use(
    http.get('http://status.test/api/tasks', () =>
      HttpResponse.json({ items: [task], total: 1, page: 1, pageSize: 20 }),
    ),
    http.get('http://status.test/api/tasks/' + task.id, () =>
      HttpResponse.json(task),
    ),
    http.get('http://status.test/api/tasks/' + task.id + '/history', () =>
      HttpResponse.json([
        {
          id: crypto.randomUUID(),
          taskId: task.id,
          eventType: 'TASK_CREATED',
          authorId: userId,
          createdAt: task.createdAt,
        },
      ]),
    ),
  );
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: task.title }));
  expect(screen.queryByRole('button', { name: 'Создать задание' })).toBeNull();
  await screen.findByText('Доставка: Ожидает доставки');
  await screen.findByText(/Задание создано ·/);
  expect(screen.getByLabelText('ID владельца')).toBeVisible();
});

it('ignores a late committed POST response after switching accounts', async () => {
  let release!: () => void;
  let started = false;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  server.use(
    http.post('http://status.test/api/tasks', async () => {
      started = true;
      await held;
      return HttpResponse.json(task, { status: 201 });
    }),
  );
  const previous = show();
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText('Название'), task.title);
  await user.type(screen.getByLabelText('Описание'), task.description);
  await user.click(screen.getByRole('button', { name: 'Создать задание' }));
  await waitFor(() => expect(started).toBe(true));
  previous.unmount();
  show({
    ...session,
    user: { ...session.user, id: crypto.randomUUID(), login: 'initiator2' },
  });
  await screen.findByText('initiator2 · INITIATOR');
  release();
  await waitFor(() =>
    expect(screen.getByLabelText('Название')).toHaveValue(''),
  );
  expect(screen.queryByText('Задание создано.')).toBeNull();
  expect(
    sessionStorage.getItem('si-task-intent:' + userId + ':INITIATOR'),
  ).not.toBeNull();
});

it('retries failed registry reads and sends server pagination and search parameters', async () => {
  show();
  let failed = true;
  const queries: URLSearchParams[] = [];
  server.use(
    http.get('http://status.test/api/tasks', ({ request }) => {
      const params = new URL(request.url).searchParams;
      queries.push(params);
      if (failed) return new HttpResponse(null, { status: 503 });
      return HttpResponse.json({
        items: [task],
        total: 21,
        page: Number(params.get('page')),
        pageSize: 20,
      });
    }),
  );
  const user = userEvent.setup();
  await user.click(
    await screen.findByRole('button', { name: 'Повторить чтение' }),
  );
  failed = false;
  await user.click(
    await screen.findByRole('button', { name: 'Повторить чтение' }),
  );
  await screen.findByRole('button', { name: task.title });
  await user.click(screen.getByRole('button', { name: 'Page 2' }));
  await waitFor(() => expect(queries.at(-1)?.get('page')).toBe('2'));
  await user.type(screen.getByLabelText('Поиск по названию'), 'Поиск');
  await user.click(screen.getByRole('button', { name: 'Применить фильтры' }));
  await waitFor(() => expect(queries.at(-1)?.get('search')).toBe('Поиск'));
  expect(queries.at(-1)?.get('page')).toBe('1');
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

it('binds every task read to the displayed session and clears the old cache on mismatch', async () => {
  const operator: AuthSession = {
    user: { id: crypto.randomUUID(), login: 'operator1', role: 'OPERATOR' },
    csrfToken: 'B'.repeat(43),
  };
  const headers: { token: string | null; role: string | null }[] = [];
  const expected = (request: Request) => ({
    token: request.headers.get('X-Expected-Session'),
    role: request.headers.get('X-Expected-Role'),
  });
  const nextSession = deferred<void>();
  const historyResponse = deferred<void>();
  const historyStarted = deferred<AbortSignal>();
  let switched = false;
  const { client } = show();
  server.use(
    http.get('http://status.test/api/auth/me', async () => {
      if (!switched) return HttpResponse.json(session);
      await nextSession.promise;
      return HttpResponse.json(operator);
    }),
    http.get('http://status.test/api/tasks', ({ request }) => {
      const proof = expected(request);
      headers.push(proof);
      if (
        switched &&
        (proof.token !== operator.csrfToken ||
          proof.role !== operator.user.role)
      )
        return new HttpResponse(null, { status: 409 });
      return HttpResponse.json({
        items: [task],
        total: 1,
        page: 1,
        pageSize: 20,
      });
    }),
    http.get('http://status.test/api/tasks/' + task.id, ({ request }) => {
      headers.push(expected(request));
      return HttpResponse.json(task);
    }),
    http.get(
      'http://status.test/api/tasks/' + task.id + '/history',
      async ({ request }) => {
        headers.push(expected(request));
        historyStarted.resolve(request.signal);
        await historyResponse.promise;
        return HttpResponse.json([]);
      },
    ),
  );
  const user = userEvent.setup();
  try {
    await user.click(await screen.findByRole('button', { name: task.title }));
    const historySignal = await historyStarted.promise;
    await screen.findByRole('heading', { name: task.title });
    switched = true;
    await user.type(screen.getByLabelText('Поиск по названию'), 'after switch');
    await user.click(screen.getByRole('button', { name: 'Применить фильтры' }));
    await waitFor(() => expect(headers).toHaveLength(4));
    expect(headers).toEqual(
      Array(4).fill({ token: session.csrfToken, role: session.user.role }),
    );
    await waitFor(() => {
      expect(screen.queryByText('initiator1 · INITIATOR')).toBeNull();
      expect(client.getQueriesData({ queryKey: ['private'] })).toEqual([]);
      expect(historySignal.aborted).toBe(true);
    });
    nextSession.resolve();
    await screen.findByText('operator1 · OPERATOR');
    await waitFor(() =>
      expect(headers.at(-1)).toEqual({
        token: operator.csrfToken,
        role: operator.user.role,
      }),
    );
  } finally {
    nextSession.resolve();
    historyResponse.resolve();
  }
});
