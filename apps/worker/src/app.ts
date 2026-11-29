import { Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import { createDatabase } from '@system-integration/main-db';
import {
  createHttpApplication,
  HealthModule,
  readServiceConfig,
} from '@system-integration/service-runtime';
import { DeliveryClient } from './delivery-client';
import { OutboxRepository } from './outbox-repository';
import { readWorkerConfig } from './worker-config';
import type { WorkerConfig } from './worker-config';
import { WorkerService } from './worker-service';

@Module({})
class WorkerModule {
  static register(databaseUrl: string, delivery: WorkerConfig): DynamicModule {
    return {
      module: WorkerModule,
      imports: [
        HealthModule.register(() => createDatabase(databaseUrl), 'main'),
      ],
      providers: delivery.enabled
        ? [
            {
              provide: WorkerService,
              useFactory: () => {
                const database = createDatabase(databaseUrl);
                class RuntimeWorker extends WorkerService {
                  async onApplicationShutdown() {
                    try {
                      await super.onApplicationShutdown();
                    } finally {
                      await database.$disconnect();
                    }
                  }
                }
                return new RuntimeWorker(
                  new OutboxRepository(database),
                  new DeliveryClient(delivery.url),
                );
              },
            },
          ]
        : [],
    };
  }
}

export async function createWorker(env: NodeJS.ProcessEnv) {
  const config = readServiceConfig(env, 'main', 3002);
  const delivery = readWorkerConfig(env);
  const app = await createHttpApplication(
    WorkerModule.register(config.databaseUrl, delivery),
    'worker',
  );
  return { app, port: config.port, host: config.host };
}
