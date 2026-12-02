import type { IncomingMessage } from 'node:http';
import {
  BadRequestException,
  Controller,
  Get,
  Header,
  HttpCode,
  Inject,
  NotFoundException,
  PayloadTooLargeException,
  Post,
  Req,
  UnauthorizedException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import {
  emulatorControlStateSchema,
  setEmulatorScenarioInputSchema,
  type EmulatorControlState,
  type SetEmulatorScenarioInput,
  type SetEmulatorScenarioResponse,
} from '@system-integration/contracts';
import type { EmulatorDatabase } from '@system-integration/emulator-db';
import getRawBody from 'raw-body';
import { AdminService } from './admin';
import { controlSecretKey, verifyControlHeaders } from './control-auth';
import { eventDelayMs } from './fault-parameters';

const jsonContentType =
  /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i;
const maxBodyBytes = 4096;

export class ControlService {
  constructor(
    private readonly db: EmulatorDatabase,
    private readonly admin: AdminService,
  ) {}

  async state(): Promise<EmulatorControlState> {
    const raw = await this.db.$transaction(
      async (tx) => {
        const [
          operationsCount,
          executionsCount,
          eventsCount,
          activeScenario,
          recentScenarios,
          recentOperations,
          recentExecutions,
          recentEvents,
        ] = await Promise.all([
          tx.externalOperation.count(),
          tx.executionRecord.count(),
          tx.externalEvent.count(),
          tx.faultScenario.findFirst({
            where: { remaining: { gt: 0 } },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          }),
          tx.faultScenario.findMany({
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: 20,
          }),
          tx.externalOperation.findMany({
            orderBy: [{ createdAt: 'desc' }, { operationId: 'desc' }],
            take: 25,
            include: { execution: { select: { executionId: true } } },
          }),
          tx.executionRecord.findMany({
            orderBy: [{ executedAt: 'desc' }, { executionId: 'desc' }],
            take: 25,
          }),
          tx.externalEvent.findMany({
            orderBy: [{ occurredAt: 'desc' }, { eventId: 'desc' }],
            take: 25,
            include: {
              deliveries: {
                select: { id: true, status: true, attempts: true },
                orderBy: { id: 'asc' },
              },
            },
          }),
        ]);

        const mapScenario = (scenario: (typeof recentScenarios)[number]) => ({
          id: scenario.id,
          mode: scenario.mode,
          remaining: scenario.remaining,
          delayMs: eventDelayMs(scenario.params),
          createdAt: scenario.createdAt.toISOString(),
        });

        return {
          totals: {
            operations: operationsCount,
            executions: executionsCount,
            events: eventsCount,
          },
          activeScenario: activeScenario ? mapScenario(activeScenario) : null,
          recentScenarios: recentScenarios.map(mapScenario),
          recentOperations: recentOperations.map((operation) => ({
            operationId: operation.operationId,
            title: operation.title,
            status: operation.status,
            scenario: operation.scenario,
            executionCount: operation.execution ? 1 : 0,
            createdAt: operation.createdAt.toISOString(),
          })),
          recentExecutions: recentExecutions.map((execution) => ({
            executionId: execution.executionId,
            operationId: execution.operationId,
            executedAt: execution.executedAt.toISOString(),
          })),
          recentEvents: recentEvents.map((event) => ({
            eventId: event.eventId,
            operationId: event.operationId,
            version: event.version,
            status: event.status,
            occurredAt: event.occurredAt.toISOString(),
            deliveries: event.deliveries.map((delivery) => ({
              id: delivery.id,
              status: delivery.status,
              attempts: delivery.attempts,
            })),
          })),
        };
      },
      { isolationLevel: 'RepeatableRead' },
    );

    return emulatorControlStateSchema.parse(raw);
  }

  async setScenario(
    input: SetEmulatorScenarioInput,
  ): Promise<SetEmulatorScenarioResponse> {
    await this.admin.setScenario(input);
    return { configured: true };
  }
}

@Controller('api/control')
export class ControlController {
  constructor(
    private readonly control: ControlService,
    @Inject(controlSecretKey) private readonly secret: string | undefined,
  ) {}

  @Get('state')
  @Header('Cache-Control', 'no-store')
  async state(@Req() req: IncomingMessage): Promise<EmulatorControlState> {
    if (!this.secret) throw new NotFoundException();
    if (
      !verifyControlHeaders(
        this.secret,
        req.headers,
        'GET',
        '/api/control/state',
      )
    ) {
      throw new UnauthorizedException();
    }
    return this.control.state();
  }

  @Post('scenarios')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async scenarios(
    @Req() req: IncomingMessage,
  ): Promise<SetEmulatorScenarioResponse> {
    if (!this.secret) throw new NotFoundException();
    const encoding = req.headers['content-encoding'];
    if (
      !jsonContentType.test(req.headers['content-type'] ?? '') ||
      (encoding !== undefined && encoding.toLowerCase() !== 'identity')
    ) {
      throw new UnsupportedMediaTypeException();
    }

    let rawText: string;
    try {
      const raw = await getRawBody(req, {
        limit: maxBodyBytes,
        length: req.headers['content-length'],
      });
      rawText = new TextDecoder('utf-8', { fatal: true }).decode(raw);
    } catch (error) {
      req.resume();
      if (
        error instanceof Error &&
        'type' in error &&
        error.type === 'entity.too.large'
      ) {
        throw new PayloadTooLargeException();
      }
      throw new BadRequestException();
    }

    if (
      !verifyControlHeaders(
        this.secret,
        req.headers,
        'POST',
        '/api/control/scenarios',
        rawText,
      )
    ) {
      throw new UnauthorizedException();
    }

    let json: unknown;
    try {
      json = JSON.parse(rawText);
    } catch {
      throw new BadRequestException();
    }
    const parsed = setEmulatorScenarioInputSchema.safeParse(json);
    if (!parsed.success) throw new BadRequestException();

    return this.control.setScenario(parsed.data);
  }
}
