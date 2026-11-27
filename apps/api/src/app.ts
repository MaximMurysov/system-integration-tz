import { Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import { createDatabase } from '@system-integration/main-db';
import {
  createHttpApplication,
  HealthModule,
  readServiceConfig,
} from '@system-integration/service-runtime';

@Module({})
class ApiModule {
  static register(databaseUrl: string): DynamicModule {
    return {
      module: ApiModule,
      imports: [
        HealthModule.register(() => createDatabase(databaseUrl), 'main'),
      ],
    };
  }
}

export async function createApi(env: NodeJS.ProcessEnv) {
  const config = readServiceConfig(env, 'main', 3000);
  const app = await createHttpApplication(
    ApiModule.register(config.databaseUrl),
    'api',
    'api',
  );
  return { app, port: config.port, host: config.host };
}
