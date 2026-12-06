import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw/http';
import { beforeEach, expect, it } from 'vitest';
import { server } from './test-server';
import { show, task } from './tasks-test-fixture';

beforeEach(() => sessionStorage.clear());

it('shows delivery status without claiming execution', async () => {
  show(undefined, () =>
    server.use(
      http.get('http://status.test/api/tasks', () =>
        HttpResponse.json({
          items: [{ ...task, deliveryStatus: 'DELIVERED' }],
          total: 1,
          page: 1,
          pageSize: 20,
        }),
      ),
    ),
  );
  await screen.findByRole('heading', { name: 'Кабинет инициатора' });
  await screen.findByText(/Доставлено/);
  expect(screen.getByText(/Не подтверждено/)).toBeInTheDocument();
});

it('shows safe delivery attempts in the task card', async () => {
  show(undefined, () =>
    server.use(
      http.get('http://status.test/api/tasks', () =>
        HttpResponse.json({ items: [task], total: 1, page: 1, pageSize: 20 }),
      ),
      http.get('http://status.test/api/tasks/' + task.id, () =>
        HttpResponse.json(task),
      ),
      http.get('http://status.test/api/tasks/' + task.id + '/history', () =>
        HttpResponse.json([]),
      ),
      http.get('http://status.test/api/tasks/' + task.id + '/attempts', () =>
        HttpResponse.json([
          {
            id: crypto.randomUUID(),
            attemptNumber: 1,
            trigger: 'AUTOMATIC',
            status: 'LEASE_EXPIRED',
            startedAt: new Date().toISOString(),
            finishedAt: new Date().toISOString(),
            httpStatus: null,
            errorCode: 'LEASE_EXPIRED',
          },
        ]),
      ),
    ),
  );
  await userEvent.click(
    await screen.findByRole('button', { name: task.title }),
  );
  await screen.findByText(/LEASE_EXPIRED/);
});

it('refreshes an open card and its delivery attempts', async () => {
  let delivered = false;
  show(undefined, () =>
    server.use(
      http.get('http://status.test/api/tasks', () =>
        HttpResponse.json({ items: [task], total: 1, page: 1, pageSize: 20 }),
      ),
      http.get('http://status.test/api/tasks/' + task.id, () =>
        HttpResponse.json({
          ...task,
          deliveryStatus: delivered ? 'DELIVERED' : 'PENDING',
        }),
      ),
      http.get('http://status.test/api/tasks/' + task.id + '/history', () =>
        HttpResponse.json([]),
      ),
      http.get('http://status.test/api/tasks/' + task.id + '/attempts', () =>
        HttpResponse.json(
          delivered
            ? [
                {
                  id: crypto.randomUUID(),
                  attemptNumber: 1,
                  trigger: 'AUTOMATIC',
                  status: 'ACKNOWLEDGED',
                  startedAt: new Date().toISOString(),
                  finishedAt: new Date().toISOString(),
                  httpStatus: 202,
                  errorCode: null,
                },
              ]
            : [],
        ),
      ),
    ),
  );
  await userEvent.click(
    await screen.findByRole('button', { name: task.title }),
  );
  await screen.findByText('Доставка: Ожидает доставки');
  delivered = true;
  await userEvent.click(
    screen.getByRole('button', { name: 'Обновить доставку' }),
  );
  await screen.findByText('Доставка: Доставлено');
  await screen.findByText(/ACKNOWLEDGED/);
});
