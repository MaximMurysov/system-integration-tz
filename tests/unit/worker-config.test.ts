import { readWorkerConfig } from '../../apps/worker/dist/worker-config';

it('keeps delivery disabled by default and validates explicitly enabled delivery', () => {
  expect(readWorkerConfig({})).toEqual({ enabled: false });
  expect(() => readWorkerConfig({ WORKER_DELIVERY_ENABLED: 'true' })).toThrow();
  expect(() =>
    readWorkerConfig({ WORKER_DELIVERY_ENABLED: 'wrong' }),
  ).toThrow();
  expect(
    readWorkerConfig({
      WORKER_DELIVERY_ENABLED: 'true',
      WORKER_DELIVERY_URL: 'http://127.0.0.1:3003/api/operations',
    }),
  ).toEqual({ enabled: true, url: 'http://127.0.0.1:3003/api/operations' });
});
