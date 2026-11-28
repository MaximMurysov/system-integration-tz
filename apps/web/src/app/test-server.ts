import { setupServer } from 'msw/node';
import { http, HttpResponse } from 'msw/http';

export const server = setupServer(
  http.get(
    'http://status.test/api/auth/me',
    () => new HttpResponse(null, { status: 401 }),
  ),
  http.get('http://status.test/api/health/live', () =>
    HttpResponse.json({ status: 'ok' }),
  ),
  http.get('http://status.test/api/health/ready', () =>
    HttpResponse.json({ status: 'ready', database: 'up' }),
  ),
);
