import { Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import { createDatabase } from '@system-integration/emulator-db';
import {
  createHttpApplication,
  HealthModule,
  readServiceConfig,
} from '@system-integration/service-runtime';
import {
  OperationsController,
  OperationsRepository,
  OperationsService,
} from './operations';
import { Executor } from './executor';
import { EventDispatcher } from './event-dispatcher';
import { AdminController, AdminService } from './admin';
import {
  readEmulatorReconciliationSecret,
  reconciliationSecretKey,
} from './reconciliation-auth';

@Module({})
class EmulatorModule {
  static register(databaseUrl: string, env: NodeJS.ProcessEnv): DynamicModule {
    const database = createDatabase(databaseUrl);
    const reconciliationSecret = readEmulatorReconciliationSecret(env);
    return {
      module: EmulatorModule,
      imports: [HealthModule.register(() => database, 'emulator')],
      controllers: [OperationsController, AdminController],
      providers: [
        {
          provide: reconciliationSecretKey,
          useValue: reconciliationSecret,
        },
        {
          provide: OperationsRepository,
          useFactory: () => new OperationsRepository(database),
        },
        OperationsService,
        { provide: Executor, useFactory: () => new Executor(database) },
        {
          provide: EventDispatcher,
          useFactory: () =>
            new EventDispatcher(
              database,
              env.EMULATOR_EVENT_URL,
              env.EMULATOR_EVENT_SECRET || undefined,
            ),
        },
        {
          provide: AdminService,
          useFactory: () => new AdminService(database, env),
        },
      ],
    };
  }
}

export async function createEmulator(env: NodeJS.ProcessEnv) {
  const config = readServiceConfig(env, 'emulator', 3001);
  const app = await createHttpApplication(
    EmulatorModule.register(config.databaseUrl, env),
    'emulator',
  );
  return { app, port: config.port, host: config.host };
}
