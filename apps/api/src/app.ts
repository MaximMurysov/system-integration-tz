import { Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import { createDatabase } from '@system-integration/main-db';
import {
  createHttpApplication,
  HealthModule,
  readServiceConfig,
} from '@system-integration/service-runtime';
import { AuthModule } from './auth/auth-module';
import { readAuthConfig } from './auth/auth-config';
import { TasksModule } from './tasks/tasks-module';

@Module({})
export class ApiModule {
  static register(env: NodeJS.ProcessEnv, databaseUrl: string): DynamicModule {
    const authConfig = readAuthConfig(env);
    const database = createDatabase(databaseUrl);
    return {
      module: ApiModule,
      imports: [
        HealthModule.register(() => database, 'main'),
        AuthModule.register(database, authConfig),
        TasksModule.register(database),
      ],
      exports: [AuthModule],
    };
  }
}

export async function createApi(env: NodeJS.ProcessEnv) {
  const config = readServiceConfig(env, 'main', 3000);
  const app = await createHttpApplication(
    ApiModule.register(env, config.databaseUrl),
    'api',
    'api',
  );
  return { app, port: config.port, host: config.host };
}
