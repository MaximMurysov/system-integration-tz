import type { OnApplicationShutdown } from '@nestjs/common';
import type { DatabaseOwner } from '../config';
import type { HealthRepository } from './health.service';

export interface MetadataDatabase {
  serviceMetadata: {
    findUnique(args: {
      where: { key: string };
    }): Promise<{ value: string } | null>;
  };
  $disconnect(): Promise<void>;
}

export class MetadataRepository
  implements HealthRepository, OnApplicationShutdown
{
  constructor(
    private readonly database: MetadataDatabase,
    private readonly owner: DatabaseOwner,
  ) {}

  async check(): Promise<void> {
    const metadata = await this.database.serviceMetadata.findUnique({
      where: { key: 'foundation' },
    });
    if (metadata?.value !== this.owner) {
      throw new Error(
        'Database foundation metadata is missing or belongs to another service',
      );
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await this.database.$disconnect();
  }
}
