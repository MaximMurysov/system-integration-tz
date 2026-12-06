import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw/http';
import { beforeEach, expect, it } from 'vitest';
import type {
  AuthSession,
  IncidentDetail,
  ReconciliationRecord,
} from '@system-integration/contracts';
import { server } from './test-server';
import { session as initiatorSession, show, task } from './tasks-test-fixture';

const operatorId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const operatorSession: AuthSession = {
  user: { id: operatorId, login: 'operator', role: 'OPERATOR' },
  csrfToken: 'B'.repeat(43),
};

function makeDetail(
  overrides: Partial<IncidentDetail['incident']> = {},
  reconciliations: ReconciliationRecord[] = [],
): IncidentDetail {
  const now = new Date().toISOString();
  return {
    incident: {
      taskId: overrides.taskId ?? crypto.randomUUID(),
      operationId: overrides.operationId ?? crypto.randomUUID(),
      ownerId: initiatorSession.user.id,
      title: 'Сверка задания',
      description: 'Описание для сверки',
      executionStatus: 'NOT_CONFIRMED',
      deliveryStatus: 'FAILED',
      incidentStatus: 'OPEN',
      incidentReasonCode: 'DELIVERY_FAILED',
      attemptCount: 5,
      lastErrorCode: 'DROP_RESPONSE',
      incidentOpenedAt: now,
      incidentResolvedAt: null,
      incidentClosedAt: null,
      incidentClosedById: null,
      incidentCloseReason: null,
      confirmedAt: null,
      externalExecutionId: null,
      externalErrorCode: null,
      canManualRetry: true,
      canCloseIncident: true,
      createdAt: now,
      updatedAt: now,
      ...overrides,
    },
    auditLog: [],
    protocolErrors: [],
    reconciliations,
  };
}

function toSummary(detail: IncidentDetail) {
  const { incident } = detail;
  return {
    taskId: incident.taskId,
    operationId: incident.operationId,
    ownerId: incident.ownerId,
    title: incident.title,
    executionStatus: incident.executionStatus,
    deliveryStatus: incident.deliveryStatus,
    incidentStatus: incident.incidentStatus,
    incidentReasonCode: incident.incidentReasonCode,
    attemptCount: incident.attemptCount,
    lastErrorCode: incident.lastErrorCode,
    incidentOpenedAt: incident.incidentOpenedAt,
    incidentResolvedAt: incident.incidentResolvedAt,
    incidentClosedAt: incident.incidentClosedAt,
    incidentClosedById: incident.incidentClosedById,
    incidentCloseReason: incident.incidentCloseReason,
    confirmedAt: incident.confirmedAt,
    createdAt: incident.createdAt,
    updatedAt: incident.updatedAt,
  };
}

