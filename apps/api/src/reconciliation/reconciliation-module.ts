import { Module, type DynamicModule } from '@nestjs/common';
import type { MainDatabase } from '@system-integration/main-db';
import { ReconciliationClient } from './reconciliation-client';
import type { ReconciliationConfig } from './reconciliation-config';
import { ReconciliationController } from './reconciliation-controller';
import { ReconciliationRepository } from './reconciliation-repository';
import { ReconciliationService } from './reconciliation-service';

@Module({})
export class ReconciliationModule {
  static register(
    database: MainDatabase,
    config: ReconciliationConfig,
  ): DynamicModule {
    const repository = new ReconciliationRepository(database);
    const client = new ReconciliationClient(config);
    return {
      module: ReconciliationModule,
      controllers: [ReconciliationController],
      providers: [
        { provide: ReconciliationRepository, useValue: repository },
        { provide: ReconciliationClient, useValue: client },
        {
          provide: ReconciliationService,
          useValue: new ReconciliationService(config, repository, client),
        },
      ],
    };
  }
}
