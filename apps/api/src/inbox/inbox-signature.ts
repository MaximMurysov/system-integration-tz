import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { ExternalEvent } from '@system-integration/contracts';

const timestampPattern = /^(?:0|[1-9]\d{0,11})$/;
const signaturePattern = /^sha256=([0-9a-f]{64})$/;
const maxSkewSeconds = 300;

export function verifyTimestampHeader(
  header: string | undefined,
  nowMs = Date.now(),
): boolean {
  if (!header || !timestampPattern.test(header)) return false;
  const timestamp = Number(header);
  const nowSec = Math.floor(nowMs / 1000);
  return Math.abs(nowSec - timestamp) <= maxSkewSeconds;
}

export function signInboxEvent(
  secret: string,
  timestamp: string,
  rawBody: Buffer,
): string {
  const digest = createHmac('sha256', secret)
    .update(`${timestamp}.`)
    .update(rawBody)
    .digest('hex');
  return `sha256=${digest}`;
}

export function isValidSignatureFormat(
  signatureHeader: string | undefined,
): boolean {
  return (
    signatureHeader !== undefined && signaturePattern.test(signatureHeader)
  );
}

export function verifyInboxSignature(
  secret: string,
  timestamp: string,
  rawBody: Buffer,
  signatureHeader: string | undefined,
): boolean {
  if (!signatureHeader) return false;
  const match = signaturePattern.exec(signatureHeader);
  if (!match) return false;
  const supplied = Buffer.from(match[1]!, 'hex');
  const expected = createHmac('sha256', secret)
    .update(`${timestamp}.`)
    .update(rawBody)
    .digest();
  return (
    supplied.length === expected.length && timingSafeEqual(supplied, expected)
  );
}

export function normalizeExternalEvent(event: ExternalEvent): ExternalEvent {
  const base = {
    eventId: event.eventId.toLowerCase(),
    operationId: event.operationId.toLowerCase(),
    occurredAt: new Date(event.occurredAt).toISOString(),
  };
  if (event.status === 'ACCEPTED') {
    return { ...base, version: 1, status: 'ACCEPTED' };
  }
  if (event.status === 'SUCCEEDED') {
    return {
      ...base,
      version: 2,
      status: 'SUCCEEDED',
      result: { executionId: event.result.executionId.toLowerCase() },
    };
  }
  return {
    ...base,
    version: 2,
    status: 'REJECTED',
    result: { code: event.result.code },
  };
}

export function canonicalEventHash(event: ExternalEvent): string {
  const normalized = normalizeExternalEvent(event);
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}
