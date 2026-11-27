import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw/http';
import { describe, expect, it } from 'vitest';
import { HomePage } from '../pages/home';
import { server } from './test-server';

const endpoint = 'http://status.test/api/health';

function renderHome() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  render(
    <QueryClientProvider client={client}>
      <HomePage />
    </QueryClientProvider>,
  );
}

describe('System status', () => {
  it('shows loading and then displays the live API and database status from HTTP', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.get(endpoint + '/live', () => HttpResponse.json({ status: 'ok' })),
      http.get(endpoint + '/ready', async () => {
        await gate;
        return HttpResponse.json({ status: 'ready', database: 'up' });
      }),
    );
    renderHome();
    try {
      expect(screen.getByText('Проверяем подключение…')).toBeVisible();
    } finally {
      release();
    }
    expect(await screen.findByText('API доступен')).toBeVisible();
    expect(screen.getByText('PostgreSQL подключён')).toBeVisible();
  });

  it('distinguishes a database outage from an API outage and supports retry', async () => {
    server.use(
      http.get(endpoint + '/live', () => HttpResponse.json({ status: 'ok' })),
      http.get(endpoint + '/ready', () =>
        HttpResponse.json(
          { status: 'unavailable', database: 'down' },
          { status: 503 },
        ),
      ),
    );
    renderHome();
    expect(await screen.findByText('PostgreSQL недоступен')).toBeVisible();
    expect(screen.getByText('API доступен')).toBeVisible();

    server.use(
      http.get(endpoint + '/ready', () =>
        HttpResponse.json({ status: 'ready', database: 'up' }),
      ),
    );
    await userEvent.click(
      screen.getByRole('button', { name: 'Проверить снова' }),
    );
    expect(await screen.findByText('PostgreSQL подключён')).toBeVisible();
  });

  it('shows a recoverable error if the API cannot be reached', async () => {
    server.use(http.get(endpoint + '/live', () => HttpResponse.error()));
    renderHome();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'API недоступен',
    );
    expect(screen.getByText('Статус PostgreSQL неизвестен')).toBeVisible();

    server.use(
      http.get(endpoint + '/live', () => HttpResponse.json({ status: 'ok' })),
      http.get(endpoint + '/ready', () =>
        HttpResponse.json({ status: 'ready', database: 'up' }),
      ),
    );
    await userEvent.click(
      screen.getByRole('button', { name: 'Проверить снова' }),
    );
    expect(await screen.findByText('PostgreSQL подключён')).toBeVisible();
  });
});
