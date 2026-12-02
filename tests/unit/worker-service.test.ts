import { WorkerService } from '../../apps/worker/dist/worker-service';

it('waits for an active delivery and takes no further work during shutdown', async () => {
  let finish!: (value: { kind: 'ack'; httpStatus: number }) => void;
  let started!: () => void;
  const startedPromise = new Promise<void>((resolve) => {
    started = resolve;
  });
  const claim = {
    outboxId: 'outbox',
    attemptId: 'attempt',
    leaseToken: 'lease',
    attemptNumber: 1,
    maxAttempts: 5,
    operationId: 'operation',
    title: 'T',
    description: 'D',
  };
  const repository = {
    claim: jest.fn().mockResolvedValue(claim),
    recoverExpired: jest.fn().mockResolvedValue(false),
    acknowledge: jest.fn().mockResolvedValue(true),
    fail: jest.fn().mockResolvedValue(true),
  };
  const client = {
    send: jest.fn(() => {
      started();
      return new Promise<{ kind: 'ack'; httpStatus: number }>((resolve) => {
        finish = resolve;
      });
    }),
  };
  const service = new WorkerService(repository, client, 1);
  service.onModuleInit();
  await Promise.race([
    startedPromise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('No delivery started')), 1000),
    ),
  ]);
  const stopping = service.onApplicationShutdown();
  finish({ kind: 'ack', httpStatus: 202 });
  await stopping;
  expect(repository.claim).toHaveBeenCalledTimes(1);
  expect(repository.acknowledge).toHaveBeenCalledTimes(1);
});

it('continues polling after a database error', async () => {
  let resumed!: () => void;
  const resumedPromise = new Promise<void>((resolve) => {
    resumed = resolve;
  });
  const repository = {
    recoverExpired: jest
      .fn()
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockImplementation(async () => {
        resumed();
        return false;
      }),
    claim: jest.fn().mockResolvedValue(null),
    acknowledge: jest.fn().mockResolvedValue(true),
    fail: jest.fn().mockResolvedValue(true),
  };
  const client = { send: jest.fn() };
  const service = new WorkerService(repository, client, 10);
  const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    service.onModuleInit();
    await Promise.race([
      resumedPromise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Worker did not resume')), 1000),
      ),
    ]);
    await service.onApplicationShutdown();
    expect(repository.recoverExpired).toHaveBeenCalledTimes(2);
  } finally {
    log.mockRestore();
  }
});

it('passes claim.maxAttempts to repository.fail on failed manual attempt', async () => {
  let failed!: () => void;
  const failedPromise = new Promise<void>((resolve) => {
    failed = resolve;
  });
  const claim = {
    outboxId: 'outbox-manual',
    attemptId: 'attempt-6',
    leaseToken: 'lease-6',
    attemptNumber: 6,
    maxAttempts: 6,
    operationId: 'operation-manual',
    title: 'Manual',
    description: 'Retry',
  };
  const repository = {
    claim: jest.fn().mockResolvedValueOnce(claim).mockResolvedValue(null),
    recoverExpired: jest.fn().mockResolvedValue(false),
    acknowledge: jest.fn().mockResolvedValue(true),
    fail: jest.fn().mockImplementation(async () => {
      failed();
      return true;
    }),
  };
  const client = {
    send: jest.fn().mockResolvedValue({
      kind: 'retryable' as const,
      errorCode: 'HTTP_503',
      httpStatus: 503,
    }),
  };
  const service = new WorkerService(repository, client, 10);
  service.onModuleInit();
  await Promise.race([
    failedPromise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('No fail recorded')), 1000),
    ),
  ]);
  await service.onApplicationShutdown();
  expect(repository.fail).toHaveBeenCalledWith(
    claim,
    true,
    'HTTP_503',
    expect.any(Number),
    6,
    503,
  );
});
