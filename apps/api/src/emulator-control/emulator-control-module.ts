import { Module, type DynamicModule } from '@nestjs/common';
import { EmulatorControlClient } from './emulator-control-client';
import type { EmulatorControlConfig } from './emulator-control-config';
import { EmulatorControlController } from './emulator-control-controller';
import { EmulatorControlService } from './emulator-control-service';

@Module({})
export class EmulatorControlModule {
  static register(config: EmulatorControlConfig): DynamicModule {
    const client = new EmulatorControlClient(config);
    return {
      module: EmulatorControlModule,
      controllers: [EmulatorControlController],
      providers: [
        { provide: EmulatorControlClient, useValue: client },
        {
          provide: EmulatorControlService,
          useFactory: () => new EmulatorControlService(config, client),
        },
      ],
    };
  }
}
