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
import { EmulatorControlModule } from './emulator-control/emulator-control-module';
import { readEmulatorControlConfig } from './emulator-control/emulator-control-config';
import { InboxModule } from './inbox/inbox-module';
import { readInboxConfig } from './inbox/inbox-config';
import { OperatorModule } from './operator/operator-module';
import { ReconciliationModule } from './reconciliation/reconciliation-module';
import { readReconciliationConfig } from './reconciliation/reconciliation-config';
import { TasksModule } from './tasks/tasks-module';

@Module({})
export class ApiModule {
  static register(env: NodeJS.ProcessEnv, databaseUrl: string): DynamicModule {
    const authConfig = readAuthConfig(env);
    const inboxConfig = readInboxConfig(env);
    const reconciliationConfig = readReconciliationConfig(env);
    const emulatorControlConfig = readEmulatorControlConfig(env);
    const database = createDatabase(databaseUrl);
    return {
      module: ApiModule,
      imports: [
        HealthModule.register(() => database, 'main'),
        AuthModule.register(database, authConfig),
        TasksModule.register(database),
        InboxModule.register(database, inboxConfig),
        OperatorModule.register(database),
        ReconciliationModule.register(database, reconciliationConfig),
        EmulatorControlModule.register(emulatorControlConfig),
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
