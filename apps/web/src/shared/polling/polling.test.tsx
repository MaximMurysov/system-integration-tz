import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw/http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IncidentDetail, Task } from '@system-integration/contracts';
import { server } from '../../app/test-server';
import { incidentDetailQuery } from '../../entities/incident';
import { isTerminalExecution, taskDetailQuery } from '../../entities/task';
import { HomePage } from '../../pages/home';
import {
  ACTIVE_CARD_POLL_MS,
  EMULATOR_POLL_MS,
  LIST_POLL_MS,
  TERMINAL_CARD_POLL_MS,
} from './index';

const csrf = 'A'.repeat(43);
const initiatorSession = {
  user: {
    id: '22222222-2222-4222-8222-222222222222',
    login: 'initiator1',
    role: 'INITIATOR' as const,
  },
  csrfToken: csrf,
};
const operatorSession = {
  user: {
    id: '11111111-1111-4111-8111-111111111111',
    login: 'operator1',
    role: 'OPERATOR' as const,
  },
  csrfToken: csrf,
};

const baseTask: Task = {
  id: '55555555-5555-4555-8555-555555555555',
  operationId: '66666666-6666-4666-8666-666666666666',
  ownerId: initiatorSession.user.id,
  title: 'Задача polling',
  description: 'Проверка таймера',
  deliveryStatus: 'DELIVERED',
  executionStatus: 'NOT_CONFIRMED',
  incidentStatus: 'NONE',
  createdAt: '2026-12-02T10:00:00.000Z',
  updatedAt: '2026-12-02T10:00:00.000Z',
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
  vi.useRealTimers();
  server.resetHandlers();
});

describe('Managed polling (T06)', () => {
  it('polls task list on timer to update status without manual click and stops when switch is turned off', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let taskCalls = 0;

    server.use(
      http.get('http://status.test/api/auth/me', () =>
        HttpResponse.json(initiatorSession),
      ),
      http.get('http://status.test/api/tasks', () => {
        taskCalls += 1;
        const executionStatus =
          taskCalls >= 2 ? ('SUCCEEDED' as const) : ('NOT_CONFIRMED' as const);
        return HttpResponse.json({
          items: [{ ...baseTask, executionStatus }],
          total: 1,
          page: 1,
          pageSize: 20,
        });
      }),
    );

    renderHome();
    await screen.findByText('Задача polling');
    expect(screen.getByText('Не подтверждено')).toBeVisible();
    expect(taskCalls).toBe(1);

    await vi.advanceTimersByTimeAsync(LIST_POLL_MS + 100);
    await waitFor(() => expect(taskCalls).toBeGreaterThanOrEqual(2));
    await screen.findByText('Выполнено');

    const toggle = screen.getByRole('switch', { name: 'Автообновление' });
    fireEvent.click(toggle);
    expect(toggle).not.toBeChecked();

    const callsAfterDisable = taskCalls;
    await vi.advanceTimersByTimeAsync(LIST_POLL_MS * 2 + 500);
    expect(taskCalls).toBe(callsAfterDisable);
  });

  it('stops background polling on EMULATOR_CONTROL_DISABLED (503)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let emulatorCalls = 0;

    server.use(
      http.get('http://status.test/api/auth/me', () =>
        HttpResponse.json(operatorSession),
      ),
      http.get('http://status.test/api/operator/emulator/state', () => {
        emulatorCalls += 1;
        return HttpResponse.json(
          { code: 'EMULATOR_CONTROL_DISABLED' },
          { status: 503 },
        );
      }),
    );

    renderHome();
    await screen.findByText(/EMULATOR_CONTROL_ENABLED=false/);
    expect(emulatorCalls).toBe(1);

    await vi.advanceTimersByTimeAsync(EMULATOR_POLL_MS * 2 + 500);
    expect(emulatorCalls).toBe(1);
  });

  it('switches card detail polling from 3s to 10s when execution reaches a terminal status', () => {
    const taskOpts = taskDetailQuery(initiatorSession, baseTask.id, (data) =>
      data && isTerminalExecution(data.executionStatus)
        ? TERMINAL_CARD_POLL_MS
        : ACTIVE_CARD_POLL_MS,
    );
    const taskFn = taskOpts.refetchInterval as (query: {
      state: { data?: Task };
    }) => number | false;
    expect(taskFn({ state: { data: baseTask } })).toBe(ACTIVE_CARD_POLL_MS);
    expect(
      taskFn({
        state: { data: { ...baseTask, executionStatus: 'SUCCEEDED' } },
      }),
    ).toBe(TERMINAL_CARD_POLL_MS);
    expect(
      taskFn({ state: { data: { ...baseTask, executionStatus: 'REJECTED' } } }),
    ).toBe(TERMINAL_CARD_POLL_MS);

    const incOpts = incidentDetailQuery(operatorSession, baseTask.id, (data) =>
      data && isTerminalExecution(data.incident.executionStatus)
        ? TERMINAL_CARD_POLL_MS
        : ACTIVE_CARD_POLL_MS,
    );
    const incFn = incOpts.refetchInterval as (query: {
      state: { data?: IncidentDetail };
    }) => number | false;
    const makeDetail = (executionStatus: Task['executionStatus']) =>
      ({
        incident: { executionStatus },
      }) as IncidentDetail;
    expect(incFn({ state: { data: makeDetail('NOT_CONFIRMED') } })).toBe(
      ACTIVE_CARD_POLL_MS,
    );
    expect(incFn({ state: { data: makeDetail('SUCCEEDED') } })).toBe(
      TERMINAL_CARD_POLL_MS,
    );
  });
});
