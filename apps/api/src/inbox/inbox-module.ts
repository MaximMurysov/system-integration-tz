import { Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import type { MainDatabase } from '@system-integration/main-db';
import { inboxConfigKey } from './inbox-config';
import type { InboxConfig } from './inbox-config';
import { InboxController } from './inbox-controller';
import { InboxRepository } from './inbox-repository';
import { InboxService } from './inbox-service';

@Module({})
export class InboxModule {
  static register(database: MainDatabase, config: InboxConfig): DynamicModule {
    return {
      module: InboxModule,
      controllers: [InboxController],
      providers: [
        { provide: inboxConfigKey, useValue: config },
        {
          provide: InboxRepository,
          useFactory: () => new InboxRepository(database),
        },
        InboxService,
      ],
    };
  }
}
