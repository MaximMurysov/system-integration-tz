import { Module } from '@nestjs/common';
import { connect } from 'node:net';
import { createHttpApplication } from '../../packages/service-runtime/dist';
import { WorkerService } from '../../apps/worker/dist/worker-service';

it('stops claims and closes an incomplete HTTP connection during Nest shutdown', async () => {
  let started!: () => void;
  let finish!: (result: { kind: 'ack'; httpStatus: number }) => void;
  const active = new Promise<void>((resolve) => {
    started = resolve;
  });
  const repository = {
    claim: jest
      .fn()
      .mockResolvedValue({
        outboxId: 'o',
        attemptId: 'a',
        leaseToken: 'l',
        attemptNumber: 1,
        operationId: 'p',
        title: 'T',
        description: 'D',
      }),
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
  const worker = new WorkerService(repository, client, 10);
  @Module({ providers: [{ provide: WorkerService, useValue: worker }] })
  class TestModule {}
  const app = await createHttpApplication(TestModule, 'worker');
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address() as { port: number };
  const socket = connect(address.port, '127.0.0.1');
  await new Promise<void>((resolve) => socket.once('connect', resolve));
  socket.write('GET / HTTP/1.1\r\nHost: localhost\r\n');
  let closing: Promise<void> | undefined;
  try {
    await active;
    closing = app.close();
    finish({ kind: 'ack', httpStatus: 202 });
    await Promise.race([
      closing,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Shutdown blocked')), 500),
      ),
    ]);
    expect(repository.claim).toHaveBeenCalledTimes(1);
  } finally {
    socket.destroy();
    await closing;
  }
});
