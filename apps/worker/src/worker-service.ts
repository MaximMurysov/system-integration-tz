import type { Claim } from './outbox-repository';
import type { DeliveryResult } from './delivery-client';
import { retryDelay } from './retry-policy';

export interface WorkerRepository {
  claim(leaseMs: number): Promise<Claim | null>;
  recoverExpired(maxAttempts?: number, delayMs?: number): Promise<boolean>;
  acknowledge(claim: Claim, httpStatus?: number): Promise<boolean>;
  fail(
    claim: Claim,
    retryable: boolean,
    errorCode: string,
    delayMs: number,
    maxAttempts?: number,
    httpStatus?: number,
  ): Promise<boolean>;
}
export interface WorkerClient {
  send(request: {
    operationId: string;
    attemptId: string;
    payload: { title: string; description: string };
  }): Promise<DeliveryResult>;
}
export class WorkerService {
  private stopping = false;
  private loop?: Promise<void>;
  private wake?: () => void;
  constructor(
    private readonly repository: WorkerRepository,
    private readonly client: WorkerClient,
    private readonly pollMs = 1000,
  ) {}
  onModuleInit(): void {
    this.loop = this.run();
  }
  onModuleDestroy(): void {
    this.stopping = true;
    this.wake?.();
  }
  async onApplicationShutdown(): Promise<void> {
    this.onModuleDestroy();
    await this.loop;
  }

  private async run(): Promise<void> {
    while (!this.stopping) {
      try {
        await this.repository.recoverExpired();
        if (this.stopping) break;
        const claim = await this.repository.claim(30_000);
        if (claim) {
          const result = await this.client.send({
            operationId: claim.operationId,
            attemptId: claim.attemptId,
            payload: { title: claim.title, description: claim.description },
          });
          if (result.kind === 'ack')
            await this.repository.acknowledge(claim, result.httpStatus);
          else
            await this.repository.fail(
              claim,
              result.kind === 'retryable',
              result.errorCode,
              retryDelay(claim.attemptNumber),
              claim.maxAttempts,
              result.httpStatus,
            );
        }
      } catch {
        console.error(JSON.stringify({ event: 'worker_cycle_error' }));
      }
      if (!this.stopping)
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            this.wake = undefined;
            resolve();
          }, this.pollMs);
          this.wake = () => {
            clearTimeout(timer);
            this.wake = undefined;
            resolve();
          };
        });
    }
  }
}
