import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw/http';
import { afterEach, describe, expect, it } from 'vitest';
import { HomePage } from '../pages/home';
import { server } from './test-server';

const csrf = 'A'.repeat(43);
const operatorSession = {
  user: {
    id: '11111111-1111-4111-8111-111111111111',
    login: 'operator1',
    role: 'OPERATOR' as const,
  },
  csrfToken: csrf,
};
const initiatorSession = {
  user: {
    id: '22222222-2222-4222-8222-222222222222',
    login: 'initiator1',
    role: 'INITIATOR' as const,
  },
  csrfToken: csrf,
};

function renderHome() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <HomePage />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  server.resetHandlers();
});

describe('F08 UI: EmulatorPanel, filters, unified timeline (T04, T05, T07)', () => {
  it('T04: renders EmulatorPanel counters for OPERATOR, submits scenario with CSRF, resets to NORMAL, and hides for INITIATOR', async () => {
    const user = userEvent.setup();
    const posted: { body: unknown; csrfHeader: string | null }[] = [];

    server.use(
      http.get('http://status.test/api/auth/me', () =>
        HttpResponse.json(operatorSession),
      ),
      http.get('http://status.test/api/operator/emulator/state', () =>
        HttpResponse.json({
          totals: { operations: 7, executions: 5, events: 11 },
          activeScenario: null,
          recentScenarios: [],
          recentOperations: [
            {
              operationId: '44444444-4444-4444-8444-444444444444',
              title: 'Операция из эмулятора',
              status: 'SUCCEEDED',
              scenario: 'NORMAL',
              executionCount: 1,
              createdAt: '2026-12-02T10:00:00.000Z',
            },
          ],
          recentExecutions: [],
          recentEvents: [],
        }),
      ),
      http.post(
        'http://status.test/api/operator/emulator/scenarios',
        async ({ request }) => {
          posted.push({
            body: await request.json(),
            csrfHeader: request.headers.get('x-csrf-token'),
          });
          return HttpResponse.json({ configured: true });
        },
      ),
    );

    const view = renderHome();
    await screen.findByText('Панель управления эмулятором (D08)');
    await screen.findByText('Операция из эмулятора');
    expect(screen.getByText(/Исполнений: 1/)).toBeVisible();

    await user.click(
      screen.getByRole('button', { name: 'Применить сценарий' }),
    );
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]?.csrfHeader).toBe(csrf);

    await user.click(screen.getByRole('button', { name: 'Сбросить в NORMAL' }));
    await waitFor(() => expect(posted).toHaveLength(2));
    expect(posted[1]?.body).toEqual({ mode: 'NORMAL', count: 1, delayMs: 0 });
    view.unmount();

    server.use(
      http.get('http://status.test/api/auth/me', () =>
        HttpResponse.json(initiatorSession),
      ),
    );
    renderHome();
    await screen.findByText('Кабинет инициатора');
    expect(
      screen.queryByText('Панель управления эмулятором (D08)'),
    ).not.toBeInTheDocument();
  });

  it('T04: isolates EMULATOR_CONTROL_DISABLED and EXTERNAL_UNAVAILABLE errors with retry', async () => {
    const user = userEvent.setup();
    let calls = 0;
    server.use(
      http.get('http://status.test/api/auth/me', () =>
        HttpResponse.json(operatorSession),
      ),
      http.get('http://status.test/api/operator/emulator/state', () => {
        calls += 1;
        return HttpResponse.json(
          {
            code:
              calls === 1
                ? 'EXTERNAL_UNAVAILABLE'
                : 'EMULATOR_CONTROL_DISABLED',
          },
          { status: 503 },
        );
      }),
    );

    renderHome();
    await screen.findByText(/Эмулятор внешней системы временно недоступен/);
    await user.click(screen.getByRole('button', { name: 'Повторить чтение' }));
    await screen.findByText(/EMULATOR_CONTROL_ENABLED=false/);
    expect(screen.getByText('Очередь проблем')).toBeVisible();
  });

  it('T05: validates ownerId UUID, clears incident search via allowClear, and resets filters', async () => {
    const user = userEvent.setup();
    const taskQueries: string[] = [];
    const incidentQueries: string[] = [];

    server.use(
      http.get('http://status.test/api/auth/me', () =>
        HttpResponse.json(operatorSession),
      ),
      http.get('http://status.test/api/tasks', ({ request }) => {
        taskQueries.push(new URL(request.url).search);
        return HttpResponse.json({
          items: [],
          total: 0,
          page: 1,
          pageSize: 20,
        });
      }),
      http.get('http://status.test/api/operator/incidents', ({ request }) => {
        incidentQueries.push(new URL(request.url).search);
        return HttpResponse.json({
          items: [],
          total: 0,
          page: 1,
          pageSize: 20,
        });
      }),
    );

    renderHome();
    await screen.findByText('Заданий нет.');
    await screen.findByText('Инцидентов нет.');

    const ownerInput = screen.getByLabelText('ID владельца');
    await user.type(ownerInput, 'not-a-uuid');
    await user.click(screen.getByRole('button', { name: 'Применить фильтры' }));
    await screen.findByText('Введите корректный UUID владельца.');
    expect(taskQueries.some((q) => q.includes('not-a-uuid'))).toBe(false);

    await user.clear(ownerInput);
    await user.type(screen.getByLabelText('Поиск по названию'), 'Нет');
    await user.click(screen.getByRole('button', { name: 'Применить фильтры' }));
    await screen.findByText('По выбранным фильтрам заданий не найдено.');
    await user.click(screen.getByRole('button', { name: 'Сбросить фильтры' }));
    expect(
      screen.queryByText('По выбранным фильтрам заданий не найдено.'),
    ).not.toBeInTheDocument();

    const incidentSearch = screen.getByLabelText('Поиск по инцидентам');
    await user.type(incidentSearch, 'Сбой{enter}');
    await screen.findByText('По выбранным фильтрам инцидентов не найдено.');
    expect(incidentQueries.at(-1)).toContain('search=');

    const clearBtn = document.querySelector(
      '.ant-input-clear-icon',
    ) as HTMLElement;
    expect(clearBtn).not.toBeNull();
    await user.click(clearBtn);
    await screen.findByText('Инцидентов нет.');
    expect(incidentQueries.at(-1)).not.toContain('search=');
  });

  it('T07: shows unified timeline and local retry on partial read error in TaskCard', async () => {
    const user = userEvent.setup();
    const taskId = '55555555-5555-4555-8555-555555555555';
    const taskBody = {
      id: taskId,
      operationId: '66666666-6666-4666-8666-666666666666',
      ownerId: initiatorSession.user.id,
      title: 'Задача с хронологией',
      description: 'Тест timeline',
      deliveryStatus: 'DELIVERED',
      executionStatus: 'NOT_CONFIRMED',
      incidentStatus: 'NONE',
      createdAt: '2026-12-02T10:00:00.000Z',
      updatedAt: '2026-12-02T10:00:00.000Z',
    };
    let attemptsCalls = 0;

    server.use(
      http.get('http://status.test/api/auth/me', () =>
        HttpResponse.json(initiatorSession),
      ),
      http.get('http://status.test/api/tasks', () =>
        HttpResponse.json({
          items: [taskBody],
          total: 1,
          page: 1,
          pageSize: 20,
        }),
      ),
      http.get(`http://status.test/api/tasks/${taskId}`, () =>
        HttpResponse.json(taskBody),
      ),
      http.get(`http://status.test/api/tasks/${taskId}/history`, () =>
        HttpResponse.json([
          {
            id: '77777777-7777-4777-8777-777777777777',
            taskId,
            eventType: 'TASK_CREATED',
            authorId: initiatorSession.user.id,
            createdAt: '2026-12-02T10:00:00.000Z',
          },
        ]),
      ),
      http.get(`http://status.test/api/tasks/${taskId}/attempts`, () => {
        attemptsCalls += 1;
        if (attemptsCalls === 1) return new HttpResponse(null, { status: 500 });
        return HttpResponse.json([
          {
            id: '88888888-8888-4888-8888-888888888888',
            attemptNumber: 1,
            trigger: 'AUTOMATIC',
            status: 'ACKNOWLEDGED',
            startedAt: '2026-12-02T10:01:00.000Z',
            finishedAt: '2026-12-02T10:01:01.000Z',
            httpStatus: 202,
            errorCode: null,
          },
        ]);
      }),
    );

    renderHome();
    await user.click(
      await screen.findByRole('button', { name: 'Задача с хронологией' }),
    );
    await screen.findByText(
      /Доставлено во внешнюю систему, ожидается результат/,
    );
    await screen.findByText(/Задание создано ·/);
    await screen.findByText('История попыток недоступна.');

    await user.click(screen.getByRole('button', { name: 'Повторить попытки' }));
    await screen.findByText(/Попытка 1 \(Авто\) · ACKNOWLEDGED/);
  });
});
