import type { ServerResponse } from 'node:http';
import {
  BadRequestException,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { taskListQuerySchema, uuidSchema } from '@system-integration/contracts';
import { RequireExpectedSession, Roles } from '../auth/auth-guards';
import { currentSession } from '../auth/session-http';
import type { SessionRequest } from '../auth/session-http';
import { readTaskBody } from './tasks-body';
import { TasksService } from './tasks-service';

function uuid(value: unknown) {
  const parsed = uuidSchema.safeParse(value);
  if (!parsed.success) throw new BadRequestException();
  return parsed.data;
}
@Controller('tasks')
export class TasksController {
  constructor(private readonly tasks: TasksService) {}
  @Post()
  @Roles('INITIATOR')
  async create(
    @Req() request: SessionRequest,
    @Res({ passthrough: true }) response: ServerResponse,
  ) {
    const key = uuid(request.headers['idempotency-key']);
    const input = await readTaskBody(request);
    const result = await this.tasks.create(
      currentSession(request).user,
      key,
      input,
    );
    response.statusCode = result.created ? 201 : 200;
    return result.task;
  }
  @Get()
  @RequireExpectedSession()
  list(@Req() request: SessionRequest, @Query() query: unknown) {
    const parsed = taskListQuerySchema.safeParse(query);
    if (!parsed.success) throw new BadRequestException();
    return this.tasks.list(currentSession(request).user, parsed.data);
  }
  @Get(':id')
  @RequireExpectedSession()
  detail(@Req() request: SessionRequest, @Param('id') id: string) {
    return this.tasks.detail(currentSession(request).user, uuid(id));
  }
  @Get(':id/history')
  @RequireExpectedSession()
  history(@Req() request: SessionRequest, @Param('id') id: string) {
    return this.tasks.history(currentSession(request).user, uuid(id));
  }
  @Get(':id/attempts')
  @RequireExpectedSession()
  attempts(@Req() request: SessionRequest, @Param('id') id: string) {
    return this.tasks.attempts(currentSession(request).user, uuid(id));
  }
}
