import { Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import type { MainDatabase } from '@system-integration/main-db';
import { OwnershipPolicy } from '../auth/ownership-policy';
import { TasksController } from './tasks-controller';
import { TasksRepository } from './tasks-repository';
import { TasksService } from './tasks-service';

@Module({})
export class TasksModule {
  static register(database: MainDatabase): DynamicModule {
    return {
      module: TasksModule,
      controllers: [TasksController],
      providers: [
        {
          provide: TasksRepository,
          useFactory: () => new TasksRepository(database),
        },
        TasksService,
        OwnershipPolicy,
      ],
    };
  }
}
