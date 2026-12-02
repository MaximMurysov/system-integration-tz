import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw/http';
import { describe, expect, it } from 'vitest';
import { server } from './test-server';
import { session, show, task, userId } from './tasks-test-fixture';

describe('execution statuses and inbox history', () => {
  it('renders SUCCEEDED and REJECTED execution statuses and external history entries', async () => {
    const user = userEvent.setup();
    const succeededTask = {
      ...task,
      id: crypto.randomUUID(),
      title: 'Выполненное задание',
      deliveryStatus: 'DELIVERED',
      executionStatus: 'SUCCEEDED',
    };
    const rejectedTask = {
      ...task,
      id: crypto.randomUUID(),
      title: 'Отклонённое задание',
      deliveryStatus: 'DELIVERED',
      executionStatus: 'REJECTED',
    };
    const executionId = crypto.randomUUID();
    const acceptedEventId = crypto.randomUUID();
    const succeededEventId = crypto.randomUUID();
    const rejectedEventId = crypto.randomUUID();
    let historyCalls = 0;
    const requestedExecutionStatuses: (string | null)[] = [];

    show(session, () => {
      server.use(
        http.get('http://status.test/api/tasks', ({ request }) => {
          const url = new URL(request.url);
          const statusFilter = url.searchParams.get('executionStatus');
          requestedExecutionStatuses.push(statusFilter);
          const items = [succeededTask, rejectedTask].filter(
            (item) => !statusFilter || item.executionStatus === statusFilter,
          );
          return HttpResponse.json({
            items,
            total: items.length,
            page: 1,
            pageSize: 20,
          });
        }),
        http.get(`http://status.test/api/tasks/${succeededTask.id}`, () =>
          HttpResponse.json(succeededTask),
        ),
        http.get(
          `http://status.test/api/tasks/${succeededTask.id}/history`,
          () => {
            historyCalls += 1;
            return HttpResponse.json([
              {
                id: crypto.randomUUID(),
                taskId: succeededTask.id,
                eventType: 'TASK_CREATED',
                authorId: userId,
                createdAt: new Date().toISOString(),
              },
              {
                id: crypto.randomUUID(),
                taskId: succeededTask.id,
                eventType: 'EXTERNAL_ACCEPTED',
                externalEventId: acceptedEventId,
                version: 1,
                occurredAt: new Date().toISOString(),
                createdAt: new Date().toISOString(),
              },
              {
                id: crypto.randomUUID(),
                taskId: succeededTask.id,
                eventType: 'EXECUTION_SUCCEEDED',
                externalEventId: succeededEventId,
                version: 2,
                executionId,
                occurredAt: new Date().toISOString(),
                createdAt: new Date().toISOString(),
              },
            ]);
          },
        ),
        http.get(`http://status.test/api/tasks/${rejectedTask.id}`, () =>
          HttpResponse.json(rejectedTask),
        ),
        http.get(
          `http://status.test/api/tasks/${rejectedTask.id}/history`,
          () =>
            HttpResponse.json([
              {
                id: crypto.randomUUID(),
                taskId: rejectedTask.id,
                eventType: 'TASK_CREATED',
                authorId: userId,
                createdAt: new Date().toISOString(),
              },
              {
                id: crypto.randomUUID(),
                taskId: rejectedTask.id,
                eventType: 'EXECUTION_REJECTED',
                externalEventId: rejectedEventId,
                version: 2,
                errorCode: 'REJECTED_BY_SCENARIO',
                occurredAt: new Date().toISOString(),
                createdAt: new Date().toISOString(),
              },
            ]),
        ),
      );
    });

    const succeededBtn = await screen.findByRole(
      'button',
      { name: 'Выполненное задание' },
      { timeout: 4000 },
    );
    expect(succeededBtn.closest('li')).toHaveTextContent(
      'Доставлено · Выполнено',
    );
    const rejectedBtn = screen.getByRole('button', {
      name: 'Отклонённое задание',
    });
    expect(rejectedBtn.closest('li')).toHaveTextContent(
      'Доставлено · Отклонено внешней системой',
    );

    await user.click(succeededBtn);
    expect(
      await screen.findByText('Исполнение: Выполнено'),
    ).toBeInTheDocument();
    expect(
      await screen.findByText(/Принято внешней системой/),
    ).toBeInTheDocument();
    expect(
      await screen.findByText(new RegExp(`ID исполнения: ${executionId}`)),
    ).toBeInTheDocument();

    const callsBeforeRefresh = historyCalls;
    await user.click(screen.getByRole('button', { name: 'Обновить доставку' }));
    expect(historyCalls).toBeGreaterThan(callsBeforeRefresh);

    await user.click(rejectedBtn);
    expect(
      await screen.findByText('Исполнение: Отклонено внешней системой'),
    ).toBeInTheDocument();
    expect(
      await screen.findByText(/Код: REJECTED_BY_SCENARIO/),
    ).toBeInTheDocument();

    await user.click(screen.getByLabelText('Исполнение'));
    await user.click(await screen.findByTitle('Выполнено'));
    await user.click(screen.getByRole('button', { name: 'Применить фильтры' }));
    await waitFor(() =>
      expect(requestedExecutionStatuses).toContain('SUCCEEDED'),
    );
  });
});
