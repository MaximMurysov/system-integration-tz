import type { Readiness } from '@system-integration/contracts';

export interface HealthRepository {
  check(): Promise<void>;
}

export class HealthService {
  constructor(private readonly repository: HealthRepository) {}

  async readiness(): Promise<Readiness> {
    try {
      await this.repository.check();
      return { status: 'ready', database: 'up' };
    } catch {
      return { status: 'unavailable', database: 'down' };
    }
  }
}
