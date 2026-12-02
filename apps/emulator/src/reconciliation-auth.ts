import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';

const secretPattern = /^[\x21-\x7e]{32,}$/;
const timestampPattern = /^(?:0|[1-9]\d{0,11})$/;
const signaturePattern = /^sha256=([0-9a-f]{64})$/;
const maxSkewSeconds = 300;

export const reconciliationSecretKey = Symbol('reconciliationSecret');

export function readEmulatorReconciliationSecret(
  env: NodeJS.ProcessEnv,
): string | undefined {
  const secret = env.EMULATOR_RECONCILIATION_SECRET;
  if (!secret) return undefined;
  if (!secretPattern.test(secret)) {
    throw new Error(
      'EMULATOR_RECONCILIATION_SECRET must be at least 32 printable ASCII characters',
    );
  }
  return secret;
}

export function signReconciliationPath(
  secret: string,
  timestamp: string,
  operationId: string,
): string {
  const digest = createHmac('sha256', secret)
    .update(`${timestamp}.GET./api/operations/${operationId.toLowerCase()}`)
    .digest('hex');
  return `sha256=${digest}`;
}

export function verifyReconciliationHeaders(
  secret: string,
  headers: IncomingHttpHeaders,
  rawOperationId: string,
  nowMs = Date.now(),
): boolean {
  const tsHeader = headers['x-reconciliation-timestamp'];
  const sigHeader = headers['x-reconciliation-signature'];
  if (typeof tsHeader !== 'string' || typeof sigHeader !== 'string') {
    return false;
  }
  if (!timestampPattern.test(tsHeader)) return false;
  const nowSec = Math.floor(nowMs / 1000);
  if (Math.abs(nowSec - Number(tsHeader)) > maxSkewSeconds) return false;
  const match = signaturePattern.exec(sigHeader);
  if (!match) return false;
  const supplied = Buffer.from(match[1]!, 'hex');
  const expected = createHmac('sha256', secret)
    .update(`${tsHeader}.GET./api/operations/${rawOperationId.toLowerCase()}`)
    .digest();
  return (
    supplied.length === expected.length && timingSafeEqual(supplied, expected)
  );
}