function makeRecord(
  taskId: string,
  operationId: string,
  overrides: Partial<ReconciliationRecord> = {},
): ReconciliationRecord {
  return {
    id: crypto.randomUUID(),
    taskId,
    operationId,
    actorId: operatorId,
    actorLogin: 'operator',
    externalState: 'SUCCEEDED',
    outcome: 'RESTORED_TERMINAL',
    discrepancyCode: 'LOST_TERMINAL_RESULT',
    executionStatusBefore: 'NOT_CONFIRMED',
    executionStatusAfter: 'SUCCEEDED',
    deliveryStatusBefore: 'FAILED',
    deliveryStatusAfter: 'DELIVERED',
    incidentStatusBefore: 'OPEN',
    incidentStatusAfter: 'RESOLVED',
    externalExecutionId: crypto.randomUUID(),
    externalErrorCode: null,
    reason: 'Проверка после сбоя',
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

beforeEach(() => sessionStorage.clear());

it('runs task reconciliation from IncidentCard and renders restored outcome and audit record', async () => {
  const user = userEvent.setup();
  let detail = makeDetail();
  const { taskId, operationId } = detail.incident;

  show(operatorSession, () =>
    server.use(
      http.get('http://status.test/api/operator/incidents', () =>
        HttpResponse.json({
          items: [toSummary(detail)],
          total: 1,
          page: 1,
          pageSize: 20,
        }),
      ),
      http.get(`http://status.test/api/operator/incidents/${taskId}`, () =>
        HttpResponse.json(detail),
      ),
      http.post(
        `http://status.test/api/operator/tasks/${taskId}/reconcile`,
        async ({ request }) => {
          expect(request.headers.get('x-csrf-token')).toBe(
            operatorSession.csrfToken,
          );
          const body = (await request.json()) as { reason?: string };
          expect(body.reason).toBe('Проверка после сбоя');
          const record = makeRecord(taskId, operationId);
          detail = makeDetail(
            {
              taskId,
              operationId,
              executionStatus: 'SUCCEEDED',
              deliveryStatus: 'DELIVERED',
              incidentStatus: 'RESOLVED',
              canManualRetry: false,
              canCloseIncident: false,
            },
            [record],
          );
          return HttpResponse.json({ record, detail });
        },
      ),
    ),
  );

  await user.click(
    await screen.findByRole('button', { name: 'Сверка задания' }),
  );
  await user.type(
    await screen.findByLabelText('Комментарий к сверке'),
    'Проверка после сбоя',
  );
  await user.click(
    screen.getByRole('button', { name: 'Сверить с внешней системой' }),
  );

  expect(
    await screen.findByText(
      /Восстановлен итоговый результат \(Выполнено во внешней системе\)/,
    ),
  ).toBeInTheDocument();
  expect(
    await screen.findByText(/Потерян итоговый результат/),
  ).toBeInTheDocument();
});

it('shows a completed batch summary and preserves the single-task error state', async () => {
  const user = userEvent.setup();
  const detail = makeDetail();
  const { taskId } = detail.incident;
  show(operatorSession, () =>
    server.use(
      http.get('http://status.test/api/operator/incidents', () =>
        HttpResponse.json({
          items: [toSummary(detail)],
          total: 1,
          page: 1,
          pageSize: 20,
        }),
      ),
      http.get(`http://status.test/api/operator/incidents/${taskId}`, () =>
        HttpResponse.json(detail),
      ),
      http.post(
        `http://status.test/api/operator/tasks/${taskId}/reconcile`,
        () =>
          HttpResponse.json({ code: 'EXTERNAL_UNAVAILABLE' }, { status: 503 }),
      ),
      http.post(
        'http://status.test/api/operator/reconciliation/run',
        async ({ request }) => {
          const { scanId } = (await request.json()) as { scanId: string };
          return HttpResponse.json(
            {
              id: scanId,
              state: 'COMPLETED',
              checkedCount: 4,
              restoredCount: 1,
              syncedCount: 0,
              unchangedCount: 0,
              conflictCount: 1,
              failedCount: 2,
              errors: [
                {
                  taskId: '00000000-0000-4000-8000-000000000005',
                  errorCode: 'EXTERNAL_UNAVAILABLE',
                },
                {
                  taskId: '00000000-0000-4000-8000-000000000006',
                  errorCode: 'DB_TIMEOUT',
                  attempts: [
                    '2026-12-06T15:00:00.000Z',
                    '2026-12-06T15:00:02.000Z',
                  ],
                },
              ],
            },
            { status: 202 },
          );
        },
      ),
    ),
  );

  const start = await screen.findByRole('button', {
    name: 'Сверить неподтверждённые',
  });
  await waitFor(() => expect(start).toBeEnabled());
  await user.click(start);
  expect(await screen.findByText('Сверка завершена')).toBeInTheDocument();
  expect(
    screen.getByText(/Проверено: 4 · Восстановлено: 1/),
  ).toBeInTheDocument();
  expect(
    screen.getByText(
      /00000000-0000-4000-8000-000000000005.*Внешняя система временно недоступна/,
    ),
  ).toBeInTheDocument();

  expect(
    screen.getByText(
      /База данных не ответила за отведённое время. Попытки исчерпаны/,
    ),
  ).toBeInTheDocument();
  await user.click(screen.getByText('Попытки (2)'));
  expect(
    screen.getByText(new Date('2026-12-06T15:00:02.000Z').toLocaleString()),
  ).toBeVisible();

  await user.click(
    await screen.findByRole('button', { name: detail.incident.title }),
  );
  await user.click(
    await screen.findByRole('button', { name: 'Сверить с внешней системой' }),
  );
  expect(
    await screen.findByText(
      'Внешняя система временно недоступна. Повторите сверку позже.',
    ),
  ).toBeInTheDocument();
});

it('hides reconciliation controls from INITIATOR in TaskCard', async () => {
  const user = userEvent.setup();
  const item = { ...task, title: 'Задание инициатора' };

  show(initiatorSession, () =>
    server.use(
      http.get('http://status.test/api/tasks', () =>
        HttpResponse.json({
          items: [item],
          total: 1,
          page: 1,
          pageSize: 20,
        }),
      ),
      http.get(`http://status.test/api/tasks/${item.id}`, () =>
        HttpResponse.json(item),
      ),
      http.get(`http://status.test/api/tasks/${item.id}/history`, () =>
        HttpResponse.json([]),
      ),
    ),
  );

  await user.click(await screen.findByText('Задание инициатора'));
  expect(await screen.findByText('Карточка задания')).toBeInTheDocument();
  expect(
    screen.queryByRole('button', { name: 'Сверить с внешней системой' }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole('button', { name: 'Сверить неподтверждённые' }),
  ).not.toBeInTheDocument();
});

it('shows error state with retry button in TaskCard when reconciliation history fails for OPERATOR', async () => {
  const user = userEvent.setup();
  const item = { ...task, title: 'Задание оператора' };
  let failedOnce = false;

  show(operatorSession, () =>
    server.use(
      http.get('http://status.test/api/tasks', () =>
        HttpResponse.json({
          items: [item],
          total: 1,
          page: 1,
          pageSize: 20,
        }),
      ),
      http.get(`http://status.test/api/tasks/${item.id}`, () =>
        HttpResponse.json(item),
      ),
      http.get(`http://status.test/api/tasks/${item.id}/history`, () =>
        HttpResponse.json([]),
      ),
      http.get(
        `http://status.test/api/operator/tasks/${item.id}/reconciliations`,
        () => {
          if (!failedOnce) {
            failedOnce = true;
            return HttpResponse.json({}, { status: 503 });
          }
          return HttpResponse.json([]);
        },
      ),
    ),
  );

  await user.click(await screen.findByText('Задание оператора'));
  expect(
    await screen.findByText('Не удалось загрузить журнал сверок.'),
  ).toBeInTheDocument();
  expect(
    screen.queryByText('Сверок ещё не проводилось.'),
  ).not.toBeInTheDocument();

  await user.click(screen.getByRole('button', { name: 'Повторить' }));
  expect(
    await screen.findByText('Сверок ещё не проводилось.'),
  ).toBeInTheDocument();
});
