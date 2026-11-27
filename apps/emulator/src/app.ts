import { Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import { createDatabase } from '@system-integration/emulator-db';
import {
  createHttpApplication,
  HealthModule,
  readServiceConfig,
} from '@system-integration/service-runtime';

@Module({})
class EmulatorModule {
  static register(databaseUrl: string): DynamicModule {
    return {
      module: EmulatorModule,
      imports: [
        HealthModule.register(() => createDatabase(databaseUrl), 'emulator'),
      ],
    };
  }
}

export async function createEmulator(env: NodeJS.ProcessEnv) {
  const config = readServiceConfig(env, 'emulator', 3001);
  const app = await createHttpApplication(
    EmulatorModule.register(config.databaseUrl),
    'emulator',
  );
  return { app, port: config.port, host: config.host };
}
