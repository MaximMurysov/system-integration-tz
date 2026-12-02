import type { IncomingMessage } from 'node:http';
import {
  BadRequestException,
  Controller,
  Get,
  Header,
  HttpCode,
  PayloadTooLargeException,
  Post,
  Req,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { setEmulatorScenarioInputSchema } from '@system-integration/contracts';
import getRawBody from 'raw-body';
import { RequireExpectedSession, Roles } from '../auth/auth-guards';
import { EmulatorControlService } from './emulator-control-service';

const jsonContentType =
  /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i;
const bodyLimit = 4096;

async function readScenarioBody(request: IncomingMessage) {
  const encoding = request.headers['content-encoding'];
  if (
    !jsonContentType.test(request.headers['content-type'] ?? '') ||
    (encoding !== undefined && encoding.toLowerCase() !== 'identity')
  ) {
    throw new UnsupportedMediaTypeException();
  }
  let rawJson: unknown;
  try {
    const raw = await getRawBody(request, {
      limit: bodyLimit,
      length: request.headers['content-length'],
    });
    rawJson = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch (error) {
    request.resume();
    if (
      error instanceof Error &&
      'type' in error &&
      error.type === 'entity.too.large'
    ) {
      throw new PayloadTooLargeException();
    }
    throw new BadRequestException();
  }
  const parsed = setEmulatorScenarioInputSchema.safeParse(rawJson);
  if (!parsed.success) throw new BadRequestException();
  return parsed.data;
}

@Controller('operator/emulator')
@Roles('OPERATOR')
export class EmulatorControlController {
  constructor(private readonly service: EmulatorControlService) {}

  @Get('state')
  @RequireExpectedSession()
  @Header('Cache-Control', 'no-store')
  getState() {
    return this.service.getState();
  }

  @Post('scenarios')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async setScenario(@Req() request: IncomingMessage) {
    const input = await readScenarioBody(request);
    return this.service.setScenario(input);
  }
}
