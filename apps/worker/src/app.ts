import { Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import { createDatabase } from '@system-integration/main-db';
import {
  createHttpApplication,
  HealthModule,
  readServiceConfig,
} from '@system-integration/service-runtime';

@Module({})
class WorkerModule {
  static register(databaseUrl: string): DynamicModule {
    return {
      module: WorkerModule,
      imports: [
        HealthModule.register(() => createDatabase(databaseUrl), 'main'),
      ],
    };
  }
}

export async function createWorker(env: NodeJS.ProcessEnv) {
  const config = readServiceConfig(env, 'main', 3002);
  const app = await createHttpApplication(
    WorkerModule.register(config.databaseUrl),
    'worker',
  );
  return { app, port: config.port, host: config.host };
}
