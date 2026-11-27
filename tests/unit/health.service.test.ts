import { HealthService } from '../../packages/service-runtime/src/health/health.service';

describe('HealthService', () => {
  const check = jest.fn<Promise<void>, []>();
  const health = new HealthService({ check });

  beforeEach(() => check.mockReset());

  it('reports readiness only after a successful repository check', async () => {
    check.mockResolvedValueOnce(undefined);
    await expect(health.readiness()).resolves.toEqual({
      status: 'ready',
      database: 'up',
    });
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('returns a credential-free unavailable status when PostgreSQL rejects the query', async () => {
    check.mockRejectedValueOnce(
      new Error('postgresql://sensitive@example.test/main'),
    );
    await expect(health.readiness()).resolves.toEqual({
      status: 'unavailable',
      database: 'down',
    });
    expect(check).toHaveBeenCalledTimes(1);
  });
});
