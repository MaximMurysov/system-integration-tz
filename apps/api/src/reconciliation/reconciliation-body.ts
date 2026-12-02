import type { IncomingMessage } from 'node:http';
import {
  BadRequestException,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import {
  batchReconciliationInputSchema,
  reconcileTaskInputSchema,
} from '@system-integration/contracts';
import getRawBody from 'raw-body';

const jsonContentType =
  /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i;
const bodyLimit = 16 * 1024;

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const encoding = request.headers['content-encoding'];
  if (
    !jsonContentType.test(request.headers['content-type'] ?? '') ||
    (encoding !== undefined && encoding.toLowerCase() !== 'identity')
  ) {
    throw new UnsupportedMediaTypeException();
  }
  try {
    const raw = await getRawBody(request, {
      limit: bodyLimit,
      length: request.headers['content-length'],
    });
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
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
}

export async function readReconcileTaskBody(request: IncomingMessage) {
  const parsed = reconcileTaskInputSchema.safeParse(
    await readJsonBody(request),
  );
  if (!parsed.success) throw new BadRequestException();
  return parsed.data;
}

export async function readBatchReconciliationBody(request: IncomingMessage) {
  const parsed = batchReconciliationInputSchema.safeParse(
    await readJsonBody(request),
  );
  if (!parsed.success) throw new BadRequestException();
  return parsed.data;
}
