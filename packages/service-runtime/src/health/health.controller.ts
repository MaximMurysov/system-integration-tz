import { Controller, Get, Header, Res } from '@nestjs/common';
import type { Liveness, Readiness } from '@system-integration/contracts';
import { HealthService } from './health.service';
import { Public } from '../public-route';

interface StatusResponse {
  status(code: number): unknown;
}

@Controller('health')
@Public()
export class HealthController {
  constructor(private readonly health: HealthService) {}

  @Get('live')
  @Header('Cache-Control', 'no-store')
  liveness(): Liveness {
    return { status: 'ok' };
  }

  @Get('ready')
  @Header('Cache-Control', 'no-store')
  async readiness(
    @Res({ passthrough: true }) response: StatusResponse,
  ): Promise<Readiness> {
    const result = await this.health.readiness();
    response.status(result.database === 'up' ? 200 : 503);
    return result;
  }
}
