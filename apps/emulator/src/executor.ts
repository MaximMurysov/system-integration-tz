import { randomUUID } from 'node:crypto';
import {
  Injectable,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import type { EmulatorDatabase } from '@system-integration/emulator-db';
import { eventDelayMs } from './fault-parameters';

@Injectable()
export class Executor implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private active?: Promise<void>;
  private stopped = false;
  constructor(private readonly db: EmulatorDatabase) {}

  onApplicationBootstrap() {
    this.schedule();
  }
  async onModuleDestroy() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.active;
  }
  private schedule() {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.active = this.run()
        .catch(() => {
          console.error(JSON.stringify({ event: 'emulator_execution_failed' }));
        })
        .finally(() => this.schedule());
    }, 100);
  }
  private async run() {
    await this.db.$transaction(
      async (tx) => {
        const rows = await tx.$queryRaw<
          {
            operation_id: string;
            scenario: string;
            scenario_params: unknown;
            title: string;
            description: string;
          }[]
        >`
        SELECT operation_id, scenario, scenario_params, title, description FROM external_operations WHERE status='ACCEPTED' AND execute_after <= now()
        ORDER BY created_at, operation_id FOR UPDATE SKIP LOCKED LIMIT 1`;
        if (!rows.length) return;
        const operationId = rows[0]!.operation_id;
        if (rows[0]!.scenario === 'REJECT_OPERATION') {
          const updated = await tx.externalOperation.update({
            where: { operationId },
            data: { status: 'REJECTED' },
          });
          const eventId = randomUUID();
          const now = await tx.$queryRaw<{ now: Date }[]>`SELECT now()`;
          const occurredAt = now[0]!.now;
          await tx.externalEvent.create({
            data: {
              eventId,
              operationId,
              version: 2,
              status: 'REJECTED',
              occurredAt,
              content: {
                eventId,
                operationId,
                version: 2,
                status: updated.status,
                occurredAt: occurredAt.toISOString(),
                result: { code: 'REJECTED_BY_SCENARIO' },
              },
              deliveries: { create: { id: randomUUID() } },
            },
          });
          return;
        }
        const executionId = randomUUID();
        const record = await tx.executionRecord.create({
          data: {
            executionId,
            operationId,
            effect: {
              title: rows[0]!.title,
              description: rows[0]!.description,
            },
          },
        });
        await tx.externalOperation.update({
          where: { operationId },
          data: { status: 'SUCCEEDED' },
        });
        const eventId = randomUUID();
        await tx.externalEvent.create({
          data: {
            eventId,
            operationId,
            version: 2,
            status: 'SUCCEEDED',
            occurredAt: record.executedAt,
            content: {
              eventId,
              operationId,
              version: 2,
              status: 'SUCCEEDED',
              occurredAt: record.executedAt.toISOString(),
              result: { executionId },
            },
            deliveries: { create: { id: randomUUID() } },
          },
        });
        if (rows[0]!.scenario === 'DUPLICATE_EVENT') {
          await tx.eventDelivery.create({
            data: { id: randomUUID(), eventId },
          });
        }
        if (rows[0]!.scenario === 'DELAYED_EVENT') {
          const delay = eventDelayMs(rows[0]!.scenario_params);
          await tx.$executeRaw`UPDATE event_deliveries SET next_attempt_at=now()+(${delay} * interval '1 millisecond') WHERE event_id=${eventId}::uuid`;
        }
      },
      { isolationLevel: 'ReadCommitted' },
    );
  }
}
