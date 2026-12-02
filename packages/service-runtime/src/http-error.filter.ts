import { STATUS_CODES } from 'node:http';
import { Catch, HttpException, Logger } from '@nestjs/common';
import type { ArgumentsHost, ExceptionFilter } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';

const safeCodePattern = /^[A-Z0-9_]{2,64}$/;
const safeGatewayCodes = new Set([
  'EMULATOR_CONTROL_DISABLED',
  'RECONCILIATION_DISABLED',
  'EXTERNAL_UNAVAILABLE',
  'EXTERNAL_BAD_RESPONSE',
]);

function readSafeCode(exception: unknown, status: number): string | undefined {
  if (!(exception instanceof HttpException)) return undefined;
  const body = exception.getResponse();
  if (
    typeof body !== 'object' ||
    body === null ||
    !('code' in body) ||
    typeof body.code !== 'string' ||
    !safeCodePattern.test(body.code)
  ) {
    return undefined;
  }
  if (status < 500) return body.code;
  if ((status === 502 || status === 503) && safeGatewayCodes.has(body.code)) {
    return body.code;
  }
  return undefined;
}

@Catch()
export class HttpErrorFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpErrorFilter.name);

  constructor(private readonly adapterHost: HttpAdapterHost) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const adapter = this.adapterHost.httpAdapter;
    const response: unknown = host.switchToHttp().getResponse();
    const status =
      exception instanceof HttpException ? exception.getStatus() : 500;
    if (status >= 500) this.logger.error({ event: 'http_error', status });

    if (adapter.isHeadersSent(response)) {
      adapter.end(response);
      return;
    }

    const code = readSafeCode(exception, status);
    adapter.reply(
      response,
      code
        ? { status, title: STATUS_CODES[status] ?? 'Error', code }
        : { status, title: STATUS_CODES[status] ?? 'Error' },
      status,
    );
  }
}
