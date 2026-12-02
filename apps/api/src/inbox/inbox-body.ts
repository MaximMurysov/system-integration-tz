import type { IncomingMessage } from 'node:http';
import {
  BadRequestException,
  NotFoundException,
  PayloadTooLargeException,
  UnauthorizedException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { externalEventSchema } from '@system-integration/contracts';
import type { ExternalEvent } from '@system-integration/contracts';
import getRawBody from 'raw-body';
import type { InboxConfig } from './inbox-config';
import {
  isValidSignatureFormat,
  verifyInboxSignature,
  verifyTimestampHeader,
} from './inbox-signature';

const jsonContentType =
  /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i;
const inboxBodyLimit = 16 * 1024;

function singleHeader(value: string | string[] | undefined) {
  return typeof value === 'string' ? value : undefined;
}

export async function readVerifiedInboxEvent(
  request: IncomingMessage,
  config: InboxConfig,
): Promise<ExternalEvent> {
  if (!config.enabled) {
    request.resume();
    throw new NotFoundException();
  }

  const timestamp = singleHeader(request.headers['x-event-timestamp']);
  const signature = singleHeader(request.headers['x-event-signature']);
  if (!verifyTimestampHeader(timestamp) || !isValidSignatureFormat(signature)) {
    request.resume();
    throw new UnauthorizedException();
  }

  const encoding = singleHeader(request.headers['content-encoding']);
  if (
    !jsonContentType.test(
      singleHeader(request.headers['content-type']) ?? '',
    ) ||
    (encoding !== undefined && encoding.toLowerCase() !== 'identity')
  ) {
    request.resume();
    throw new UnsupportedMediaTypeException();
  }

  let raw: Buffer;
  try {
    raw = await getRawBody(request, {
      limit: inboxBodyLimit,
      length: singleHeader(request.headers['content-length']),
    });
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

  if (!verifyInboxSignature(config.secret, timestamp!, raw, signature)) {
    throw new UnauthorizedException();
  }

  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    throw new BadRequestException();
  }

  const parsed = externalEventSchema.safeParse(body);
  if (!parsed.success) throw new BadRequestException();
  return parsed.data;
}
