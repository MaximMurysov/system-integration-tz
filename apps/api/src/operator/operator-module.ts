import { Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import type { MainDatabase } from '@system-integration/main-db';
import { OperatorIncidentsController } from './operator-incidents-controller';
import { OperatorIncidentsRepository } from './operator-incidents-repository';
import { OperatorIncidentsService } from './operator-incidents-service';

@Module({})
export class OperatorModule {
  static register(database: MainDatabase): DynamicModule {
    return {
      module: OperatorModule,
      controllers: [OperatorIncidentsController],
      providers: [
        {
          provide: OperatorIncidentsRepository,
          useValue: new OperatorIncidentsRepository(database),
        },
        OperatorIncidentsService,
      ],
    };
  }
}
