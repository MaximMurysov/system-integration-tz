import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { http, HttpResponse } from 'msw/http';
import type { AuthSession } from '@system-integration/contracts';
import { HomePage } from '../pages/home';
import { server } from './test-server';

export const userId = '74d05c4a-b3d4-4837-8442-c7f35affd3c8';
export const session: AuthSession = {
  user: { id: userId, login: 'initiator1', role: 'INITIATOR' },
  csrfToken: 'A'.repeat(43),
};
export const task = {
  id: crypto.randomUUID(),
  operationId: crypto.randomUUID(),
  ownerId: userId,
  title: 'Проверка',
  description: 'Описание',
  executionStatus: 'NOT_CONFIRMED',
  deliveryStatus: 'PENDING',
  incidentStatus: 'NONE',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

export function show(active = session, configure?: () => void) {
  server.use(
    http.get('http://status.test/api/auth/me', () => HttpResponse.json(active)),
    http.get('http://status.test/api/tasks', () =>
      HttpResponse.json({ items: [], total: 0, page: 1, pageSize: 20 }),
    ),
    http.get('http://status.test/api/tasks/:id/attempts', () =>
      HttpResponse.json([]),
    ),
    http.get('http://status.test/api/operator/incidents', () =>
      HttpResponse.json({ items: [], total: 0, page: 1, pageSize: 20 }),
    ),
    http.get(
      'http://status.test/api/operator/tasks/:taskId/reconciliations',
      () => HttpResponse.json([]),
    ),
  );
  configure?.();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  return {
    ...render(
      <QueryClientProvider client={client}>
        <HomePage />
      </QueryClientProvider>,
    ),
    client,
  };
}
