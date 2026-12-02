import {
  BadRequestException,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import {
  incidentListQuerySchema,
  uuidSchema,
} from '@system-integration/contracts';
import { RequireExpectedSession, Roles } from '../auth/auth-guards';
import { currentSession } from '../auth/session-http';
import type { SessionRequest } from '../auth/session-http';
import { readCloseIncidentBody, readManualRetryBody } from './operator-body';
import { OperatorIncidentsService } from './operator-incidents-service';

function parseUuid(value: unknown) {
  const parsed = uuidSchema.safeParse(value);
  if (!parsed.success) throw new BadRequestException();
  return parsed.data;
}

@Controller('operator/incidents')
@Roles('OPERATOR')
export class OperatorIncidentsController {
  constructor(private readonly incidents: OperatorIncidentsService) {}

  @Get()
  @RequireExpectedSession()
  list(@Query() query: unknown) {
    const parsed = incidentListQuerySchema.safeParse(query);
    if (!parsed.success) throw new BadRequestException();
    return this.incidents.list(parsed.data);
  }

  @Get(':taskId')
  @RequireExpectedSession()
  detail(@Param('taskId') taskId: string) {
    return this.incidents.detail(parseUuid(taskId));
  }

  @Post(':taskId/retry')
  @HttpCode(200)
  async retry(@Req() request: SessionRequest, @Param('taskId') taskId: string) {
    const input = await readManualRetryBody(request);
    return this.incidents.retry(
      currentSession(request).user,
      parseUuid(taskId),
      input,
    );
  }

  @Post(':taskId/close')
  @HttpCode(200)
  async close(@Req() request: SessionRequest, @Param('taskId') taskId: string) {
    const input = await readCloseIncidentBody(request);
    return this.incidents.close(
      currentSession(request).user,
      parseUuid(taskId),
      input,
    );
  }
}
