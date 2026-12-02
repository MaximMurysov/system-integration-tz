import {
  BadRequestException,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import { uuidSchema } from '@system-integration/contracts';
import { RequireExpectedSession, Roles } from '../auth/auth-guards';
import { currentSession, type SessionRequest } from '../auth/session-http';
import {
  readBatchReconciliationBody,
  readReconcileTaskBody,
} from './reconciliation-body';
import { ReconciliationService } from './reconciliation-service';

function parseUuid(value: unknown) {
  const parsed = uuidSchema.safeParse(value);
  if (!parsed.success) throw new BadRequestException();
  return parsed.data;
}

@Controller('operator')
@Roles('OPERATOR')
export class ReconciliationController {
  constructor(private readonly reconciliation: ReconciliationService) {}

  @Post('tasks/:taskId/reconcile')
  @HttpCode(200)
  async reconcileTask(
    @Req() request: SessionRequest,
    @Param('taskId') taskId: string,
  ) {
    const input = await readReconcileTaskBody(request);
    return this.reconciliation.reconcileTask(
      currentSession(request).user,
      parseUuid(taskId),
      input,
    );
  }

  @Get('tasks/:taskId/reconciliations')
  @RequireExpectedSession()
  listTaskReconciliations(@Param('taskId') taskId: string) {
    return this.reconciliation.listTaskReconciliations(parseUuid(taskId));
  }

  @Post('reconciliation/run')
  @HttpCode(200)
  async runBatch(@Req() request: SessionRequest) {
    const input = await readBatchReconciliationBody(request);
    return this.reconciliation.runBatch(currentSession(request).user, input);
  }
}
