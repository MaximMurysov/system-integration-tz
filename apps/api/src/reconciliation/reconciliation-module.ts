import { ReconciliationScanRepository } from './reconciliation-scan-repository';
import { ReconciliationScanService } from './reconciliation-scan-service';
import {
  Module,
  type DynamicModule,
  type NestModule,
  type MiddlewareConsumer,
} from '@nestjs/common';
import type { MainDatabase } from '@system-integration/main-db';
import { ReconciliationClient } from './reconciliation-client';
import type { ReconciliationConfig } from './reconciliation-config';
import { markReconciliationDeadline } from './reconciliation-deadline';
import { ReconciliationController } from './reconciliation-controller';
import { ReconciliationRepository } from './reconciliation-repository';
import { ReconciliationService } from './reconciliation-service';

@Module({})
export class ReconciliationModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer
      .apply(markReconciliationDeadline)
      .forRoutes(ReconciliationController);
  }

  static register(
    database: MainDatabase,
    config: ReconciliationConfig,
  ): DynamicModule {
    const repository = new ReconciliationRepository(database);
    const client = new ReconciliationClient(config);
    const service = new ReconciliationService(config, repository, client);
    return {
      module: ReconciliationModule,
      controllers: [ReconciliationController],
      providers: [
        {
          provide: ReconciliationScanService,
          useValue: new ReconciliationScanService(
            config,
            new ReconciliationScanRepository(database),
            service,
          ),
        },
        { provide: ReconciliationRepository, useValue: repository },
        { provide: ReconciliationClient, useValue: client },
        {
          provide: ReconciliationService,
          useValue: service,
        },
      ],
    };
  }
}
