import { reconciliationHttpDeadline } from './reconciliation-deadline';
import { ReconciliationScanService } from './reconciliation-scan-service';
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
  constructor(
    private readonly reconciliation: ReconciliationService,
    private readonly scans: ReconciliationScanService,
  ) {}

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
      reconciliationHttpDeadline(request),
    );
  }

  @Get('tasks/:taskId/reconciliations')
  @RequireExpectedSession()
  listTaskReconciliations(@Param('taskId') taskId: string) {
    return this.reconciliation.listTaskReconciliations(parseUuid(taskId));
  }

  @Post('reconciliation/run')
  @HttpCode(202)
  async runBatch(@Req() request: SessionRequest) {
    const input = await readBatchReconciliationBody(request);
    return this.scans.start(
      currentSession(request).user.id,
      input,
      reconciliationHttpDeadline(request),
    );
  }

  @Get('reconciliation/latest')
  @RequireExpectedSession()
  async latestScan(@Req() request: SessionRequest) {
    return {
      scan: await this.scans.status(
        currentSession(request).user.id,
        undefined,
        reconciliationHttpDeadline(request),
      ),
    };
  }

  @Get('reconciliation/:scanId')
  @RequireExpectedSession()
  scanStatus(@Req() request: SessionRequest, @Param('scanId') scanId: string) {
    return this.scans.status(
      currentSession(request).user.id,
      parseUuid(scanId),
      reconciliationHttpDeadline(request),
    );
  }
}
