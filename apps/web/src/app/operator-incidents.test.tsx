import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw/http';
import { beforeEach, expect, it } from 'vitest';
import type {
  AuthSession,
  IncidentDetail,
} from '@system-integration/contracts';
import { server } from './test-server';
import { show } from './tasks-test-fixture';

const operatorId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const operatorSession: AuthSession = {
  user: { id: operatorId, login: 'operator', role: 'OPERATOR' },
  csrfToken: 'B'.repeat(43),
};

function makeIncidentDetail(
  overrides: Partial<IncidentDetail['incident']> = {},
): IncidentDetail {
  const now = new Date().toISOString();
  const taskId = overrides.taskId ?? crypto.randomUUID();
  return {
    incident: {
      taskId,
      operationId: crypto.randomUUID(),
      ownerId: crypto.randomUUID(),
      title: 'Проблемное задание',
      description: 'Описание проблемы',
      executionStatus: 'NOT_CONFIRMED',
      deliveryStatus: 'FAILED',
      incidentStatus: 'OPEN',
      incidentReasonCode: 'DELIVERY_FAILED',
      attemptCount: 5,
      lastErrorCode: 'HTTP_503',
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
    auditLog: [
      {
        id: crypto.randomUUID(),
        action: 'INCIDENT_OPENED',
        actorId: null,
        actorLogin: null,
        reason: 'HTTP_503',
        deliveryStatusBefore: 'SENDING',
        deliveryStatusAfter: 'FAILED',
        executionStatusSnapshot: 'NOT_CONFIRMED',
        incidentStatusBefore: 'NONE',
        incidentStatusAfter: 'OPEN',
        createdAt: now,
      },
    ],
    protocolErrors: [],
    reconciliations: [],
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

beforeEach(() => sessionStorage.clear());

it('hides operator problem queue from INITIATOR', async () => {
  show();
  await screen.findByText('Реестр заданий');
  expect(screen.queryByText('Очередь проблем')).not.toBeInTheDocument();
});

it('shows incident queue for OPERATOR, triggers manual retry, and handles 409 conflict', async () => {
  const detail = makeIncidentDetail();
  let retried = false;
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
      http.get(
        `http://status.test/api/operator/incidents/${detail.incident.taskId}`,
        () => HttpResponse.json(detail),
      ),
      http.post(
        `http://status.test/api/operator/incidents/${detail.incident.taskId}/retry`,
        () => {
          if (!retried) {
            retried = true;
            return HttpResponse.json(
              { code: 'DELIVERY_ALREADY_ACTIVE' },
              { status: 409 },
            );
          }
          return HttpResponse.json(detail);
        },
      ),
    ),
  );

  await userEvent.click(
    await screen.findByRole('button', { name: 'Проблемное задание' }),
  );
  await screen.findByText('Карточка инцидента');
  expect(screen.getByText('Исполнение: Не подтверждено')).toBeInTheDocument();

  await userEvent.click(
    screen.getByRole('button', { name: 'Повторить доставку' }),
  );
  await screen.findByText(/Доставка уже запущена или выполняется/);
});

it('validates close reason and keeps execution NOT_CONFIRMED after closing incident', async () => {
  const openDetail = makeIncidentDetail();
  let current = openDetail;
  show(operatorSession, () =>
    server.use(
      http.get('http://status.test/api/operator/incidents', () =>
        HttpResponse.json({
          items: [toSummary(current)],
          total: 1,
          page: 1,
          pageSize: 20,
        }),
      ),
      http.get(
        `http://status.test/api/operator/incidents/${openDetail.incident.taskId}`,
        () => HttpResponse.json(current),
      ),
      http.post(
        `http://status.test/api/operator/incidents/${openDetail.incident.taskId}/close`,
        async ({ request }) => {
          const body = (await request.json()) as { reason: string };
          current = {
            ...openDetail,
            incident: {
              ...openDetail.incident,
              incidentStatus: 'CLOSED',
              incidentClosedAt: new Date().toISOString(),
              incidentClosedById: operatorId,
              incidentCloseReason: body.reason,
              canManualRetry: false,
              canCloseIncident: false,
            },
          };
          return HttpResponse.json(current);
        },
      ),
    ),
  );

  await userEvent.click(
    await screen.findByRole('button', { name: 'Проблемное задание' }),
  );
  await screen.findByText(
    'Закрытие инцидента не подтверждает выполнение задания.',
  );

  await userEvent.click(
    screen.getByRole('button', { name: 'Закрыть инцидент' }),
  );
  await screen.findByText('Укажите причину закрытия (от 1 до 500 символов).');

  await userEvent.type(
    screen.getByLabelText('Причина закрытия инцидента'),
    'Эскалировано в поддержку',
  );
  await userEvent.click(
    screen.getByRole('button', { name: 'Закрыть инцидент' }),
  );
  await screen.findByText(
    'Инцидент: Закрыт оператором (без подтверждения исполнения)',
  );
  expect(screen.getByText('Исполнение: Не подтверждено')).toBeInTheDocument();
  expect(
    screen.getByText('Причина закрытия: Эскалировано в поддержку'),
  ).toBeInTheDocument();
});
