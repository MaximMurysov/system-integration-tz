import type { IncomingMessage } from 'node:http';
import {
  BadRequestException,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { createTaskSchema } from '@system-integration/contracts';
import getRawBody from 'raw-body';

const jsonContentType =
  /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i;
const taskBodyLimit = 32 * 1024;

export async function readTaskBody(request: IncomingMessage) {
  const encoding = request.headers['content-encoding'];
  if (
    !jsonContentType.test(request.headers['content-type'] ?? '') ||
    (encoding !== undefined && encoding.toLowerCase() !== 'identity')
  ) {
    throw new UnsupportedMediaTypeException();
  }

  let body: unknown;
  try {
    const raw = await getRawBody(request, {
      limit: taskBodyLimit,
      length: request.headers['content-length'],
    });
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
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

  const parsed = createTaskSchema.safeParse(body);
  if (!parsed.success) throw new BadRequestException();
  return parsed.data;
}
