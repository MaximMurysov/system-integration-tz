import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Controller,
  Get,
  Header,
  Inject,
  Injectable,
  NotFoundException,
  Param,
  Post,
  Req,
  Res,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  createTaskSchema,
  deliveryRequestSchema,
  uuidSchema,
} from '@system-integration/contracts';
import type { ExternalOperationState } from '@system-integration/contracts';
import type { EmulatorDatabase } from '@system-integration/emulator-db';
import { isTemporaryDatabaseError } from '@system-integration/emulator-db';
import getRawBody from 'raw-body';
import { eventDelayMs } from './fault-parameters';
import { waitForCommittedExecution } from './drop-response-wait';
import { readOperationState } from './operation-state';
import {
  reconciliationSecretKey,
  verifyReconciliationHeaders,
} from './reconciliation-auth';

export class OperationsRepository {
  constructor(private readonly db: EmulatorDatabase) {}

  accept(input: {
    operationId: string;
    payload: { title: string; description: string };
  }) {
    return this.db.$transaction(
      async (tx) => {
        const rows = await tx.$queryRaw<{ operation_id: string }[]>`
        INSERT INTO external_operations (operation_id, title, description)
        VALUES (${input.operationId}::uuid, ${input.payload.title}, ${input.payload.description})
        ON CONFLICT (operation_id) DO NOTHING RETURNING operation_id`;
        const stored = await tx.externalOperation.findUniqueOrThrow({
          where: { operationId: input.operationId },
        });
        if (
          stored.title !== input.payload.title ||
          stored.description !== input.payload.description
        )
          return { conflict: true, created: false };
        let dropResponse = false;
        if (rows.length === 1) {
          // The same lock protects scenario replacement in AdminService.
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(57898234)`;
          const scenarios = await tx.$queryRaw<
            { id: string; mode: string; params: object }[]
          >`
          SELECT id, mode, params FROM fault_scenarios WHERE remaining > 0
          ORDER BY created_at, id FOR UPDATE LIMIT 1`;
          const scenario = scenarios[0];
          if (scenario) {
            await tx.faultScenario.update({
              where: { id: scenario.id },
              data: { remaining: { decrement: 1 } },
            });
            if (scenario.mode === 'UNAVAILABLE') {
              await tx.externalOperation.delete({
                where: { operationId: input.operationId },
              });
              return { conflict: false, created: false, unavailable: true };
            }
            await tx.externalOperation.update({
              where: { operationId: input.operationId },
              data: {
                scenario: scenario.mode,
                scenarioParams: scenario.params,
              },
            });
            dropResponse = scenario.mode === 'DROP_RESPONSE';
          }
          const eventId = randomUUID();
          const occurredAt = stored.createdAt.toISOString();
          await tx.externalEvent.create({
            data: {
              eventId,
              operationId: stored.operationId,
              version: 1,
              status: 'ACCEPTED',
              occurredAt: stored.createdAt,
              content: {
                eventId,
                operationId: stored.operationId,
                version: 1,
                status: 'ACCEPTED',
                occurredAt,
              },
              deliveries: { create: { id: randomUUID() } },
            },
          });
          if (scenario?.mode === 'DELAYED_EVENT') {
            const delay = eventDelayMs(scenario.params);
            await tx.$executeRaw`UPDATE event_deliveries SET next_attempt_at=now()+(${delay} * interval '1 millisecond') WHERE event_id=${eventId}::uuid`;
          }
        }
        return { conflict: false, created: rows.length === 1, dropResponse };
      },
      { isolationLevel: 'ReadCommitted' },
    );
  }
  async executed(operationId: string) {
    return (
      (await this.db.executionRecord.count({ where: { operationId } })) === 1
    );
  }

  readState(operationId: string): Promise<ExternalOperationState> {
    return readOperationState(this.db, operationId);
  }
}

@Injectable()
export class OperationsService {
  constructor(private readonly repository: OperationsRepository) {}
  async accept(input: {
    operationId: string;
    payload: { title: string; description: string };
  }) {
    let result: Awaited<ReturnType<OperationsRepository['accept']>>;
    try {
      result = await this.repository.accept(input);
    } catch (error) {
      if (isTemporaryDatabaseError(error))
        throw new ServiceUnavailableException();
      throw error;
    }
    if (result.conflict) throw new ConflictException();
    if ('unavailable' in result && result.unavailable)
      throw new ServiceUnavailableException();
    return result;
  }
  async executed(operationId: string) {
    try {
      return await this.repository.executed(operationId);
    } catch (error) {
      if (isTemporaryDatabaseError(error))
        throw new ServiceUnavailableException();
      throw error;
    }
  }
  async readState(operationId: string) {
    try {
      return await this.repository.readState(operationId);
    } catch (error) {
      if (isTemporaryDatabaseError(error))
        throw new ServiceUnavailableException();
      throw error;
    }
  }
}

@Controller('api/operations')
export class OperationsController {
  constructor(
    private readonly service: OperationsService,
    @Inject(reconciliationSecretKey)
    private readonly reconciliationSecret?: string,
  ) {}

  @Get(':operationId')
  @Header('Cache-Control', 'no-store')
  readState(
    @Req() request: IncomingMessage,
    @Param('operationId') operationId: string,
  ) {
    if (!this.reconciliationSecret) throw new NotFoundException();
    if (
      !verifyReconciliationHeaders(
        this.reconciliationSecret,
        request.headers,
        operationId,
      )
    ) {
      throw new UnauthorizedException();
    }
    const parsed = uuidSchema.safeParse(operationId);
    if (!parsed.success) throw new BadRequestException();
    return this.service.readState(parsed.data);
  }

  @Post()
  async accept(
    @Req() request: IncomingMessage,
    @Res() response: ServerResponse,
  ) {
    if (
      !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i.test(
        request.headers['content-type'] ?? '',
      ) ||
      (request.headers['content-encoding'] &&
        request.headers['content-encoding'].toLowerCase() !== 'identity')
    )
      throw new BadRequestException();
    let body: unknown;
    try {
      const raw = await getRawBody(request, {
        limit: 32768,
        length: request.headers['content-length'],
      });
      body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
    } catch {
      request.resume();
      throw new BadRequestException();
    }
    const parsed = deliveryRequestSchema.safeParse(body);
    if (
      !parsed.success ||
      !createTaskSchema.safeParse(parsed.data.payload).success ||
      parsed.data.payload.title.length > 200 ||
      parsed.data.payload.description.length > 2000
    )
      throw new BadRequestException();
    const result = await this.service.accept(parsed.data);
    if ('dropResponse' in result && result.dropResponse) {
      if (response.destroyed) return;
      const disconnect = new AbortController();
      const onClose = () => disconnect.abort();
      response.once('close', onClose);
      if (response.destroyed) disconnect.abort();
      let outcome;
      try {
        outcome = await waitForCommittedExecution(
          () => this.service.executed(parsed.data.operationId),
          disconnect.signal,
          3500,
        );
      } finally {
        response.removeListener('close', onClose);
      }
      if (outcome === 'committed' && !response.destroyed) response.destroy();
      else if (outcome === 'expired' && !response.destroyed)
        throw new ServiceUnavailableException();
      return;
    }
    response.statusCode = result.created ? 202 : 200;
    response.setHeader('Content-Type', 'application/json');
    response.setHeader('Cache-Control', 'no-store');
    response.end(
      JSON.stringify({
        operationId: parsed.data.operationId,
        attemptId: parsed.data.attemptId,
        accepted: true,
      }),
    );
  }
}
